import { randomBytes } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  ConflictError,
  InternalError,
  NotFoundError,
  ProviderTimeoutError,
  ProviderUnavailableError,
  UnauthenticatedError,
  ValidationError,
} from "@/lib/errors";
import {
  DiscordantGatewayMetadataError,
  FinancialMismatchError,
  GatewayOrderMismatchError,
  PaymentOrderMismatchError,
} from "./webhook-errors";
import { fromPrisma } from "pg-boss";
import {
  extractGatewayCandidatePaymentId,
  normalizeWebhookPaymentEntity,
  type NormalizedGatewayPayment,
  type WebhookJobQueuePort,
  type WebhookLeaseManagerPort,
  type WebhookPaymentGatewayPort,
} from "./webhook-ports";
import { assertValidWorkerId } from "./webhook-lease-manager";

export interface WebhookProcessorLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

export interface WebhookProcessResult {
  readonly success: boolean;
  readonly statusCode: 200 | 400 | 401 | 429 | 500;
  readonly eventId: string;
  readonly eventType: string;
  readonly reason: string;
  readonly retryable: boolean;
  readonly paymentId?: string | null;
  readonly bookingId?: string | null;
  readonly bookingStatus?: string | null;
  readonly paymentStatus?: string | null;
}

export interface WebhookEventProcessorDependencies {
  readonly db: PrismaClient;
  readonly leaseManager: WebhookLeaseManagerPort;
  readonly gateway: WebhookPaymentGatewayPort;
  readonly queue?: WebhookJobQueuePort;
  readonly transactionalDb?: (tx: Prisma.TransactionClient) => unknown;
  readonly workerId?: string;
  readonly now?: () => Date;
  readonly logger?: WebhookProcessorLogger;
}

interface LockedSlotState {
  readonly id: string;
  readonly capacity: number;
  readonly reservedCount: number;
  readonly status: string;
}

interface LockedBookingState {
  readonly id: string;
  readonly bookingReference: string;
  readonly userId: string;
  readonly slotId: string;
  readonly guestCount: number;
  readonly status: string;
  readonly heldUntil: Date | null;
  readonly totalAmountMinorUnits: number;
  readonly currency: string;
}

interface LockedPaymentState {
  readonly id: string;
  readonly bookingId: string;
  readonly razorpayOrderId: string | null;
  readonly razorpayPaymentId: string | null;
  readonly amountMinorUnits: number;
  readonly currency: string;
  readonly status: string;
  readonly refundStatus?: string | null;
}

/**
 * Razorpay Webhook Event Processor (LA-12 Phase 2 Sprint 4 Stage 3).
 *
 * Implements end-to-end webhook ingestion, raw-body HMAC-SHA256 signature verification,
 * canonical event normalization, distributed idempotency leasing, external gateway reconciliation,
 * and atomic business transaction commits with fencing token elevation.
 *
 * CRITICAL INVARIANTS:
 * 1. Gateway calls (fetchOrder, fetchPayment) are strictly executed OUTSIDE database transactions.
 * 2. Database transactions execute lease elevation as their FIRST mutation (Fencing Token elevation).
 * 3. Lock acquisition follows a strict global hierarchy: ExperienceSlot -> Booking -> Payment -> PaymentEvent.
 * 4. ExperienceSlot.reservedCount tracks CONFIRMED seats only; never decremented on failure or hold expiration.
 * 5. Late payments on expired holds check available capacity under slot lock:
 *    - If available capacity >= guestCount: confirms booking and increments reservedCount.
 *    - If available capacity < guestCount: marks booking EXPIRED_UNFULFILLED, marks payment refundStatus PENDING,
 *      and enqueues a RefundTask outbox record.
 * 6. Enqueues asynchronous voucher issuance (voucher.issue.booking) inside the transaction upon confirmation without inline signing or checking in bookings.
 */
