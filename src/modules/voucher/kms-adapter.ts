import { createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import {
  CreateAliasCommand,
  CreateKeyCommand,
  DescribeKeyCommand,
  DisableKeyCommand,
  GetPublicKeyCommand,
  KeyState,
  KeySpec,
  KeyUsageType,
  KMSClient,
  MessageType,
  SignCommand,
  SigningAlgorithmSpec,
  UpdateAliasCommand,
  VerifyCommand,
  type KeyMetadata,
} from "@aws-sdk/client-kms";
import {
  ConflictError,
  NotFoundError,
  ProviderTimeoutError,
  ProviderUnavailableError,
  UnauthenticatedError,
  ValidationError,
} from "@/lib/errors";
import type { KeyManagementServicePort, KeyStatus, PublicKeyInfo } from "./ports";
import type { DurableKeyRecord, KmsKeyRegistryPort } from "./key-registry";
import { computePublicKeyFingerprint } from "./key-registry";

interface KeyRecord {
  readonly keyId: string;
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
  readonly publicKeyRaw: Uint8Array;
  status: KeyStatus;
  readonly createdAt: Date;
  rotatedAt?: Date;
  revokedAt?: Date;
  revocationReason?: string;
}

/**
 * Local PureEd25519 KMS Adapter (for local development, CI and integration testing).
 *
 * Implements strict RFC 8032 Ed25519 signing and verification with key rotation
 * and revocation controls. Private keys are securely encapsulated.
 */
export class LocalEd25519KmsAdapter implements KeyManagementServicePort {
  readonly #keys = new Map<string, KeyRecord>();
  #activeKeyId: string;

  constructor(initialKeyId = "local-kms-ed25519-v1") {
    this.#activeKeyId = initialKeyId;
    this.#generateAndStoreKey(initialKeyId);
  }

  #generateAndStoreKey(keyId: string): KeyRecord {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const rawPub = publicKey.export({ type: "spki", format: "der" });
    // PureEd25519 public keys in DER SPKI format have the last 32 bytes as the raw public key
    const publicKeyRaw = new Uint8Array(rawPub.subarray(rawPub.length - 32));

    const record: KeyRecord = {
      keyId,
      privateKey,
      publicKey,
      publicKeyRaw,
      status: "ACTIVE",
      createdAt: new Date(),
    };

    this.#keys.set(keyId, record);
    return record;
  }

  getActiveKeyId(): string {
    return this.#activeKeyId;
  }

  async sign(input: { readonly keyId: string; readonly message: Uint8Array }): Promise<{
    readonly signature: Uint8Array;
    readonly keyId: string;
    readonly algorithm: string;
  }> {
    const key = this.#keys.get(input.keyId);
    if (!key) {
      throw new NotFoundError(`KMS Key ${input.keyId} not found`);
    }

    if (key.status === "REVOKED") {
      throw new UnauthenticatedError(
        `Cannot sign with revoked key ${input.keyId}: ${key.revocationReason}`,
      );
    }

    // PureEd25519 sign: algorithm is null when passing Ed25519 KeyObject in Node.js
    const signature = sign(null, Buffer.from(input.message), key.privateKey);

    return {
      signature: new Uint8Array(signature),
      keyId: input.keyId,
      algorithm: "ED25519_RAW",
    };
  }

  async verify(input: {
    readonly keyId: string;
    readonly message: Uint8Array;
    readonly signature: Uint8Array;
  }): Promise<boolean> {
    const key = this.#keys.get(input.keyId);
    if (!key) {
      throw new NotFoundError(`KMS Key ${input.keyId} not found`);
    }

    if (key.status === "REVOKED") {
      // Signatures under revoked keys are strictly untrusted
      return false;
    }

    try {
      return verify(null, Buffer.from(input.message), key.publicKey, Buffer.from(input.signature));
    } catch {
      return false;
    }
  }

  async getPublicKey(keyId: string): Promise<PublicKeyInfo> {
    const key = this.#keys.get(keyId);
    if (!key) {
      throw new NotFoundError(`KMS Key ${keyId} not found`);
    }

    return {
      keyId: key.keyId,
      publicKeyRaw: key.publicKeyRaw,
      status: key.status,
      createdAt: key.createdAt,
      rotatedAt: key.rotatedAt,
      revokedAt: key.revokedAt,
    };
  }

  async rotateKey(currentKeyId: string): Promise<{ readonly newKeyId: string }> {
    const currentKey = this.#keys.get(currentKeyId);
    if (!currentKey) {
      throw new NotFoundError(`KMS Key ${currentKeyId} not found`);
    }

    currentKey.status = "ROTATED";
    currentKey.rotatedAt = new Date();

    const timestamp = Date.now();
    const newKeyId = `local-kms-ed25519-v${this.#keys.size + 1}-${timestamp}`;
    this.#generateAndStoreKey(newKeyId);
    this.#activeKeyId = newKeyId;

    return { newKeyId };
  }

  async revokeKey(keyId: string, reason: string): Promise<void> {
    const key = this.#keys.get(keyId);
    if (!key) {
      throw new NotFoundError(`KMS Key ${keyId} not found`);
    }

    key.status = "REVOKED";
    key.revokedAt = new Date();
    key.revocationReason = reason;
  }

  async listPublicKeys(): Promise<PublicKeyInfo[]> {
    return Array.from(this.#keys.values()).map((key) => ({
      keyId: key.keyId,
      publicKeyRaw: key.publicKeyRaw,
      status: key.status,
      createdAt: key.createdAt,
      rotatedAt: key.rotatedAt,
      revokedAt: key.revokedAt,
    }));
  }
}

