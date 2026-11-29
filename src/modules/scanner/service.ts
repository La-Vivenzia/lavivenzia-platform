import { randomBytes, createHash } from "node:crypto";
import { hash } from "@node-rs/argon2";
import type { Prisma, PrismaClient, VoucherStatus } from "@/generated/prisma/client";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthenticatedError,
  ValidationError,
} from "@/lib/errors";
import { getTimingEqualisationHash, verifyPassword } from "@/modules/auth/password";
import type { KeyManagementServicePort } from "@/modules/voucher/ports";
import type { KmsKeyRegistryPort } from "@/modules/voucher/key-registry";
import { VOUCHER_DOMAIN_SEPARATION_PREFIX } from "@/modules/voucher/ports";
import { unpackQrPayload } from "@/modules/voucher/serializer";
import type {
  AuthenticateDeviceInput,
  DoorValidationPort,
  ScannerPublicKeyDTO,
  ScannerPublicKeysResponse,
  ShiftTokenPayload,
  ValidateAndRedeemResult,
  ValidateAndRedeemVoucherInput,
} from "./ports";

const ARGON2ID = 2;
const ARGON2_OPTIONS = {
  algorithm: ARGON2ID,
  memoryCost: 65_536, // 64 MiB
  timeCost: 3,
  parallelism: 4,
} as const;

/**
 * Hashes a 4- to 6-digit door PIN using Argon2id with RFC 9106 parameters.
 * Does not impose human password length restrictions (MIN_PASSWORD_LENGTH = 12).
 */
export async function hashDoorPin(pin: string): Promise<string> {
  if (!pin || typeof pin !== "string" || pin.trim().length === 0) {
    throw new ValidationError("PIN cannot be empty.");
  }
  return hash(pin, ARGON2_OPTIONS);
}

interface DeviceLockoutRecord {
  attempts: number;
  lockedUntil?: Date;
}

export interface InMemoryPartnerAccountRecord {
  readonly status:
    "INVITED" | "PENDING_ACTIVATION" | "ACTIVE" | "SUSPENDED" | "TERMINATED" | string;
  readonly doorPinHash: string | null;
  readonly doorPinFailedAttempts?: number;
  doorPinLockedUntil?: Date | null;
}

export interface DoorValidationServiceDeps {
  readonly db?: PrismaClient;
  readonly kms: KeyManagementServicePort;
  readonly registry?: KmsKeyRegistryPort;
  /**
   * Explicit flag indicating an isolated test environment (e.g. unit tests without live DB).
   * In-memory double is strictly rejected if this flag is false or omitted in production.
   */
  readonly isTestEnvironment?: boolean;
  readonly inMemoryPartnerAccounts?: Map<string, InMemoryPartnerAccountRecord>;
}

export class DoorValidationService implements DoorValidationPort {
  readonly #db?: PrismaClient;
  readonly #kms: KeyManagementServicePort;
  readonly #registry?: KmsKeyRegistryPort;
  readonly #isTestEnvironment: boolean;

  // In-memory fallback ledger (for mock unit tests where db is not configured and isTestEnvironment is true)
  readonly #deviceSecurityState = new Map<string, DeviceLockoutRecord>();
  readonly #inMemoryHostFailures = new Map<string, Date[]>();
  readonly #activeShiftTokens = new Map<string, ShiftTokenPayload>();
  readonly #inMemoryPartnerAccounts = new Map<string, InMemoryPartnerAccountRecord>();

  constructor(deps: DoorValidationServiceDeps) {
    this.#db = deps.db;
    this.#kms = deps.kms;
    this.#registry = deps.registry;
    this.#isTestEnvironment = deps.isTestEnvironment ?? process.env.NODE_ENV === "test";

    if (process.env.NODE_ENV === "production") {
      if (
        !this.#db ||
        !this.#db.doorDeviceLockout ||
        !this.#db.doorShiftSession ||
        !this.#db.doorHostAuthFailure ||
        typeof this.#db.$transaction !== "function"
      ) {
        throw new Error(
          "FATAL: DoorValidationService in production must be configured with a fully initialized PrismaClient supporting doorDeviceLockout, doorShiftSession, and doorHostAuthFailure. In-memory mode is strictly prohibited in production.",
        );
      }
      if (deps.inMemoryPartnerAccounts || deps.isTestEnvironment) {
        throw new Error(
          "FATAL: Test doubles and inMemoryPartnerAccounts are strictly prohibited in production.",
        );
      }
    }

    if (deps.inMemoryPartnerAccounts) {
      for (const [k, v] of deps.inMemoryPartnerAccounts) {
        this.#inMemoryPartnerAccounts.set(k, v);
      }
    }
  }

