import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  PaymentOrderMismatchError,
  PaymentStateConflictError,
} from "@/modules/booking/webhook-errors";
import type {
  CreatePaymentEventInput,
  PaymentDomainRecord,
  PaymentEventRecord,
  WebhookPaymentRepository,
} from "@/modules/booking/webhook-ports";

type DbClient = PrismaClient | Prisma.TransactionClient;

type PaymentDbRow = {
  id: string;
  bookingId: string;
  razorpayOrderId: string | null;
  razorpayPaymentId: string | null;
  amountMinorUnits: number;
  currency: string;
  status: string;
  refundStatus: string;
  refundedAmountMinorUnits: number;
  isSimulated: boolean;
  method: string | null;
  bank: string | null;
  wallet: string | null;
  vpa: string | null;
  feeMinorUnits: number | null;
  taxMinorUnits: number | null;
  errorCode: string | null;
  errorDescription: string | null;
  capturedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type PaymentEventDbRow = {
  id: string;
  eventId: string;
  eventType: string;
  orderId: string | null;
  paymentId: string | null;
  payload: unknown;
  status: string;
  errorMessage: string | null;
  processedAt: Date | null;
  createdAt: Date;
};

function toPaymentDomainRecord(row: PaymentDbRow): PaymentDomainRecord {
  return {
    id: row.id,
    bookingId: row.bookingId,
    razorpayOrderId: row.razorpayOrderId,
    razorpayPaymentId: row.razorpayPaymentId,
    amountMinorUnits: row.amountMinorUnits,
    currency: row.currency,
    status: row.status,
    refundStatus: row.refundStatus,
    refundedAmountMinorUnits: row.refundedAmountMinorUnits,
    isSimulated: row.isSimulated,
    method: row.method,
    bank: row.bank,
    wallet: row.wallet,
    vpa: row.vpa,
    feeMinorUnits: row.feeMinorUnits,
    taxMinorUnits: row.taxMinorUnits,
    errorCode: row.errorCode,
    errorDescription: row.errorDescription,
    capturedAt: row.capturedAt ? new Date(row.capturedAt) : null,
    createdAt: new Date(row.createdAt),
    updatedAt: new Date(row.updatedAt),
  };
}

function toPaymentEventRecord(row: PaymentEventDbRow): PaymentEventRecord {
  return {
    id: row.id,
    eventId: row.eventId,
    eventType: row.eventType,
    orderId: row.orderId,
    paymentId: row.paymentId,
    payload: row.payload,
    status: row.status as PaymentEventRecord["status"],
    errorMessage: row.errorMessage,
    processedAt: row.processedAt ? new Date(row.processedAt) : null,
    createdAt: new Date(row.createdAt),
  };
}

/**
 * Prisma persistence adapter for WebhookPaymentRepository (LA-12 Phase 2 Sprint 4 Stage 2).
 *
 * Implements row-level locking (`SELECT ... FOR UPDATE`), transaction runner,
 * safe idempotency duplicate handling, and immutable gateway identity preservation.
 */
export class PrismaWebhookPaymentRepository implements WebhookPaymentRepository {
  readonly #db: DbClient;

  constructor(db: DbClient) {
    this.#db = db;
  }

  async findPaymentById(id: string): Promise<PaymentDomainRecord | null> {
    const payment = await this.#db.payment.findUnique({
      where: { id },
    });
    return payment ? toPaymentDomainRecord(payment as unknown as PaymentDbRow) : null;
  }

  async findPaymentByGatewayOrderId(orderId: string): Promise<PaymentDomainRecord | null> {
    const payment = await this.#db.payment.findUnique({
      where: { razorpayOrderId: orderId },
    });
    return payment ? toPaymentDomainRecord(payment as unknown as PaymentDbRow) : null;
  }

  async findPaymentByGatewayPaymentId(paymentId: string): Promise<PaymentDomainRecord | null> {
    const payment = await this.#db.payment.findUnique({
      where: { razorpayPaymentId: paymentId },
    });
    return payment ? toPaymentDomainRecord(payment as unknown as PaymentDbRow) : null;
  }

  /**
   * Acquires a pessimistic row-level lock on `payments` (`SELECT ... FOR UPDATE`).
   */
  async findAndLockPayment(paymentId: string): Promise<PaymentDomainRecord | null> {
    const rows = await this.#db.$queryRaw<PaymentDbRow[]>`
      SELECT
        id,
        booking_id AS "bookingId",
        razorpay_order_id AS "razorpayOrderId",
        razorpay_payment_id AS "razorpayPaymentId",
        amount_minor_units AS "amountMinorUnits",
        currency,
        status::text AS status,
        refund_status::text AS "refundStatus",
        refunded_amount_minor_units AS "refundedAmountMinorUnits",
        is_simulated AS "isSimulated",
        method,
        bank,
        wallet,
        vpa,
        fee_minor_units AS "feeMinorUnits",
        tax_minor_units AS "taxMinorUnits",
        error_code AS "errorCode",
        error_description AS "errorDescription",
        captured_at AS "capturedAt",
        created_at AS "createdAt",
        updated_at AS "updatedAt"
      FROM payments
      WHERE id = ${paymentId}::uuid
      FOR UPDATE
    `;

    if (!rows || rows.length === 0 || !rows[0]) {
      return null;
    }

    return toPaymentDomainRecord(rows[0]);
  }

  /**
   * Performs an atomic conditional state transition on a payment row.
   * Returns the count of affected rows (1 if matched currentStatus, 0 if already transitioned).
   */
  async updatePaymentStatus(
    paymentId: string,
    currentStatus: string,
    newStatus: string,
    metadata?: {
      readonly razorpayPaymentId?: string;
      readonly capturedAt?: Date;
      readonly errorCode?: string;
      readonly errorDescription?: string;
      readonly feeMinorUnits?: number;
      readonly taxMinorUnits?: number;
      readonly method?: string;
      readonly bank?: string;
      readonly wallet?: string;
      readonly vpa?: string;
    },
  ): Promise<number> {
    const data: Prisma.PaymentUpdateManyMutationInput = {
      status: newStatus as unknown as Prisma.PaymentUpdateInput["status"],
    };

    if (metadata?.razorpayPaymentId !== undefined) {
      data.razorpayPaymentId = metadata.razorpayPaymentId;
    }
    if (metadata?.capturedAt !== undefined) {
      data.capturedAt = metadata.capturedAt;
    }
    if (metadata?.errorCode !== undefined) {
      data.errorCode = metadata.errorCode;
    }
    if (metadata?.errorDescription !== undefined) {
      data.errorDescription = metadata.errorDescription;
    }
    if (metadata?.feeMinorUnits !== undefined) {
      data.feeMinorUnits = metadata.feeMinorUnits;
    }
    if (metadata?.taxMinorUnits !== undefined) {
      data.taxMinorUnits = metadata.taxMinorUnits;
    }
    if (metadata?.method !== undefined) {
      data.method = metadata.method;
    }
    if (metadata?.bank !== undefined) {
      data.bank = metadata.bank;
    }
    if (metadata?.wallet !== undefined) {
      data.wallet = metadata.wallet;
    }
    if (metadata?.vpa !== undefined) {
      data.vpa = metadata.vpa;
    }

    const result = await this.#db.payment.updateMany({
      where: {
        id: paymentId,
        status: currentStatus as unknown as Prisma.EnumPaymentStatusFilter,
      },
      data,
    });

    return result.count;
  }

  /**
   * Correlates an internal Payment with a gateway order ID.
   * Guarded against cross-order re-association.
   */
  async correlatePaymentOrderId(paymentId: string, orderId: string): Promise<void> {
    const existing = await this.#db.payment.findUnique({
      where: { id: paymentId },
      select: { razorpayOrderId: true },
    });

    if (existing?.razorpayOrderId && existing.razorpayOrderId !== orderId) {
      throw new PaymentOrderMismatchError(
        `Payment ${paymentId} is already associated with order ${existing.razorpayOrderId}`,
        { paymentId, existingOrderId: existing.razorpayOrderId, newOrderId: orderId },
      );
    }

    await this.#db.payment.update({
      where: { id: paymentId },
      data: { razorpayOrderId: orderId },
    });
  }

  async findPaymentEvent(eventId: string): Promise<PaymentEventRecord | null> {
    const event = await this.#db.paymentEvent.findUnique({
      where: { eventId },
    });
    return event ? toPaymentEventRecord(event as unknown as PaymentEventDbRow) : null;
  }

  /**
   * Acquires a pessimistic row-level lock on `payment_events` (`SELECT ... FOR UPDATE`).
   */
  async findAndLockPaymentEvent(eventId: string): Promise<PaymentEventRecord | null> {
    const rows = await this.#db.$queryRaw<PaymentEventDbRow[]>`
      SELECT
        id,
        event_id AS "eventId",
        event_type AS "eventType",
        order_id AS "orderId",
        payment_id AS "paymentId",
        payload,
        status::text AS status,
        error_message AS "errorMessage",
        processed_at AS "processedAt",
        created_at AS "createdAt"
      FROM payment_events
      WHERE event_id = ${eventId}
      FOR UPDATE
    `;

    if (!rows || rows.length === 0 || !rows[0]) {
      return null;
    }

    return toPaymentEventRecord(rows[0]);
  }

  /**
   * Creates a new PaymentEvent row.
   * On duplicate key error (P2002), throws PaymentStateConflictError with duplicate context.
   */
  async createPaymentEvent(input: CreatePaymentEventInput): Promise<PaymentEventRecord> {
    try {
      const created = await this.#db.paymentEvent.create({
        data: {
          id: input.id,
          eventId: input.eventId,
          eventType: input.eventType,
          orderId: input.orderId ?? null,
          paymentId: input.paymentId ?? null,
          payload: input.payload as Prisma.InputJsonValue,
          status: (input.status ??
            "RECEIVED") as unknown as Prisma.PaymentEventCreateInput["status"],
          errorMessage: input.errorMessage ?? null,
        },
      });

      return toPaymentEventRecord(created as unknown as PaymentEventDbRow);
    } catch (caught: unknown) {
      const prismaError = caught as { code?: string };
      if (prismaError?.code === "P2002") {
        throw new PaymentStateConflictError(
          `PaymentEvent with eventId '${input.eventId}' already exists`,
          { eventId: input.eventId, isDuplicate: true },
        );
      }
      throw caught;
    }
  }

  /**
   * Records an unhandled generic event in an idempotent manner.
   */
  async recordGenericEvent(eventId: string, eventType: string, payload: unknown): Promise<void> {
    await this.#db.$executeRaw`
      INSERT INTO payment_events (
        id, event_id, event_type, payload, status, created_at
      ) VALUES (
        gen_random_uuid(), ${eventId}, ${eventType},
        ${JSON.stringify(payload ?? {})}::jsonb,
        'PROCESSED'::payment_event_status,
        clock_timestamp()
      )
      ON CONFLICT (event_id) DO NOTHING
    `;
  }

  /**
   * Executes a callback within a database transaction.
   */
  async runInTransaction<T>(
    fn: (txRepo: WebhookPaymentRepository) => Promise<T>,
    options?: { readonly timeout?: number },
  ): Promise<T> {
    if (
      "$transaction" in this.#db &&
      typeof (this.#db as PrismaClient).$transaction === "function"
    ) {
      return await (this.#db as PrismaClient).$transaction(
        async (tx) => {
          const txRepo = new PrismaWebhookPaymentRepository(tx);
          return await fn(txRepo);
        },
        { timeout: options?.timeout ?? 10000 },
      );
    }

    return await fn(this);
  }
}
