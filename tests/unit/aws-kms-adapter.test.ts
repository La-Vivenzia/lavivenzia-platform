import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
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
} from "@aws-sdk/client-kms";
import {
  AwsKmsAdapter,
  type AwsKmsAdapterConfig,
} from "@/modules/voucher/kms-adapter";
import {
  ConflictError,
  NotFoundError,
  ProviderTimeoutError,
  ProviderUnavailableError,
  UnauthenticatedError,
  ValidationError,
} from "@/lib/errors";
import {
  computeVoucherCanonicalBytesAndDigest,
  packQrPayload,
  unpackQrPayload,
} from "@/modules/voucher/serializer";
import { VoucherIssuanceService } from "@/modules/voucher/service";
import type { VoucherClaimsPayload } from "@/modules/voucher/ports";

function createRealEd25519KeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPublicKey = new Uint8Array(spkiDer.subarray(spkiDer.length - 32));
  return { privateKey, publicKey, spkiDer, rawPublicKey };
}

const sampleClaims: VoucherClaimsPayload = {
  voucherId: "550e8400-e29b-41d4-a716-446655440000",
  bookingId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
  bookingReference: "LV-2026-TEST",
  experienceId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
  slotId: "123e4567-e89b-12d3-a456-426614174000",
  guestCount: 2,
  travellerEmail: "traveler@example.com",
  issuedAt: "2026-11-15T10:00:00.000Z",
  expiresAt: "2026-11-15T14:00:00.000Z",
};