  registerTestPartnerAccount(hostId: string, account: InMemoryPartnerAccountRecord): void {
    this.#inMemoryPartnerAccounts.set(hostId, account);
  }

  seedTestHostFailures(hostId: string, failures: Date[]): void {
    this.#inMemoryHostFailures.set(hostId, [...failures]);
  }

  getTestHostFailures(hostId: string): Date[] {
    return [...(this.#inMemoryHostFailures.get(hostId) ?? [])];
  }

  async authenticateDoorDevice(input: AuthenticateDeviceInput): Promise<ShiftTokenPayload> {
    const { deviceId, pin, hostId } = input;
    if (!deviceId || !deviceId.trim()) {
      throw new ValidationError("deviceId cannot be empty.");
    }
    if (!pin || !pin.trim()) {
      throw new ValidationError("pin cannot be empty.");
    }
    if (!hostId || !hostId.trim()) {
      throw new ValidationError("hostId cannot be empty.");
    }

    const now = new Date();

    // PostgreSQL Durable Mode: Two-Phase Execution with Monotonic Lock Hierarchy
    if (
      this.#db?.doorDeviceLockout &&
      this.#db?.doorShiftSession &&
      this.#db?.doorHostAuthFailure &&
      typeof this.#db.$transaction === "function"
    ) {
      // ─────────────────────────────────────────────────────────────────────────────
      // PHASE A: Preliminary Read-Only Verification (No Database Locks Held)
      // ─────────────────────────────────────────────────────────────────────────────
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(hostId);
      if (!isUuid) {
        const dummyHash = await getTimingEqualisationHash();
        await verifyPassword(pin, dummyHash);
        throw new NotFoundError(`Host ${hostId} not found.`);
      }

      const host = await this.#db.host.findUnique({
        where: { id: hostId },
        select: {
          id: true,
          partnerAccount: {
            select: {
              id: true,
              status: true,
              doorPinHash: true,
              doorPinLockedUntil: true,
            },
          },
        },
      });

      if (!host) {
        const dummyHash = await getTimingEqualisationHash();
        await verifyPassword(pin, dummyHash);
        throw new NotFoundError(`Host ${hostId} not found.`);
      }

      const partner = host.partnerAccount;
      if (!partner) {
        const dummyHash = await getTimingEqualisationHash();
        await verifyPassword(pin, dummyHash);
        throw new UnauthenticatedError(
          `Door PIN authentication is not configured for host ${hostId}.`,
        );
      }

      const existingDeviceLockout = await this.#db.doorDeviceLockout.findUnique({
        where: { deviceId },
        select: { lockedUntil: true },
      });

      // Preliminary Lockout Check 1: Active Host Lockout
      // Invariant: Immediate rejection, NO Argon2id execution, NO failure event recorded, NO extension!
      if (partner.doorPinLockedUntil && partner.doorPinLockedUntil.getTime() > now.getTime()) {
        throw new UnauthenticatedError(
          `Host ${hostId} authentication is temporarily throttled until ${partner.doorPinLockedUntil.toISOString()} due to excessive failed attempts.`,
        );
      }

      // Preliminary Lockout Check 2: Active Device Lockout
      // Invariant: Immediate rejection, NO Argon2id execution
      if (
        existingDeviceLockout?.lockedUntil &&
        existingDeviceLockout.lockedUntil.getTime() > now.getTime()
      ) {
        throw new UnauthenticatedError(
          `Device ${deviceId} is locked out due to 5 failed PIN attempts. Lockout expires at ${existingDeviceLockout.lockedUntil.toISOString()}`,
        );
      }

      // Preliminary Partner Status Check
      if (partner.status !== "ACTIVE") {
        const dummyHash = await getTimingEqualisationHash();
        await verifyPassword(pin, dummyHash);
        throw new ForbiddenError(
          `Partner account for host ${hostId} is ${partner.status.toLowerCase()}. Authentication rejected.`,
        );
      }

      // Preliminary PIN Configuration Check
      if (!partner.doorPinHash) {
        const dummyHash = await getTimingEqualisationHash();
        await verifyPassword(pin, dummyHash);
        throw new UnauthenticatedError(
          `Door PIN authentication is not configured for host ${hostId}.`,
        );
      }

      // Cryptographic PIN verification via Argon2id (Zero DB locks held during computation)
      const phaseAHash = partner.doorPinHash;
      const isPinValid = await verifyPassword(pin, phaseAHash);

