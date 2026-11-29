import type { PrismaClient } from "@/generated/prisma/client";
import { ProviderUnavailableError, ValidationError, toAppError } from "@/lib/errors";
import type { Logger } from "pino";
import type { KmsSignerPort, VrlPublicationWorkerPort } from "./ports";
import { VRL_PERMANENT_QUARANTINE_DATE } from "./ports";
import type { HostVrlManager } from "./service";

export interface VrlPublicationWorkerDeps {
  readonly db: PrismaClient;
  readonly vrlManager: HostVrlManager;
  readonly kms: KmsSignerPort;
  readonly activeKeyId?: string;
  readonly workerId?: string;
  readonly leaseDurationSeconds?: number;
  readonly now?: () => Date;
  readonly logger?: Logger;
}

export interface EligibleHostCandidate {
  readonly hostId: string;
  readonly currentPublishedVersion: number;
  readonly lastPublishedAt: Date | null;
  readonly activeReservationId: string | null;
  readonly activeReservationExpiresAt: Date | null;
  readonly fencingToken: number;
  readonly consecutiveFailures: number;
  readonly cooldownUntil: Date | null;
  readonly oldestPendingAt: Date | null;
  readonly isExpiredLease: boolean;
}

export type HostProcessingOutcome = "PUBLISHED" | "RECOVERED" | "FAILED" | "SKIPPED";

export interface BatchProcessingResult {
  readonly discovered: number;
  readonly published: number;
  readonly recovered: number;
  readonly failed: number;
  readonly skipped: number;
}

export class VrlPublicationWorker implements VrlPublicationWorkerPort {
  readonly #db: PrismaClient;
  readonly #vrlManager: HostVrlManager;
  readonly #kms: KmsSignerPort;
  readonly #activeKeyId: string;
  readonly #workerId: string;
  readonly #leaseDurationSeconds: number;
  readonly #now: () => Date;
  readonly #logger?: Logger;

  constructor(deps: VrlPublicationWorkerDeps) {
    this.#db = deps.db;
    this.#vrlManager = deps.vrlManager;
    this.#kms = deps.kms;
    this.#now = deps.now ?? (() => new Date());
    this.#workerId = deps.workerId ?? `vrl-worker-${Math.random().toString(36).slice(2, 9)}`;
    this.#leaseDurationSeconds = deps.leaseDurationSeconds ?? 60;
    this.#logger = deps.logger;

    const keyId =
      deps.activeKeyId ?? (deps.kms.getActiveKeyId ? deps.kms.getActiveKeyId() : undefined);
    if (typeof keyId === "string" && keyId.trim()) {
      this.#activeKeyId = keyId.trim();
    } else {
      this.#activeKeyId = "local-kms-ed25519-v1";
    }
  }

  /**
   * Discovers candidate hosts eligible for VRL publication sweep.
   * Priority ordering:
   * 1. Least-Recently-Published (LRP): last_published_at ASC NULLS FIRST
   * 2. Oldest-Pending-First (OPF): oldest_pending_at ASC NULLS LAST
   * 3. Deterministic host tie-breaker: host_id ASC
   *
   * Exclusions:
   * - Active cooldown (cooldown_until > now)
   * - Active unexpired reservation held by another worker
   */
  async discoverEligibleHosts(batchSize = 50): Promise<EligibleHostCandidate[]> {
    const now = this.#now();

    const rows = await this.#db.$queryRaw<
      {
        host_id: string;
        current_published_version: number;
        last_published_at: Date | null;
        active_reservation_id: string | null;
        active_reservation_expires_at: Date | null;
        fencing_token: number;
        consecutive_failures: number;
        cooldown_until: Date | null;
        oldest_pending_at: Date | null;
        is_expired_lease: boolean;
      }[]
    >`
      SELECT 
        s.host_id,
        s.current_published_version,
        s.last_published_at,
        s.active_reservation_id,
        s.active_reservation_expires_at,
        s.fencing_token,
        s.consecutive_failures,
        s.cooldown_until,
        min_outbox.oldest_pending_at,
        (s.active_reservation_id IS NOT NULL AND s.active_reservation_expires_at <= ${now}) AS is_expired_lease
      FROM vrl.vrl_host_states s
      LEFT JOIN LATERAL (
        SELECT MIN(created_at) AS oldest_pending_at, COUNT(*) AS pending_count
        FROM vrl.vrl_outbox_items o
        WHERE o.host_id = s.host_id AND o.status = 'PENDING'
      ) min_outbox ON true
      WHERE 
        -- Exclude hosts in active publication cooldown
        (s.cooldown_until IS NULL OR s.cooldown_until <= ${now})
        -- Exclude hosts with an unexpired active reservation
        AND (s.active_reservation_id IS NULL OR s.active_reservation_expires_at <= ${now})
        -- Candidate must either have pending revocations OR an expired reservation requiring recovery
        AND (
          min_outbox.pending_count > 0 
          OR (s.active_reservation_id IS NOT NULL AND s.active_reservation_expires_at <= ${now})
        )
      ORDER BY 
        s.last_published_at ASC NULLS FIRST,
        min_outbox.oldest_pending_at ASC NULLS LAST,
        s.host_id ASC
      LIMIT ${batchSize}
    `;

    return rows.map((r) => ({
      hostId: r.host_id,
      currentPublishedVersion: r.current_published_version,
      lastPublishedAt: r.last_published_at,
      activeReservationId: r.active_reservation_id,
      activeReservationExpiresAt: r.active_reservation_expires_at,
      fencingToken: r.fencing_token,
      consecutiveFailures: r.consecutive_failures,
      cooldownUntil: r.cooldown_until,
      oldestPendingAt: r.oldest_pending_at,
      isExpiredLease: Boolean(r.is_expired_lease),
    }));
  }