describe("AwsKmsAdapter Specification & Verification Unit Tests", () => {
  const testArn = "arn:aws:kms:ap-south-1:123456789012:key/test-ed25519-key-uuid";
  const testKid = "kms-ed25519-v1";

  it("1. calls CreateKey with correct ECC_NIST_EDWARDS25519 and SIGN_VERIFY parameters", async () => {
    let capturedCommand: any;
    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        capturedCommand = command;
        return {
          KeyMetadata: {
            KeyId: "created-key-uuid",
            Arn: "arn:aws:kms:ap-south-1:123456789012:key/created-key-uuid",
            KeyState: KeyState.Enabled,
            KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
            KeyUsage: KeyUsageType.SIGN_VERIFY,
          },
        };
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({ client: mockClient });
    const result = await adapter.createKey({
      description: "La Vivenzia Voucher Ed25519 Key",
      tags: { Environment: "test", Service: "voucher" },
    });

    expect(capturedCommand).toBeInstanceOf(CreateKeyCommand);
    expect(capturedCommand.input.KeySpec).toBe(KeySpec.ECC_NIST_EDWARDS25519);
    expect(capturedCommand.input.KeyUsage).toBe(KeyUsageType.SIGN_VERIFY);
    expect(capturedCommand.input.Description).toBe("La Vivenzia Voucher Ed25519 Key");
    expect(capturedCommand.input.Tags).toEqual([
      { TagKey: "Environment", TagValue: "test" },
      { TagKey: "Service", TagValue: "voucher" },
    ]);
    expect(result.keyId).toBe("created-key-uuid");
    expect(result.arn).toBe("arn:aws:kms:ap-south-1:123456789012:key/created-key-uuid");
  });

  it("2. sends Sign with SigningAlgorithm ED25519_SHA_512 and MessageType RAW", async () => {
    let capturedCommand: any;
    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        capturedCommand = command;
        return {
          Signature: new Uint8Array(64).fill(11),
          KeyId: testArn,
          SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
        };
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    await adapter.sign({
      keyId: testKid,
      message: Buffer.from("sample message", "utf8"),
    });

    expect(capturedCommand).toBeInstanceOf(SignCommand);
    expect(capturedCommand.input.SigningAlgorithm).toBe(
      SigningAlgorithmSpec.ED25519_SHA_512,
    );
    expect(capturedCommand.input.MessageType).toBe(MessageType.RAW);
    expect(capturedCommand.input.KeyId).toBe(testArn);
  });

  it("3. sends exact canonical message bytes including domain prefix to SignCommand", async () => {
    let capturedCommand: any;
    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        capturedCommand = command;
        return {
          Signature: new Uint8Array(64).fill(22),
          KeyId: testArn,
          SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
        };
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const { canonicalMessageBytes } =
      computeVoucherCanonicalBytesAndDigest(sampleClaims);

    await adapter.sign({
      keyId: testKid,
      message: canonicalMessageBytes,
    });

    expect(capturedCommand).toBeInstanceOf(SignCommand);
    expect(capturedCommand.input.Message).toEqual(canonicalMessageBytes);
    expect(Buffer.from(capturedCommand.input.Message).toString("utf8")).toContain(
      "LV_VOUCHER_V1:{",
    );
  });

  it("4. handles successful signature response and returns 64-byte signature", async () => {
    const fakeSig = new Uint8Array(64).fill(77);
    const mockClient = {
      send: vi.fn().mockResolvedValue({
        Signature: fakeSig,
        KeyId: testArn,
        SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const result = await adapter.sign({
      keyId: testKid,
      message: Buffer.from("msg"),
    });

    expect(result.signature).toEqual(fakeSig);
    expect(result.signature.length).toBe(64);
    expect(result.keyId).toBe(testKid);
    expect(result.algorithm).toBe("ED25519_SHA_512");
  });

  it("5. throws ProviderUnavailableError on missing or malformed signature responses", async () => {
    // 5a. Missing signature
    const mockClientEmpty = {
      send: vi.fn().mockResolvedValue({
        Signature: undefined,
      }),
    } as unknown as KMSClient;

    const adapterEmpty = new AwsKmsAdapter({
      client: mockClientEmpty,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    await expect(
      adapterEmpty.sign({ keyId: testKid, message: Buffer.from("msg") }),
    ).rejects.toThrow(ProviderUnavailableError);

    // 5b. Malformed signature length (32 bytes instead of 64 bytes)
    const mockClientTruncated = {
      send: vi.fn().mockResolvedValue({
        Signature: new Uint8Array(32).fill(1),
      }),
    } as unknown as KMSClient;

    const adapterTruncated = new AwsKmsAdapter({
      client: mockClientTruncated,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    await expect(
      adapterTruncated.sign({ keyId: testKid, message: Buffer.from("msg") }),
    ).rejects.toThrow(ProviderUnavailableError);
  });

  it("6. converts DER SPKI public key from GetPublicKey into raw 32-byte public key and caches it", async () => {
    const { spkiDer, rawPublicKey } = createRealEd25519KeyPair();

    const sendFn = vi.fn().mockResolvedValue({
      PublicKey: spkiDer,
      KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
      KeyUsage: KeyUsageType.SIGN_VERIFY,
      KeyId: testArn,
    });
    const mockClient = { send: sendFn } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const pubInfo = await adapter.getPublicKey(testKid);
    expect(pubInfo.keyId).toBe(testKid);
    expect(pubInfo.status).toBe("ACTIVE");
    expect(pubInfo.publicKeyRaw.length).toBe(32);
    expect(pubInfo.publicKeyRaw).toEqual(rawPublicKey);
    expect(sendFn).toHaveBeenCalledTimes(1);

    // Second call must hit in-memory cache without invoking KMSClient.send again
    const cachedPubInfo = await adapter.getPublicKey(testKid);
    expect(cachedPubInfo.publicKeyRaw).toEqual(rawPublicKey);
    expect(sendFn).toHaveBeenCalledTimes(1);
  });

  it("7. successfully performs local Ed25519 signature verification against public key", async () => {
    const { privateKey, spkiDer } = createRealEd25519KeyPair();
    const message = Buffer.from("Voucher Signature Verification Payload", "utf8");
    const realSignature = cryptoSign(null, message, privateKey);

    const mockClient = {
      send: vi.fn().mockResolvedValue({
        PublicKey: spkiDer,
        KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
        KeyUsage: KeyUsageType.SIGN_VERIFY,
        KeyId: testArn,
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const isValid = await adapter.verify({
      keyId: testKid,
      message,
      signature: realSignature,
    });

    expect(isValid).toBe(true);
  });

  it("8. rejects tampered payload and tampered signature during verification", async () => {
    const { privateKey, spkiDer } = createRealEd25519KeyPair();
    const originalMessage = Buffer.from("Authentic Voucher Payload", "utf8");
    const signature = cryptoSign(null, originalMessage, privateKey);

    const mockClient = {
      send: vi.fn().mockResolvedValue({
        PublicKey: spkiDer,
        KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
        KeyUsage: KeyUsageType.SIGN_VERIFY,
        KeyId: testArn,
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    // 8a. Tampered payload
    const tamperedPayload = Buffer.from("Tampered Voucher Payload", "utf8");
    const isPayloadValid = await adapter.verify({
      keyId: testKid,
      message: tamperedPayload,
      signature,
    });
    expect(isPayloadValid).toBe(false);

    // 8b. Tampered signature bytes
    const tamperedSignature = new Uint8Array(signature);
    tamperedSignature[10] = (tamperedSignature[10] ?? 0) ^ 0xff;
    const isSigValid = await adapter.verify({
      keyId: testKid,
      message: originalMessage,
      signature: tamperedSignature,
    });
    expect(isSigValid).toBe(false);

    // 8c. Invalid signature length
    const shortSig = new Uint8Array(63).fill(1);
    expect(
      await adapter.verify({
        keyId: testKid,
        message: originalMessage,
        signature: shortSig,
      }),
    ).toBe(false);
  });

  it("9. throws NotFoundError for unknown or unmapped keyId and rejects verification", async () => {
    const mockClient = { send: vi.fn() } as unknown as KMSClient;
    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    await expect(
      adapter.sign({
        keyId: "unknown-kid-999",
        message: Buffer.from("msg"),
      }),
    ).rejects.toThrow(NotFoundError);

    const isVerifyValid = await adapter.verify({
      keyId: "unknown-kid-999",
      message: Buffer.from("msg"),
      signature: new Uint8Array(64).fill(1),
    });
    expect(isVerifyValid).toBe(false);
  });

  it("10. rejects keys in Disabled or PendingDeletion states in DescribeKey and Sign", async () => {
    // 10a. Disabled key state in DescribeKey
    const mockClientDisabled = {
      send: vi.fn().mockResolvedValue({
        KeyMetadata: {
          KeyId: "disabled-key",
          Arn: testArn,
          KeyState: KeyState.Disabled,
          KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
          KeyUsage: KeyUsageType.SIGN_VERIFY,
        },
      }),
    } as unknown as KMSClient;

    const adapterDisabled = new AwsKmsAdapter({
      client: mockClientDisabled,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    await expect(adapterDisabled.describeKey(testKid)).rejects.toThrow(
      ProviderUnavailableError,
    );

    // 10b. KMS returns KMSInvalidStateException during Sign
    const mockClientInvalidState = {
      send: vi.fn().mockRejectedValue({
        name: "KMSInvalidStateException",
        message: "Key is pending deletion",
      }),
    } as unknown as KMSClient;

    const adapterInvalidState = new AwsKmsAdapter({
      client: mockClientInvalidState,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    await expect(
      adapterInvalidState.sign({ keyId: testKid, message: Buffer.from("msg") }),
    ).rejects.toThrow(ProviderUnavailableError);

    // 10c. Locally revoked key rejects signing and verification
    await adapterDisabled.revokeKey(testKid, "Compromise event simulated");
    await expect(
      adapterDisabled.sign({ keyId: testKid, message: Buffer.from("msg") }),
    ).rejects.toThrow(ProviderUnavailableError);

    expect(
      await adapterDisabled.verify({
        keyId: testKid,
        message: Buffer.from("msg"),
        signature: new Uint8Array(64).fill(1),
      }),
    ).toBe(false);
  });

  it("11. translates AccessDeniedException to ProviderUnavailableError safely without credential leakage", async () => {
    const mockClient = {
      send: vi.fn().mockRejectedValue({
        name: "AccessDeniedException",
        message: "User arn:aws:iam::123:user/app is not authorized to perform: kms:Sign",
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    let caughtError: any;
    try {
      await adapter.sign({ keyId: testKid, message: Buffer.from("msg") });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(ProviderUnavailableError);
    expect(caughtError.message).toContain("access denied");
    expect(caughtError.context.awsError).toBe("AccessDeniedException");
    expect(caughtError.context.targetArn).toContain("***");
    // Ensure no raw secret credentials in error message
    expect(caughtError.message).not.toContain("SECRET_ACCESS_KEY");
  });

  it("12. translates ThrottlingException and LimitExceededException to retryable ProviderUnavailableError", async () => {
    const mockClient = {
      send: vi.fn().mockRejectedValue({
        name: "ThrottlingException",
        message: "Rate exceeded 500 TPS",
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    let caughtError: any;
    try {
      await adapter.sign({ keyId: testKid, message: Buffer.from("msg") });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(ProviderUnavailableError);
    expect(caughtError.isRetryable).toBe(true);
    expect(caughtError.httpStatus).toBe(502);
  });

  it("13. translates network timeout errors to retryable ProviderTimeoutError", async () => {
    const mockClient = {
      send: vi.fn().mockRejectedValue({
        name: "TimeoutError",
        message: "Connection timed out after 3000ms",
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    let caughtError: any;
    try {
      await adapter.sign({ keyId: testKid, message: Buffer.from("msg") });
    } catch (err) {
      caughtError = err;
    }

    expect(caughtError).toBeInstanceOf(ProviderTimeoutError);
    expect(caughtError.isRetryable).toBe(true);
    expect(caughtError.httpStatus).toBe(504);
  });

  it("14. handles explicit key rotation and ensures old keys remain verifiable", async () => {
    const keyPair1 = createRealEd25519KeyPair();
    const keyPair2 = createRealEd25519KeyPair();
    const arnV1 = "arn:aws:kms:ap-south-1:123456789012:key/key-v1-uuid";
    const arnV2 = "arn:aws:kms:ap-south-1:123456789012:key/key-v2-uuid";

    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        if (command instanceof CreateKeyCommand) {
          return {
            KeyMetadata: {
              KeyId: "key-v2-uuid",
              Arn: arnV2,
              KeyState: KeyState.Enabled,
              KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
              KeyUsage: KeyUsageType.SIGN_VERIFY,
            },
          };
        }
        if (command instanceof UpdateAliasCommand) {
          return {};
        }
        if (command instanceof GetPublicKeyCommand) {
          if (command.input.KeyId === arnV1) {
            return {
              PublicKey: keyPair1.spkiDer,
              KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
              KeyUsage: KeyUsageType.SIGN_VERIFY,
            };
          }
          if (command.input.KeyId === arnV2) {
            return {
              PublicKey: keyPair2.spkiDer,
              KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
              KeyUsage: KeyUsageType.SIGN_VERIFY,
            };
          }
        }
        if (command instanceof SignCommand) {
          return {
            Signature: new Uint8Array(64).fill(88),
            KeyId: command.input.KeyId,
            SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
          };
        }
        return {};
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: "kid-v1",
      activeKeyArn: arnV1,
      aliasName: "alias/lavivenzia-voucher-signing-active",
    });

    expect(adapter.getActiveKeyId()).toBe("kid-v1");

    // Rotate key
    const { newKeyId } = await adapter.rotateKey("kid-v1", {
      newKeyArn: arnV2,
      newKid: "kid-v2",
    });

    expect(newKeyId).toBe("kid-v2");
    expect(adapter.getActiveKeyId()).toBe("kid-v2");

    // Old key kid-v1 is marked ROTATED
    const oldKey = adapter.getKeyMapping("kid-v1");
    expect(oldKey?.status).toBe("ROTATED");
    expect(oldKey?.rotatedAt).toBeInstanceOf(Date);

    // Old key remains verifiable using its public key
    const oldMessage = Buffer.from("Old Voucher Message", "utf8");
    const oldSig = cryptoSign(null, oldMessage, keyPair1.privateKey);

    const isOldValid = await adapter.verify({
      keyId: "kid-v1",
      message: oldMessage,
      signature: oldSig,
    });
    expect(isOldValid).toBe(true);

    // New key kid-v2 is ACTIVE and signs new vouchers
    const newSign = await adapter.sign({
      keyId: "kid-v2",
      message: Buffer.from("New Message"),
    });
    expect(newSign.keyId).toBe("kid-v2");
  });

  it("15. prevents accidental reassignment of existing kid to a different ARN (ConflictError)", () => {
    const mockClient = { send: vi.fn() } as unknown as KMSClient;
    const adapter = new AwsKmsAdapter({ client: mockClient });

    adapter.registerKeyMapping(
      "stable-kid-1",
      "arn:aws:kms:ap-south-1:123:key/original-uuid",
    );

    // Idempotent re-registration of the exact same ARN is permitted
    adapter.registerKeyMapping(
      "stable-kid-1",
      "arn:aws:kms:ap-south-1:123:key/original-uuid",
    );

    // Attempting to reassign the same kid to a different ARN must throw ConflictError
    expect(() =>
      adapter.registerKeyMapping(
        "stable-kid-1",
        "arn:aws:kms:ap-south-1:123:key/different-uuid",
      ),
    ).toThrow(ConflictError);
  });

  it("16. validates payload size and throws ValidationError when message exceeds 4096 bytes", async () => {
    const mockClient = { send: vi.fn() } as unknown as KMSClient;
    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const oversizedMessage = new Uint8Array(4097).fill(65);

    await expect(
      adapter.sign({
        keyId: testKid,
        message: oversizedMessage,
      }),
    ).rejects.toThrow(ValidationError);

    // Client send must not have been invoked
    expect(mockClient.send).not.toHaveBeenCalled();
  });

  it("17. integrates with VoucherIssuanceService without regression", async () => {
    const { privateKey, spkiDer } = createRealEd25519KeyPair();
    let capturedSignMessage: Uint8Array | undefined;

    const mockClient = {
      send: vi.fn().mockImplementation(async (command) => {
        if (command instanceof SignCommand) {
          capturedSignMessage = command.input.Message;
          const messageBuffer = Buffer.from(command.input.Message ?? new Uint8Array());
          const sig = cryptoSign(null, messageBuffer, privateKey);
          return {
            Signature: new Uint8Array(sig),
            KeyId: testArn,
            SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
          };
        }
        if (command instanceof GetPublicKeyCommand) {
          return {
            PublicKey: spkiDer,
            KeySpec: KeySpec.ECC_NIST_EDWARDS25519,
            KeyUsage: KeyUsageType.SIGN_VERIFY,
            KeyId: testArn,
          };
        }
        return {};
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: "bk-kms-test",
          bookingReference: "LV-KMS-2026",
          experienceId: "exp-kms",
          slotId: "slot-kms",
          guestCount: 3,
          status: "CONFIRMED",
          slot: {
            id: "slot-kms",
            endsAt: new Date(Date.now() + 3600_000),
            experience: { id: "exp-kms", hostId: "host-kms" },
          },
          user: { id: "user-kms", email: "kms-traveller@example.com" },
          vouchers: [],
        }),
      },
      voucher: {
        create: vi.fn().mockImplementation(({ data }) => Promise.resolve(data)),
      },
      attendance: {
        upsert: vi.fn().mockResolvedValue({}),
      },
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockDb)),
    };

    const voucherService = new VoucherIssuanceService({
      db: mockDb,
      kms: adapter,
      activeKeyId: testKid,
    });

    const issued = await voucherService.issueVoucherForConfirmedBooking("bk-kms-test");

    expect(issued.bookingId).toBe("bk-kms-test");
    expect(issued.keyId).toBe(testKid);
    expect(issued.qrPayload.startsWith(`LV1.${testKid}.`)).toBe(true);

    // Unpack QR code
    const unpacked = unpackQrPayload(issued.qrPayload);
    expect(unpacked.version).toBe("LV1");
    expect(unpacked.keyId).toBe(testKid);
    expect(unpacked.claims.guestCount).toBe(3);

    // Verify signature using adapter
    const canonicalMessageBytes = Buffer.from(
      `LV_VOUCHER_V1:${unpacked.canonicalJson}`,
      "utf8",
    );
    const isVerified = await adapter.verify({
      keyId: testKid,
      message: canonicalMessageBytes,
      signature: unpacked.signatureBytes,
    });

    expect(isVerified).toBe(true);
  });
});
