import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";

export type KmsKeyStatus = "PROVISIONING" | "ACTIVE" | "ROTATED" | "REVOKED";

export interface DurableKeyRecord {
  readonly id: string;
  readonly kid: string;
  readonly kmsArn: string;
  readonly keySpec: string;
  readonly signingAlgorithm: string;
  readonly publicKeySpki?: string | null;
  readonly publicKeyRaw?: string | null;
  readonly publicKeyFingerprint?: string | null;
  readonly status: KmsKeyStatus;
  readonly isActive: boolean;
  readonly createdAt: Date;
  readonly activatedAt?: Date | null;
  readonly rotatedAt?: Date | null;
  readonly revokedAt?: Date | null;
  readonly revocationReason?: string | null;
  readonly updatedAt: Date;
}

export interface RegisterKeyInput {
  readonly kid: string;
  readonly kmsArn: string;
  readonly keySpec?: string;
  readonly signingAlgorithm?: string;
  readonly status?: KmsKeyStatus;
  readonly isActive?: boolean;
  readonly publicKeySpki?: string;
  readonly publicKeyRaw?: string;
  readonly publicKeyFingerprint?: string;
}

export interface KmsKeyRegistryPort {
  getKeyByKid(kid: string): Promise<DurableKeyRecord | null>;
  getActiveKey(): Promise<DurableKeyRecord | null>;
  listKeys(): Promise<DurableKeyRecord[]>;
  registerKey(input: RegisterKeyInput): Promise<DurableKeyRecord>;
  activateKey(kid: string): Promise<DurableKeyRecord>;
  rotateKey(
    currentKid: string,
    newKey: {
      readonly kid: string;
      readonly kmsArn: string;
      readonly keySpec?: string;
      readonly signingAlgorithm?: string;
      readonly publicKeySpki?: string;
      readonly publicKeyRaw?: string;
      readonly publicKeyFingerprint?: string;
    },
  ): Promise<{ readonly oldKey: DurableKeyRecord; readonly newKey: DurableKeyRecord }>;
  revokeKey(kid: string, reason: string): Promise<DurableKeyRecord>;
  updatePublicKey(
    kid: string,
    data: {
      readonly publicKeySpki: string;
      readonly publicKeyRaw: string;
      readonly publicKeyFingerprint: string;
    },
  ): Promise<void>;
  recoverOrCompleteRotation(kid: string): Promise<DurableKeyRecord>;
}

/**
 * Computes a standardized SHA-256 cryptographic fingerprint over DER SPKI public key bytes.
 */
export function computePublicKeyFingerprint(spkiDer: Uint8Array | Buffer): string {
  return createHash("sha256").update(spkiDer).digest("hex");
}

/**
 * PostgreSQL/Prisma implementation of the durable shared KMS key registry.
 *
 * Guarantees:
 * - kid uniqueness (Prisma unique constraint).
 * - Exactly one active signing key (PostgreSQL partial unique index idx_kms_key_records_single_active).
 * - Concurrency control via row-level locks (SELECT FOR UPDATE).
 * - Full audit history across application restarts.
 */
export class PrismaKmsKeyRegistry implements KmsKeyRegistryPort {
  readonly #db: PrismaClient;

  constructor(db: PrismaClient) {
    this.#db = db;
  }

