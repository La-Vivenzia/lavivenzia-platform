import type {
  ProviderOrderDetails,
  ProviderPaymentDetails,
  VerifiedWebhookEvent,
} from "@/ports/payments";

/**
 * Hexagonal architecture ports, domain models, and normalization types
 * for the Razorpay Webhook Ingestion & Idempotency Pipeline (LA-12 Phase 2 Sprint 4).
 */

/** Canonical reasons allowed for automated customer refunds. */
export type AllowedRefundReason =
  | "HOLD_EXPIRED"
  | "CAPACITY_EXCEEDED"
  | "BOOKING_CANCELLED"
  | "BOOKING_INELIGIBLE"
  | "UNFULFILLED_RECONCILIATION_FALLBACK";

export const ALLOWED_REFUND_REASONS = new Set<AllowedRefundReason>([
  "HOLD_EXPIRED",
  "CAPACITY_EXCEEDED",
  "BOOKING_CANCELLED",
  "BOOKING_INELIGIBLE",
  "UNFULFILLED_RECONCILIATION_FALLBACK",
]);

/**
 * Normalized gateway payment representation used across all webhook and
 * reconciliation paths.
 */
export interface NormalizedGatewayPayment {
  readonly paymentId: string;
  readonly orderId: string;
  readonly amountMinorUnits: number;
  readonly currency: string;
  readonly status: string;
  readonly method?: string | null;
  readonly bank?: string | null;
  readonly wallet?: string | null;
  readonly vpa?: string | null;
  readonly feeMinorUnits?: number | null;
  readonly taxMinorUnits?: number | null;
  readonly errorCode?: string | null;
  readonly errorDescription?: string | null;
  readonly capturedAt?: Date | null;
}

/**
 * Canonical 36-character hexadecimal hyphenated UUID textual format (8-4-4-4-12 layout).
 * Validates canonical hexadecimal layout for database UUID storage without restricting
 * specific RFC 4122 version or variant bits.
 */
export const CANONICAL_UUID_FORMAT_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Backwards-compatible alias for canonical UUID textual-format regex.
 */
export const CANONICAL_UUID_REGEX = CANONICAL_UUID_FORMAT_REGEX;

/**
 * Attempt-level receipt format: 'p_' followed by canonical UUID textual format.
 */