  /**
   * Processes a single host through the full VRL publication lifecycle.
   * KMS signing executes outside database transaction boundaries.
   */
  async processHost(hostId: string): Promise<HostProcessingOutcome> {
    const now = this.#now();

    // 1. Inspect current host state
    const hostStateRows = await this.#db.$queryRaw<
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
        host_id, current_published_version, active_reservation_id,
        active_reservation_expires_at, fencing_token, consecutive_failures, cooldown_until
      FROM vrl.vrl_host_states
      WHERE host_id = ${hostId}::uuid
    `;

    if (hostStateRows.length === 0 || !hostStateRows[0]) {
      // Host has no VRL state yet; nothing to publish
      return "SKIPPED";
    }

    const hostState = hostStateRows[0];

    // Gate Check 1: Cooldown Active?
    if (hostState.cooldown_until && hostState.cooldown_until.getTime() > now.getTime()) {
      if (this.#logger) {
        this.#logger.debug(
          { hostId, cooldownUntil: hostState.cooldown_until },
          "VRL worker: Host is in cooldown, skipping",
        );
      }
      return "SKIPPED";
    }

    // Gate Check 2: Active Unexpired Reservation held?
    if (
      hostState.active_reservation_id &&
      hostState.active_reservation_expires_at &&
      hostState.active_reservation_expires_at.getTime() > now.getTime()
    ) {
      if (this.#logger) {
        this.#logger.debug(
          { hostId, activeReservationId: hostState.active_reservation_id },
          "VRL worker: Host has active unexpired reservation, skipping",
        );
      }
      return "SKIPPED";
    }

    // Gate Check 3: Does host have pending revocations or an expired lease needing recovery?
    const isExpired = Boolean(
      hostState.active_reservation_id &&
      hostState.active_reservation_expires_at &&
      hostState.active_reservation_expires_at.getTime() <= now.getTime(),
    );

    if (!isExpired) {
      const pendingRows = await this.#db.$queryRaw<{ count?: bigint | number; id?: string }[]>`
        SELECT COUNT(*)::bigint AS count
        FROM vrl.vrl_outbox_items
        WHERE host_id = ${hostId}::uuid AND status = 'PENDING'
      `;
      const first = pendingRows[0];
      const pendingCount = first
        ? first.count !== undefined
          ? Number(first.count)
          : pendingRows.length > 0
            ? pendingRows.length
            : 0
        : 0;
      if (pendingCount === 0) {
        if (this.#logger) {
          this.#logger.debug({ hostId }, "VRL worker: Host has no pending revocations, skipping");
        }
        return "SKIPPED";
      }
    }

    let reservationId: string;
    let fencingToken: number;
    let version: number;
    let wasRecovered = false;

    // 2. Acquire Lease (Recover Expired Takeover vs. Fresh Reservation)
    if (
      hostState.active_reservation_id &&
      hostState.active_reservation_expires_at &&
      hostState.active_reservation_expires_at.getTime() <= now.getTime()
    ) {
      // Recovery Path: Lease expired, takeover required
      try {
        const takeover = await this.#vrlManager.takeoverExpiredReservation({
          hostId,
          expiredReservationId: hostState.active_reservation_id,
          observedFencingToken: hostState.fencing_token,
          workerId: this.#workerId,
          leaseDurationSeconds: this.#leaseDurationSeconds,
        });

        reservationId = takeover.newReservationId;
        fencingToken = takeover.newFencingToken;
        version = hostState.current_published_version + 1;
        wasRecovered = true;

        // Claim pending outbox items and populate memberships for the taken-over reservation
        await this.#vrlManager.claimPendingItemsForReservation(hostId, reservationId, version);
      } catch (err) {
        const appErr = toAppError(err);
        if (
          appErr.context?.code === "VRL_FENCING_TOKEN_STALE" ||
          appErr.context?.code === "VRL_RESERVATION_MISMATCH" ||
          appErr.code === "CONFLICT"
        ) {
          if (this.#logger) {
            this.#logger.warn(
              { hostId, err: appErr },
              "VRL worker: Takeover raced with another worker, skipping",
            );
          }
          return "SKIPPED";
        }
        if (this.#logger) {
          this.#logger.error(
            { hostId, err: appErr },
            "VRL worker: Takeover failed due to unexpected error",
          );
        }
        return "FAILED";
      }
    } else {
      // Fresh Reservation Path
      try {
        const res = await this.#vrlManager.reserveSnapshot(
          hostId,
          this.#workerId,
          this.#leaseDurationSeconds,
        );

        reservationId = res.reservationId;
        fencingToken = res.fencingToken;
        version = res.version;
      } catch (err) {
        const appErr = toAppError(err);
        if (
          appErr.context?.code === "VRL_COOLDOWN_ACTIVE" ||
          appErr.context?.code === "VRL_RESERVATION_ACTIVE"
        ) {
          return "SKIPPED";
        }
        throw err;
      }
    }

    // 3. Freeze Snapshot Memberships (Rank 3 Lock)
    let frozen: {
      digest: string;
      canonicalPayloadJson: string;
      memberCount: number;
    };

    try {
      frozen = await this.#vrlManager.freezeSnapshot(reservationId);
    } catch {
      // If freeze fails, mark reservation abandoned and back off
      await this.#failAndBackoff(hostId, reservationId, fencingToken, "Freeze membership failed");
      return "FAILED";
    }

    // 4. Cryptographic Signing via KMS (CRITICALLY: OUTSIDE DATABASE TRANSACTION)
    // At this point, freezeSnapshot's transaction has committed; no DB transaction is held open.
    const canonicalMessageBytes = Buffer.from(`LV_VRL_V1:${frozen.canonicalPayloadJson}`, "utf8");

    // Enforce AWS KMS RAW message limit (4,096 bytes) per RFC 8032 PureEd25519 contract
    if (canonicalMessageBytes.length > 4096) {
      const sizeErr = new ValidationError(
        `VRL canonical message size (${canonicalMessageBytes.length} bytes) exceeds AWS KMS limit of 4096 bytes for Ed25519 RAW signing`,
      );
      if (this.#logger) {
        this.#logger.error(
          {
            event: "VRL_PAYLOAD_QUARANTINED",
            hostId,
            reservationId,
            payloadBytes: canonicalMessageBytes.length,
            limitBytes: 4096,
            quarantinedUntil: VRL_PERMANENT_QUARANTINE_DATE.toISOString(),
            reason: "PERMANENT_PAYLOAD_SIZE_LIMIT_EXCEEDED",
          },
          "VRL worker: Payload exceeds AWS KMS RAW limit; permanently quarantined to prevent retry loops",
        );
      }
      await this.#failAndBackoff(hostId, reservationId, fencingToken, sizeErr.message, true);
      return "FAILED";
    }

    let signatureBytes: Uint8Array;
    let signingKeyId: string;

    try {
      const signResult = await this.#kms.sign({
        keyId: this.#activeKeyId,
        message: canonicalMessageBytes,
      });

      if (!signResult || !signResult.signature) {
        throw new ProviderUnavailableError("KMS signing returned empty response");
      }

      if (signResult.signature.length !== 64) {
        throw new ProviderUnavailableError(
          `KMS signing returned invalid signature length: expected 64 bytes, received ${signResult.signature.length}`,
        );
      }

      if (
        signResult.algorithm &&
        signResult.algorithm !== "ED25519_RAW" &&
        signResult.algorithm !== "ED25519_SHA_512"
      ) {
        throw new ValidationError(
          `KMS signing returned incompatible algorithm: expected ED25519_RAW or ED25519_SHA_512, received ${signResult.algorithm}`,
        );
      }

      if (!signResult.keyId || !signResult.keyId.trim()) {
        throw new ProviderUnavailableError("KMS signing returned empty keyId");
      }

      signatureBytes = signResult.signature;
      signingKeyId = signResult.keyId;
    } catch (kmsErr) {
      const failureReason = kmsErr instanceof Error ? kmsErr.message : "KMS signing failed";
      if (this.#logger) {
        this.#logger.error(
          { hostId, reservationId, err: kmsErr },
          "VRL worker: KMS signing failed, executing failActiveReservation",
        );
      }

      // Rollback active reservation to ABANDONED and apply exponential backoff
      await this.#failAndBackoff(hostId, reservationId, fencingToken, failureReason);
      return "FAILED";
    }

    // 5. Commit & Publish Snapshot Atomically via Stored Procedure
    try {
      await this.#vrlManager.publishSnapshot({
        hostId,
        reservationId,
        fencingToken,
        expectedRecordCount: frozen.memberCount,
        canonicalPayloadJson: frozen.canonicalPayloadJson,
        canonicalDigest: frozen.digest,
        signatureBytes,
        kmsKeyArn: signingKeyId,
      });

      if (this.#logger) {
        this.#logger.info(
          {
            hostId,
            reservationId,
            version,
            memberCount: frozen.memberCount,
            wasRecovered,
          },
          "VRL snapshot published successfully",
        );
      }

      return wasRecovered ? "RECOVERED" : "PUBLISHED";
    } catch (publishErr) {
      if (this.#logger) {
        this.#logger.error(
          { hostId, reservationId, err: publishErr },
          "VRL worker: publishSnapshot failed, attempting failActiveReservation",
        );
      }

      // If publish fails (e.g. lease expired or fenced out during slow signing), fail the reservation
      await this.#failAndBackoff(
        hostId,
        reservationId,
        fencingToken,
        publishErr instanceof Error ? publishErr.message : "Publish procedure failed",
      );
      return "FAILED";
    }
  }

  /**
   * Sweeps candidate hosts in batch and processes each.
   */
  async processPendingVrlBatch(batchSize = 50): Promise<BatchProcessingResult> {
    const candidates = await this.discoverEligibleHosts(batchSize);

    let published = 0;
    let recovered = 0;
    let failed = 0;
    let skipped = 0;

    for (const candidate of candidates) {
      try {
        const outcome = await this.processHost(candidate.hostId);
        if (outcome === "PUBLISHED") published++;
        else if (outcome === "RECOVERED") recovered++;
        else if (outcome === "FAILED") failed++;
        else if (outcome === "SKIPPED") skipped++;
      } catch (err) {
        failed++;
        if (this.#logger) {
          this.#logger.error(
            { hostId: candidate.hostId, err },
            "VRL worker: Unhandled exception during host processing",
          );
        }
      }
    }

    return {
      discovered: candidates.length,
      published,
      recovered,
      failed,
      skipped,
    };
  }

  /**
   * Safely marks active reservation as ABANDONED, reclaims outbox items, and applies cooldown.
   * Catches fencing token mismatch if another worker already took over.
   */
  async #failAndBackoff(
    hostId: string,
    reservationId: string,
    fencingToken: number,
    reason: string,
    isPermanentFailure = false,
  ): Promise<void> {
    try {
      await this.#vrlManager.failActiveReservation({
        hostId,
        reservationId,
        observedFencingToken: fencingToken,
        failureReason: reason,
        isPermanentFailure,
      });
    } catch (err) {
      const appErr = toAppError(err);
      if (
        appErr.context?.code === "VRL_FENCING_TOKEN_STALE" ||
        appErr.context?.code === "VRL_RESERVATION_MISMATCH" ||
        appErr.context?.code === "VRL_RESERVATION_NOT_ACTIVE"
      ) {
        // Fenced out by another worker: safe no-op
        if (this.#logger) {
          this.#logger.warn(
            { hostId, reservationId, fencingToken, err: appErr },
            "VRL worker: Fenced out during failure backoff",
          );
        }
        return;
      }
      throw err;
    }
  }

  /**
   * Operator recovery: lifts permanent quarantine on a host and advances the fencing token.
   */
  async liftHostQuarantine(hostId: string): Promise<{
    readonly hostId: string;
    readonly newFencingToken: number;
  }> {
    return await this.#vrlManager.liftHostQuarantine(hostId);
  }
}
