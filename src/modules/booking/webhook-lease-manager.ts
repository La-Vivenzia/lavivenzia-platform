import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { ValidationError } from "@/lib/errors";
import { FencingTokenCompromisedError, FencingTokenExpiredError } from "./webhook-errors";
import type { LeaseAcquisitionResult, WebhookLeaseManagerPort } from "./webhook-ports";

type DbClient = PrismaClient | Prisma.TransactionClient;

/**
 * Strict worker ID format: ASCII alphanumeric and hyphens only (1-128 chars).
 * Explicitly rejects '%', '_', ':', whitespace, line terminators, empty strings,
 * and malformed types to prevent SQL LIKE wildcard injection or protocol delimiter corruption.
 */
export const VALID_WORKER_ID_REGEX = /^[a-zA-Z0-9-]{1,128}$/;
export const LINE_TERMINATOR_OR_WHITESPACE_REGEX = /[\s\r\n\u2028\u2029]/;

export function assertValidWorkerId(workerId: unknown): asserts workerId is string {
  if (
    typeof workerId !== "string" ||
    workerId.length === 0 ||
    workerId.length > 128 ||
    LINE_TERMINATOR_OR_WHITESPACE_REGEX.test(workerId) ||
    !VALID_WORKER_ID_REGEX.test(workerId)
  ) {
    throw new ValidationError(
      `Invalid worker ID '${String(workerId)}'. Worker ID must be 1-128 alphanumeric characters or hyphens, and cannot contain '%', '_', ':', whitespace, or line terminators.`,
      { workerId },
    );
  }
}

interface EventLeaseRow {
  readonly id: string;
  readonly status: string;
  readonly error_message: string | null;
  readonly db_now_ms: bigint;
}

/**
 * Manages distributed webhook processing leases and server-fenced idempotency
 * using PostgreSQL transaction-scoped advisory locks (`pg_advisory_xact_lock`)
 * and monotonically increasing fencing tokens (LA-12 Phase 2 Sprint 4 Stage 2).
 */
export class WebhookLeaseManager implements WebhookLeaseManagerPort {
  readonly #db: DbClient;
  readonly #defaultLeaseDurationMs: number;

  constructor(db: DbClient, defaultLeaseDurationMs = 15000) {
    this.#db = db;
    this.#defaultLeaseDurationMs = defaultLeaseDurationMs;
  }