export interface KmsKeyRecord {
  readonly kid: string;
  readonly arn: string;
  status: KeyStatus;
  isActive?: boolean;
  readonly addedAt: Date;
  rotatedAt?: Date;
  revokedAt?: Date;
  revocationReason?: string;
}

export interface AwsKmsAdapterConfig {
  /**
   * Optional pre-instantiated KMSClient (e.g. for mocked testing or custom credentials).
   * When omitted, a client is lazily created using the default AWS credential provider chain.
   */
  readonly client?: KMSClient;
  /**
   * AWS Region for KMSClient. Defaults to process.env.AWS_REGION or "ap-south-1".
   */
  readonly region?: string;
  /**
   * Pre-configured map of voucher kid -> KMS Key ARN or Key ID.
   */
  readonly keyMappings?: Record<string, string>;
  /**
   * Currently active key identifier for new voucher issuance.
   */
  readonly activeKid?: string;
  /**
   * Single active key ARN or Key ID.
   */
  readonly activeKeyArn?: string;
  /**
   * Optional KMS Alias (e.g. "alias/lavivenzia-voucher-signing-active").
   */
  readonly aliasName?: string;
  /**
   * Optional durable shared key registry (e.g. PrismaKmsKeyRegistry).
   */
  readonly registry?: KmsKeyRegistryPort;
}

/**
 * Production AWS KMS Adapter.
 *
 * Implements asymmetric RFC 8032 Ed25519 signing using AWS KMS with:
 * - KeySpec: ECC_NIST_EDWARDS25519
 * - KeyUsage: SIGN_VERIFY
 * - SigningAlgorithm: ED25519_SHA_512
 * - MessageType: RAW
 *
 * Supports versioned explicit key rotation, local public key caching and
 * high-performance local Ed25519 signature verification via Node.js crypto.
 *
 * Integrates with optional durable KmsKeyRegistryPort (PostgreSQL) ensuring:
 * - kid uniqueness
 * - Exactly one active signing key (PostgreSQL partial unique index)
 * - Concurrency protection (row-level locking)
 * - Safe recovery from partial rotation across AWS KMS and database
 */
export class AwsKmsAdapter implements KeyManagementServicePort {
  readonly #client: KMSClient;
  readonly #registry?: KmsKeyRegistryPort;
  readonly #keyRecords = new Map<string, KmsKeyRecord>();
  readonly #publicKeyCache = new Map<
    string,
    { info: PublicKeyInfo; keyObject: KeyObject; derBytes: Buffer }
  >();
  #activeKid: string;
  readonly #aliasName?: string;

