/**
 * LA-12 Phase 2 Sprint 4: Door Scanner & Attendance Validation Ports
 *
 * Implements Stage 4.0.13:
 * - 4-digit PIN verification with 5-attempt threshold and 30-minute lockout
 * - 8-hour shift session tokens
 * - 8-hour offline stale scanner lockout
 * - PureEd25519 signature verification against KMS public keys
 * - Double-spend protection with FOR UPDATE row locks
 * - Post-offline multi-scanner conflict detection
 * - Append-only RedemptionLog audit trail
 */

export interface AuthenticateDeviceInput {
  readonly deviceId: string;
  readonly pin: string;
  readonly hostId: string;
}

export interface ShiftTokenPayload {
  readonly token: string;
  readonly deviceId: string;
  readonly hostId: string;
  readonly issuedAt: Date;
  readonly expiresAt: Date;
}

export interface ValidateAndRedeemVoucherInput {
  readonly shiftToken: string;
  readonly qrPayload: string;
  readonly deviceId?: string;
  readonly scannerUserId?: string;
  readonly ipAddress?: string;
  readonly userAgent?: string;
  readonly isOfflineSync?: boolean;
  readonly offlineScannedAt?: Date;
}

export interface ValidateAndRedeemResult {
  readonly success: boolean;
  readonly voucherId: string;
  readonly bookingId: string;
  readonly bookingReference: string;
  readonly guestCount: number;
  readonly status: "REDEEMED" | "CONFLICT" | "REJECTED";
  readonly admittedAt: Date;
}

export interface ScannerPublicKeyDTO {
  readonly kid: string;
  readonly algorithm: string;
  readonly publicKey: string;
  readonly status: "ACTIVE" | "ROTATED";
  readonly createdAt?: string;
}

export interface ScannerPublicKeysResponse {
  readonly version: 1;
  readonly algorithm: "Ed25519";
  readonly keys: ScannerPublicKeyDTO[];
}

export interface DoorValidationPort {
  /**
   * Authenticates a physical venue door scanner using device ID and 4-digit PIN.
   * Enforces 5 failed attempts -> 30 minute lockout.
   */
  authenticateDoorDevice(input: AuthenticateDeviceInput): Promise<ShiftTokenPayload>;

  /**
   * Validates shift token, verifies Ed25519 cryptographic signature, checks revocation,
   * locks voucher FOR UPDATE, burns voucher to REDEEMED, and updates Attendance.
   */
  validateAndRedeemVoucher(
    input: ValidateAndRedeemVoucherInput,
  ): Promise<ValidateAndRedeemResult>;

  /**
   * Validates an 8-hour door shift session token.
   * Throws UnauthenticatedError if token is missing, invalid or expired.
   */
  validateShiftToken(token: string): Promise<ShiftTokenPayload>;

  /**
   * Retrieves trusted public verification keys for authorized door scanners.
   * Exposes only public verification material; private keys and KMS credentials are never returned.
   */
  getPublicVerificationKeys(shiftToken: string): Promise<ScannerPublicKeysResponse>;

  /**
   * Explicitly revokes an active door scanner shift session across all application instances.
   */
  revokeShiftSession(token: string): Promise<void>;
}