export const RECEIPT_UUID_REGEX =
  /^p_([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$/;

export interface GatewayCorrelationResult {
  readonly candidatePaymentId: string | null;
  readonly isDiscordant: boolean;
  readonly receiptPaymentId: string | null;
  readonly notesPaymentId: string | null;
}

/**
 * Validates and extracts canonical internal Payment IDs from gateway order metadata.
 *
 * Requirements:
 * 1. Canonical UUID textual-format validation on both receipt (`p_<uuid>`) and notes.paymentId.
 * 2. Case-insensitivity: normalizes extracted UUIDs to lower-case.
 * 3. Discordance detection: flags `isDiscordant = true` when receipt and notes point to different UUIDs.
 * 4. Safe failure: returns candidatePaymentId = null for missing or malformed inputs without throwing.
 */
export function extractGatewayCandidatePaymentId(gatewayOrder: {
  readonly receipt?: string | null | undefined;
  readonly notes?: Readonly<Record<string, unknown>> | null | undefined;
}): GatewayCorrelationResult {
  let receiptPaymentId: string | null = null;
  if (typeof gatewayOrder.receipt === "string") {
    const match = gatewayOrder.receipt.trim().match(RECEIPT_UUID_REGEX);
    const captured = match?.[1];
    if (captured) {
      receiptPaymentId = captured.toLowerCase();
    }
  }

  let notesPaymentId: string | null = null;
  const rawNotesId = gatewayOrder.notes?.paymentId;
  if (typeof rawNotesId === "string") {
    const trimmed = rawNotesId.trim();
    if (CANONICAL_UUID_REGEX.test(trimmed)) {
      notesPaymentId = trimmed.toLowerCase();
    }
  }

  // Disagreement Check: detect discordant internal correlation
  if (receiptPaymentId && notesPaymentId && receiptPaymentId !== notesPaymentId) {
    return {
      candidatePaymentId: null,
      isDiscordant: true,
      receiptPaymentId,
      notesPaymentId,
    };
  }

  return {
    candidatePaymentId: receiptPaymentId ?? notesPaymentId ?? null,
    isDiscordant: false,
    receiptPaymentId,
    notesPaymentId,
  };
}

/**
 * Normalizes payment evidence from a raw webhook event payload.
 */
export function normalizeWebhookPaymentEntity(payload: unknown): NormalizedGatewayPayment | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const payloadObj = p.payload as Record<string, unknown> | undefined;
  const paymentObj = p.payment as Record<string, unknown> | undefined;
  const paymentEntity =
    (payloadObj?.payment as Record<string, unknown> | undefined)?.entity ??
    paymentObj?.entity ??
    p.entity;
  if (!paymentEntity || typeof paymentEntity !== "object") return null;

  const entity = paymentEntity as Record<string, unknown>;
  const paymentId = typeof entity.id === "string" ? entity.id.trim() : null;
  const orderId = typeof entity.order_id === "string" ? entity.order_id.trim() : null;
  const amountMinor =
    typeof entity.amount === "number" && Number.isSafeInteger(entity.amount) ? entity.amount : null;
  const currency =
    typeof entity.currency === "string" ? entity.currency.trim().toUpperCase() : "INR";
  const status = typeof entity.status === "string" ? entity.status.trim() : "unknown";

  if (!paymentId || !orderId || amountMinor === null) return null;

  return {
    paymentId,
    orderId,
    amountMinorUnits: amountMinor,
    currency,
    status,
    method: typeof entity.method === "string" ? entity.method : null,
    bank: typeof entity.bank === "string" ? entity.bank : null,
    wallet: typeof entity.wallet === "string" ? entity.wallet : null,
    vpa: typeof entity.vpa === "string" ? entity.vpa : null,
    feeMinorUnits: typeof entity.fee === "number" ? entity.fee : null,
    taxMinorUnits: typeof entity.tax === "number" ? entity.tax : null,
    errorCode: typeof entity.error_code === "string" ? entity.error_code : null,
    errorDescription:
      typeof entity.error_description === "string" ? entity.error_description : null,
    capturedAt: typeof entity.captured_at === "number" ? new Date(entity.captured_at * 1000) : null,
  };
}

/**
 * Normalizes payment evidence from a provider payment record fetched via API.
 */
export function normalizeProviderPayment(
  payment: ProviderPaymentDetails,
): NormalizedGatewayPayment {
  return {
    paymentId: payment.id,
    orderId: payment.orderId ?? "",
    amountMinorUnits: payment.amount.amountMinor,
    currency: payment.amount.currency,
    status: payment.status,
    method: payment.method ?? null,
    bank: payment.bank ?? null,
    wallet: payment.wallet ?? null,
    vpa: payment.vpa ?? null,
    feeMinorUnits: payment.feeMinorUnits ?? null,
    taxMinorUnits: payment.taxMinorUnits ?? null,
    errorCode: payment.errorCode ?? null,
    errorDescription: payment.errorDescription ?? null,
    capturedAt: payment.capturedAt ?? null,
  };
}

/**
 * Gateway port requirements for the webhook and reconciliation pipeline.
 */
export interface WebhookPaymentGatewayPort {
  verifyWebhook(rawBody: string | Buffer, signature: string): Promise<VerifiedWebhookEvent>;
  fetchOrder(orderId: string): Promise<ProviderOrderDetails>;
  fetchPayment(paymentId: string): Promise<ProviderPaymentDetails>;
  fetchPaymentsForOrder(orderId: string): Promise<ReadonlyArray<ProviderPaymentDetails>>;
}

/**
 * Result of a lease acquisition or renewal attempt.
 */
export interface LeaseAcquisitionResult {
  readonly acquired: boolean;
  readonly fencingToken?: number;
  readonly leasedUntilEpochMs?: number;
  readonly reason:
    | "ACQUIRED"
    | "RENEWED"
    | "RECLAIMED_EXPIRED"
    | "ALREADY_PROCESSED"
    | "ALREADY_FAILED"
    | "LEASE_ACTIVE_ANOTHER_WORKER";
}

/**
 * Representation of a PaymentEvent entity from the ingress ledger.
 */
export interface PaymentEventRecord {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly orderId: string | null;
  readonly paymentId: string | null;
  readonly payload: unknown;
  readonly status: "RECEIVED" | "PROCESSED" | "DUPLICATE_IGNORED" | "FAILED";
  readonly errorMessage: string | null;
  readonly processedAt: Date | null;
  readonly createdAt: Date;
}

export interface CreatePaymentEventInput {
  readonly id?: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly orderId?: string | null;
  readonly paymentId?: string | null;
  readonly payload: unknown;
  readonly status?: "RECEIVED" | "PROCESSED" | "DUPLICATE_IGNORED" | "FAILED";
  readonly errorMessage?: string | null;
}

export interface PaymentDomainRecord {
  readonly id: string;
  readonly bookingId: string;
  readonly razorpayOrderId: string | null;
  readonly razorpayPaymentId: string | null;
  readonly amountMinorUnits: number;
  readonly currency: string;
  readonly status: string;
  readonly refundStatus: string;
  readonly refundedAmountMinorUnits: number;
  readonly isSimulated: boolean;
  readonly method: string | null;
  readonly bank: string | null;
  readonly wallet: string | null;
  readonly vpa: string | null;
  readonly feeMinorUnits: number | null;
  readonly taxMinorUnits: number | null;
  readonly errorCode: string | null;
  readonly errorDescription: string | null;
  readonly capturedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface WebhookLeaseManagerPort {
  acquireOrReclaimLease(
    eventId: string,
    workerId: string,
    options?: {
      readonly leaseDurationMs?: number;
      readonly orderId?: string | null;
      readonly paymentId?: string | null;
      readonly payload?: unknown;
      readonly eventType?: string;
    },
  ): Promise<LeaseAcquisitionResult>;

  verifyAndElevateFencingToken(
    tx: unknown,
    eventId: string,
    workerId: string,
    fencingToken: number,
  ): Promise<void>;

  finalizeEvent(
    tx: unknown,
    eventId: string,
    fencingToken: number,
    processedAt?: Date,
  ): Promise<void>;

  failEvent(
    tx: unknown,
    eventId: string,
    fencingToken: number,
    errorMessage: string,
    processedAt?: Date,
  ): Promise<void>;
}

export interface WebhookPaymentRepository {
  findPaymentById(id: string): Promise<PaymentDomainRecord | null>;
  findPaymentByGatewayOrderId(orderId: string): Promise<PaymentDomainRecord | null>;
  findPaymentByGatewayPaymentId(paymentId: string): Promise<PaymentDomainRecord | null>;
  findAndLockPayment(paymentId: string): Promise<PaymentDomainRecord | null>;
  updatePaymentStatus(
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
  ): Promise<number>;
  correlatePaymentOrderId(paymentId: string, orderId: string): Promise<void>;
  findPaymentEvent(eventId: string): Promise<PaymentEventRecord | null>;
  findAndLockPaymentEvent(eventId: string): Promise<PaymentEventRecord | null>;
  createPaymentEvent(input: CreatePaymentEventInput): Promise<PaymentEventRecord>;
  recordGenericEvent(eventId: string, eventType: string, payload: unknown): Promise<void>;
  runInTransaction<T>(
    fn: (txRepo: WebhookPaymentRepository) => Promise<T>,
    options?: { readonly timeout?: number },
  ): Promise<T>;
}

/**
 * Job queue interface for transactional background dispatch (e.g. pg-boss).
 */
export interface WebhookJobQueuePort {
  send(
    name: string,
    data: object,
    options?: {
      db?: unknown;
      singletonKey?: string;
      retryLimit?: number;
      retryDelay?: number;
      expireInSeconds?: number;
    },
  ): Promise<string | null>;
}