  constructor(configOrArn?: AwsKmsAdapterConfig | string) {
    let config: AwsKmsAdapterConfig;
    if (typeof configOrArn === "string") {
      if (!configOrArn || !configOrArn.startsWith("arn:aws:kms:")) {
        throw new ValidationError("Valid AWS KMS Key ARN required");
      }
      config = {
        activeKeyArn: configOrArn,
        activeKid: "kms-ed25519-v1",
        keyMappings: { "kms-ed25519-v1": configOrArn },
      };
    } else {
      config = configOrArn ?? {};
    }

    this.#aliasName = config.aliasName;
    this.#registry = config.registry;
    this.#client =
      config.client ??
      new KMSClient({
        region: config.region ?? process.env.AWS_REGION ?? "ap-south-1",
      });

    if (config.keyMappings) {
      for (const [kid, arn] of Object.entries(config.keyMappings)) {
        this.registerKeyMapping(kid, arn, "ACTIVE", kid === config.activeKid);
      }
    }

    if (config.activeKeyArn) {
      const activeKid = config.activeKid ?? "kms-ed25519-v1";
      this.registerKeyMapping(activeKid, config.activeKeyArn, "ACTIVE", true);
      this.#activeKid = activeKid;
    } else if (config.activeKid) {
      this.#activeKid = config.activeKid;
    } else if (this.#keyRecords.size > 0) {
      this.#activeKid = Array.from(this.#keyRecords.keys())[0]!;
    } else {
      this.#activeKid = "kms-ed25519-v1";
    }
  }

  getActiveKeyId(): string {
    return this.#activeKid;
  }

  async getActiveKeyIdAsync(): Promise<string> {
    if (this.#registry) {
      const active = await this.#registry.getActiveKey();
      if (active) {
        this.#activeKid = active.kid;
        return active.kid;
      }
    }
    return this.#activeKid;
  }

  getRegistry(): KmsKeyRegistryPort | undefined {
    return this.#registry;
  }

