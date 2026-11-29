import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import type { Logger } from "pino";
import type {
  FailActiveReservationInput,
  FailActiveReservationResult,
  HostVrlPort,
  PublishSnapshotInput,
  TakeoverReservationInput,
  VrlClaimsPayload,
  VrlRevokedVoucherClaim,
} from "./ports";
import { VRL_PERMANENT_QUARANTINE_DATE } from "./ports";
import { computeVrlCanonicalPayloadAndDigest } from "./serializer";

export interface HostVrlManagerDependencies {
  readonly db: PrismaClient;
  readonly now?: () => Date;
  readonly logger?: Logger;
}

export class HostVrlManager implements HostVrlPort {
  readonly #db: PrismaClient;
  readonly #now: () => Date;
  readonly #logger?: Logger;

  constructor(deps: HostVrlManagerDependencies) {
    this.#db = deps.db;
    this.#now = deps.now ?? (() => new Date());
    this.#logger = deps.logger;
  }

  /**
   * Enqueues a voucher revocation item in the host's outbox.
   * Ensures the host's VRL state gate row exists.
   * Concurrency-safe, lifecycle-wide idempotency and independent tenant validation (C13-A & C13-B).
   */
  async enqueueRevocation(
    hostId: string,
    voucherId: string,
    reason: string,
    tx?: Prisma.TransactionClient,
  ): Promise<string> {
    // Step 0: Input Validation Circuit Breaker (Zero database operations dispatched)
    // Runtime-safe validation prevents native TypeError on null, undefined, or non-string inputs (C13-B-06).
    // Because this method is declared async, throwing ValidationError immediately rejects the returned Promise
    // prior to any microtask execution, transaction creation, or database client query dispatch.
    // Platform behavior: error.code === "VALIDATION_FAILED", httpStatus === 400
    if (
      typeof hostId !== "string" ||
      !hostId.trim() ||
      typeof voucherId !== "string" ||
      !voucherId.trim() ||
      typeof reason !== "string" ||
      !reason.trim()
    ) {
      throw new ValidationError("hostId, voucherId, and reason are required");
    }

    const now = this.#now();

    const execute = async (client: Prisma.TransactionClient): Promise<string> => {
      // Step 1: Validate Authentic Tenant Ownership (Voucher -> Booking -> Experience -> Host)
      const ownership = await client.$queryRaw<{ host_id: string }[]>`
        SELECT h.id AS host_id
        FROM public.vouchers v
        JOIN public.bookings b ON b.id = v.booking_id
        JOIN public.experiences e ON e.id = b.experience_id
        JOIN public.hosts h ON h.id = e.host_id
        WHERE v.id = ${voucherId}::uuid
      `;

      if (ownership.length === 0 || !ownership[0]) {
        if (this.#logger) {
          try {
            this.#logger.warn(
              {
                event: "VRL_VOUCHER_LOOKUP_NOT_FOUND",
                voucherId,
                requestedHostId: hostId,
              },
              "VRL revocation rejected: voucher not found",
            );
          } catch (logErr) {
            console.error("FATAL: Failed to emit internal log for missing voucher:", logErr);
          }
        }

        // Public error: Opaque, zero UUIDs, HTTP 404
        // Verified platform serialization: error.code === "NOT_FOUND", context.code === "VRL_VOUCHER_NOT_FOUND"
        throw new NotFoundError("Voucher not found", { code: "VRL_VOUCHER_NOT_FOUND" });
      }

      const trueHostId = ownership[0].host_id;
      if (trueHostId !== hostId) {
        if (this.#logger) {
          try {
            this.#logger.warn(
              {
                event: "VRL_INITIAL_TENANT_OWNERSHIP_MISMATCH",
                severity: "HIGH",
                voucherId,
                trueHostId,
                requestedHostId: hostId,
              },
              "VRL cross-tenant revocation attempt rejected",
            );
          } catch (logErr) {
            console.error(
              "FATAL: Failed to emit internal security log for initial tenant mismatch:",
              logErr,
            );
          }
        }

        // Public error: Opaque, zero UUIDs, HTTP 409
        // Verified platform serialization: error.code === "CONFLICT", context.code === "VRL_TENANT_OWNERSHIP_MISMATCH"
        throw new ConflictError("Cross-tenant voucher revocation rejected", {
          code: "VRL_TENANT_OWNERSHIP_MISMATCH",
        });
      }

