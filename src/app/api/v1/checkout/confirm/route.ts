import { z } from "zod";
import { assertSameOrigin, requirePrincipal } from "@/lib/auth-context";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";
import { getLogger } from "@/lib/logger";
import { getVoucherIssuanceService } from "@/lib/container";
import { emitNotification } from "@/modules/notifications/service";

export const dynamic = "force-dynamic";

const confirmBookingSchema = z.object({
  bookingId: z.string().uuid("Invalid booking ID format."),
  paymentId: z.string().optional(),
  orderId: z.string().optional(),
  signature: z.string().optional(),
});

/**
 * POST /api/v1/checkout/confirm — Booking Confirmation & Immediate Voucher Issuance.
 *
 * Implements:
 * 1. CSRF origin verification (`assertSameOrigin`) and session authentication (`requirePrincipal`).
 * 2. Authenticated booking ownership assertion.
 * 3. Atomic transition from HELD to CONFIRMED with ExperienceSlot reservedCount increment.
 * 4. Immediate Ed25519 tamper-proof digital travel voucher issuance (`issueVoucherForConfirmedBooking`).
 * 5. In-app notification emission and graceful idempotency handling.
 */
export const POST = withRoute(async (request) => {
  await assertSameOrigin(env.APP_URL);

  const principal = await requirePrincipal();
  const body = await parseJsonBody(request, confirmBookingSchema);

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

  // If already confirmed, ensure voucher is issued and return idempotent success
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

  const isDemo = Boolean(body.orderId?.startsWith("order_demo_"));

  // 1. Transactionally confirm booking, increment slot capacity, and update payment
  await prisma.$transaction(async (tx) => {
    await tx.booking.update({
      where: { id: booking.id },
      data: {
        status: "CONFIRMED",
        confirmedAt: now,
      },
    });

    await tx.experienceSlot.update({
      where: { id: booking.slotId },
      data: {
        reservedCount: { increment: booking.guestCount },
      },
    });

    const latestPayment = booking.payments[0];
    if (latestPayment) {
      await tx.payment.update({
        where: { id: latestPayment.id },
        data: {
          status: "CAPTURED",
          capturedAt: now,
          isSimulated: isDemo,
          razorpayPaymentId:
            body.paymentId ?? (isDemo ? `pay_demo_${now.getTime().toString(36)}` : undefined),
          razorpaySignature: body.signature ?? undefined,
        },
      });
    }
  });

  // 2. Issue official Ed25519 digital travel voucher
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

  return jsonResponse({
    success: true,
    bookingReference: booking.bookingReference,
    status: "CONFIRMED",
  });
});
