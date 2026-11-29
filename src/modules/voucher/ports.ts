/**
 * LA-12 Phase 2 Sprint 4: Cryptographic Voucher Domain Types and Ports
 *
 * Implements RFC 8785 Canonical JCS Serialization, PureEd25519 signing payload,
 * key identifier lookup, and voucher replacement lifecycles.
 */

export const VOUCHER_DOMAIN_SEPARATION_PREFIX = "LV_VOUCHER_V1:";

export interface VoucherClaimsPayload {
  readonly voucherId: string;
  readonly bookingId: string;
  readonly bookingReference: string;
  readonly experienceId: string;
  readonly slotId: string;
  readonly guestCount: number;
  readonly travellerEmail: string;
  readonly issuedAt: string; // ISO 8601 UTC
  readonly expiresAt: string; // ISO 8601 UTC (slot.endsAt + 120 minutes)
}

export interface SignedVoucherResult {
  readonly voucherId: string;
  readonly bookingId: string;
  readonly keyId: string;
  readonly qrPayload: string;
  readonly signatureHex: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
  readonly claims: VoucherClaimsPayload;
}

export type KeyStatus = "ACTIVE" | "ROTATED" | "REVOKED";

export interface PublicKeyInfo {
  readonly keyId: string;
  readonly publicKeyRaw: Uint8Array;
  readonly status: KeyStatus;
  readonly createdAt: Date;
  readonly rotatedAt?: Date;
  readonly revokedAt?: Date;
}

export interface KeyManagementServicePort {
  /**
   * Signs a binary message digest using Ed25519 (ED25519_RAW).
   */
  sign(input: {
    readonly keyId: string;
    readonly message: Uint8Array;
  }): Promise<{
    readonly signature: Uint8Array;
    readonly keyId: string;
    readonly algorithm: string;
  }>;

  /**
   * Verifies an Ed25519 signature over message bytes using the designated keyId.
   */
  verify(input: {
    readonly keyId: string;
    readonly message: Uint8Array;
    readonly signature: Uint8Array;
  }): Promise<boolean>;

  /**
   * Retrieves public key details by key ID.
   */
  getPublicKey(keyId: string): Promise<PublicKeyInfo>;

  /**
   * Rotates an active key, generating a new active key and marking the old as ROTATED.
   */
  rotateKey(currentKeyId: string): Promise<{ readonly newKeyId: string }>;

  /**
   * Revokes a compromised key, marking it as REVOKED so scanners and verifiers reject it.
   */
  revokeKey(keyId: string, reason: string): Promise<void>;

  /**
   * Returns currently active key identifier used for signing.
   */
  getActiveKeyId(): string;

  /**
   * Lists known public verification keys (including active and rotated keys).
   * Used for scanner public-key discovery.
   */
  listPublicKeys?(): Promise<PublicKeyInfo[]>;
}

export interface VoucherIssuancePort {
  /**
   * Idempotently issues a cryptographically signed Ed25519 voucher for a confirmed booking.
   */
  issueVoucherForConfirmedBooking(bookingId: string): Promise<SignedVoucherResult>;

  /**
   * Revokes an existing voucher for a cancelled or invalidated booking, updating its status to REVOKED
   * and enqueuing the revocation into Host VRL Option C outbox.
   */
  revokeVoucher(
    bookingId: string,
    reason: string,
  ): Promise<{
    readonly revokedVoucherId: string;
    readonly status: string;
  }>;

  /**
   * Option C linear replacement: revokes current active voucher and mints a successor voucher,
   * maintaining the immutable predecessor/successor chain and enqueuing revocation in VRL.
   */
  replaceVoucher(
    bookingId: string,
    reason: string,
  ): Promise<{
    readonly revokedVoucherId: string;
    readonly newVoucher: SignedVoucherResult;
  }>;

  /**
   * Looks up a voucher by its ID.
   */
  getVoucherById(voucherId: string): Promise<{
    readonly id: string;
    readonly bookingId: string;
    readonly keyId: string;
    readonly qrPayload: string;
    readonly signature: string;
    readonly status: string;
    readonly expiresAt: Date;
    readonly issuedAt: Date;
  } | null>;
}