      // Step 2: Ensure HostVrlState Gate exists (Rank 2 Lock Gate)
      await client.$executeRaw`
        INSERT INTO vrl.vrl_host_states (host_id, current_published_version, fencing_token)
        VALUES (${hostId}::uuid, 0, 1)
        ON CONFLICT (host_id) DO NOTHING
      `;

      // Step 3: Attempt Insertion with ON CONFLICT DO NOTHING (Statement 1)
      // Separation of validation vs persistence semantics: reason is persisted exactly as supplied
      // without silent mutation, truncation, or trimming.
      const inserted = await client.$queryRaw<{ id: string; host_id: string }[]>`
        INSERT INTO vrl.vrl_outbox_items (
          id, host_id, voucher_id, status, revoked_at, reason, created_at
        ) VALUES (
          gen_random_uuid(), ${hostId}::uuid, ${voucherId}::uuid, 'PENDING',
          ${now}, ${reason}, clock_timestamp()
        )
        ON CONFLICT (voucher_id) DO NOTHING
        RETURNING id, host_id
      `;

      if (inserted.length > 0 && inserted[0]) {
        return inserted[0].id;
      }

      // Step 4: Conflict Detected — Retrieve Canonical Record via Fresh Snapshot (Statement 2)
      // Under READ COMMITTED, Statement 2 acquires a fresh snapshot established after
      // the conflicting transaction committed, guaranteeing visibility of the canonical ID.
      const existing = await client.$queryRaw<{ id: string; host_id: string; status: string }[]>`
        SELECT id, host_id, status
        FROM vrl.vrl_outbox_items
        WHERE voucher_id = ${voucherId}::uuid
      `;

      if (existing.length > 0 && existing[0]) {
        const canonical = existing[0];

        // Step 4a: Validate Tenant Ownership of Canonical Existing Record (C13-B-01 & C13-B-03)
        // Invariant: The pre-existing canonical record MUST match both trueHostId and hostId.
        if (canonical.host_id !== trueHostId || canonical.host_id !== hostId) {
          if (this.#logger) {
            try {
              this.#logger.error(
                {
                  event: "VRL_OUTBOX_TENANT_INTEGRITY_MISMATCH",
                  severity: "CRITICAL",
                  voucherId,
                  trueHostId,
                  requestedHostId: hostId,
                  existingOutboxId: canonical.id,
                  existingOutboxHostId: canonical.host_id,
                  existingOutboxStatus: canonical.status,
                },
                "VRL outbox integrity violation: canonical outbox row host mismatch",
              );
            } catch (logErr) {
              console.error(
                "FATAL: Internal security logger failed while reporting VRL outbox integrity violation:",
                logErr,
              );
            }
          }

          // Public error: Opaque, zero UUIDs, HTTP 409
          // Verified platform serialization: error.code === "CONFLICT", context.code === "VRL_OUTBOX_HOST_MISMATCH"
          throw new ConflictError(
            "Integrity conflict: cannot process voucher revocation due to conflicting canonical outbox association",
            { code: "VRL_OUTBOX_HOST_MISMATCH" },
          );
        }

