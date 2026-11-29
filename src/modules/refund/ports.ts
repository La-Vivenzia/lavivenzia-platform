/**
 * LA-12 Phase 2 Sprint 4: Refund Worker Ports & Domain Contracts
 *
 * Implements F-04: Razorpay Refund Idempotency, X-Refund-Idempotency Header,
 * Atomic Task Claiming with FOR UPDATE SKIP LOCKED, Exponential Backoff,
 * and 4-way State Machine Synchronization (Task, Payment, Gateway, HTTP).
 */

export interface CreateRefundInput {
  readonly paymentId: string;
  readonly gatewayPaymentId: string;
  readonly amountMinorUnits: number;
  readonly currency: string;
  readonly idempotencyKey: string;
  readonly reason: string;
  readonly notes?: Record<string, string>;
}

export interface CreateRefundResult {
  readonly refundId: string;
  readonly amountMinorUnits: number;
  readonly status: "processed" | "pending" | "failed";
  readonly rawResponse?: Record<string, unknown>;
}

export interface RefundGatewayPort {
  createRefund(input: CreateRefundInput): Promise<CreateRefundResult>;

  /**
   * Reconciles gateway state to check if a refund with the given idempotencyKey was already processed.
   * Prevents blind retries when a previous call timed out or worker crashed.
   */
  fetchRefundByPaymentAndIdempotencyKey?(
    gatewayPaymentId: string,
    idempotencyKey: string,
  ): Promise<CreateRefundResult | null>;
}

export interface RefundExecutionWorkerPort {
  /**
   * Claims and processes a batch of pending refund tasks in monotonic FIFO order.
   */
  processPendingRefundBatch(
    batchSize?: number,
    stuckThresholdSeconds?: number,
  ): Promise<{
    readonly claimed: number;
    readonly completed: number;
    readonly retried: number;
    readonly failed: number;
    readonly manualReview: number;
  }>;

  /**
   * Processes a specific refund task by ID.
   */
  processSingleRefundTask(
    taskId: string,
  ): Promise<"COMPLETED" | "RETRIED" | "FAILED" | "MANUAL_REVIEW">;

  /**
   * Reclaims and safely reconciles tasks left in PROCESSING due to worker crashes.
   * Reconciles gateway state first before retrying to prevent double-refunding.
   */
  reclaimStuckRefundTasks(stuckThresholdMs?: number): Promise<{
    readonly reclaimed: number;
    readonly completed: number;
    readonly retried: number;
    readonly manualReview: number;
  }>;
}

export class StaleWorkerFencedOutError extends Error {
  readonly isFencedOut = true;
  constructor(message: string) {
    super(message);
    this.name = "StaleWorkerFencedOutError";
  }
}

export class ReconciliationUnavailableError extends Error {
  readonly isReconciliationUnavailable = true;
  constructor(message: string) {
    super(message);
    this.name = "ReconciliationUnavailableError";
  }
}

export class IdempotencyConflictError extends Error {
  readonly isIdempotencyConflict = true;
  constructor(message: string) {
    super(message);
    this.name = "IdempotencyConflictError";
  }
}
