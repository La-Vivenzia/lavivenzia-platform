import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import {
  CreateKeyCommand,
  DescribeKeyCommand,
  GetPublicKeyCommand,
  KeyState,
  KeySpec,
  KeyUsageType,
  type KMSClient,
  SignCommand,
  SigningAlgorithmSpec,
  UpdateAliasCommand,
} from "@aws-sdk/client-kms";
import { testDb } from "./helpers";
import { PrismaKmsKeyRegistry, computePublicKeyFingerprint } from "@/modules/voucher/key-registry";
import { AwsKmsAdapter } from "@/modules/voucher/kms-adapter";
import { ConflictError, NotFoundError, ProviderUnavailableError } from "@/lib/errors";

function createRealEd25519KeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPublicKey = new Uint8Array(spkiDer.subarray(spkiDer.length - 32));
  return { privateKey, publicKey, spkiDer, rawPublicKey };
}

describe("Durable KMS Key Registry & Concurrency Integration Tests (Port 5435)", () => {
  const registry = new PrismaKmsKeyRegistry(testDb);

  beforeEach(async () => {
    // Clean up test rows in kms_key_records
    await testDb.kmsKeyRecord.deleteMany({
      where: { kid: { startsWith: "test-int-kid" } },
    });
  });

  afterEach(async () => {
    await testDb.kmsKeyRecord.deleteMany({
      where: { kid: { startsWith: "test-int-kid" } },
    });
  });

  it("1. enforces kid uniqueness and prevents duplicate kid assignment", async () => {
    const kid = `test-int-kid-unique-${Date.now()}`;
    const arn1 = "arn:aws:kms:ap-south-1:123456789012:key/key-uuid-1";
    const arn2 = "arn:aws:kms:ap-south-1:123456789012:key/key-uuid-2";

    const created = await registry.registerKey({
      kid,
      kmsArn: arn1,
      status: "ACTIVE",
      isActive: false,
    });
    expect(created.kid).toBe(kid);
    expect(created.kmsArn).toBe(arn1);

    // Re-registering with the exact same ARN is idempotent
    const idempotent = await registry.registerKey({
      kid,
      kmsArn: arn1,
      status: "ACTIVE",
    });
    expect(idempotent.kmsArn).toBe(arn1);

    // Attempting to assign the same kid to a different ARN must throw ConflictError
    await expect(
      registry.registerKey({
        kid,
        kmsArn: arn2,
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("2. enforces database partial unique index: rejects inserting a second active key simultaneously", async () => {
    const kidA = `test-int-kid-active-a-${Date.now()}`;
    const kidB = `test-int-kid-active-b-${Date.now()}`;

    // Register kidA as active
    await registry.registerKey({
      kid: kidA,
      kmsArn: "arn:aws:kms:ap-south-1:123:key/a",
      status: "ACTIVE",
      isActive: true,
    });

    const activeKey = await registry.getActiveKey();
    expect(activeKey?.kid).toBe(kidA);

    // Direct database insert of a second active key without transaction deactivation
    // must violate PostgreSQL partial unique index idx_kms_key_records_single_active
    await expect(
      testDb.$executeRawUnsafe(`
        INSERT INTO public.kms_key_records (id, kid, kms_arn, is_active, status)
        VALUES (gen_random_uuid(), '${kidB}', 'arn:aws:kms:ap-south-1:123:key/b', true, 'ACTIVE');
      `),
    ).rejects.toThrow();
  });

  it("3. survives simulated application restart: restores all key mappings and public keys from database", async () => {
    const kid = `test-int-kid-restart-${Date.now()}`;
    const keyPair = createRealEd25519KeyPair();
    const arn = "arn:aws:kms:ap-south-1:123:key/restart-key-uuid";
    const fingerprint = computePublicKeyFingerprint(keyPair.spkiDer);

    // Process 1: Register and activate key in database
    await registry.registerKey({
      kid,
      kmsArn: arn,
      status: "ACTIVE",
      isActive: true,
      publicKeySpki: keyPair.spkiDer.toString("base64"),
      publicKeyRaw: Buffer.from(keyPair.rawPublicKey).toString("hex"),
      publicKeyFingerprint: fingerprint,
    });

    // Simulate process termination / fresh application instance with empty in-memory cache
    const freshClient = { send: vi.fn() } as unknown as KMSClient;
    const freshAdapter = new AwsKmsAdapter({
      client: freshClient,
      registry,
      activeKid: kid,
    });

    // Fresh instance loads public key directly from database without any network calls to AWS KMS!
    const loadedPub = await freshAdapter.getPublicKey(kid);
    expect(loadedPub.keyId).toBe(kid);
    expect(loadedPub.publicKeyRaw).toEqual(keyPair.rawPublicKey);
    expect(freshClient.send).not.toHaveBeenCalled();

    // Verify signature using reconstructed public key
    const message = Buffer.from("Voucher payload after restart");
    const sig = cryptoSign(null, message, keyPair.privateKey);
    const isValid = await freshAdapter.verify({
      keyId: kid,
      message,
      signature: sig,
    });
    expect(isValid).toBe(true);
  });

  it("4. handles explicit key rotation atomically and preserves old key for verification", async () => {
    const keyPairV1 = createRealEd25519KeyPair();
    const keyPairV2 = createRealEd25519KeyPair();
    const kidV1 = `test-int-kid-rot-v1-${Date.now()}`;
    const kidV2 = `test-int-kid-rot-v2-${Date.now()}`;
    const arnV1 = "arn:aws:kms:ap-south-1:123:key/arn-v1";
    const arnV2 = "arn:aws:kms:ap-south-1:123:key/arn-v2";

    // Setup active key V1
    await registry.registerKey({
      kid: kidV1,
      kmsArn: arnV1,
      status: "ACTIVE",
      isActive: true,
      publicKeySpki: keyPairV1.spkiDer.toString("base64"),
      publicKeyRaw: Buffer.from(keyPairV1.rawPublicKey).toString("hex"),
      publicKeyFingerprint: computePublicKeyFingerprint(keyPairV1.spkiDer),
    });

    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        if (command instanceof UpdateAliasCommand) return {};
        if (command instanceof GetPublicKeyCommand) {
          if (command.input.KeyId === arnV2) {
            return {
              PublicKey: keyPairV2.spkiDer,
              KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
              KeyUsage: KeyUsageType.SIGN_VERIFY,
            };
          }
        }
        return {};
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      registry,
      activeKid: kidV1,
      aliasName: "alias/lavivenzia-voucher-signing-active",
    });

    // Execute rotation
    const rotateResult = await adapter.rotateKey(kidV1, {
      newKid: kidV2,
      newKeyArn: arnV2,
    });

    expect(rotateResult.newKeyId).toBe(kidV2);
    expect(adapter.getActiveKeyId()).toBe(kidV2);

    // Verify durable state in PostgreSQL
    const oldDurable = await registry.getKeyByKid(kidV1);
    expect(oldDurable?.status).toBe("ROTATED");
    expect(oldDurable?.isActive).toBe(false);
    expect(oldDurable?.rotatedAt).toBeInstanceOf(Date);

    const newDurable = await registry.getKeyByKid(kidV2);
    expect(newDurable?.status).toBe("ACTIVE");
    expect(newDurable?.isActive).toBe(true);
    expect(newDurable?.activatedAt).toBeInstanceOf(Date);

    // Verify that exactly one key is active in the database
    const activeKeys = await testDb.kmsKeyRecord.findMany({
      where: {
        kid: { in: [kidV1, kidV2] },
        isActive: true,
      },
    });
    expect(activeKeys.length).toBe(1);
    expect(activeKeys[0]!.kid).toBe(kidV2);

    // Old vouchers signed under kidV1 remain valid and verifiable
    const oldMsg = Buffer.from("Old Voucher Content");
    const oldSig = cryptoSign(null, oldMsg, keyPairV1.privateKey);
    const isOldValid = await adapter.verify({
      keyId: kidV1,
      message: oldMsg,
      signature: oldSig,
    });
    expect(isOldValid).toBe(true);
  });

  it("5. prevents race condition on concurrent rotation requests using database row lock", async () => {
    const kidActive = `test-int-kid-race-${Date.now()}`;
    const arn = "arn:aws:kms:ap-south-1:123:key/race-active";

    await registry.registerKey({
      kid: kidActive,
      kmsArn: arn,
      status: "ACTIVE",
      isActive: true,
    });

    // Two parallel callers attempt to rotate the same active key simultaneously
    const rotation1 = registry.rotateKey(kidActive, {
      kid: `${kidActive}-succ-1`,
      kmsArn: "arn:aws:kms:ap-south-1:123:key/succ-1",
    });

    const rotation2 = registry.rotateKey(kidActive, {
      kid: `${kidActive}-succ-2`,
      kmsArn: "arn:aws:kms:ap-south-1:123:key/succ-2",
    });

    const results = await Promise.allSettled([rotation1, rotation2]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    // Exactly one rotation succeeds; the competing caller receives ConflictError
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
  });

  it("6. failure after key creation but before alias update leaves old key active and new key in PROVISIONING", async () => {
    const kidCurrent = `test-int-kid-fail-alias-${Date.now()}`;
    const kidNext = `${kidCurrent}-next`;
    const arnCurrent = "arn:aws:kms:ap-south-1:123:key/cur";
    const arnNext = "arn:aws:kms:ap-south-1:123:key/nxt";

    await registry.registerKey({
      kid: kidCurrent,
      kmsArn: arnCurrent,
      status: "ACTIVE",
      isActive: true,
    });

    // Mock client where alias update fails with network error
    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        if (command instanceof UpdateAliasCommand) {
          throw new Error("Simulated network timeout updating alias in AWS KMS");
        }
        return {};
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      registry,
      activeKid: kidCurrent,
      aliasName: "alias/lavivenzia-voucher-signing-active",
    });

    // Attempt rotation - alias update will fail
    await expect(
      adapter.rotateKey(kidCurrent, {
        newKid: kidNext,
        newKeyArn: arnNext,
      }),
    ).rejects.toThrow();

    // Verify database state: current key is still ACTIVE!
    const currentKey = await registry.getKeyByKid(kidCurrent);
    expect(currentKey?.status).toBe("ACTIVE");
    expect(currentKey?.isActive).toBe(true);

    // The newly created key is safely recorded in PROVISIONING state (not lost!)
    const nextKey = await registry.getKeyByKid(kidNext);
    expect(nextKey?.status).toBe("PROVISIONING");
    expect(nextKey?.isActive).toBe(false);
  });

  it("7. failure after alias update but before database activation allows safe recovery via recoverOrCompleteRotation", async () => {
    const kidCur = `test-int-kid-recovery-${Date.now()}`;
    const kidSucc = `${kidCur}-succ`;
    const arnCur = "arn:aws:kms:ap-south-1:123:key/cur";
    const arnSucc = "arn:aws:kms:ap-south-1:123:key/succ";

    // Setup: predecessor is ACTIVE, successor was registered in PROVISIONING
    await registry.registerKey({
      kid: kidCur,
      kmsArn: arnCur,
      status: "ACTIVE",
      isActive: true,
    });

    await registry.registerKey({
      kid: kidSucc,
      kmsArn: arnSucc,
      status: "PROVISIONING",
      isActive: false,
    });

    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        if (command instanceof DescribeKeyCommand) {
          return {
            KeyMetadata: {
              KeyId: arnSucc,
              Arn: arnSucc,
              KeyState: KeyState.Enabled,
              Enabled: true,
              KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
              KeyUsage: KeyUsageType.SIGN_VERIFY,
            },
          };
        }
        if (command instanceof UpdateAliasCommand) return {};
        return {};
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      registry,
      activeKid: kidCur,
      aliasName: "alias/lavivenzia-voucher-signing-active",
    });

    // Recovery action via adapter validates KMS key, reconciles alias, activates successor and retires predecessor
    const recovered = await adapter.recoverOrCompleteRotation(kidSucc);
    expect(recovered.kid).toBe(kidSucc);
    expect(recovered.status).toBe("ACTIVE");
    expect(recovered.isActive).toBe(true);

    // Predecessor is now ROTATED
    const pred = await registry.getKeyByKid(kidCur);
    expect(pred?.status).toBe("ROTATED");
    expect(pred?.isActive).toBe(false);

    // Exactly one active key in database
    const activeKeys = await testDb.kmsKeyRecord.findMany({
      where: {
        kid: { in: [kidCur, kidSucc] },
        isActive: true,
      },
    });
    expect(activeKeys.length).toBe(1);
    expect(activeKeys[0]!.kid).toBe(kidSucc);
  });

  it("8. refuses accidental activation of a disabled or invalid AWS key during recovery", async () => {
    const kidCur = `test-int-kid-disabled-cur-${Date.now()}`;
    const kidDisabled = `${kidCur}-disabled`;
    const arnCur = "arn:aws:kms:ap-south-1:123:key/cur";
    const arnDisabled = "arn:aws:kms:ap-south-1:123:key/disabled";

    await registry.registerKey({
      kid: kidCur,
      kmsArn: arnCur,
      status: "ACTIVE",
      isActive: true,
    });

    await registry.registerKey({
      kid: kidDisabled,
      kmsArn: arnDisabled,
      status: "PROVISIONING",
      isActive: false,
    });

    // Mock KMS where DescribeKey reports key is Disabled
    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        if (command instanceof DescribeKeyCommand) {
          return {
            KeyMetadata: {
              KeyId: arnDisabled,
              Arn: arnDisabled,
              KeyState: KeyState.Disabled,
              Enabled: false,
            },
          };
        }
        return {};
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      registry,
      activeKid: kidCur,
      aliasName: "alias/lavivenzia-voucher-signing-active",
    });

    // Recovery must reject activation with ProviderUnavailableError
    await expect(adapter.recoverOrCompleteRotation(kidDisabled)).rejects.toThrow(
      ProviderUnavailableError,
    );

    // Target key remains in PROVISIONING state, NOT activated!
    const targetKey = await registry.getKeyByKid(kidDisabled);
    expect(targetKey?.status).toBe("PROVISIONING");
    expect(targetKey?.isActive).toBe(false);

    // Old key remains ACTIVE
    const curKey = await registry.getKeyByKid(kidCur);
    expect(curKey?.status).toBe("ACTIVE");
    expect(curKey?.isActive).toBe(true);
  });

  it("9. safely handles AWS alias lookup/update unavailability during recovery without altering database", async () => {
    const kidCur = `test-int-kid-alias-fail-cur-${Date.now()}`;
    const kidSucc = `${kidCur}-succ`;
    const arnCur = "arn:aws:kms:ap-south-1:123:key/cur";
    const arnSucc = "arn:aws:kms:ap-south-1:123:key/succ";

    await registry.registerKey({
      kid: kidCur,
      kmsArn: arnCur,
      status: "ACTIVE",
      isActive: true,
    });

    await registry.registerKey({
      kid: kidSucc,
      kmsArn: arnSucc,
      status: "PROVISIONING",
      isActive: false,
    });

    // Mock KMS where DescribeKey succeeds but UpdateAlias fails with AWS error
    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        if (command instanceof DescribeKeyCommand) {
          return {
            KeyMetadata: {
              KeyId: arnSucc,
              Arn: arnSucc,
              KeyState: KeyState.Enabled,
              Enabled: true,
            },
          };
        }
        if (command instanceof UpdateAliasCommand) {
          const err = new Error("KMS alias service is temporarily unreachable");
          err.name = "ThrottlingException";
          throw err;
        }
        return {};
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      registry,
      activeKid: kidCur,
      aliasName: "alias/lavivenzia-voucher-signing-active",
    });

    // Recovery must abort with ProviderUnavailableError
    await expect(adapter.recoverOrCompleteRotation(kidSucc)).rejects.toThrow(
      ProviderUnavailableError,
    );

    // Database is untouched: current key is still ACTIVE, successor is still PROVISIONING
    const curKey = await registry.getKeyByKid(kidCur);
    expect(curKey?.status).toBe("ACTIVE");
    expect(curKey?.isActive).toBe(true);

    const succKey = await registry.getKeyByKid(kidSucc);
    expect(succKey?.status).toBe("PROVISIONING");
    expect(succKey?.isActive).toBe(false);
  });

  it("10. recovery invoked repeatedly is strictly idempotent", async () => {
    const kidCur = `test-int-kid-idem-cur-${Date.now()}`;
    const kidSucc = `${kidCur}-succ`;
    const arnCur = "arn:aws:kms:ap-south-1:123:key/cur";
    const arnSucc = "arn:aws:kms:ap-south-1:123:key/succ";

    await registry.registerKey({
      kid: kidCur,
      kmsArn: arnCur,
      status: "ACTIVE",
      isActive: true,
    });

    await registry.registerKey({
      kid: kidSucc,
      kmsArn: arnSucc,
      status: "PROVISIONING",
      isActive: false,
    });

    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        if (command instanceof DescribeKeyCommand) {
          return {
            KeyMetadata: {
              KeyId: arnSucc,
              Arn: arnSucc,
              KeyState: KeyState.Enabled,
              Enabled: true,
            },
          };
        }
        if (command instanceof UpdateAliasCommand) return {};
        return {};
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      registry,
      activeKid: kidCur,
      aliasName: "alias/lavivenzia-voucher-signing-active",
    });

    // Call 1: Transitions PROVISIONING -> ACTIVE
    const res1 = await adapter.recoverOrCompleteRotation(kidSucc);
    expect(res1.status).toBe("ACTIVE");
    expect(res1.isActive).toBe(true);

    // Call 2: Returns existing active record without errors or duplicate updates
    const res2 = await adapter.recoverOrCompleteRotation(kidSucc);
    expect(res2.status).toBe("ACTIVE");
    expect(res2.id).toBe(res1.id);

    // Call 3: Idempotent
    const res3 = await adapter.recoverOrCompleteRotation(kidSucc);
    expect(res3.status).toBe("ACTIVE");

    // Exactly one active key in database
    const activeKeys = await testDb.kmsKeyRecord.findMany({
      where: {
        kid: { in: [kidCur, kidSucc] },
        isActive: true,
      },
    });
    expect(activeKeys.length).toBe(1);
    expect(activeKeys[0]!.kid).toBe(kidSucc);
  });

  it("11. old and new application instances observing different key states preserve verification", async () => {
    const keyPairOld = createRealEd25519KeyPair();
    const keyPairNew = createRealEd25519KeyPair();
    const kidOld = `test-int-kid-inst-old-${Date.now()}`;
    const kidNew = `test-int-kid-inst-new-${Date.now()}`;
    const arnOld = "arn:aws:kms:ap-south-1:123:key/old";
    const arnNew = "arn:aws:kms:ap-south-1:123:key/new";

    // Old key registered and previously used
    await registry.registerKey({
      kid: kidOld,
      kmsArn: arnOld,
      status: "ROTATED",
      isActive: false,
      publicKeySpki: keyPairOld.spkiDer.toString("base64"),
      publicKeyRaw: Buffer.from(keyPairOld.rawPublicKey).toString("hex"),
      publicKeyFingerprint: computePublicKeyFingerprint(keyPairOld.spkiDer),
    });

    // New key is now active
    await registry.registerKey({
      kid: kidNew,
      kmsArn: arnNew,
      status: "ACTIVE",
      isActive: true,
      publicKeySpki: keyPairNew.spkiDer.toString("base64"),
      publicKeyRaw: Buffer.from(keyPairNew.rawPublicKey).toString("hex"),
      publicKeyFingerprint: computePublicKeyFingerprint(keyPairNew.spkiDer),
    });

    const mockClient = { send: vi.fn() } as unknown as KMSClient;

    // Instance 1: Started before rotation with kidOld cached
    const instance1 = new AwsKmsAdapter({
      client: mockClient,
      registry,
      activeKid: kidOld,
    });

    // Instance 2: Started after rotation with kidNew
    const instance2 = new AwsKmsAdapter({
      client: mockClient,
      registry,
      activeKid: kidNew,
    });

    // Instance 1 verifies old voucher signed under kidOld
    const oldMsg = Buffer.from("Old Voucher");
    const oldSig = cryptoSign(null, oldMsg, keyPairOld.privateKey);
    const validOldOnInst1 = await instance1.verify({
      keyId: kidOld,
      message: oldMsg,
      signature: oldSig,
    });
    expect(validOldOnInst1).toBe(true);

    // Instance 2 also verifies old voucher signed under kidOld (historical preservation!)
    const validOldOnInst2 = await instance2.verify({
      keyId: kidOld,
      message: oldMsg,
      signature: oldSig,
    });
    expect(validOldOnInst2).toBe(true);

    // Instance 1 syncs active key from durable registry
    const syncedActiveKid = await instance1.getActiveKeyIdAsync();
    expect(syncedActiveKid).toBe(kidNew);
  });

  it("12. revoked key in registry rejects signing and invalidates verification", async () => {
    const kid = `test-int-kid-revoked-${Date.now()}`;
    const keyPair = createRealEd25519KeyPair();
    const arn = "arn:aws:kms:ap-south-1:123:key/revoked-key";

    await registry.registerKey({
      kid,
      kmsArn: arn,
      status: "ACTIVE",
      isActive: true,
      publicKeySpki: keyPair.spkiDer.toString("base64"),
      publicKeyRaw: Buffer.from(keyPair.rawPublicKey).toString("hex"),
      publicKeyFingerprint: computePublicKeyFingerprint(keyPair.spkiDer),
    });

    const mockClient = {
      send: vi.fn().mockResolvedValue({}),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      registry,
      activeKid: kid,
    });

    // Revoke key
    await adapter.revokeKey(kid, "Security audit revocation test");

    const revokedRecord = await registry.getKeyByKid(kid);
    expect(revokedRecord?.status).toBe("REVOKED");
    expect(revokedRecord?.isActive).toBe(false);
    expect(revokedRecord?.revocationReason).toBe("Security audit revocation test");

    // Signing must be rejected with ProviderUnavailableError
    await expect(adapter.sign({ keyId: kid, message: Buffer.from("msg") })).rejects.toThrow(
      ProviderUnavailableError,
    );

    // Verification must return false
    const msg = Buffer.from("Test Voucher Payload");
    const sig = cryptoSign(null, msg, keyPair.privateKey);
    const isValid = await adapter.verify({
      keyId: kid,
      message: msg,
      signature: sig,
    });
    expect(isValid).toBe(false);
  });
});