export class WebhookEventProcessor {
  readonly #db: PrismaClient;
  readonly #leaseManager: WebhookLeaseManagerPort;
  readonly #gateway: WebhookPaymentGatewayPort;
  readonly #queue?: WebhookJobQueuePort;
  readonly #transactionalDb?: (tx: Prisma.TransactionClient) => unknown;
  readonly #workerId: string;
  readonly #now: () => Date;
  readonly #logger: WebhookProcessorLogger;

  constructor(dependencies: WebhookEventProcessorDependencies) {
    this.#db = dependencies.db;
    this.#leaseManager = dependencies.leaseManager;
    this.#gateway = dependencies.gateway;
    this.#queue = dependencies.queue;
    this.#transactionalDb = dependencies.transactionalDb;
    this.#now = dependencies.now ?? (() => new Date());
    this.#logger = dependencies.logger ?? {
      info: () => {},
      warn: () => {},
      error: () => {},
    };

    const worker =
      dependencies.workerId ?? `worker-${process.pid}-${randomBytes(4).toString("hex")}`;
    assertValidWorkerId(worker);
    this.#workerId = worker;
  }

  get workerId(): string {
    return this.#workerId;
  }

  /**
   * Main entry point: Ingress -> Lease -> External Reconcile -> Atomic Business Transaction.
   */
  async processWebhook(rawBody: string | Buffer, signature: string): Promise<WebhookProcessResult> {
    const startedAt = Date.now();

    // ──────────────────────────────────────────────────────────────────────────
    // Phase 1: Ingress & Cryptographic Signature Verification
    // ──────────────────────────────────────────────────────────────────────────
    if (!signature || typeof signature !== "string" || signature.trim() === "") {
      throw new UnauthenticatedError("Missing or empty webhook signature");
    }

    // Verify signature against exact raw bytes; returns verified event
    const verified = await this.#gateway.verifyWebhook(rawBody, signature);
    const { eventId, eventType, payload } = verified;

    this.#logger.info(
      { eventId, eventType, workerId: this.#workerId },
      "verified razorpay webhook event received",
    );

    // ──────────────────────────────────────────────────────────────────────────
    // Phase 2: Canonical Event Normalization & Extraction
    // ──────────────────────────────────────────────────────────────────────────
    const normalizedPayment = normalizeWebhookPaymentEntity(payload);

    // ──────────────────────────────────────────────────────────────────────────
    // Phase 3: Lease Acquisition / Reclaim
    // ──────────────────────────────────────────────────────────────────────────
    const lease = await this.#leaseManager.acquireOrReclaimLease(eventId, this.#workerId, {
      orderId: normalizedPayment?.orderId ?? null,
      paymentId: normalizedPayment?.paymentId ?? null,
      payload,
      eventType,
    });

    if (!lease.acquired) {
      if (lease.reason === "ALREADY_PROCESSED") {
        this.#logger.info({ eventId, eventType }, "webhook event already processed; skipping");
        return {
          success: true,
          statusCode: 200,
          eventId,
          eventType,
          reason: "ALREADY_PROCESSED",
          retryable: false,
        };
      }

      if (lease.reason === "ALREADY_FAILED") {
        this.#logger.info({ eventId, eventType }, "webhook event already failed; skipping");
        return {
          success: true,
          statusCode: 200,
          eventId,
          eventType,
          reason: "ALREADY_FAILED",
          retryable: false,
        };
      }

      if (lease.reason === "LEASE_ACTIVE_ANOTHER_WORKER") {
        this.#logger.warn(
          { eventId, eventType, workerId: this.#workerId },
          "lease active by another worker; triggering retry",
        );
        return {
          success: false,
          statusCode: 429,
          eventId,
          eventType,
          reason: "LEASE_ACTIVE_ANOTHER_WORKER",
          retryable: true,
        };
      }

      return {
        success: false,
        statusCode: 500,
        eventId,
        eventType,
        reason: lease.reason,
        retryable: true,
      };
    }

    const fencingToken = lease.fencingToken;
    if (typeof fencingToken !== "number") {
      throw new InternalError("Acquired lease missing fencing token", { eventId });
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Phase 4: Event Classification & Processing
    // ──────────────────────────────────────────────────────────────────────────
    try {
      if (
        eventType !== "payment.captured" &&
        eventType !== "payment.authorized" &&
        eventType !== "payment.failed"
      ) {
        // Unsupported event type (e.g. order.paid, refund.created, payout.processed)
        return await this.#handleUnsupportedEvent(eventId, eventType, fencingToken);
      }

      if (!normalizedPayment) {
        throw new ValidationError(
          "Webhook payload missing required payment entity or financial data",
          {
            eventId,
            eventType,
          },
        );
      }

      // External Gateway Resolution outside DB transaction
      let candidateIdFromGateway: string | null = null;

      try {
        const gatewayOrder = await this.#gateway.fetchOrder(normalizedPayment.orderId);
        const correlation = extractGatewayCandidatePaymentId(gatewayOrder);
        if (correlation.isDiscordant) {
          throw new DiscordantGatewayMetadataError(
            "Gateway order metadata has conflicting receipt and notes payment IDs",
            { orderId: normalizedPayment.orderId, correlation },
          );
        }
        candidateIdFromGateway = correlation.candidatePaymentId;
      } catch (err: unknown) {
        // If keys are not configured or order fetch is not supported, log and continue
        if (err instanceof DiscordantGatewayMetadataError) {
          throw err;
        }
        if (err instanceof ProviderTimeoutError || err instanceof ProviderUnavailableError) {
          // Propagate gateway connectivity / timeout errors as retryable
          throw err;
        }
      }

      // ──────────────────────────────────────────────────────────────────────────
      // Phase 5: Atomic Business Transaction
      // ──────────────────────────────────────────────────────────────────────────
      const txResult = await this.#db.$transaction(
        async (tx) => {
          // 1. Verify and elevate fencing token inside the transaction
          await this.#leaseManager.verifyAndElevateFencingToken(
            tx,
            eventId,
            this.#workerId,
            fencingToken,
          );

          // 2. Identify the internal Payment record
          const payment = await this.#findPaymentForEvent(
            tx,
            normalizedPayment,
            candidateIdFromGateway,
          );

          if (!payment) {
            throw new NotFoundError(
              `No local payment found matching order '${normalizedPayment.orderId}' or payment '${normalizedPayment.paymentId}'`,
              {
                orderId: normalizedPayment.orderId,
                paymentId: normalizedPayment.paymentId,
                candidateId: candidateIdFromGateway,
              },
            );
          }

          // 3. Lock records in established global hierarchy:
          //    ExperienceSlot -> Booking -> Payment
          // Non-locking pre-read to obtain slotId for lock hierarchy adherence
          const preBooking = await tx.booking.findUnique({
            where: { id: payment.bookingId },
            select: { id: true, slotId: true },
          });
          if (!preBooking) {
            throw new NotFoundError(`Booking '${payment.bookingId}' not found`, {
              bookingId: payment.bookingId,
            });
          }

          // Lock 1: ExperienceSlot
          const lockedSlot = await this.#lockSlot(tx, preBooking.slotId);
          if (!lockedSlot) {
            throw new NotFoundError(`Slot '${preBooking.slotId}' not found`, {
              slotId: preBooking.slotId,
            });
          }

          // Lock 2: Booking
          const lockedBooking = await this.#lockBooking(tx, payment.bookingId);
          if (!lockedBooking) {
            throw new NotFoundError(`Booking '${payment.bookingId}' not found`, {
              bookingId: payment.bookingId,
            });
          }

          // Revalidate booking-to-slot association under row locks
          if (lockedBooking.slotId !== lockedSlot.id) {
            throw new ConflictError(
              `Booking '${payment.bookingId}' slot association changed concurrently from '${preBooking.slotId}' to '${lockedBooking.slotId}'`,
              {
                bookingId: payment.bookingId,
                expectedSlotId: preBooking.slotId,
                actualSlotId: lockedBooking.slotId,
              },
            );
          }

          // Lock 3: Payment
          const lockedPayment = await this.#lockPayment(tx, payment.id);
          if (!lockedPayment) {
            throw new NotFoundError(`Payment '${payment.id}' not found`, {
              paymentId: payment.id,
            });
          }

          // 4. Validate Gateway & Financial Invariants
          this.#validatePaymentInvariants(lockedPayment, lockedBooking, normalizedPayment);

          // 5. Apply Event-Specific State Transitions
          const transitionOutcome = await this.#applyStateTransitions(
            tx,
            eventType,
            lockedPayment,
            lockedBooking,
            lockedSlot,
            normalizedPayment,
          );

          // 6. Conditionally Finalize PaymentEvent inside the business transaction
          const now = this.#now();
          await this.#leaseManager.finalizeEvent(tx, eventId, fencingToken, now);

          return transitionOutcome;
        },
        { timeout: 10000 },
      );

      this.#logger.info(
        {
          eventId,
          eventType,
          paymentId: txResult.paymentId,
          bookingId: txResult.bookingId,
          bookingStatus: txResult.bookingStatus,
          paymentStatus: txResult.paymentStatus,
          durationMs: Date.now() - startedAt,
        },
        "webhook event successfully processed and committed",
      );

      return {
        success: true,
        statusCode: 200,
        eventId,
        eventType,
        reason: "PROCESSED",
        retryable: false,
        paymentId: txResult.paymentId,
        bookingId: txResult.bookingId,
        bookingStatus: txResult.bookingStatus,
        paymentStatus: txResult.paymentStatus,
      };
    } catch (caught: unknown) {
      // Determine if error is terminal (permanent validation error) or retryable
      const isTerminal =
        caught instanceof ValidationError ||
        caught instanceof DiscordantGatewayMetadataError ||
        caught instanceof FinancialMismatchError ||
        caught instanceof GatewayOrderMismatchError ||
        caught instanceof PaymentOrderMismatchError;

      if (isTerminal) {
        this.#logger.warn(
          {
            eventId,
            eventType,
            err: (caught as Error).message,
            durationMs: Date.now() - startedAt,
          },
          "terminal validation error processing webhook event; marking event failed",
        );

        // Record terminal failure in payment_events ledger so it doesn't spin endlessly
        await this.#recordTerminalFailure(eventId, fencingToken, (caught as Error).message);

        return {
          success: false,
          statusCode: 200, // Acknowledge to prevent infinite gateway retry on bad data
          eventId,
          eventType,
          reason: (caught as Error).message,
          retryable: false,
        };
      }

      this.#logger.error(
        {
          eventId,
          eventType,
          err: caught,
          durationMs: Date.now() - startedAt,
        },
        "retryable error processing webhook event; releasing lease for retry",
      );

      throw caught;
    }
  }

  /**
   * Finalizes unsupported event types without executing business mutations.
   */
  async #handleUnsupportedEvent(
    eventId: string,
    eventType: string,
    fencingToken: number,
  ): Promise<WebhookProcessResult> {
    await this.#db.$transaction(async (tx) => {
      await this.#leaseManager.verifyAndElevateFencingToken(
        tx,
        eventId,
        this.#workerId,
        fencingToken,
      );
      await this.#leaseManager.finalizeEvent(tx, eventId, fencingToken, this.#now());
    });

    this.#logger.info({ eventId, eventType }, "unsupported event type recorded and finalized");
    return {
      success: true,
      statusCode: 200,
      eventId,
      eventType,
      reason: "UNSUPPORTED_EVENT_RECORDED",
      retryable: false,
    };
  }

  /**
   * Discovers the corresponding local Payment record for this event.
   */
  async #findPaymentForEvent(
    tx: Prisma.TransactionClient,
    payment: NormalizedGatewayPayment,
    candidateId: string | null,
  ): Promise<LockedPaymentState | null> {
    // 1. By Razorpay Order ID
    if (payment.orderId) {
      const byOrder = await tx.payment.findUnique({
        where: { razorpayOrderId: payment.orderId },
        select: {
          id: true,
          bookingId: true,
          razorpayOrderId: true,
          razorpayPaymentId: true,
          amountMinorUnits: true,
          currency: true,
          status: true,
        },
      });
      if (byOrder) return byOrder;
    }

    // 2. By Razorpay Payment ID
    if (payment.paymentId) {
      const byPaymentId = await tx.payment.findUnique({
        where: { razorpayPaymentId: payment.paymentId },
        select: {
          id: true,
          bookingId: true,
          razorpayOrderId: true,
          razorpayPaymentId: true,
          amountMinorUnits: true,
          currency: true,
          status: true,
        },
      });
      if (byPaymentId) return byPaymentId;
    }

    // 3. By candidate internal ID from order metadata
    if (candidateId) {
      const byCandidate = await tx.payment.findUnique({
        where: { id: candidateId },
        select: {
          id: true,
          bookingId: true,
          razorpayOrderId: true,
          razorpayPaymentId: true,
          amountMinorUnits: true,
          currency: true,
          status: true,
        },
      });
      if (byCandidate) return byCandidate;
    }

    return null;
  }

  async #lockSlot(tx: Prisma.TransactionClient, slotId: string): Promise<LockedSlotState | null> {
    const rows = await tx.$queryRaw<
      { id: string; capacity: number; reservedCount: number; status: string }[]
    >`
      SELECT
        id,
        capacity,
        reserved_count AS "reservedCount",
        status
      FROM experience_slots
      WHERE id = ${slotId}::uuid
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async #lockBooking(
    tx: Prisma.TransactionClient,
    bookingId: string,
  ): Promise<LockedBookingState | null> {
    const rows = await tx.$queryRaw<
      {
        id: string;
        bookingReference: string;
        userId: string;
        slotId: string;
        guestCount: number;
        status: string;
        heldUntil: Date | null;
        totalAmountMinorUnits: number;
        currency: string;
      }[]
    >`
      SELECT
        id,
        booking_reference AS "bookingReference",
        user_id AS "userId",
        slot_id AS "slotId",
        guest_count AS "guestCount",
        status,
        held_until AS "heldUntil",
        total_amount_minor_units AS "totalAmountMinorUnits",
        currency
      FROM bookings
      WHERE id = ${bookingId}::uuid
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  async #lockPayment(
    tx: Prisma.TransactionClient,
    paymentId: string,
  ): Promise<LockedPaymentState | null> {
    const rows = await tx.$queryRaw<
      {
        id: string;
        bookingId: string;
        razorpayOrderId: string | null;
        razorpayPaymentId: string | null;
        amountMinorUnits: number;
        currency: string;
        status: string;
        refundStatus: string | null;
      }[]
    >`
      SELECT
        id,
        booking_id AS "bookingId",
        razorpay_order_id AS "razorpayOrderId",
        razorpay_payment_id AS "razorpayPaymentId",
        amount_minor_units AS "amountMinorUnits",
        currency,
        status::text AS status,
        refund_status::text AS "refundStatus"
      FROM payments
      WHERE id = ${paymentId}::uuid
      FOR UPDATE
    `;
    return rows[0] ?? null;
  }

  #validatePaymentInvariants(
    payment: LockedPaymentState,
    booking: LockedBookingState,
    gatewayPayment: NormalizedGatewayPayment,
  ): void {
    // 1. Order ID correlation check
    if (payment.razorpayOrderId && payment.razorpayOrderId !== gatewayPayment.orderId) {
      throw new GatewayOrderMismatchError(
        `Payment ${payment.id} is already correlated with order '${payment.razorpayOrderId}', cannot re-associate with '${gatewayPayment.orderId}'`,
        {
          paymentId: payment.id,
          expectedOrderId: payment.razorpayOrderId,
          actualOrderId: gatewayPayment.orderId,
        },
      );
    }

    // 2. Amount verification: Integer minor units
    if (payment.amountMinorUnits !== gatewayPayment.amountMinorUnits) {
      throw new FinancialMismatchError(
        `Amount mismatch for payment ${payment.id}: expected ${payment.amountMinorUnits} paise, received ${gatewayPayment.amountMinorUnits} paise`,
        {
          paymentId: payment.id,
          expectedAmount: payment.amountMinorUnits,
          actualAmount: gatewayPayment.amountMinorUnits,
        },
      );
    }

    // 3. Currency verification: Strictly uppercase INR
    if (payment.currency !== gatewayPayment.currency) {
      throw new FinancialMismatchError(
        `Currency mismatch for payment ${payment.id}: expected '${payment.currency}', received '${gatewayPayment.currency}'`,
        {
          paymentId: payment.id,
          expectedCurrency: payment.currency,
          actualCurrency: gatewayPayment.currency,
        },
      );
    }

    // 4. Booking amount consistency check
    if (booking.totalAmountMinorUnits !== payment.amountMinorUnits) {
      throw new FinancialMismatchError(
        `Payment amount (${payment.amountMinorUnits}) contradicts booking total (${booking.totalAmountMinorUnits})`,
        {
          paymentId: payment.id,
          bookingId: booking.id,
          paymentAmount: payment.amountMinorUnits,
          bookingTotal: booking.totalAmountMinorUnits,
        },
      );
    }
  }

  async #applyStateTransitions(
    tx: Prisma.TransactionClient,
    eventType: string,
    payment: LockedPaymentState,
    booking: LockedBookingState,
    slot: LockedSlotState,
    gatewayPayment: NormalizedGatewayPayment,
  ): Promise<{
    paymentId: string;
    bookingId: string;
    paymentStatus: string;
    bookingStatus: string;
  }> {
    const now = this.#now();

    // ──────────────────────────────────────────────────────────────────────────
    // Transition A: payment.authorized
    // ──────────────────────────────────────────────────────────────────────────
    if (eventType === "payment.authorized") {
      let finalPaymentStatus = payment.status;
      if (payment.status === "CREATED" || payment.status === "INITIATED") {
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: "AUTHORIZED",
            razorpayPaymentId: gatewayPayment.paymentId,
            razorpayOrderId: gatewayPayment.orderId,
            method: gatewayPayment.method ?? undefined,
            bank: gatewayPayment.bank ?? undefined,
            wallet: gatewayPayment.wallet ?? undefined,
            vpa: gatewayPayment.vpa ?? undefined,
          },
        });
        finalPaymentStatus = "AUTHORIZED";
      }

      // Invariant: payment.authorized NEVER marks payment captured, NEVER confirms booking,
      // and NEVER decrements/increments capacity. If payment is already CAPTURED, return the
      // true persisted status (CAPTURED) without downgrading in memory.
      return {
        paymentId: payment.id,
        bookingId: booking.id,
        paymentStatus: finalPaymentStatus,
        bookingStatus: booking.status,
      };
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Transition B: payment.failed
    // ──────────────────────────────────────────────────────────────────────────
    if (eventType === "payment.failed") {
      let finalPaymentStatus = payment.status;
      if (
        payment.status === "CREATED" ||
        payment.status === "INITIATED" ||
        payment.status === "INITIATED_UNCERTAIN"
      ) {
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: "FAILED",
            razorpayPaymentId: gatewayPayment.paymentId,
            errorCode: gatewayPayment.errorCode ?? "GATEWAY_PAYMENT_FAILED",
            errorDescription: gatewayPayment.errorDescription ?? "Payment failed at gateway",
          },
        });
        finalPaymentStatus = "FAILED";
      }

      // Invariant: payment.failed NEVER decrements reservedCount. If payment is already
      // CAPTURED, return the true persisted status (CAPTURED) without downgrading in memory.
      return {
        paymentId: payment.id,
        bookingId: booking.id,
        paymentStatus: finalPaymentStatus,
        bookingStatus: booking.status,
      };
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Transition C: payment.captured
    // ──────────────────────────────────────────────────────────────────────────
    if (eventType === "payment.captured") {
      // 1. Transition Payment to CAPTURED
      if (payment.status !== "CAPTURED") {
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            status: "CAPTURED",
            razorpayPaymentId: gatewayPayment.paymentId,
            razorpayOrderId: gatewayPayment.orderId,
            capturedAt: gatewayPayment.capturedAt ?? now,
            feeMinorUnits: gatewayPayment.feeMinorUnits ?? undefined,
            taxMinorUnits: gatewayPayment.taxMinorUnits ?? undefined,
            method: gatewayPayment.method ?? undefined,
            bank: gatewayPayment.bank ?? undefined,
            wallet: gatewayPayment.wallet ?? undefined,
            vpa: gatewayPayment.vpa ?? undefined,
          },
        });
      }

      // 2. Evaluate Booking State Transition & Capacity
      if (booking.status === "CONFIRMED") {
        // Idempotent: already confirmed
        return {
          paymentId: payment.id,
          bookingId: booking.id,
          paymentStatus: "CAPTURED",
          bookingStatus: "CONFIRMED",
        };
      }

      // Idempotent replay for already expired & unfulfilled late captures:
      // Prevents duplicate RefundTask creations across duplicate or distinct events
      if (booking.status === "EXPIRED_UNFULFILLED" || payment.refundStatus === "PENDING") {
        const existingTask = await tx.refundTask.findFirst({
          where: { paymentId: payment.id },
          select: { id: true },
        });

        if (!existingTask) {
          // Self-healing / repair path: create missing RefundTask
          await tx.refundTask.create({
            data: {
              paymentId: payment.id,
              amountMinorUnits: payment.amountMinorUnits,
              currency: payment.currency,
              reason: "HOLD_EXPIRED",
              status: "PENDING",
            },
          });
          this.#logger.warn(
            { paymentId: payment.id, bookingId: booking.id },
            "repaired missing RefundTask for already EXPIRED_UNFULFILLED booking",
          );
        }

        if (
          payment.refundStatus !== "PENDING" &&
          payment.refundStatus !== "PROCESSING" &&
          payment.refundStatus !== "PROCESSED"
        ) {
          await tx.payment.update({
            where: { id: payment.id },
            data: { refundStatus: "PENDING" },
          });
        }

        return {
          paymentId: payment.id,
          bookingId: booking.id,
          paymentStatus: "CAPTURED",
          bookingStatus:
            booking.status === "EXPIRED_UNFULFILLED" ? "EXPIRED_UNFULFILLED" : booking.status,
        };
      }

      const isHoldActive =
        booking.status === "HELD" &&
        booking.heldUntil !== null &&
        booking.heldUntil.getTime() > now.getTime();

      if (isHoldActive) {
        // Normal fulfillment path: hold is still active!
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            status: "CONFIRMED",
            confirmedAt: now,
          },
        });

        // Increment confirmed seats in ExperienceSlot
        await tx.experienceSlot.update({
          where: { id: slot.id },
          data: {
            reservedCount: { increment: booking.guestCount },
          },
        });

        // Enqueue asynchronous voucher issuance within the business transaction
        await this.#enqueueVoucherIssuance(tx, booking.id);

        return {
          paymentId: payment.id,
          bookingId: booking.id,
          paymentStatus: "CAPTURED",
          bookingStatus: "CONFIRMED",
        };
      }

      // Late Capture path: Booking hold has expired (heldUntil <= now or status != HELD)
      // Check current capacity under the pessimistic slot lock!
      const activeHeldSeatsResult = await tx.booking.aggregate({
        where: {
          slotId: slot.id,
          status: "HELD",
          heldUntil: { gt: now },
        },
        _sum: {
          guestCount: true,
        },
      });
      const activeHeldSeats = activeHeldSeatsResult._sum.guestCount ?? 0;
      const availableCapacity = slot.capacity - slot.reservedCount - activeHeldSeats;

      if (availableCapacity >= booking.guestCount) {
        // Slot still has enough unsold capacity! Fulfill late capture.
        await tx.booking.update({
          where: { id: booking.id },
          data: {
            status: "CONFIRMED",
            confirmedAt: now,
          },
        });

        await tx.experienceSlot.update({
          where: { id: slot.id },
          data: {
            reservedCount: { increment: booking.guestCount },
          },
        });

        // Enqueue asynchronous voucher issuance within the business transaction
        await this.#enqueueVoucherIssuance(tx, booking.id);

        return {
          paymentId: payment.id,
          bookingId: booking.id,
          paymentStatus: "CAPTURED",
          bookingStatus: "CONFIRMED",
        };
      }

      // Slot is SOLD OUT after hold expiry!
      // Invariant Section 9.C:
      // 1. Payment recorded as CAPTURED (already done above).
      // 2. Booking marked EXPIRED_UNFULFILLED.
      // 3. Payment marked refundStatus = PENDING.
      // 4. Enqueue RefundTask outbox row idempotently.
      // 5. Never increment or decrement reservedCount.
      // 6. Never issue a voucher.
      await tx.booking.update({
        where: { id: booking.id },
        data: {
          status: "EXPIRED_UNFULFILLED",
        },
      });

      await tx.payment.update({
        where: { id: payment.id },
        data: {
          refundStatus: "PENDING",
        },
      });

      const existingTask = await tx.refundTask.findFirst({
        where: { paymentId: payment.id },
        select: { id: true },
      });

      if (!existingTask) {
        await tx.refundTask.create({
          data: {
            paymentId: payment.id,
            amountMinorUnits: payment.amountMinorUnits,
            currency: payment.currency,
            reason: "HOLD_EXPIRED",
            status: "PENDING",
          },
        });
      }

      this.#logger.warn(
        {
          paymentId: payment.id,
          bookingId: booking.id,
          slotId: slot.id,
          availableCapacity,
          guestCount: booking.guestCount,
        },
        "late payment captured on expired hold with sold out capacity; queued for auto-refund as EXPIRED_UNFULFILLED",
      );

      return {
        paymentId: payment.id,
        bookingId: booking.id,
        paymentStatus: "CAPTURED",
        bookingStatus: "EXPIRED_UNFULFILLED",
      };
    }

    return {
      paymentId: payment.id,
      bookingId: booking.id,
      paymentStatus: payment.status,
      bookingStatus: booking.status,
    };
  }

  /**
   * Enqueues an asynchronous voucher issuance background job transactionally.
   * Passing tx enlists the job insert into the surrounding business transaction,
   * guaranteeing that a rolled-back booking leaves no job, and a committed booking
   * cannot lose its job (ADR-0001).
   */
  async #enqueueVoucherIssuance(tx: Prisma.TransactionClient, bookingId: string): Promise<void> {
    if (!this.#queue) {
      this.#logger.error(
        { bookingId },
        "cannot enqueue voucher issuance job: queue dependency is unavailable; failing transaction to prevent inconsistent booking confirmation",
      );
      throw new Error(
        `Queue dependency is unavailable for booking confirmation voucher issuance (bookingId: ${bookingId})`,
      );
    }

    try {
      const db = this.#transactionalDb ? this.#transactionalDb(tx) : fromPrisma(tx);
      await this.#queue.send(
        "voucher.issue.booking",
        { bookingId },
        {
          db,
          singletonKey: `voucher-issue-${bookingId}`,
          retryLimit: 3,
          retryDelay: 15,
          expireInSeconds: 60,
        },
      );
      this.#logger.info(
        { bookingId, jobName: "voucher.issue.booking" },
        "transactionally enqueued voucher issuance job",
      );
    } catch (err: unknown) {
      this.#logger.error(
        { bookingId, err },
        "failed to transactionally enqueue voucher issuance job",
      );
      throw err;
    }
  }

  async #recordTerminalFailure(
    eventId: string,
    fencingToken: number,
    errorMessage: string,
  ): Promise<void> {
    try {
      await this.#db.$transaction(async (tx) => {
        await this.#leaseManager.failEvent(
          tx,
          eventId,
          fencingToken,
          errorMessage.slice(0, 500),
          this.#now(),
        );
      });
    } catch (cause) {
      this.#logger.error(
        { eventId, err: cause },
        "failed to record terminal failure state in payment_events",
      );
    }
  }
}