  registerKeyMapping(
    kid: string,
    arn: string,
    status: KeyStatus = "ACTIVE",
    isActive = false,
  ): void {
    if (!kid || !kid.trim()) {
      throw new ValidationError("kid cannot be empty");
    }
    if (!arn || !arn.trim()) {
      throw new ValidationError("KMS Key ARN cannot be empty");
    }

    const existing = this.#keyRecords.get(kid);
    if (existing) {
      if (existing.arn !== arn) {
        throw new ConflictError(
          `KMS Key mapping conflict: kid "${kid}" is already registered with ARN "${existing.arn}". Accidental reassignment to "${arn}" is prevented.`,
          { kid, existingArn: existing.arn, requestedArn: arn },
        );
      }
      existing.status = status;
      if (isActive) existing.isActive = true;
      return;
    }

    this.#keyRecords.set(kid, {
      kid,
      arn,
      status,
      isActive,
      addedAt: new Date(),
    });
  }

  getKeyMapping(kid: string): KmsKeyRecord | undefined {
    return this.#keyRecords.get(kid);
  }

  listKeyMappings(): KmsKeyRecord[] {
    return Array.from(this.#keyRecords.values());
  }

  #formatAlias(aliasName: string): string {
    return aliasName.startsWith("alias/") ? aliasName : `alias/${aliasName}`;
  }

  #sanitizeArn(targetArn: string): string {
    // Prevent leaking AWS account ID in public error logs or messages
    return targetArn.replace(/(arn:aws:kms:[^:]+:)\d+(:key\/)/, "$1***$2");
  }

  #resolveArn(keyIdOrArn: string): string {
    const record = this.#keyRecords.get(keyIdOrArn);
    if (record) {
      return record.arn;
    }
    if (
      keyIdOrArn.startsWith("arn:aws:kms:") ||
      keyIdOrArn.startsWith("alias/") ||
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(keyIdOrArn)
    ) {
      return keyIdOrArn;
    }
    throw new NotFoundError(`KMS Key mapping for kid "${keyIdOrArn}" not found`);
  }

  #handleAwsKmsError(err: unknown, targetArn: string, operation: string): never {
    const e = err as { name?: string; code?: string; message?: string } | undefined;
    const errorName = e?.name ?? e?.code ?? "UnknownAwsKmsError";
    const errorMessage = e?.message ?? String(err);
    const sanitizedArn = this.#sanitizeArn(targetArn);

    // Security: Never leak AWS credentials, account IDs, IAM policy details, or private keys
    if (errorName === "AccessDeniedException") {
      // Infrastructure authorization failure, NOT end-user 401 UnauthenticatedError
      throw new ProviderUnavailableError(
        `AWS KMS service access denied during ${operation} for key ${sanitizedArn}. Infrastructure authorization failed.`,
        { operation, targetArn: sanitizedArn, awsError: errorName },
      );
    }

    if (errorName === "KMSInvalidStateException" || errorName === "DisabledException") {
      // Infrastructure/key-state failure, NOT client 400 ValidationError
      throw new ProviderUnavailableError(
        `AWS KMS key ${sanitizedArn} is not in an active or operational state (${errorName}) during ${operation}`,
        { operation, targetArn: sanitizedArn, awsError: errorName },
      );
    }

    if (errorName === "NotFoundException") {
      throw new NotFoundError(`AWS KMS key not found for ${operation}: ${sanitizedArn}`, {
        operation,
        targetArn: sanitizedArn,
        awsError: errorName,
      });
    }

    if (
      errorName === "ThrottlingException" ||
      errorName === "LimitExceededException" ||
      errorName === "KMSInternalException"
    ) {
      throw new ProviderUnavailableError(
        `AWS KMS service unavailable or throttled during ${operation}: ${errorMessage}`,
        { operation, targetArn: sanitizedArn, awsError: errorName },
      );
    }

    if (
      errorName === "TimeoutError" ||
      errorName === "RequestTimeoutException" ||
      errorMessage.toLowerCase().includes("timeout") ||
      errorMessage.toLowerCase().includes("timed out")
    ) {
      throw new ProviderTimeoutError(`AWS KMS request timed out during ${operation}`, {
        operation,
        targetArn: sanitizedArn,
        awsError: errorName,
      });
    }

    throw new ProviderUnavailableError(`AWS KMS ${operation} failed: ${errorMessage}`, {
      operation,
      targetArn: sanitizedArn,
      awsError: errorName,
    });
  }

  async sign(input: { readonly keyId: string; readonly message: Uint8Array }): Promise<{
    readonly signature: Uint8Array;
    readonly keyId: string;
    readonly algorithm: string;
  }> {
    // AWS KMS Sign limit for RAW messages is 4,096 bytes
    if (input.message.length > 4096) {
      throw new ValidationError(
        `Payload size (${input.message.length} bytes) exceeds AWS KMS limit of 4096 bytes for Ed25519 RAW signing`,
      );
    }

    const record = this.#keyRecords.get(input.keyId);
    let targetArn: string;
    if (record) {
      if (record.status === "REVOKED") {
        throw new ProviderUnavailableError(
          `Cannot sign with revoked key ${input.keyId}: ${record.revocationReason ?? "revoked"}`,
        );
      }
      targetArn = record.arn;
    } else if (this.#registry) {
      const durableRecord = await this.#registry.getKeyByKid(input.keyId);
      if (!durableRecord) {
        throw new NotFoundError(`KMS Key mapping for kid "${input.keyId}" not found`);
      }
      if (durableRecord.status === "REVOKED") {
        throw new ProviderUnavailableError(
          `Cannot sign with revoked key ${input.keyId}: ${durableRecord.revocationReason ?? "revoked"}`,
        );
      }
      this.registerKeyMapping(
        durableRecord.kid,
        durableRecord.kmsArn,
        durableRecord.status as KeyStatus,
        durableRecord.isActive,
      );
      targetArn = durableRecord.kmsArn;
    } else if (input.keyId.startsWith("arn:aws:kms:") || input.keyId.startsWith("alias/")) {
      targetArn = input.keyId;
    } else {
      throw new NotFoundError(`KMS Key mapping for kid "${input.keyId}" not found`);
    }

    const command = new SignCommand({
      KeyId: targetArn,
      Message: input.message,
      MessageType: MessageType.RAW,
      SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
    });

    let response;
    try {
      response = await this.#client.send(command);
    } catch (err: unknown) {
      this.#handleAwsKmsError(err, targetArn, "Sign");
    }

    if (!response?.Signature || response.Signature.length === 0) {
      throw new ProviderUnavailableError("AWS KMS Sign response contained empty signature");
    }

    if (response.Signature.length !== 64) {
      throw new ProviderUnavailableError(
        `AWS KMS Sign returned invalid signature length: expected 64 bytes, received ${response.Signature.length}`,
      );
    }

    return {
      signature: new Uint8Array(response.Signature),
      keyId: input.keyId,
      algorithm: "ED25519_SHA_512",
    };
  }

  async getPublicKey(keyId: string): Promise<PublicKeyInfo> {
    const cached = this.#publicKeyCache.get(keyId);
    if (cached) {
      return cached.info;
    }

    let targetArn: string | undefined;
    const record = this.#keyRecords.get(keyId);
    if (record) {
      targetArn = record.arn;
    }

    // Check durable registry if available
    let durableRecord: DurableKeyRecord | null = null;
    if (this.#registry) {
      durableRecord = await this.#registry.getKeyByKid(keyId);
      if (durableRecord) {
        targetArn = durableRecord.kmsArn;
        this.registerKeyMapping(
          durableRecord.kid,
          durableRecord.kmsArn,
          durableRecord.status as KeyStatus,
          durableRecord.isActive,
        );

        // If public key is already persisted in the durable registry, reconstruct KeyObject without network calls
        if (durableRecord.publicKeySpki) {
          const derBytes = Buffer.from(durableRecord.publicKeySpki, "base64");
          const publicKeyRaw = new Uint8Array(derBytes.subarray(derBytes.length - 32));
          const keyObject = createPublicKey({
            key: derBytes,
            format: "der",
            type: "spki",
          });
          const info: PublicKeyInfo = {
            keyId,
            publicKeyRaw,
            status: durableRecord.status as KeyStatus,
            createdAt: durableRecord.createdAt,
            rotatedAt: durableRecord.rotatedAt ?? undefined,
            revokedAt: durableRecord.revokedAt ?? undefined,
          };
          this.#publicKeyCache.set(keyId, { info, keyObject, derBytes });
          return info;
        }
      }
    }

    if (!targetArn) {
      if (keyId.startsWith("arn:aws:kms:") || keyId.startsWith("alias/")) {
        targetArn = keyId;
      } else {
        throw new NotFoundError(`KMS Key mapping for kid "${keyId}" not found`);
      }
    }

    const command = new GetPublicKeyCommand({
      KeyId: targetArn,
    });

    let response;
    try {
      response = await this.#client.send(command);
    } catch (err: unknown) {
      this.#handleAwsKmsError(err, targetArn, "GetPublicKey");
    }

    if (!response?.PublicKey) {
      throw new ProviderUnavailableError(
        `AWS KMS GetPublicKey returned no public key material for ${targetArn}`,
      );
    }

    if (response.KeySpec && response.KeySpec !== KeySpec.ECC_NIST_EDWARDS25519) {
      throw new ValidationError(
        `Invalid KMS KeySpec: expected ECC_NIST_EDWARDS25519, received ${response.KeySpec}`,
      );
    }

    if (response.KeyUsage && response.KeyUsage !== KeyUsageType.SIGN_VERIFY) {
      throw new ValidationError(
        `Invalid KMS KeyUsage: expected SIGN_VERIFY, received ${response.KeyUsage}`,
      );
    }

    const derBytes = Buffer.from(response.PublicKey);
    // RFC 8410 SPKI DER for Ed25519 is 44 bytes: 12-byte header + 32-byte raw public key
    const publicKeyRaw = new Uint8Array(derBytes.subarray(derBytes.length - 32));

    let keyObject: KeyObject;
    try {
      keyObject = createPublicKey({
        key: derBytes,
        format: "der",
        type: "spki",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new ValidationError(`Failed to parse Ed25519 SPKI public key from AWS KMS: ${msg}`);
    }

    const info: PublicKeyInfo = {
      keyId,
      publicKeyRaw,
      status: (durableRecord?.status as KeyStatus) ?? record?.status ?? "ACTIVE",
      createdAt: durableRecord?.createdAt ?? record?.addedAt ?? new Date(),
      rotatedAt: durableRecord?.rotatedAt ?? record?.rotatedAt,
      revokedAt: durableRecord?.revokedAt ?? record?.revokedAt,
    };

    // Update durable registry with fetched public key material
    if (this.#registry) {
      const fingerprint = computePublicKeyFingerprint(derBytes);
      await this.#registry
        .updatePublicKey(keyId, {
          publicKeySpki: derBytes.toString("base64"),
          publicKeyRaw: Buffer.from(publicKeyRaw).toString("hex"),
          publicKeyFingerprint: fingerprint,
        })
        .catch(() => {});
    }

    this.#publicKeyCache.set(keyId, { info, keyObject, derBytes });
    return info;
  }

  async listPublicKeys(): Promise<PublicKeyInfo[]> {
    if (this.#registry) {
      const records = await this.#registry.listKeys();
      const result: PublicKeyInfo[] = [];
      for (const rec of records) {
        if (rec.status === "ACTIVE" || rec.status === "ROTATED") {
          try {
            const info = await this.getPublicKey(rec.kid);
            result.push(info);
          } catch {
            // Skip inaccessible or failed key resolution
          }
        }
      }
      return result;
    }

    const result: PublicKeyInfo[] = [];
    for (const kid of this.#keyRecords.keys()) {
      try {
        const info = await this.getPublicKey(kid);
        result.push(info);
      } catch {
        // Skip
      }
    }
    return result;
  }

  async verify(input: {
    readonly keyId: string;
    readonly message: Uint8Array;
    readonly signature: Uint8Array;
  }): Promise<boolean> {
    const record = this.#keyRecords.get(input.keyId);
    if (record && record.status === "REVOKED") {
      return false;
    }

    if (this.#registry) {
      const durableRecord = await this.#registry.getKeyByKid(input.keyId);
      if (durableRecord && durableRecord.status === "REVOKED") {
        return false;
      }
    }

    if (input.signature.length !== 64) {
      return false;
    }

    try {
      await this.getPublicKey(input.keyId);
      const cached = this.#publicKeyCache.get(input.keyId);
      if (!cached) {
        return false;
      }

      return verify(
        null,
        Buffer.from(input.message),
        cached.keyObject,
        Buffer.from(input.signature),
      );
    } catch {
      return false;
    }
  }

  async verifyRemote(input: {
    readonly keyId: string;
    readonly message: Uint8Array;
    readonly signature: Uint8Array;
  }): Promise<boolean> {
    const targetArn = this.#resolveArn(input.keyId);
    const command = new VerifyCommand({
      KeyId: targetArn,
      Message: input.message,
      MessageType: MessageType.RAW,
      Signature: input.signature,
      SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
    });

    try {
      const res = await this.#client.send(command);
      return Boolean(res.SignatureValid);
    } catch {
      return false;
    }
  }

  async describeKey(keyIdOrArn: string): Promise<KeyMetadata> {
    const targetArn = this.#resolveArn(keyIdOrArn);
    const command = new DescribeKeyCommand({
      KeyId: targetArn,
    });

    let response;
    try {
      response = await this.#client.send(command);
    } catch (err: unknown) {
      this.#handleAwsKmsError(err, targetArn, "DescribeKey");
    }

    const metadata = response?.KeyMetadata;
    if (!metadata) {
      throw new ProviderUnavailableError(
        `AWS KMS DescribeKey returned no metadata for key ${this.#sanitizeArn(targetArn)}`,
      );
    }

    if (metadata.KeyState !== KeyState.Enabled) {
      throw new ProviderUnavailableError(
        `KMS Key ${this.#sanitizeArn(metadata.Arn ?? metadata.KeyId ?? targetArn)} is not in Enabled state (current state: ${metadata.KeyState})`,
      );
    }

    if (metadata.KeySpec !== KeySpec.ECC_NIST_EDWARDS25519) {
      throw new ValidationError(
        `KMS Key ${this.#sanitizeArn(metadata.Arn ?? metadata.KeyId ?? targetArn)} has invalid KeySpec: expected ECC_NIST_EDWARDS25519, received ${metadata.KeySpec}`,
      );
    }

    if (metadata.KeyUsage !== KeyUsageType.SIGN_VERIFY) {
      throw new ValidationError(
        `KMS Key ${this.#sanitizeArn(metadata.Arn ?? metadata.KeyId ?? targetArn)} has invalid KeyUsage: expected SIGN_VERIFY, received ${metadata.KeyUsage}`,
      );
    }

    return metadata;
  }

  async createKey(params?: {
    readonly description?: string;
    readonly tags?: Record<string, string>;
  }): Promise<{ readonly keyId: string; readonly arn: string }> {
    const command = new CreateKeyCommand({
      KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
      KeyUsage: KeyUsageType.SIGN_VERIFY,
      Description: params?.description ?? "La Vivenzia Voucher Ed25519 Signing Key",
      Tags: params?.tags
        ? Object.entries(params.tags).map(([TagKey, TagValue]) => ({ TagKey, TagValue }))
        : undefined,
    });

    let response;
    try {
      response = await this.#client.send(command);
    } catch (err: unknown) {
      this.#handleAwsKmsError(err, "new-key", "CreateKey");
    }

    const metadata = response?.KeyMetadata;
    if (!metadata?.KeyId || !metadata?.Arn) {
      throw new ProviderUnavailableError(
        "AWS KMS CreateKey response did not contain key identifier or ARN",
      );
    }

    return {
      keyId: metadata.KeyId,
      arn: metadata.Arn,
    };
  }

  async createAlias(aliasName: string, targetKeyIdOrArn: string): Promise<void> {
    const targetArn = this.#resolveArn(targetKeyIdOrArn);
    const formatted = this.#formatAlias(aliasName);
    const command = new CreateAliasCommand({
      AliasName: formatted,
      TargetKeyId: targetArn,
    });

    try {
      await this.#client.send(command);
    } catch (err: unknown) {
      this.#handleAwsKmsError(err, targetArn, "CreateAlias");
    }
  }

  async updateAlias(aliasName: string, targetKeyIdOrArn: string): Promise<void> {
    const targetArn = this.#resolveArn(targetKeyIdOrArn);
    const formatted = this.#formatAlias(aliasName);
    const command = new UpdateAliasCommand({
      AliasName: formatted,
      TargetKeyId: targetArn,
    });

    try {
      await this.#client.send(command);
    } catch (err: unknown) {
      this.#handleAwsKmsError(err, targetArn, "UpdateAlias");
    }
  }

  /**
   * Resilient, recoverable rotation workflow:
   * 1. Creates new Ed25519 key in AWS KMS (or accepts new key ARN).
   * 2. Registers key in durable registry with status PROVISIONING and isActive=false.
   * 3. Updates active alias in AWS KMS.
   * 4. Atomically transitions registry: predecessor -> ROTATED, successor -> ACTIVE.
   * 5. Syncs in-memory performance cache.
   */
  async rotateKey(
    currentKeyId: string,
    options?: { readonly newKeyArn?: string; readonly newKid?: string },
  ): Promise<{ readonly newKeyId: string; readonly arn: string }> {
    const currentRecord = this.#keyRecords.get(currentKeyId);
    if (!currentRecord && !this.#registry) {
      throw new NotFoundError(`KMS Key mapping for current keyId "${currentKeyId}" not found`);
    }

    let newArn: string;
    if (options?.newKeyArn) {
      newArn = options.newKeyArn;
    } else {
      const created = await this.createKey({
        description: `La Vivenzia Voucher Ed25519 Signing Key (rotated from ${currentKeyId})`,
      });
      newArn = created.arn;
    }

    const newKid = options?.newKid ?? `kms-ed25519-v${this.#keyRecords.size + 1}-${Date.now()}`;

    // If durable registry is configured, execute the recoverable distributed rotation workflow
    if (this.#registry) {
      // Step A: Register provisioned key with status PROVISIONING and isActive false
      // If alias update fails below, the key is recorded durably and the old key remains active!
      await this.#registry.registerKey({
        kid: newKid,
        kmsArn: newArn,
        status: "PROVISIONING",
        isActive: false,
      });

      // Step B: Update alias in AWS KMS if configured
      if (this.#aliasName) {
        await this.updateAlias(this.#aliasName, newArn);
      }

      // Step C: Atomically commit the rotation transition in PostgreSQL
      // Rows are locked with SELECT FOR UPDATE; predecessor becomes ROTATED, successor becomes ACTIVE
      await this.#registry.rotateKey(currentKeyId, {
        kid: newKid,
        kmsArn: newArn,
      });
    } else {
      // In-memory mode (standalone test harness)
      if (currentRecord) {
        currentRecord.status = "ROTATED";
        currentRecord.rotatedAt = new Date();
      }
      if (this.#aliasName) {
        try {
          await this.updateAlias(this.#aliasName, newArn);
        } catch {
          // Non-fatal in memory mode
        }
      }
    }

    this.registerKeyMapping(newKid, newArn, "ACTIVE", true);
    if (currentRecord) {
      currentRecord.status = "ROTATED";
      currentRecord.rotatedAt = new Date();
    }
    this.#activeKid = newKid;
    return { newKeyId: newKid, arn: newArn };
  }

  async revokeKey(keyId: string, reason: string): Promise<void> {
    const record = this.#keyRecords.get(keyId);
    if (!record && !this.#registry) {
      throw new NotFoundError(`KMS Key mapping for kid "${keyId}" not found`);
    }

    if (this.#registry) {
      await this.#registry.revokeKey(keyId, reason);
    }

    if (record) {
      record.status = "REVOKED";
      record.revokedAt = new Date();
      record.revocationReason = reason;
    }

    this.#publicKeyCache.delete(keyId);

    const targetArn = record?.arn ?? keyId;
    try {
      await this.#client.send(new DisableKeyCommand({ KeyId: targetArn }));
    } catch {
      // Best-effort remote disable; local status is authoritative
    }
  }

  /**
   * Recovers from an interrupted or partial rotation across AWS KMS and PostgreSQL:
   * 1. Looks up target key in durable registry.
   * 2. If status is already ACTIVE, returns it idempotently without re-modifying state.
   * 3. If status is REVOKED, throws ConflictError.
   * 4. If status is PROVISIONING:
   *    a. Validates AWS KMS key state (DescribeKey) to guarantee key is ENABLED.
   *       If AWS key is Disabled, PendingDeletion, or invalid, throws ProviderUnavailableError (never activates disabled/invalid AWS key!).
   *    b. If alias is configured, reconciles alias: updates alias to point to new key ARN.
   *       If alias operation fails, throws ProviderUnavailableError without modifying PostgreSQL.
   *    c. Atomically activates target key and retires predecessor in database via registry.
   *    d. Synchronizes local cache and active key pointer.
   */
  async recoverOrCompleteRotation(kid: string): Promise<DurableKeyRecord> {
    if (!this.#registry) {
      throw new ConflictError("Cannot perform rotation recovery without durable registry");
    }

    const record = await this.#registry.getKeyByKid(kid);
    if (!record) {
      throw new NotFoundError(`KMS Key record "${kid}" not found for rotation recovery`);
    }

    // 1. Idempotency: if already ACTIVE, return it directly
    if (record.status === "ACTIVE") {
      this.#activeKid = record.kid;
      return record;
    }

    if (record.status === "REVOKED") {
      throw new ConflictError(`Cannot activate revoked key "${kid}"`);
    }

    if (record.status === "ROTATED") {
      return record;
    }

    // 2. Validate AWS KMS key state before activation (prevent accidental activation of disabled or invalid AWS key)
    const describeCmd = new DescribeKeyCommand({ KeyId: record.kmsArn });
    try {
      const resp = await this.#client.send(describeCmd);
      const state = resp.KeyMetadata?.KeyState;
      const enabled = resp.KeyMetadata?.Enabled;
      if (state === KeyState.Disabled || state === KeyState.PendingDeletion || enabled === false) {
        throw new ProviderUnavailableError(
          `AWS KMS key "${this.#sanitizeArn(record.kmsArn)}" is in invalid state "${state ?? "Disabled"}" (Enabled: ${enabled}). Refusing activation.`,
          { targetArn: this.#sanitizeArn(record.kmsArn), keyState: state },
        );
      }
    } catch (err: unknown) {
      if (err instanceof ProviderUnavailableError) throw err;
      this.#handleAwsKmsError(err, record.kmsArn, "DescribeKey");
    }

    // 3. Reconcile alias if configured
    if (this.#aliasName) {
      try {
        await this.updateAlias(this.#aliasName, record.kmsArn);
      } catch (err: unknown) {
        if (err instanceof ProviderUnavailableError) throw err;
        this.#handleAwsKmsError(err, record.kmsArn, "UpdateAlias");
      }
    }

    // 4. Atomically activate in PostgreSQL
    const activated = await this.#registry.activateKey(kid);
    this.registerKeyMapping(activated.kid, activated.kmsArn, "ACTIVE", true);
    this.#activeKid = activated.kid;
    return activated;
  }
}
