import { z } from "zod";
import { DemoPaymentGatewayAdapter } from "@/adapters/payments/demo";
import { assertSameOrigin, requirePrincipal } from "@/lib/auth-context";
import { getEffectivePaymentGateway, getVoucherIssuanceService } from "@/lib/container";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";
import { getLogger } from "@/lib/logger";
import { emitNotification } from "@/modules/notifications/service";

export const dynamic = "force-dynamic";

const confirmBookingSchema = z.object({
  bookingId: z.string().uuid("Invalid booking ID format."),
  paymentId: z.string().trim().min(1).optional(),
  orderId: z.string().trim().min(1).optional(),
  signature: z.string().trim().min(1).optional(),
});

/**
 * POST /api/v1/checkout/confirm — Booking Confirmation & Immediate Voucher Issuance.
 *
 * Security & Concurrency Invariants:
 * 1. CSRF origin verification (`assertSameOrigin`) and session authentication (`requirePrincipal`).
 * 2. Demo confirmation is strictly restricted to non-production when DemoPaymentGatewayAdapter is active.
 * 3. Production & Razorpay checkouts require an existing Payment for the booking, exact razorpayOrderId
 *    match, and HMAC-SHA256 signature verification via `verifyCheckoutSignature` BEFORE confirmation.
 * 4. Atomic conditional transition (`HELD -> CONFIRMED` with `heldUntil > now`) inside `prisma.$transaction`
 *    so `ExperienceSlot.reservedCount` increments at most once and voucher issuance never duplicates.
 */