  async getKeyByKid(kid: string): Promise<DurableKeyRecord | null> {
    const record = await this.#db.kmsKeyRecord.findUnique({
      where: { kid },
    });
    if (!record) return null;
    return this.#mapRecord(record);
  }

  async getActiveKey(): Promise<DurableKeyRecord | null> {
    const record = await this.#db.kmsKeyRecord.findFirst({
      where: { isActive: true },
    });
    if (!record) return null;
    return this.#mapRecord(record);
  }

  async listKeys(): Promise<DurableKeyRecord[]> {
    const records = await this.#db.kmsKeyRecord.findMany({
      orderBy: { createdAt: "asc" },
    });
    return records.map((r) => this.#mapRecord(r));
  }

  async registerKey(input: RegisterKeyInput): Promise<DurableKeyRecord> {
    const { kid, kmsArn } = input;
    if (!kid || !kid.trim()) {
      throw new ValidationError("kid cannot be empty");
    }
    if (!kmsArn || !kmsArn.trim()) {
      throw new ValidationError("kmsArn cannot be empty");
    }

    const existing = await this.#db.kmsKeyRecord.findUnique({
      where: { kid },
    });

    if (existing) {
      if (existing.kmsArn !== kmsArn) {
        throw new ConflictError(
          `KMS Key mapping conflict: kid "${kid}" is already registered with ARN "${existing.kmsArn}". Accidental reassignment to "${kmsArn}" is prevented.`,
          { kid, existingArn: existing.kmsArn, requestedArn: kmsArn },
        );
      }
      return this.#mapRecord(existing);
    }

    const status = input.status ?? "ACTIVE";
    const isActive = Boolean(input.isActive);

    const created = await this.#db.$transaction(async (tx: Prisma.TransactionClient) => {
      if (isActive) {
        // Enforce exactly one active key: deactivate any existing active key
        await tx.kmsKeyRecord.updateMany({
          where: { isActive: true },
          data: { isActive: false, status: "ROTATED", rotatedAt: new Date() },
        });
      }

      return tx.kmsKeyRecord.create({
        data: {
          kid,
          kmsArn,
          keySpec: input.keySpec ?? "ECC_NIST_EDWARDS25519",
          signingAlgorithm: input.signingAlgorithm ?? "ED25519_SHA_512",
          status,
          isActive,
          activatedAt: isActive ? new Date() : null,
          publicKeySpki: input.publicKeySpki,
          publicKeyRaw: input.publicKeyRaw,
          publicKeyFingerprint: input.publicKeyFingerprint,
        },
      });
    });

    return this.#mapRecord(created);
  }

  async activateKey(kid: string): Promise<DurableKeyRecord> {
    const record = await this.#db.kmsKeyRecord.findUnique({
      where: { kid },
    });
    if (!record) {
      throw new NotFoundError(`KMS Key record "${kid}" not found for activation`);
    }

    if (record.status === "REVOKED") {
      throw new ConflictError(`Cannot activate revoked key "${kid}"`);
    }

    const updated = await this.#db.$transaction(async (tx: Prisma.TransactionClient) => {
      // 1. Deactivate existing active key
      await tx.kmsKeyRecord.updateMany({
        where: { isActive: true, kid: { not: kid } },
        data: { isActive: false, status: "ROTATED", rotatedAt: new Date() },
      });

      // 2. Activate target key
      return tx.kmsKeyRecord.update({
        where: { kid },
        data: {
          isActive: true,
          status: "ACTIVE",
          activatedAt: new Date(),
        },
      });
    });

    return this.#mapRecord(updated);
  }

  async rotateKey(
    currentKid: string,
    newKey: {
      readonly kid: string;
      readonly kmsArn: string;
      readonly keySpec?: string;
      readonly signingAlgorithm?: string;
      readonly publicKeySpki?: string;
      readonly publicKeyRaw?: string;
      readonly publicKeyFingerprint?: string;
    },
  ): Promise<{ readonly oldKey: DurableKeyRecord; readonly newKey: DurableKeyRecord }> {
    return this.#db.$transaction(async (tx: Prisma.TransactionClient) => {
      // Step 1: Concurrency row-lock on current active key
      const lockedRows = await tx.$queryRaw<
        Array<{ id: string; kid: string; status: string; is_active: boolean }>
      >`
        SELECT id, kid, status, is_active FROM public.kms_key_records
        WHERE kid = ${currentKid}
        FOR UPDATE
      `;

      if (!lockedRows[0] || !lockedRows[0].is_active) {
        throw new ConflictError(
          `KMS key "${currentKid}" is not currently active or is concurrently being rotated (status: ${lockedRows[0]?.status ?? "NOT_FOUND"})`,
        );
      }

      // Step 2: Mark current active key as ROTATED and clear is_active
      const now = new Date();
      const oldRecord = await tx.kmsKeyRecord.update({
        where: { kid: currentKid },
        data: {
          status: "ROTATED",
          isActive: false,
          rotatedAt: now,
        },
      });

      // Step 3: Insert or promote new key as ACTIVE and is_active = true
      const newRecord = await tx.kmsKeyRecord.upsert({
        where: { kid: newKey.kid },
        update: {
          kmsArn: newKey.kmsArn,
          keySpec: newKey.keySpec ?? "ECC_NIST_EDWARDS25519",
          signingAlgorithm: newKey.signingAlgorithm ?? "ED25519_SHA_512",
          status: "ACTIVE",
          isActive: true,
          activatedAt: now,
          ...(newKey.publicKeySpki ? { publicKeySpki: newKey.publicKeySpki } : {}),
          ...(newKey.publicKeyRaw ? { publicKeyRaw: newKey.publicKeyRaw } : {}),
          ...(newKey.publicKeyFingerprint
            ? { publicKeyFingerprint: newKey.publicKeyFingerprint }
            : {}),
        },
        create: {
          kid: newKey.kid,
          kmsArn: newKey.kmsArn,
          keySpec: newKey.keySpec ?? "ECC_NIST_EDWARDS25519",
          signingAlgorithm: newKey.signingAlgorithm ?? "ED25519_SHA_512",
          status: "ACTIVE",
          isActive: true,
          activatedAt: now,
          publicKeySpki: newKey.publicKeySpki,
          publicKeyRaw: newKey.publicKeyRaw,
          publicKeyFingerprint: newKey.publicKeyFingerprint,
        },
      });

      return {
        oldKey: this.#mapRecord(oldRecord),
        newKey: this.#mapRecord(newRecord),
      };
    });
  }

  async revokeKey(kid: string, reason: string): Promise<DurableKeyRecord> {
    const record = await this.#db.kmsKeyRecord.findUnique({
      where: { kid },
    });
    if (!record) {
      throw new NotFoundError(`KMS Key record "${kid}" not found for revocation`);
    }

    const updated = await this.#db.kmsKeyRecord.update({
      where: { kid },
      data: {
        status: "REVOKED",
        isActive: false,
        revokedAt: new Date(),
        revocationReason: reason,
      },
    });

    return this.#mapRecord(updated);
  }

  async updatePublicKey(
    kid: string,
    data: {
      readonly publicKeySpki: string;
      readonly publicKeyRaw: string;
      readonly publicKeyFingerprint: string;
    },
  ): Promise<void> {
    await this.#db.kmsKeyRecord.update({
      where: { kid },
      data: {
        publicKeySpki: data.publicKeySpki,
        publicKeyRaw: data.publicKeyRaw,
        publicKeyFingerprint: data.publicKeyFingerprint,
      },
    });
  }

  async recoverOrCompleteRotation(kid: string): Promise<DurableKeyRecord> {
    const record = await this.#db.kmsKeyRecord.findUnique({
      where: { kid },
    });
    if (!record) {
      throw new NotFoundError(`KMS Key record "${kid}" not found for rotation recovery`);
    }

    if (record.status === "ACTIVE") {
      return this.#mapRecord(record);
    }

    if (record.status !== "PROVISIONING") {
      return this.#mapRecord(record);
    }

    return this.activateKey(kid);
  }

  #mapRecord(r: {
    id: string;
    kid: string;
    kmsArn: string;
    keySpec: string;
    signingAlgorithm: string;
    publicKeySpki: string | null;
    publicKeyRaw: string | null;
    publicKeyFingerprint: string | null;
    status: string;
    isActive: boolean;
    createdAt: Date;
    activatedAt?: Date | null;
    rotatedAt?: Date | null;
    revokedAt?: Date | null;
    revocationReason?: string | null;
    updatedAt: Date;
  }): DurableKeyRecord {
    return {
      id: r.id,
      kid: r.kid,
      kmsArn: r.kmsArn,
      keySpec: r.keySpec,
      signingAlgorithm: r.signingAlgorithm,
      publicKeySpki: r.publicKeySpki,
      publicKeyRaw: r.publicKeyRaw,
      publicKeyFingerprint: r.publicKeyFingerprint,
      status: r.status as KmsKeyStatus,
      isActive: r.isActive,
      createdAt: r.createdAt,
      activatedAt: r.activatedAt,
      rotatedAt: r.rotatedAt,
      revokedAt: r.revokedAt,
      revocationReason: r.revocationReason,
      updatedAt: r.updatedAt,
    };
  }
}