      // ─────────────────────────────────────────────────────────────────────────────
      // PHASE B: Transactional Settlement (Strict Monotonic Locking Hierarchy)
      // Level 1: Host/PartnerAccount -> Level 2: DeviceLockout -> Level 3: Event/Session
      // ─────────────────────────────────────────────────────────────────────────────
      const outcome = await this.#db.$transaction(async (tx: Prisma.TransactionClient) => {
        // 1. Level 1 Lock: PartnerAccount row lock
        const partnerRows = await tx.$queryRaw<
          {
            id: string;
            status: string;
            door_pin_hash: string | null;
            door_pin_locked_until: Date | null;
          }[]
        >`
          SELECT id, status, door_pin_hash, door_pin_locked_until
          FROM partner_accounts
          WHERE host_id = ${hostId}::uuid
          FOR UPDATE;
        `;

        if (partnerRows.length === 0) {
          return { kind: "HOST_NOT_FOUND" as const, hostId };
        }
        const lockedPartner = partnerRows[0]!;

        // 2. Level 2 Lock: DeviceLockout row lock
        await tx.$executeRaw`
          INSERT INTO door_device_lockouts (device_id, failed_attempts, locked_until, last_attempt_at, created_at, updated_at)
          VALUES (${deviceId}, 0, NULL, clock_timestamp(), clock_timestamp(), clock_timestamp())
          ON CONFLICT (device_id) DO NOTHING;
        `;

        const deviceRows = await tx.$queryRaw<
          { device_id: string; failed_attempts: number; locked_until: Date | null }[]
        >`
          SELECT device_id, failed_attempts, locked_until
          FROM door_device_lockouts
          WHERE device_id = ${deviceId}
          FOR UPDATE;
        `;
        const lockedDevice = deviceRows[0]!;

        // 3. Define authoritative PostgreSQL timestamp reference after acquiring locks
        const timeRows = await tx.$queryRaw<{ db_now: Date }[]>`
          SELECT clock_timestamp() AS db_now;
        `;
        const dbNow = timeRows[0]!.db_now;

        // 4. Revalidate under row locks:
        // 4a. Partner status
        if (lockedPartner.status !== "ACTIVE") {
          return { kind: "PARTNER_NOT_ACTIVE" as const, hostId, status: lockedPartner.status };
        }

        // 4b. Host lockout state (check if sibling device triggered host lockout during Argon2id)
        if (
          lockedPartner.door_pin_locked_until &&
          lockedPartner.door_pin_locked_until.getTime() > dbNow.getTime()
        ) {
          return {
            kind: "HOST_THROTTLED" as const,
            hostId,
            lockedUntil: lockedPartner.door_pin_locked_until,
          };
        }

        // 4c. Credential rotation check (was PIN hash updated while Argon2id was computing?)
        if (lockedPartner.door_pin_hash !== phaseAHash) {
          return { kind: "CREDENTIAL_SUPERSEDED" as const, hostId };
        }

        // 4d. Device lockout state (was device locked concurrently?)
        if (lockedDevice.locked_until && lockedDevice.locked_until.getTime() > dbNow.getTime()) {
          return {
            kind: "LOCKED_OUT" as const,
            deviceId,
            lockedUntil: lockedDevice.locked_until,
          };
        }

        // 5. Branch Settlement
        if (!isPinValid) {
          // BRANCH 1: Invalid PIN
          // 5.1 Insert failure event into door_host_auth_failures
          await tx.$executeRaw`
            INSERT INTO door_host_auth_failures (id, host_id, device_id, attempted_at)
            VALUES (gen_random_uuid(), ${hostId}::uuid, ${deviceId}, ${dbNow});
          `;

          // 5.2 Calculate rolling 15-minute failure count
          const cutoff = new Date(dbNow.getTime() - 15 * 60 * 1000);
          const countRows = await tx.$queryRaw<{ count: number }[]>`
            SELECT COUNT(*)::int AS count
            FROM door_host_auth_failures
            WHERE host_id = ${hostId}::uuid
              AND attempted_at >= ${cutoff};
          `;
          const failureCount = Number(countRows[0]?.count ?? 0);

          // 5.3 Update device lockout state
          const attempts = lockedDevice.failed_attempts + 1;
          let deviceLockedUntil: Date | null = null;
          if (attempts >= 5) {
            deviceLockedUntil = new Date(dbNow.getTime() + 30 * 60 * 1000);
            await tx.$executeRaw`
              UPDATE door_device_lockouts
              SET failed_attempts = ${attempts}, locked_until = ${deviceLockedUntil}, last_attempt_at = ${dbNow}, updated_at = ${dbNow}
              WHERE device_id = ${deviceId};
            `;
          } else {
            await tx.$executeRaw`
              UPDATE door_device_lockouts
              SET failed_attempts = ${attempts}, last_attempt_at = ${dbNow}, updated_at = ${dbNow}
              WHERE device_id = ${deviceId};
            `;
          }

          // 5.4 Check and activate host lockout if threshold >= 20
          if (failureCount >= 20) {
            const hostLockedUntil = new Date(dbNow.getTime() + 15 * 60 * 1000);
            await tx.$executeRaw`
              UPDATE partner_accounts
              SET door_pin_locked_until = ${hostLockedUntil}
              WHERE id = ${lockedPartner.id}::uuid;
            `;
          }

          if (attempts >= 5) {
            return {
              kind: "INVALID_PIN_FINAL" as const,
              deviceId,
              lockedUntil: deviceLockedUntil!,
            };
          }
          return { kind: "INVALID_PIN" as const, deviceId, attemptsRemaining: 5 - attempts };
        }