export const POST = withRoute(async (request) => {
  await assertSameOrigin(env.APP_URL);

  const principal = await requirePrincipal();
  const body = await parseJsonBody(request, confirmBookingSchema);

  const gateway = getEffectivePaymentGateway();
  const isDemoModeActive =
    env.NODE_ENV !== "production" && gateway instanceof DemoPaymentGatewayAdapter;

  const booking = await prisma.booking.findFirst({
    where: {
      id: body.bookingId,
      userId: principal.userId,
    },
    include: {
      experience: {
        select: {
          title: true,
          slug: true,
          host: {
            select: {
              displayName: true,
            },
          },
        },
      },
      slot: true,
      payments: {
        orderBy: { createdAt: "desc" },
      },
      vouchers: {
        where: { status: "ISSUED" },
      },
    },
  });

  if (!booking) {
    throw new NotFoundError("Booking not found.", { bookingId: body.bookingId });
  }

  const now = new Date();

  // If already confirmed, ensure voucher is issued (idempotent) and return without incrementing capacity
  if (booking.status === "CONFIRMED") {
    if (!booking.vouchers || booking.vouchers.length === 0) {
      await getVoucherIssuanceService().issueVoucherForConfirmedBooking(booking.id);
    }

    return jsonResponse({
      success: true,
      bookingReference: booking.bookingReference,
      status: "CONFIRMED",
    });
  }

  if (booking.status !== "HELD") {
    throw new ValidationError(`Cannot confirm booking in ${booking.status} status.`, {
      code: "INVALID_BOOKING_STATUS",
      status: booking.status,
    });
  }

  if (!booking.heldUntil || booking.heldUntil.getTime() <= now.getTime()) {
    throw new ConflictError("Booking hold has expired.", {
      code: "HOLD_EXPIRED",
      bookingId: booking.id,
    });
  }

  // Resolve and verify the payment belonging to THIS booking before any state transition.
  let targetPayment = body.orderId
    ? booking.payments.find((p) => p.razorpayOrderId === body.orderId)
    : booking.payments[0];

  if (isDemoModeActive) {
    // In explicit non-production demo mode, still reject an orderId belonging to a different booking
    // if this booking already has recorded gateway order IDs.
    const hasRecordedOrders = booking.payments.some((p) => Boolean(p.razorpayOrderId));
    if (body.orderId && hasRecordedOrders && !targetPayment) {
      throw new ValidationError("Payment order does not belong to this booking.", {
        code: "PAYMENT_ORDER_MISMATCH",
      });
    }
    targetPayment ??= booking.payments[0];
  } else {
    // Production / real Razorpay mode: strictly reject demo orders and verify HMAC signature.
    if (body.orderId?.startsWith("order_demo_")) {
      throw new ValidationError("Demo payment confirmation is not permitted in this environment.", {
        code: "DEMO_PAYMENT_PROHIBITED",
      });
    }

    if (!body.orderId || !body.paymentId || !body.signature) {
      throw new ValidationError("Missing required Razorpay payment verification fields.", {
        code: "PAYMENT_VERIFICATION_REQUIRED",
      });
    }

    if (!targetPayment || !targetPayment.razorpayOrderId) {
      throw new ValidationError("No matching payment order found for this booking.", {
        code: "PAYMENT_ORDER_MISMATCH",
      });
    }

    if (targetPayment.razorpayOrderId !== body.orderId) {
      throw new ValidationError("Payment order does not match this booking.", {
        code: "PAYMENT_ORDER_MISMATCH",
      });
    }

    const signatureValid = gateway.verifyCheckoutSignature({
      orderId: targetPayment.razorpayOrderId,
      paymentId: body.paymentId,
      signature: body.signature,
    });

    if (!signatureValid) {
      throw new ValidationError("Invalid payment signature.", {
        code: "INVALID_PAYMENT_SIGNATURE",
      });
    }
  }

  // 1. Atomically transition HELD -> CONFIRMED inside a transaction so concurrent
  //    requests cannot double-increment ExperienceSlot.reservedCount.
  const txOutcome = await prisma.$transaction(async (tx) => {
    const updated = await tx.booking.updateMany({
      where: {
        id: booking.id,
        userId: principal.userId,
        status: "HELD",
        heldUntil: { gt: now },
      },
      data: {
        status: "CONFIRMED",
        confirmedAt: now,
      },
    });

    if (updated.count === 0) {
      const current = await tx.booking.findFirst({
        where: {
          id: booking.id,
          userId: principal.userId,
        },
        select: {
          status: true,
          heldUntil: true,
        },
      });

      if (current?.status === "CONFIRMED") {
        return { transitioned: false as const };
      }

      if (current?.status === "HELD" && (!current.heldUntil || current.heldUntil <= now)) {
        throw new ConflictError("Booking hold has expired.", {
          code: "HOLD_EXPIRED",
          bookingId: booking.id,
        });
      }

      throw new ConflictError("Booking reservation state changed concurrently.", {
        code: "BOOKING_CONFIRMATION_CONFLICT",
        bookingId: booking.id,
        status: current?.status,
      });
    }

    await tx.experienceSlot.update({
      where: { id: booking.slotId },
      data: {
        reservedCount: { increment: booking.guestCount },
      },
    });

    if (targetPayment) {
      await tx.payment.update({
        where: { id: targetPayment.id },
        data: {
          status: "CAPTURED",
          capturedAt: now,
          isSimulated: isDemoModeActive,
          razorpayPaymentId:
            body.paymentId ??
            (isDemoModeActive ? `pay_demo_${now.getTime().toString(36)}` : undefined),
          razorpaySignature: body.signature ?? undefined,
        },
      });
    }

    return { transitioned: true as const };
  });

  // 2. Issue official Ed25519 digital travel voucher only when this request won the transition
  if (txOutcome.transitioned) {
    try {
      await getVoucherIssuanceService().issueVoucherForConfirmedBooking(booking.id);
    } catch (voucherErr) {
      getLogger().error(
        { bookingId: booking.id, err: voucherErr },
        "Warning: Voucher issuance failed during checkout confirmation",
      );
    }

    // 3. Emit in-app notification
    try {
      emitNotification({
        userId: principal.userId,
        type: "booking_confirmed",
        title: `Booking Confirmed: ${booking.experience.title}`,
        body: `Your reservation with ${booking.experience.host.displayName} is confirmed. Reference: ${booking.bookingReference}.`,
        actionUrl: `/experiences/${booking.experience.slug}`,
      });
    } catch {
      // Non-fatal notification error
    }
  }

  return jsonResponse({
    success: true,
    bookingReference: booking.bookingReference,
    status: "CONFIRMED",
  });
});
