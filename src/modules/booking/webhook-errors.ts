import { ConflictError, ValidationError } from "@/lib/errors";

/**
 * Domain errors specific to webhook processing, idempotency leasing,
 * and payment state machine transitions (LA-12 Phase 2 Sprint 4).
 */

export class PaymentStateConflictError extends ConflictError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context);
  }
}

export class PaymentOrderMismatchError extends ConflictError {
  constructor(
    message = "Payment is already associated with a different gateway order",
    context?: Record<string, unknown>,
  ) {
    super(message, context);
  }
}

export class FinancialMismatchError extends ValidationError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context);
  }
}

export class GatewayOrderMismatchError extends ValidationError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context);
  }
}

export class DiscordantGatewayMetadataError extends ValidationError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context);
  }
}

export class InvalidRefundReasonError extends ValidationError {
  constructor(message: string, context?: Record<string, unknown>) {
    super(message, context);
  }
}

export class LeaseLostError extends ConflictError {
  constructor(
    message = "Lease ownership lost to concurrent worker",
    context?: Record<string, unknown>,
  ) {
    super(message, context);
  }
}

export class FencingTokenExpiredError extends ConflictError {
  constructor(
    message = "Fencing token expired before business transaction execution",
    context?: Record<string, unknown>,
  ) {
    super(message, context);
  }
}

export class FencingTokenCompromisedError extends ConflictError {
  constructor(
    message = "Event state altered during transaction execution",
    context?: Record<string, unknown>,
  ) {
    super(message, context);
  }
}
