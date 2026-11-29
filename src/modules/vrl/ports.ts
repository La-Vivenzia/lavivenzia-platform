/**
 * LA-12 Phase 2 Sprint 4: VRL Option C Domain Types and Ports
 *
 * Implements RFC 8785 JSON Canonicalization, SHA-256 claims digest calculation,
 * and distributed gate reservations for Validity and Revocation Lists.
 */

export interface HostVrlStateRecord {
  readonly hostId: string;
  readonly currentPublishedVersion: number;
  readonly lastPublishedAt: Date | null;
  readonly activeReservationId: string | null;
  readonly activeReservationExpiresAt: Date | null;
  readonly fencingToken: number;
  readonly consecutiveFailures: number;
  readonly cooldownUntil: Date | null;
}

export type VrlReservationStatus = "RESERVED" | "COMMITTED" | "ABANDONED";

export interface VrlReservationRecord {
  readonly id: string;
  readonly hostId: string;
  readonly allocatedVersion: number;
  readonly fencingToken: number;
  readonly status: VrlReservationStatus;
  readonly workerId: string;
  readonly isFrozen: boolean;
  readonly frozenAt: Date | null;
  readonly frozenMembershipDigest: string | null;
  readonly payloadJson: string | null;
  readonly signatureBytes: Uint8Array | null;
  readonly kmsKeyArn: string | null;
  readonly publishedAt: Date | null;
  readonly abandonedAt: Date | null;
  readonly abandonedReason: string | null;
  readonly createdAt: Date;
}

export type VrlOutboxStatus = "PENDING" | "CLAIMED" | "PUBLISHED";

export interface VrlOutboxItemRecord {
  readonly id: string;
  readonly hostId: string;
  readonly voucherId: string;
  readonly reservationId: string | null;
  readonly status: VrlOutboxStatus;
  readonly revokedAt: Date;
  readonly reason: string;
  readonly createdAt: Date;
  readonly publishedAt: Date | null;
}

export interface VrlSnapshotMembershipRecord {
  readonly id: string;
  readonly reservationId: string;
  readonly voucherId: string;
  readonly revokedAt: Date;
  readonly reason: string;
  readonly itemDigest: string;
  readonly createdAt: Date;
}

export interface VrlRevokedVoucherClaim {
  readonly voucherId: string;
  readonly revokedAt: string; // ISO 8601 UTC
  readonly reason: string;
}

export interface VrlClaimsPayload {
  readonly vrlVersion: number;
  readonly hostId: string;
  readonly generatedAt: string; // ISO 8601 UTC
  readonly revokedVouchers: ReadonlyArray<VrlRevokedVoucherClaim>;
}

export interface PublishSnapshotInput {
  readonly hostId: string;
  readonly reservationId: string;
  readonly fencingToken: number;
  readonly expectedRecordCount: number;
  readonly canonicalPayloadJson: string;
  readonly canonicalDigest: string;
  readonly signatureBytes: Uint8Array;
  readonly kmsKeyArn: string;
}

export interface TakeoverReservationInput {
  readonly hostId: string;
  readonly expiredReservationId: string;
  readonly observedFencingToken: number;
  readonly workerId: string;
  readonly leaseDurationSeconds: number;
}

export const VRL_PERMANENT_QUARANTINE_DATE = new Date("9999-12-31T23:59:59.999Z");

export interface FailActiveReservationInput {
  readonly hostId: string;
  readonly reservationId: string;
  readonly observedFencingToken: number;
  readonly failureReason: string;
  readonly baseBackoffSeconds?: number;
  readonly isPermanentFailure?: boolean;
}

export interface FailActiveReservationResult {
  readonly abandonedReservationId: string;
  readonly newFencingToken: number;
  readonly consecutiveFailures: number;
  readonly cooldownUntil: Date;
  readonly reclaimedItemCount: number;
  readonly isQuarantined?: boolean;
}

export interface KmsSignerPort {
  sign(input: {
    readonly keyId: string;
    readonly message: Uint8Array;
  }): Promise<{
    readonly signature: Uint8Array;
    readonly keyId: string;
    readonly algorithm?: string;
  }>;
  getActiveKeyId?(): Promise<string> | string;
}

export interface VrlPublicationWorkerPort {
  processPendingVrlBatch(batchSize?: number): Promise<{
    readonly discovered: number;
    readonly published: number;
    readonly recovered: number;
    readonly failed: number;
    readonly skipped: number;
  }>;
  processHost(hostId: string): Promise<"PUBLISHED" | "RECOVERED" | "FAILED" | "SKIPPED">;
}

import type { Prisma } from "@/generated/prisma/client";

export interface HostVrlPort {
  /**
   * Enqueues a voucher revocation into the host's VRL outbox ledger.
   * Optionally accepts a caller-propagated Prisma transaction client (C13-A).
   */
  enqueueRevocation(
    hostId: string,
    voucherId: string,
    reason: string,
    tx?: Prisma.TransactionClient,
  ): Promise<string>;
}