        return canonical.id;
      }

      // Step 5: Defensive Fallback (Handles non-READ-COMMITTED or concurrent uncommitted isolation)
      if (this.#logger) {
        try {
          this.#logger.error(
            {
              event: "VRL_OUTBOX_CANONICAL_RETRIEVAL_FAILED",
              severity: "ERROR",
              voucherId,
              requestedHostId: hostId,
            },
            "VRL outbox canonical record retrieval failed after conflict resolution",
          );
        } catch (logErr) {
          console.error(
            "FATAL: Failed to emit internal log for canonical retrieval failure:",
            logErr,
          );
        }
      }

      // Public error: Opaque, zero UUIDs, HTTP 409
      // Verified platform serialization: error.code === "CONFLICT", context.code === "VRL_OUTBOX_RETRIEVAL_FAILED"
      throw new ConflictError(
        "Failed to retrieve canonical VRL outbox item after conflict resolution",
        { code: "VRL_OUTBOX_RETRIEVAL_FAILED" },
      );
    };

    if (tx) {
      return await execute(tx);
    }
    return await this.#db.$transaction(async (newTx) => await execute(newTx));
  }

  /**
   * Reserves the next sequential snapshot version and claims pending outbox items.
   */
  async reserveSnapshot(
    hostId: string,
    workerId: string,
    leaseDurationSeconds = 60,
  ): Promise<{
    reservationId: string;
    version: number;
    fencingToken: number;
    claimedItemCount: number;
  }> {
    if (!hostId || !workerId) {
      throw new ValidationError("hostId and workerId are required");
    }

    return await this.#db.$transaction(async (tx) => {
      // 1. Ensure HostVrlState exists
      await tx.$executeRaw`
        INSERT INTO vrl.vrl_host_states (host_id, current_published_version, fencing_token)
        VALUES (${hostId}::uuid, 0, 1)
        ON CONFLICT (host_id) DO NOTHING
      `;

      // 2. Lock HostVrlState exclusively (Rank 2 Lock)
      const hostRows = await tx.$queryRaw<
        {
          host_id: string;
          current_published_version: number;
          active_reservation_id: string | null;
          active_reservation_expires_at: Date | null;
          fencing_token: number;
          consecutive_failures: number;
          cooldown_until: Date | null;
        }[]
      >`
        SELECT
          host_id,
          current_published_version,
          active_reservation_id,
          active_reservation_expires_at,
          fencing_token,
          consecutive_failures,
          cooldown_until
        FROM vrl.vrl_host_states
        WHERE host_id = ${hostId}::uuid
        FOR UPDATE
      `;

      const hostState = hostRows[0]!;
      const now = this.#now();

      // Check Gate 1: Active unexpired reservation held? Or expired needing takeover?
      if (hostState.active_reservation_id) {
        if (
          hostState.active_reservation_expires_at &&
          hostState.active_reservation_expires_at.getTime() > now.getTime()
        ) {
          throw new ConflictError(
            `Host ${hostId} already has an active VRL reservation ${hostState.active_reservation_id} unexpired`,
            {
              code: "VRL_RESERVATION_ACTIVE",
              activeReservationId: hostState.active_reservation_id,
              expiresAt: hostState.active_reservation_expires_at,
            },
          );
        } else {
          throw new ConflictError(
            `Host ${hostId} has an expired reservation ${hostState.active_reservation_id} that must be recovered via takeover before new reservations can be created`,
            {
              code: "VRL_RESERVATION_EXPIRED_TAKEOVER_REQUIRED",
              activeReservationId: hostState.active_reservation_id,
              expiresAt: hostState.active_reservation_expires_at,
            },
          );
        }
      }

      // Check Gate 2: Cooldown active?
      if (hostState.cooldown_until && hostState.cooldown_until.getTime() > now.getTime()) {
        throw new ConflictError(
          `Host ${hostId} is in publication cooldown until ${hostState.cooldown_until.toISOString()}`,
          {
            code: "VRL_COOLDOWN_ACTIVE",
            cooldownUntil: hostState.cooldown_until,
          },
        );
      }

      // 3. Claim pending outbox items (Rank 4 Lock)
      const pendingItems = await tx.$queryRaw<
        { id: string; voucher_id: string; revoked_at: Date; reason: string }[]
      >`
        SELECT id, voucher_id, revoked_at, reason
        FROM vrl.vrl_outbox_items
        WHERE host_id = ${hostId}::uuid AND status = 'PENDING'
        ORDER BY created_at ASC
        FOR UPDATE
      `;

      const nextVersion = hostState.current_published_version + 1;
      const reservationIdRows = await tx.$queryRaw<{ id: string }[]>`
        SELECT gen_random_uuid() AS id
      `;
      const reservationId = reservationIdRows[0]!.id;

      // 4. Create VRL Reservation (Rank 3 Lock)
      await tx.$executeRaw`
        INSERT INTO vrl.vrl_reservations (
          id, host_id, allocated_version, fencing_token, status,
          worker_id, is_frozen, created_at
        ) VALUES (
          ${reservationId}::uuid, ${hostId}::uuid, ${nextVersion}, ${hostState.fencing_token},
          'RESERVED', ${workerId}, FALSE, clock_timestamp()
        )
      `;

      // 5. Claim outbox items & populate memberships
      if (pendingItems.length > 0) {
        await tx.$executeRaw`
          UPDATE vrl.vrl_outbox_items
          SET status = 'CLAIMED', reservation_id = ${reservationId}::uuid
          WHERE host_id = ${hostId}::uuid AND status = 'PENDING'
        `;

        for (const item of pendingItems) {
          const itemDigest = computeVrlCanonicalPayloadAndDigest({
            vrlVersion: nextVersion,
            hostId,
            generatedAt: now.toISOString(),
            revokedVouchers: [
              {
                voucherId: item.voucher_id,
                revokedAt: item.revoked_at.toISOString(),
                reason: item.reason,
              },
            ],
          }).digestHex;

          await tx.$executeRaw`
            INSERT INTO vrl.vrl_snapshot_memberships (
              id, reservation_id, voucher_id, revoked_at, reason, item_digest, created_at
            ) VALUES (
              gen_random_uuid(), ${reservationId}::uuid, ${item.voucher_id}::uuid,
              ${item.revoked_at}, ${item.reason}, ${itemDigest}, clock_timestamp()
            )
          `;
        }
      }

      // 6. Update HostVrlState Gate
      const expiresAt = new Date(now.getTime() + leaseDurationSeconds * 1000);
      await tx.$executeRaw`
        UPDATE vrl.vrl_host_states
        SET active_reservation_id = ${reservationId}::uuid,
            active_reservation_expires_at = ${expiresAt}
        WHERE host_id = ${hostId}::uuid
      `;

      return {
        reservationId,
        version: nextVersion,
        fencingToken: hostState.fencing_token,
        claimedItemCount: pendingItems.length,
      };
    });
  }

  /**
   * Freezes the snapshot memberships and calculates the authoritative RFC 8785 canonical digest.
   * Activates the database trigger barrier trg_vrl_snapshot_membership_freeze_guard.
   */
  async freezeSnapshot(reservationId: string): Promise<{
    digest: string;
    canonicalPayloadJson: string;
    memberCount: number;
    payload: VrlClaimsPayload;
  }> {
    return await this.#db.$transaction(async (tx) => {
      // 1. Lock Reservation (Rank 3 Lock)
      const resRows = await tx.$queryRaw<
        {
          id: string;
          host_id: string;
          allocated_version: number;
          is_frozen: boolean;
          frozen_membership_digest: string | null;
          payload_json: string | null;
        }[]
      >`
        SELECT id, host_id, allocated_version, is_frozen, frozen_membership_digest, payload_json
        FROM vrl.vrl_reservations
        WHERE id = ${reservationId}::uuid
        FOR UPDATE
      `;

      if (resRows.length === 0 || !resRows[0]) {
        throw new NotFoundError(`VrlReservation not found for id ${reservationId}`);
      }

      const res = resRows[0];

      // 2. Fetch memberships sorted deterministically
      const members = await tx.$queryRaw<
        { voucher_id: string; revoked_at: Date; reason: string }[]
      >`
        SELECT voucher_id, revoked_at, reason
        FROM vrl.vrl_snapshot_memberships
        WHERE reservation_id = ${reservationId}::uuid
        ORDER BY voucher_id ASC
      `;

      const revokedVouchers: VrlRevokedVoucherClaim[] = members.map((m) => ({
        voucherId: m.voucher_id,
        revokedAt: m.revoked_at.toISOString(),
        reason: m.reason,
      }));

      const now = this.#now();
      const payload: VrlClaimsPayload = {
        vrlVersion: res.allocated_version,
        hostId: res.host_id,
        generatedAt: now.toISOString(),
        revokedVouchers,
      };

      const { canonicalJson, digestHex } = computeVrlCanonicalPayloadAndDigest(payload);

      // 3. Set is_frozen = TRUE
      await tx.$executeRaw`
        UPDATE vrl.vrl_reservations
        SET is_frozen = TRUE,
            frozen_at = ${now},
            frozen_membership_digest = ${digestHex},
            payload_json = ${canonicalJson}
        WHERE id = ${reservationId}::uuid
      `;

      return {
        digest: digestHex,
        canonicalPayloadJson: canonicalJson,
        memberCount: members.length,
        payload,
      };
    });
  }

  /**
   * Publishes the snapshot atomically using stored procedure publish_host_vrl_snapshot.
   */
  async publishSnapshot(input: PublishSnapshotInput): Promise<void> {
    const signatureBuffer = Buffer.from(input.signatureBytes);

    await this.#db.$executeRaw`
      CALL vrl.publish_host_vrl_snapshot(
        ${input.hostId}::uuid,
        ${input.reservationId}::uuid,
        ${input.fencingToken},
        ${input.expectedRecordCount},
        ${input.canonicalPayloadJson},
        ${input.canonicalDigest},
        ${signatureBuffer},
        ${input.kmsKeyArn}
      )
    `;
  }

  /**
   * Reclaims an expired reservation lease advancing the monotonic fencing token.
   */
  async takeoverExpiredReservation(
    input: TakeoverReservationInput,
  ): Promise<{ newReservationId: string; newFencingToken: number }> {
    const rows = await this.#db.$queryRaw<
      { p_new_reservation_id: string; p_new_fencing_token: number }[]
    >`
      CALL vrl.takeover_expired_vrl_reservation(
        ${input.hostId}::uuid,
        ${input.expiredReservationId}::uuid,
        ${input.observedFencingToken},
        ${input.workerId},
        ${input.leaseDurationSeconds},
        NULL,
        NULL
      )
    `;

    return {
      newReservationId: rows[0]!.p_new_reservation_id,
      newFencingToken: rows[0]!.p_new_fencing_token,
    };
  }

  /**
   * Claims pending outbox items and populates snapshot memberships for an active reservation
   * (e.g. following the takeover of an expired reservation lease).
   */
  async claimPendingItemsForReservation(
    hostId: string,
    reservationId: string,
    allocatedVersion: number,
  ): Promise<number> {
    return await this.#db.$transaction(async (tx) => {
      // 1. Verify reservation exists, belongs to host, and is RESERVED (Rank 3 Lock)
      const resRows = await tx.$queryRaw<{ id: string; status: string }[]>`
        SELECT id, status FROM vrl.vrl_reservations
        WHERE id = ${reservationId}::uuid AND host_id = ${hostId}::uuid
        FOR UPDATE
      `;

      if (resRows.length === 0 || resRows[0]?.status !== "RESERVED") {
        throw new ConflictError(`Reservation ${reservationId} is not in RESERVED status`);
      }

      // 2. Fetch pending items (Rank 4 Lock)
      const pendingItems = await tx.$queryRaw<
        { id: string; voucher_id: string; revoked_at: Date; reason: string }[]
      >`
        SELECT id, voucher_id, revoked_at, reason
        FROM vrl.vrl_outbox_items
        WHERE host_id = ${hostId}::uuid AND status = 'PENDING'
        ORDER BY created_at ASC
        FOR UPDATE
      `;

      if (pendingItems.length === 0) {
        return 0;
      }

      // 3. Mark CLAIMED
      await tx.$executeRaw`
        UPDATE vrl.vrl_outbox_items
        SET status = 'CLAIMED', reservation_id = ${reservationId}::uuid
        WHERE host_id = ${hostId}::uuid AND status = 'PENDING'
      `;

      // 4. Insert snapshot memberships
      const now = this.#now();
      for (const item of pendingItems) {
        const itemDigest = computeVrlCanonicalPayloadAndDigest({
          vrlVersion: allocatedVersion,
          hostId,
          generatedAt: now.toISOString(),
          revokedVouchers: [
            {
              voucherId: item.voucher_id,
              revokedAt: item.revoked_at.toISOString(),
              reason: item.reason,
            },
          ],
        }).digestHex;

        await tx.$executeRaw`
          INSERT INTO vrl.vrl_snapshot_memberships (
            id, reservation_id, voucher_id, revoked_at, reason, item_digest, created_at
          ) VALUES (
            gen_random_uuid(), ${reservationId}::uuid, ${item.voucher_id}::uuid,
            ${item.revoked_at}, ${item.reason}, ${itemDigest}, clock_timestamp()
          )
        `;
      }

      return pendingItems.length;
    });
  }

  /**
   * Fails an active reservation, marks it ABANDONED, reclaims claimed outbox items back to PENDING,
   * advances the fencing token, increments consecutive failures, and applies exponential backoff cooldown.
   * Preserves canonical PostgreSQL lock order (Rank 2 -> Rank 3 -> Rank 4).
   */
  async failActiveReservation(
    input: FailActiveReservationInput,
  ): Promise<FailActiveReservationResult> {
    if (
      !input.hostId ||
      !input.reservationId ||
      typeof input.observedFencingToken !== "number" ||
      !input.failureReason
    ) {
      throw new ValidationError(
        "hostId, reservationId, observedFencingToken, and failureReason are required",
      );
    }

    const baseBackoff = input.baseBackoffSeconds ?? 15;

    return await this.#db.$transaction(async (tx) => {
      // 1. Lock HostVrlState exclusively (Rank 2 Lock)
      const hostRows = await tx.$queryRaw<
        {
          host_id: string;
          fencing_token: number;
          active_reservation_id: string | null;
          consecutive_failures: number;
        }[]
      >`
        SELECT host_id, fencing_token, active_reservation_id, consecutive_failures
        FROM vrl.vrl_host_states
        WHERE host_id = ${input.hostId}::uuid
        FOR UPDATE
      `;

      if (hostRows.length === 0 || !hostRows[0]) {
        throw new NotFoundError(`HostVrlState not found for host ${input.hostId}`);
      }

      const hostState = hostRows[0];

      // Fencing token gate
      if (hostState.fencing_token !== input.observedFencingToken) {
        throw new ConflictError(
          `Stale fencing token: expected ${hostState.fencing_token}, got ${input.observedFencingToken}`,
          { code: "VRL_FENCING_TOKEN_STALE" },
        );
      }

      // Active reservation gate
      if (hostState.active_reservation_id !== input.reservationId) {
        throw new ConflictError(
          `Reservation mismatch: host active reservation is ${hostState.active_reservation_id}, attempted to fail ${input.reservationId}`,
          { code: "VRL_RESERVATION_MISMATCH" },
        );
      }

      // 2. Lock Reservation (Rank 3 Lock)
      const resRows = await tx.$queryRaw<{ id: string; status: string }[]>`
        SELECT id, status
        FROM vrl.vrl_reservations
        WHERE id = ${input.reservationId}::uuid
        FOR UPDATE
      `;

      if (resRows.length === 0 || !resRows[0]) {
        throw new NotFoundError(`VrlReservation not found for id ${input.reservationId}`);
      }

      const res = resRows[0];
      if (res.status !== "RESERVED") {
        throw new ConflictError(`Reservation cannot be failed because status is ${res.status}`, {
          code: "VRL_RESERVATION_NOT_ACTIVE",
        });
      }

      // 3. Mark Reservation as ABANDONED
      await tx.$executeRaw`
        UPDATE vrl.vrl_reservations
        SET status = 'ABANDONED',
            abandoned_at = clock_timestamp(),
            abandoned_reason = ${input.failureReason}
        WHERE id = ${input.reservationId}::uuid
      `;

      // 4. Reclaim CLAIMED outbox items back to PENDING (Rank 4 Lock)
      const reclaimedRows = await tx.$queryRaw<{ count: bigint | number }[]>`
        WITH reclaimed AS (
          UPDATE vrl.vrl_outbox_items
          SET status = 'PENDING',
              reservation_id = NULL
          WHERE reservation_id = ${input.reservationId}::uuid
            AND status = 'CLAIMED'
          RETURNING id
        )
        SELECT count(*)::bigint AS count FROM reclaimed
      `;

      const reclaimedItemCount = Number(reclaimedRows[0]?.count ?? 0);

      // 5. Compute exponential backoff & update HostVrlState Gate
      const newFailures = hostState.consecutive_failures + 1;
      const newFencingToken = hostState.fencing_token + 1;
      const isPermanent = Boolean(input.isPermanentFailure);

      let cooldownUntil: Date;
      if (isPermanent) {
        cooldownUntil = VRL_PERMANENT_QUARANTINE_DATE;
      } else {
        const backoffSeconds = Math.min(
          900,
          Math.round(baseBackoff * Math.pow(2, newFailures - 1)),
        );
        const now = this.#now();
        cooldownUntil = new Date(now.getTime() + backoffSeconds * 1000);
      }

      await tx.$executeRaw`
        UPDATE vrl.vrl_host_states
        SET fencing_token = ${newFencingToken},
            active_reservation_id = NULL,
            active_reservation_expires_at = NULL,
            consecutive_failures = ${newFailures},
            cooldown_until = ${cooldownUntil}
        WHERE host_id = ${input.hostId}::uuid
      `;

      return {
        abandonedReservationId: input.reservationId,
        newFencingToken,
        consecutiveFailures: newFailures,
        cooldownUntil,
        reclaimedItemCount,
        isQuarantined: isPermanent,
      };
    });
  }

  /**
   * Lifts permanent quarantine from a host, resetting consecutive failures and cooldown,
   * while advancing the fencing token to protect against any lagging in-flight workers.
   */
  async liftHostQuarantine(hostId: string): Promise<{
    readonly hostId: string;
    readonly newFencingToken: number;
  }> {
    if (!hostId) {
      throw new ValidationError("hostId is required");
    }

    return await this.#db.$transaction(async (tx) => {
      // 1. Lock HostVrlState exclusively (Rank 2 Lock)
      const hostRows = await tx.$queryRaw<
        { host_id: string; fencing_token: number; cooldown_until: Date | null }[]
      >`
        SELECT host_id, fencing_token, cooldown_until
        FROM vrl.vrl_host_states
        WHERE host_id = ${hostId}::uuid
        FOR UPDATE
      `;

      if (hostRows.length === 0 || !hostRows[0]) {
        throw new NotFoundError(`HostVrlState not found for host ${hostId}`);
      }

      const host = hostRows[0];
      const newFencingToken = host.fencing_token + 1;

      // 2. Clear quarantine and advance fencing token
      await tx.$executeRaw`
        UPDATE vrl.vrl_host_states
        SET fencing_token = ${newFencingToken},
            consecutive_failures = 0,
            cooldown_until = NULL,
            active_reservation_id = NULL,
            active_reservation_expires_at = NULL
        WHERE host_id = ${hostId}::uuid
      `;

      if (this.#logger) {
        this.#logger.info(
          { hostId, previousFencingToken: host.fencing_token, newFencingToken },
          "Host VRL quarantine lifted by operator; host re-eligible for publication",
        );
      }

      return {
        hostId,
        newFencingToken,
      };
    });
  }

  /**
   * Checks whether a host is currently in permanent quarantine.
   */
  async isHostQuarantined(hostId: string): Promise<boolean> {
    const rows = await this.#db.$queryRaw<{ cooldown_until: Date | null }[]>`
      SELECT cooldown_until
      FROM vrl.vrl_host_states
      WHERE host_id = ${hostId}::uuid
    `;
    if (rows.length === 0 || !rows[0] || !rows[0].cooldown_until) {
      return false;
    }
    const oneYearFromNow = Date.now() + 365 * 24 * 3600 * 1000;
    return rows[0].cooldown_until.getTime() > oneYearFromNow;
  }

  /**
   * Read-only query to fetch the current published snapshot for an offline scanner.
   */
  async getLatestPublishedVrl(hostId: string): Promise<{
    version: number;
    payloadJson: string;
    signatureBytes: Uint8Array;
    publishedAt: Date;
  } | null> {
    const rows = await this.#db.$queryRaw<
      {
        allocated_version: number;
        payload_json: string | null;
        signature_bytes: Buffer | null;
        published_at: Date | null;
      }[]
    >`
      SELECT allocated_version, payload_json, signature_bytes, published_at
      FROM vrl.vrl_reservations
      WHERE host_id = ${hostId}::uuid AND status = 'COMMITTED'
      ORDER BY allocated_version DESC
      LIMIT 1
    `;

    const r = rows[0];
    if (!r || !r.payload_json || !r.signature_bytes) {
      return null;
    }

    return {
      version: r.allocated_version,
      payloadJson: r.payload_json,
      signatureBytes: new Uint8Array(r.signature_bytes),
      publishedAt: r.published_at ?? this.#now(),
    };
  }
}