  /**
   * Acquires or reclaims an idempotency lease on a payment event using PostgreSQL
   * server-evaluated time and transaction-scoped advisory locking.
   */
  async acquireOrReclaimLease(
    eventId: string,
    workerId: string,
    options?: {
      readonly leaseDurationMs?: number;
      readonly orderId?: string | null;
      readonly paymentId?: string | null;
      readonly payload?: unknown;
      readonly eventType?: string;
    },
  ): Promise<LeaseAcquisitionResult> {
    assertValidWorkerId(workerId);
    const durationMs = options?.leaseDurationMs ?? this.#defaultLeaseDurationMs;

    return await this.#runInTransaction(async (tx) => {
      // 1. Transaction-scoped advisory lock: serializes concurrent workers for this eventId
      await tx.$executeRaw`
        SELECT pg_advisory_xact_lock(('x' || substr(md5('webhook_lease:' || ${eventId}), 1, 16))::bit(64)::bigint)
      `;

      // 2. Query event state and authoritative database clock
      const rows = await tx.$queryRaw<EventLeaseRow[]>`
        SELECT
          id,
          status,
          error_message,
          (extract(epoch from clock_timestamp()) * 1000)::bigint AS db_now_ms
        FROM payment_events
        WHERE event_id = ${eventId}
        LIMIT 1
      `;

      const existing = rows[0];

      // CASE 1: Event does not exist -> Initial delivery!
      if (!existing) {
        const [{ initialNowMs }] = await tx.$queryRaw<[{ initialNowMs: bigint }]>`
          SELECT (extract(epoch from clock_timestamp()) * 1000)::bigint AS "initialNowMs"
        `;
        const leasedUntil = initialNowMs + BigInt(durationMs);
        const fencingToken = 1;
        const initialLeaseMessage = `CLAIMED:${workerId}:token=${fencingToken}:expires=${leasedUntil}`;

        await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO payment_events (
            id,
            event_id,
            event_type,
            order_id,
            payment_id,
            payload,
            status,
            error_message,
            created_at
          ) VALUES (
            gen_random_uuid(),
            ${eventId},
            ${options?.eventType ?? "unknown"},
            ${options?.orderId ?? null},
            ${options?.paymentId ?? null},
            ${JSON.stringify(options?.payload ?? {})}::jsonb,
            'RECEIVED'::payment_event_status,
            ${initialLeaseMessage},
            clock_timestamp()
          )
          RETURNING id
        `;

        return {
          acquired: true,
          fencingToken,
          leasedUntilEpochMs: Number(leasedUntil),
          reason: "ACQUIRED",
        };
      }

      // CASE 2: Event is already in a terminal state
      if (existing.status === "PROCESSED") {
        return { acquired: false, reason: "ALREADY_PROCESSED" };
      }
      if (existing.status === "FAILED") {
        return { acquired: false, reason: "ALREADY_FAILED" };
      }

      // CASE 3: Event is in RECEIVED status
      const currentError = existing.error_message ?? "";
      const dbNowMs = existing.db_now_ms;

      // Parse existing token and expiration
      const tokenMatch = currentError.match(/token=(\d+)/);
      const prevToken = tokenMatch?.[1] ? parseInt(tokenMatch[1], 10) : 0;
      const nextToken = prevToken + 1;

      const expiresMatch = currentError.match(/expires=(\d+)/);
      const existingExpiresMs = expiresMatch?.[1] ? BigInt(expiresMatch[1]) : 0n;

      const isOrphanPending = currentError.startsWith("ORPHAN_PENDING");
      const isExpired = existingExpiresMs > 0n && dbNowMs > existingExpiresMs;
      const isOwnedByMe = currentError.startsWith(`CLAIMED:${workerId}:`);

      if (isOrphanPending || isExpired || isOwnedByMe) {
        // Safe to claim, renew, or reclaim
        const newLeasedUntil = dbNowMs + BigInt(durationMs);
        const newLeaseMessage = `CLAIMED:${workerId}:token=${nextToken}:expires=${newLeasedUntil}`;

        const updateRows = await tx.$queryRaw<{ id: string }[]>`
          UPDATE payment_events
          SET
            error_message = ${newLeaseMessage},
            order_id = COALESCE(payment_events.order_id, ${options?.orderId ?? null}),
            payment_id = COALESCE(payment_events.payment_id, ${options?.paymentId ?? null})
          WHERE event_id = ${eventId}
            AND status = 'RECEIVED'
          RETURNING id
        `;

        if (updateRows.length === 1) {
          return {
            acquired: true,
            fencingToken: nextToken,
            leasedUntilEpochMs: Number(newLeasedUntil),
            reason: isOwnedByMe ? "RENEWED" : isExpired ? "RECLAIMED_EXPIRED" : "ACQUIRED",
          };
        }
      }

      // Lease is actively owned by another concurrent worker
      return {
        acquired: false,
        reason: "LEASE_ACTIVE_ANOTHER_WORKER",
      };
    });
  }

  /**
   * Validates that the worker still holds ownership of the event and elevates
   * the lease status to LOCKED_IN_TX inside the business transaction.
   *
   * Must be the FIRST mutation in the business transaction.
   */
  async verifyAndElevateFencingToken(
    tx: unknown,
    eventId: string,
    workerId: string,
    fencingToken: number,
  ): Promise<void> {
    assertValidWorkerId(workerId);
    const transaction = tx as Prisma.TransactionClient;

    // Acquire transaction advisory lock within the business transaction
    await transaction.$executeRaw`
      SELECT pg_advisory_xact_lock(('x' || substr(md5('webhook_lease:' || ${eventId}), 1, 16))::bit(64)::bigint)
    `;

    const expectedPrefix = `CLAIMED:${workerId}:token=${fencingToken}:%`;
    const elevatedMessage = `LOCKED_IN_TX:token=${fencingToken}`;

    const rows = await transaction.$queryRaw<{ id: string }[]>`
      UPDATE payment_events
      SET
        error_message = ${elevatedMessage}
      WHERE event_id = ${eventId}
        AND status = 'RECEIVED'
        AND error_message LIKE ${expectedPrefix}
      RETURNING id
    `;

    if (rows.length !== 1) {
      throw new FencingTokenExpiredError(
        `Fencing token check failed for event ${eventId}: lease lost or superseded`,
        { eventId, workerId, fencingToken },
      );
    }
  }

  /**
   * Conditionally finalizes an event to PROCESSED status inside the business transaction.
   * Rejects if the fencing token does not match the elevated transaction lock.
   */
  async finalizeEvent(
    tx: unknown,
    eventId: string,
    fencingToken: number,
    processedAt?: Date,
  ): Promise<void> {
    const transaction = tx as Prisma.TransactionClient;
    const expectedElevated = `LOCKED_IN_TX:token=${fencingToken}`;

    const rows = await transaction.$queryRaw<{ id: string }[]>`
      UPDATE payment_events
      SET
        status = 'PROCESSED'::payment_event_status,
        error_message = null,
        processed_at = COALESCE(${processedAt ?? null}, clock_timestamp())
      WHERE event_id = ${eventId}
        AND status = 'RECEIVED'
        AND error_message = ${expectedElevated}
      RETURNING id
    `;

    if (rows.length !== 1) {
      throw new FencingTokenCompromisedError(
        `Finalization condition failed for event ${eventId}: lease was lost before commit`,
        { eventId, fencingToken },
      );
    }
  }

  /**
   * Records a terminal failure transition on an event guarded by its fencing token.
   */
  async failEvent(
    tx: unknown,
    eventId: string,
    fencingToken: number,
    errorMessage: string,
    processedAt?: Date,
  ): Promise<void> {
    const transaction = tx as Prisma.TransactionClient;
    const elevatedLock = `LOCKED_IN_TX:token=${fencingToken}`;
    const tokenPattern = `%token=${fencingToken}:%`;

    const rows = await transaction.$queryRaw<{ id: string }[]>`
      UPDATE payment_events
      SET
        status = 'FAILED'::payment_event_status,
        error_message = ${errorMessage},
        processed_at = COALESCE(${processedAt ?? null}, clock_timestamp())
      WHERE event_id = ${eventId}
        AND status = 'RECEIVED'
        AND (
          error_message = ${elevatedLock}
          OR error_message LIKE ${tokenPattern}
        )
      RETURNING id
    `;

    if (rows.length !== 1) {
      throw new FencingTokenCompromisedError(
        `Terminal failure transition failed for event ${eventId}: lease was lost or already finalized`,
        { eventId, fencingToken },
      );
    }
  }

  async #runInTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    if (
      "$transaction" in this.#db &&
      typeof (this.#db as PrismaClient).$transaction === "function"
    ) {
      return await (this.#db as PrismaClient).$transaction(async (tx) => {
        return await fn(tx);
      });
    }

    return await fn(this.#db as Prisma.TransactionClient);
  }
}