        // BRANCH 2: Valid PIN
        // 5.1 Reset device consecutive failures
        await tx.$executeRaw`
          UPDATE door_device_lockouts
          SET failed_attempts = 0, locked_until = NULL, last_attempt_at = ${dbNow}, updated_at = ${dbNow}
          WHERE device_id = ${deviceId};
        `;

        // Invariant: Do NEVER clear or shorten door_pin_locked_until on successful login!

        // 5.2 Create 8-hour shift session
        const rawToken = `shift_${randomBytes(24).toString("hex")}`;
        const tokenHash = createHash("sha256").update(rawToken).digest("hex");
        const expiresAt = new Date(dbNow.getTime() + 8 * 3600 * 1000);

        await tx.doorShiftSession.create({
          data: {
            tokenHash,
            deviceId,
            hostId,
            issuedAt: dbNow,
            expiresAt,
            isRevoked: false,
          },
        });

        return {
          kind: "SUCCESS" as const,
          payload: { token: rawToken, deviceId, hostId, issuedAt: dbNow, expiresAt },
        };
      });

      // Handle outcome outside transaction:
      switch (outcome.kind) {
        case "SUCCESS":
          this.#activeShiftTokens.set(outcome.payload.token, outcome.payload);
          return outcome.payload;
        case "HOST_NOT_FOUND":
          throw new NotFoundError(`Host ${outcome.hostId} not found.`);
        case "PARTNER_NOT_ACTIVE":
          throw new ForbiddenError(
            `Partner account for host ${outcome.hostId} is ${outcome.status.toLowerCase()}. Authentication rejected.`,
          );
        case "HOST_THROTTLED":
          throw new UnauthenticatedError(
            `Host ${outcome.hostId} authentication is temporarily throttled until ${outcome.lockedUntil.toISOString()} due to excessive failed attempts.`,
          );
        case "LOCKED_OUT":
          throw new UnauthenticatedError(
            `Device ${outcome.deviceId} is locked out due to 5 failed PIN attempts. Lockout expires at ${outcome.lockedUntil.toISOString()}`,
          );
        case "CREDENTIAL_SUPERSEDED":
          throw new UnauthenticatedError(
            `Door PIN credentials have changed. Please re-authenticate with the active PIN.`,
          );
        case "INVALID_PIN_FINAL":
          throw new UnauthenticatedError(
            `Invalid door PIN. Device ${outcome.deviceId} has reached 5 failed attempts and is locked out for 30 minutes.`,
          );
        case "INVALID_PIN":
          throw new UnauthenticatedError(
            `Invalid door PIN. ${outcome.attemptsRemaining} attempts remaining before 30-minute lockout.`,
          );
      }
    }

    // Fail Closed Invariant: In-memory mode is strictly prohibited outside isolated test environments
    if (!this.#isTestEnvironment) {
      throw new Error(
        "FATAL: Database persistence required for DoorValidationService. In-memory mode is strictly prohibited outside isolated test environments.",
      );
    }

    // ─────────────────────────────────────────────────────────────────────────────
    // In-Memory Test Double (strictly for unit tests when isTestEnvironment is true)
    // ─────────────────────────────────────────────────────────────────────────────
    const partner = this.#inMemoryPartnerAccounts.get(hostId);
    if (!partner) {
      const dummyHash = await getTimingEqualisationHash();
      await verifyPassword(pin, dummyHash);
      throw new NotFoundError(`Host ${hostId} not found.`);
    }

    // Pre-check 1: Active host lockout
    // Invariant: Immediate rejection, NO Argon2id execution, NO failure recorded, NO extension!
    if (partner.doorPinLockedUntil && partner.doorPinLockedUntil.getTime() > now.getTime()) {
      throw new UnauthenticatedError(
        `Host ${hostId} authentication is temporarily throttled until ${partner.doorPinLockedUntil.toISOString()} due to excessive failed attempts.`,
      );
    }

    // Pre-check 2: Active device lockout
    const state = this.#deviceSecurityState.get(deviceId) ?? { attempts: 0 };
    if (state.lockedUntil && state.lockedUntil.getTime() > now.getTime()) {
      throw new UnauthenticatedError(
        `Device ${deviceId} is locked out due to 5 failed PIN attempts. Lockout expires at ${state.lockedUntil.toISOString()}`,
      );
    }

    // Pre-check 3: Partner active status
    if (partner.status !== "ACTIVE") {
      const dummyHash = await getTimingEqualisationHash();
      await verifyPassword(pin, dummyHash);
      throw new ForbiddenError(
        `Partner account for host ${hostId} is ${partner.status.toLowerCase()}. Authentication rejected.`,
      );
    }

    // Pre-check 4: PIN configured
    if (!partner.doorPinHash) {
      const dummyHash = await getTimingEqualisationHash();
      await verifyPassword(pin, dummyHash);
      throw new UnauthenticatedError(
        `Door PIN authentication is not configured for host ${hostId}.`,
      );
    }

    // Cryptographic verification outside locks
    const phaseAHash = partner.doorPinHash;
    const isPinValid = await verifyPassword(pin, phaseAHash);

    // Revalidation:
    // Partner status
    const currentPartner = this.#inMemoryPartnerAccounts.get(hostId);
    if (!currentPartner || (currentPartner.status as string) !== "ACTIVE") {
      throw new ForbiddenError(
        `Partner account for host ${hostId} is ${(currentPartner?.status ?? "unknown").toLowerCase()}. Authentication rejected.`,
      );
    }
    // Host lockout
    if (partner.doorPinLockedUntil && partner.doorPinLockedUntil.getTime() > now.getTime()) {
      throw new UnauthenticatedError(
        `Host ${hostId} authentication is temporarily throttled until ${partner.doorPinLockedUntil.toISOString()} due to excessive failed attempts.`,
      );
    }
    // Credential changed
    if (partner.doorPinHash !== phaseAHash) {
      throw new UnauthenticatedError(
        `Door PIN credentials have changed. Please re-authenticate with the active PIN.`,
      );
    }
    // Device lockout
    if (state.lockedUntil && state.lockedUntil.getTime() > now.getTime()) {
      throw new UnauthenticatedError(
        `Device ${deviceId} is locked out due to 5 failed PIN attempts. Lockout expires at ${state.lockedUntil.toISOString()}`,
      );
    }

    if (!isPinValid) {
      // Record failure event for host
      const hostFailures = this.#inMemoryHostFailures.get(hostId) ?? [];
      hostFailures.push(now);
      this.#inMemoryHostFailures.set(hostId, hostFailures);

      // Rolling 15-minute window count
      const cutoff = now.getTime() - 15 * 60 * 1000;
      const recentFailures = hostFailures.filter((d) => d.getTime() >= cutoff);
      this.#inMemoryHostFailures.set(hostId, recentFailures);

      // Update device attempts
      state.attempts += 1;
      let deviceLockedUntil: Date | null = null;
      if (state.attempts >= 5) {
        deviceLockedUntil = new Date(now.getTime() + 30 * 60 * 1000);
        state.lockedUntil = deviceLockedUntil;
      }
      this.#deviceSecurityState.set(deviceId, state);

      // If recentFailures.length >= 20, lock host for 15 minutes
      if (recentFailures.length >= 20) {
        partner.doorPinLockedUntil = new Date(now.getTime() + 15 * 60 * 1000);
      }

      if (state.attempts >= 5) {
        throw new UnauthenticatedError(
          `Invalid door PIN. Device ${deviceId} has reached 5 failed attempts and is locked out for 30 minutes.`,
        );
      }
      throw new UnauthenticatedError(
        `Invalid door PIN. ${5 - state.attempts} attempts remaining before 30-minute lockout.`,
      );
    }

    // Success path:
    // Reset device failed attempts
    this.#deviceSecurityState.set(deviceId, { attempts: 0 });
    // Invariant: Do NOT clear or shorten active partner.doorPinLockedUntil!

    const token = `shift_${randomBytes(24).toString("hex")}`;
    const expiresAt = new Date(now.getTime() + 8 * 3600 * 1000);
    const payload: ShiftTokenPayload = {
      token,
      deviceId,
      hostId,
      issuedAt: now,
      expiresAt,
    };
    this.#activeShiftTokens.set(token, payload);
    return payload;
  }

  async validateShiftToken(token: string): Promise<ShiftTokenPayload> {
    if (!token || !token.trim()) {
      throw new UnauthenticatedError(
        "Missing door scanner shift session token. Please re-authenticate.",
      );
    }
    const cleanToken = token.trim();
    const now = new Date();

    // Check PostgreSQL durable sessions
    if (this.#db?.doorShiftSession) {
      const tokenHash = createHash("sha256").update(cleanToken).digest("hex");
      const session = await this.#db.doorShiftSession.findUnique({
        where: { tokenHash },
      });

      if (!session) {
        throw new UnauthenticatedError(
          "Invalid or expired door shift session token. Please re-authenticate.",
        );
      }

      if (session.isRevoked) {
        throw new UnauthenticatedError(
          "Door shift session has been revoked. Please re-authenticate.",
        );
      }

      if (session.expiresAt.getTime() <= now.getTime()) {
        throw new UnauthenticatedError(
          "Invalid or expired door shift session token. Please re-authenticate.",
        );
      }

      return {
        token: cleanToken,
        deviceId: session.deviceId,
        hostId: session.hostId,
        issuedAt: session.issuedAt,
        expiresAt: session.expiresAt,
      };
    }

    // In-memory fallback
    const shift = this.#activeShiftTokens.get(cleanToken);
    if (!shift || shift.expiresAt.getTime() <= now.getTime()) {
      throw new UnauthenticatedError(
        "Invalid or expired door shift session token. Please re-authenticate.",
      );
    }
    return shift;
  }

  async revokeShiftSession(token: string): Promise<void> {
    if (!token || !token.trim()) {
      throw new ValidationError("token cannot be empty.");
    }
    const cleanToken = token.trim();
    const now = new Date();

    if (this.#db?.doorShiftSession) {
      const tokenHash = createHash("sha256").update(cleanToken).digest("hex");
      await this.#db.doorShiftSession.updateMany({
        where: { tokenHash },
        data: {
          isRevoked: true,
          revokedAt: now,
        },
      });
    }

    this.#activeShiftTokens.delete(cleanToken);
  }

  async getPublicVerificationKeys(shiftToken: string): Promise<ScannerPublicKeysResponse> {
    // 1. Validate Shift Session Token (enforces 8-hour shift and rejects unauthenticated/expired callers)
    await this.validateShiftToken(shiftToken);

    // 2. Discover trusted verification keys
    const keys: ScannerPublicKeyDTO[] = [];

    // Source A: Durable Key Registry
    if (this.#registry) {
      try {
        const records = await this.#registry.listKeys();
        for (const record of records) {
          // Include only active and rotated verification keys; exclude revoked or provisioning keys
          if (record.status !== "ACTIVE" && record.status !== "ROTATED") {
            continue;
          }
          let base64Pub: string | undefined;
          if (record.publicKeyRaw) {
            base64Pub = Buffer.from(record.publicKeyRaw, "hex").toString("base64");
          } else if (record.publicKeySpki) {
            const der = Buffer.from(record.publicKeySpki, "base64");
            base64Pub = Buffer.from(der.subarray(der.length - 32)).toString("base64");
          } else {
            try {
              const info = await this.#kms.getPublicKey(record.kid);
              base64Pub = Buffer.from(info.publicKeyRaw).toString("base64");
            } catch {
              continue;
            }
          }

          keys.push({
            kid: record.kid,
            algorithm: "Ed25519",
            publicKey: base64Pub,
            status: record.status as "ACTIVE" | "ROTATED",
            createdAt: record.createdAt ? record.createdAt.toISOString() : undefined,
          });
        }
      } catch {
        // Fall through to KMS adapter sources if registry lookup encounters an error
      }
    }

    // Source B: KMS Adapter listPublicKeys()
    if (keys.length === 0 && typeof this.#kms.listPublicKeys === "function") {
      try {
        const kmsKeys = await this.#kms.listPublicKeys();
        for (const k of kmsKeys) {
          if (k.status !== "ACTIVE" && k.status !== "ROTATED") {
            continue;
          }
          keys.push({
            kid: k.keyId,
            algorithm: "Ed25519",
            publicKey: Buffer.from(k.publicKeyRaw).toString("base64"),
            status: k.status,
            createdAt: k.createdAt ? new Date(k.createdAt).toISOString() : undefined,
          });
        }
      } catch {
        // Fall through to active key fallback
      }
    }

    // Source C: Active Key from KMS Adapter
    if (keys.length === 0) {
      try {
        const activeKid = this.#kms.getActiveKeyId();
        const pub = await this.#kms.getPublicKey(activeKid);
        if (pub.status === "ACTIVE" || pub.status === "ROTATED") {
          keys.push({
            kid: pub.keyId,
            algorithm: "Ed25519",
            publicKey: Buffer.from(pub.publicKeyRaw).toString("base64"),
            status: pub.status,
            createdAt: pub.createdAt ? new Date(pub.createdAt).toISOString() : undefined,
          });
        }
      } catch {
        // Return empty keys list if no keys are reachable
      }
    }

    return {
      version: 1,
      algorithm: "Ed25519",
      keys,
    };
  }

  async validateAndRedeemVoucher(
    input: ValidateAndRedeemVoucherInput,
  ): Promise<ValidateAndRedeemResult> {
    const now = new Date();

    // 1. Validate Shift Session Token (durable PostgreSQL or in-memory)
    const shift = await this.validateShiftToken(input.shiftToken);

    // 2. Authoritative Device Identity Binding
    if (input.deviceId && input.deviceId !== shift.deviceId) {
      throw new ForbiddenError(
        `Device identity mismatch: request device "${input.deviceId}" does not match authenticated shift session "${shift.deviceId}".`,
      );
    }
    const authoritativeDeviceId = shift.deviceId;

    // 3. Enforce 8-Hour Offline Stale Scanner Lockout and Clock Skew
    if (input.isOfflineSync && input.offlineScannedAt) {
      if (input.offlineScannedAt.getTime() > now.getTime() + 60_000) {
        throw new ValidationError("Invalid offlineScannedAt: timestamp cannot be in the future.");
      }
      const elapsedSinceScan = now.getTime() - input.offlineScannedAt.getTime();
      if (elapsedSinceScan > 8 * 3600 * 1000) {
        throw new ValidationError(
          "Stale scanner lockout: offline scans older than 8 hours cannot be synchronized.",
        );
      }
    }

    // 4. Unpack Mobile QR Payload
    const unpacked = unpackQrPayload(input.qrPayload);
    const { keyId, canonicalJson, signatureBytes, claims } = unpacked;

    // 5. Verify KMS Key Status
    const keyInfo = await this.#kms.getPublicKey(keyId);
    if (keyInfo.status === "REVOKED") {
      throw new ValidationError(`Voucher rejected: KMS signing key ${keyId} has been revoked.`);
    }

    // 6. Verify Cryptographic PureEd25519 Signature
    const canonicalMessageBytes = Buffer.from(
      `${VOUCHER_DOMAIN_SEPARATION_PREFIX}${canonicalJson}`,
      "utf8",
    );

    const isSigValid = await this.#kms.verify({
      keyId,
      message: canonicalMessageBytes,
      signature: signatureBytes,
    });

    if (!isSigValid) {
      throw new ValidationError(
        "Voucher cryptographic signature verification failed. Possible payload tampering.",
      );
    }

    // 7. Check Expiration Timestamp
    const voucherExpiresAt = new Date(claims.expiresAt);
    if (voucherExpiresAt.getTime() <= now.getTime()) {
      throw new ValidationError(
        `Voucher expired at ${claims.expiresAt}. Current time is ${now.toISOString()}.`,
      );
    }

    // 8. Atomic Concurrency Guard & State Transition (Structured Outcome with Guaranteed Audit Persistence)
    if (!this.#db) {
      throw new Error("Database persistence is required for voucher validation and redemption.");
    }
    const outcome = await this.#db.$transaction(async (tx: Prisma.TransactionClient) => {
      const lockedRows = await tx.$queryRaw<
        {
          voucher_id: string;
          booking_id: string;
          voucher_status: string;
          voucher_expires_at: Date;
          host_id: string;
          booking_reference: string;
          guest_count: number;
        }[]
      >`
        SELECT 
          v.id AS voucher_id,
          v.booking_id,
          v.status AS voucher_status,
          v.expires_at AS voucher_expires_at,
          e.host_id,
          b.booking_reference,
          b.guest_count
        FROM vouchers v
        JOIN bookings b ON b.id = v.booking_id
        JOIN experiences e ON e.id = b.experience_id
        WHERE v.id = ${claims.voucherId}::uuid
        FOR UPDATE OF v;
      `;

      if (lockedRows.length === 0) {
        return { kind: "NOT_FOUND" as const, voucherId: claims.voucherId };
      }

      const locked = lockedRows[0]!;

      // Check Tenant Boundary
      if (locked.host_id !== shift.hostId) {
        await tx.redemptionLog.create({
          data: {
            voucherId: locked.voucher_id,
            scannerUserId: input.scannerUserId,
            deviceId: authoritativeDeviceId,
            ipAddress: input.ipAddress || null,
            userAgent: input.userAgent || null,
            isOfflineSync: input.isOfflineSync ?? false,
            offlineScannedAt: input.offlineScannedAt ?? null,
            resultStatus: "REJECTED",
            rawPayload: null, // Privacy
            failureReason: "Cross-tenant redemption attempt: voucher belongs to a different host",
          },
        });
        return {
          kind: "TENANT_MISMATCH" as const,
          voucherHostId: locked.host_id,
          scannerHostId: shift.hostId,
        };
      }

      // Handle Revoked Voucher
      if (locked.voucher_status === "REVOKED") {
        await tx.redemptionLog.create({
          data: {
            voucherId: locked.voucher_id,
            scannerUserId: input.scannerUserId,
            deviceId: authoritativeDeviceId,
            ipAddress: input.ipAddress || null,
            userAgent: input.userAgent || null,
            isOfflineSync: input.isOfflineSync ?? false,
            offlineScannedAt: input.offlineScannedAt ?? null,
            resultStatus: "REJECTED",
            rawPayload: null,
            failureReason: "Voucher has been revoked and cannot be redeemed.",
          },
        });
        return { kind: "REVOKED_VOUCHER" as const, voucherId: locked.voucher_id };
      }

      // Handle Multi-Scanner Conflict or Double Spend
      if (locked.voucher_status === "REDEEMED") {
        const failureReason = input.isOfflineSync
          ? "Multi-scanner race condition during post-offline synchronization"
          : "Voucher has already been redeemed";
        const resultStatus: VoucherStatus = input.isOfflineSync ? "CONFLICT" : "REJECTED";

        await tx.redemptionLog.create({
          data: {
            voucherId: locked.voucher_id,
            scannerUserId: input.scannerUserId,
            deviceId: authoritativeDeviceId,
            ipAddress: input.ipAddress || null,
            userAgent: input.userAgent || null,
            isOfflineSync: input.isOfflineSync ?? false,
            offlineScannedAt: input.offlineScannedAt ?? null,
            resultStatus,
            rawPayload: null,
            failureReason,
          },
        });
        return {
          kind: "ALREADY_REDEEMED" as const,
          isOfflineSync: Boolean(input.isOfflineSync),
          failureReason,
          voucherId: locked.voucher_id,
        };
      }

      if (locked.voucher_status !== "ISSUED") {
        await tx.redemptionLog.create({
          data: {
            voucherId: locked.voucher_id,
            scannerUserId: input.scannerUserId,
            deviceId: authoritativeDeviceId,
            ipAddress: input.ipAddress || null,
            userAgent: input.userAgent || null,
            isOfflineSync: input.isOfflineSync ?? false,
            offlineScannedAt: input.offlineScannedAt ?? null,
            resultStatus: "REJECTED",
            rawPayload: null,
            failureReason: `Voucher cannot be redeemed from status ${locked.voucher_status}`,
          },
        });
        return { kind: "INVALID_STATUS" as const, status: locked.voucher_status };
      }

      // 9. Burn Voucher to REDEEMED
      await tx.voucher.update({
        where: { id: locked.voucher_id },
        data: {
          status: "REDEEMED",
          redeemedAt: now,
        },
      });

      // 10. Update Attendance Record to ATTENDED
      await tx.attendance.upsert({
        where: { bookingId: locked.booking_id },
        create: {
          bookingId: locked.booking_id,
          guestCount: claims.guestCount,
          status: "ATTENDED",
          attendedAt: now,
        },
        update: {
          status: "ATTENDED",
          attendedAt: now,
          guestCount: claims.guestCount,
        },
      });

      // 11. Append to RedemptionLog Audit Trail (raw_payload = null for privacy)
      await tx.redemptionLog.create({
        data: {
          voucherId: locked.voucher_id,
          scannerUserId: input.scannerUserId,
          deviceId: authoritativeDeviceId,
          ipAddress: input.ipAddress || null,
          userAgent: input.userAgent || null,
          isOfflineSync: input.isOfflineSync ?? false,
          offlineScannedAt: input.offlineScannedAt ?? null,
          resultStatus: "REDEEMED",
          rawPayload: null,
        },
      });

      return {
        kind: "SUCCESS" as const,
        result: {
          success: true,
          voucherId: locked.voucher_id,
          bookingId: locked.booking_id,
          bookingReference: claims.bookingReference,
          guestCount: claims.guestCount,
          status: "REDEEMED" as const,
          admittedAt: now,
        },
      };
    });

    // Handle outcome outside transaction (rejection audit records are durably committed):
    switch (outcome.kind) {
      case "SUCCESS":
        return outcome.result;
      case "NOT_FOUND":
        throw new NotFoundError(`Voucher ${outcome.voucherId} not found in database.`);
      case "TENANT_MISMATCH":
        throw new ForbiddenError(
          `Cross-tenant redemption prohibited: voucher belongs to host "${outcome.voucherHostId}", but scanner is authorized for host "${outcome.scannerHostId}".`,
        );
      case "REVOKED_VOUCHER":
        throw new ValidationError("Voucher has been revoked and cannot be redeemed.");
      case "ALREADY_REDEEMED":
        throw new ConflictError(outcome.failureReason);
      case "INVALID_STATUS":
        throw new ValidationError(`Voucher cannot be redeemed from status ${outcome.status}`);
    }
  }
}
