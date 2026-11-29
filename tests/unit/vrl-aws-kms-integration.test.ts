import { describe, expect, it, vi } from "vitest";
import { generateKeyPairSync, verify as cryptoVerify, sign as cryptoSign } from "node:crypto";
import {
  type KMSClient,
  MessageType,
  SignCommand,
  SigningAlgorithmSpec,
} from "@aws-sdk/client-kms";
import { AwsKmsAdapter } from "@/modules/voucher/kms-adapter";
import { VrlPublicationWorker } from "@/modules/vrl/worker";
import type { HostVrlManager } from "@/modules/vrl/service";

function createRealEd25519KeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const rawPublicKey = new Uint8Array(spkiDer.subarray(spkiDer.length - 32));
  return { privateKey, publicKey, spkiDer, rawPublicKey };
}

describe("C13-C Phase 2: VRL AWS KMS Integration Unit Tests", () => {
  const testArn = "arn:aws:kms:ap-south-1:123456789012:key/test-vrl-ed25519-uuid";
  const testKid = "vrl-kms-ed25519-v1";
  const testHostId = "99999999-9999-9999-9999-999999999999";
  const testReservationId = "11111111-1111-1111-1111-111111111111";

  it("1. calls AWS KMS with SigningAlgorithm ED25519_SHA_512, MessageType RAW, and verifies 64-byte signature", async () => {
    const { privateKey, publicKey } = createRealEd25519KeyPair();
    let capturedCommand: any;

    const mockKmsClient = {
      send: vi.fn().mockImplementation(async (command) => {
        capturedCommand = command;
        if (command instanceof SignCommand) {
          // PureEd25519 sign using real key to test verification compatibility
          const sig = cryptoSign(
            null,
            Buffer.from(command.input.Message as Uint8Array),
            privateKey,
          );
          return {
            Signature: new Uint8Array(sig),
            KeyId: testArn,
            SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
          };
        }
        throw new Error("Unexpected command");
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockKmsClient,
      region: "ap-south-1",
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const mockDb = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql?.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: testHostId,
              current_published_version: 0,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) {
          return [{ count: 1n, id: "item-1" }];
        }
        return [];
      }),
      $executeRaw: vi.fn().mockResolvedValue(1),
    } as any;

    const mockVrlManager = {
      reserveSnapshot: vi.fn().mockResolvedValue({
        reservationId: testReservationId,
        version: 1,
        fencingToken: 1,
        claimedItemCount: 1,
      }),
      freezeSnapshot: vi.fn().mockResolvedValue({
        digest: "mock_sha256_digest_hex",
        canonicalPayloadJson:
          '{"generatedAt":"2026-11-26T20:00:00.000Z","hostId":"99999999-9999-9999-9999-999999999999","revokedVouchers":[],"vrlVersion":1}',
        memberCount: 0,
      }),
      publishSnapshot: vi.fn().mockResolvedValue(undefined),
      failActiveReservation: vi.fn().mockResolvedValue({}),
      takeoverExpiredReservation: vi.fn(),
      claimPendingItemsForReservation: vi.fn(),
    } as unknown as HostVrlManager;

    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: adapter,
      activeKeyId: testKid,
      workerId: "test-aws-worker-1",
    });

    const outcome = await worker.processHost(testHostId);
    expect(outcome).toBe("PUBLISHED");

    // Verify AWS KMS command parameters
    expect(capturedCommand).toBeInstanceOf(SignCommand);
    expect(capturedCommand.input.KeyId).toBe(testArn);
    expect(capturedCommand.input.SigningAlgorithm).toBe(SigningAlgorithmSpec.ED25519_SHA_512);
    expect(capturedCommand.input.MessageType).toBe(MessageType.RAW);

    // Verify canonical message domain prefix
    const messageStr = Buffer.from(capturedCommand.input.Message).toString("utf8");
    expect(messageStr).toContain("LV_VRL_V1:");

    // Verify publishSnapshot received 64-byte signature
    expect(mockVrlManager.publishSnapshot).toHaveBeenCalledTimes(1);
    const publishInput = vi.mocked(mockVrlManager.publishSnapshot).mock.calls[0]![0];
    expect(publishInput.signatureBytes).toHaveLength(64);

    // Verify signature verification compatibility against public key
    const isCryptoValid = cryptoVerify(
      null,
      Buffer.from(messageStr, "utf8"),
      publicKey,
      Buffer.from(publishInput.signatureBytes),
    );
    expect(isCryptoValid).toBe(true);
  });

  it("2. enforces 4,096-byte KMS RAW limit and fails reservation without modifying signing format", async () => {
    const mockKmsClient = {
      send: vi.fn(),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockKmsClient,
      region: "ap-south-1",
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const mockDb = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql?.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: testHostId,
              current_published_version: 0,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) {
          return [{ count: 1n, id: "item-1" }];
        }
        return [];
      }),
    } as any;

    // Simulate huge payload exceeding 4,096 bytes (e.g. 5,000 bytes)
    const oversizedJson = JSON.stringify({
      vrlVersion: 1,
      hostId: testHostId,
      revokedVouchers: Array.from({ length: 100 }, (_, i) => ({
        voucherId: `550e8400-e29b-41d4-a716-4466554400${i.toString().padStart(2, "0")}`,
        revokedAt: "2026-11-26T20:00:00.000Z",
        reason: "BULK_REVOCATION_SECURITY_INCIDENT_EXCEEDING_LIMIT",
      })),
    });
    expect(oversizedJson.length).toBeGreaterThan(4096);

    const mockVrlManager = {
      reserveSnapshot: vi.fn().mockResolvedValue({
        reservationId: testReservationId,
        version: 1,
        fencingToken: 1,
        claimedItemCount: 100,
      }),
      freezeSnapshot: vi.fn().mockResolvedValue({
        digest: "oversized_digest",
        canonicalPayloadJson: oversizedJson,
        memberCount: 100,
      }),
      publishSnapshot: vi.fn(),
      failActiveReservation: vi.fn().mockResolvedValue({}),
    } as unknown as HostVrlManager;

    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: adapter,
      activeKeyId: testKid,
    });

    const outcome = await worker.processHost(testHostId);
    expect(outcome).toBe("FAILED");

    // KMS client must NOT be called for oversized RAW payloads
    expect(mockKmsClient.send).not.toHaveBeenCalled();

    // Must call failActiveReservation with clear error reason and isPermanentFailure: true
    expect(mockVrlManager.failActiveReservation).toHaveBeenCalledTimes(1);
    const failCall = vi.mocked(mockVrlManager.failActiveReservation).mock.calls[0]![0];
    expect(failCall.failureReason).toContain("exceeds AWS KMS limit of 4096 bytes");
    expect(failCall.isPermanentFailure).toBe(true);
  });

  it("3. rejects invalid signature length (!== 64 bytes) from KMS", async () => {
    const mockKmsClient = {
      send: vi.fn().mockResolvedValue({
        // Return 32-byte truncated signature instead of 64 bytes
        Signature: new Uint8Array(32).fill(7),
        KeyId: testArn,
        SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockKmsClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const mockDb = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql?.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: testHostId,
              current_published_version: 0,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) return [{ count: 1n, id: "item-1" }];
        return [];
      }),
    } as any;

    const mockVrlManager = {
      reserveSnapshot: vi.fn().mockResolvedValue({
        reservationId: testReservationId,
        version: 1,
        fencingToken: 1,
        claimedItemCount: 1,
      }),
      freezeSnapshot: vi.fn().mockResolvedValue({
        digest: "digest",
        canonicalPayloadJson: '{"vrlVersion":1}',
        memberCount: 0,
      }),
      publishSnapshot: vi.fn(),
      failActiveReservation: vi.fn().mockResolvedValue({}),
    } as unknown as HostVrlManager;

    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: adapter,
      activeKeyId: testKid,
    });

    const outcome = await worker.processHost(testHostId);
    expect(outcome).toBe("FAILED");
    expect(mockVrlManager.failActiveReservation).toHaveBeenCalledTimes(1);
    expect(mockVrlManager.publishSnapshot).not.toHaveBeenCalled();
  });

  it("4. handles AccessDeniedException with ARN sanitization and triggers failActiveReservation", async () => {
    const accessDeniedErr = new Error("User is not authorized to perform kms:Sign");
    accessDeniedErr.name = "AccessDeniedException";

    const mockKmsClient = {
      send: vi.fn().mockRejectedValue(accessDeniedErr),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockKmsClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const mockDb = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql?.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: testHostId,
              current_published_version: 0,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) return [{ count: 1n, id: "item-1" }];
        return [];
      }),
    } as any;

    const mockVrlManager = {
      reserveSnapshot: vi.fn().mockResolvedValue({
        reservationId: testReservationId,
        version: 1,
        fencingToken: 1,
        claimedItemCount: 1,
      }),
      freezeSnapshot: vi.fn().mockResolvedValue({
        digest: "digest",
        canonicalPayloadJson: '{"vrlVersion":1}',
        memberCount: 0,
      }),
      publishSnapshot: vi.fn(),
      failActiveReservation: vi.fn().mockResolvedValue({}),
    } as unknown as HostVrlManager;

    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: adapter,
      activeKeyId: testKid,
    });

    const outcome = await worker.processHost(testHostId);
    expect(outcome).toBe("FAILED");
    expect(mockVrlManager.failActiveReservation).toHaveBeenCalledTimes(1);

    const failReason = vi.mocked(mockVrlManager.failActiveReservation).mock.calls[0]![0]
      .failureReason;
    // Verify account ID is sanitized in error description
    expect(failReason).toContain("***");
    expect(failReason).not.toContain("123456789012");
  });

  it("5. handles KMS TimeoutError and triggers failActiveReservation with backoff", async () => {
    const timeoutErr = new Error("Connection timed out");
    timeoutErr.name = "TimeoutError";

    const mockKmsClient = {
      send: vi.fn().mockRejectedValue(timeoutErr),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockKmsClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const mockDb = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql?.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: testHostId,
              current_published_version: 0,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) return [{ count: 1n, id: "item-1" }];
        return [];
      }),
    } as any;

    const mockVrlManager = {
      reserveSnapshot: vi.fn().mockResolvedValue({
        reservationId: testReservationId,
        version: 1,
        fencingToken: 1,
        claimedItemCount: 1,
      }),
      freezeSnapshot: vi.fn().mockResolvedValue({
        digest: "digest",
        canonicalPayloadJson: '{"vrlVersion":1}',
        memberCount: 0,
      }),
      publishSnapshot: vi.fn(),
      failActiveReservation: vi.fn().mockResolvedValue({}),
    } as unknown as HostVrlManager;

    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: adapter,
      activeKeyId: testKid,
    });

    const outcome = await worker.processHost(testHostId);
    expect(outcome).toBe("FAILED");
    expect(mockVrlManager.failActiveReservation).toHaveBeenCalledTimes(1);
    expect(
      vi.mocked(mockVrlManager.failActiveReservation).mock.calls[0]![0].failureReason,
    ).toContain("timed out");
    expect(
      vi.mocked(mockVrlManager.failActiveReservation).mock.calls[0]![0].isPermanentFailure,
    ).toBe(false);
  });

  it("6. permanently quarantined host is automatically skipped on subsequent processing without retries", async () => {
    const mockKmsClient = {
      send: vi.fn(),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockKmsClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const mockDb = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql?.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: testHostId,
              current_published_version: 0,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 3,
              consecutive_failures: 1,
              // Permanent quarantine date (year 9999)
              cooldown_until: new Date("9999-12-31T23:59:59.999Z"),
            },
          ];
        }
        return [];
      }),
    } as any;

    const mockVrlManager = {
      reserveSnapshot: vi.fn(),
      freezeSnapshot: vi.fn(),
      publishSnapshot: vi.fn(),
      failActiveReservation: vi.fn(),
    } as unknown as HostVrlManager;

    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: adapter,
      activeKeyId: testKid,
    });

    // Attempting to process host while in permanent quarantine
    const outcome = await worker.processHost(testHostId);

    // Gate Check 1 skips host immediately
    expect(outcome).toBe("SKIPPED");
    expect(mockVrlManager.reserveSnapshot).not.toHaveBeenCalled();
    expect(mockKmsClient.send).not.toHaveBeenCalled();
  });

  it("7. operator recovery via liftHostQuarantine clears quarantine and allows publication when payload is corrected", async () => {
    let hostCooldownUntil: Date | null = new Date("9999-12-31T23:59:59.999Z");
    let currentFencingToken = 2;

    const mockKmsClient = {
      send: vi.fn().mockResolvedValue({
        Signature: new Uint8Array(64).fill(0x55),
        KeyId: testArn,
        SigningAlgorithm: SigningAlgorithmSpec.ED25519_SHA_512,
      }),
    } as unknown as KMSClient;

    const adapter = new AwsKmsAdapter({
      client: mockKmsClient,
      activeKid: testKid,
      activeKeyArn: testArn,
    });

    const mockDb = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql?.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: testHostId,
              current_published_version: 0,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: currentFencingToken,
              consecutive_failures: hostCooldownUntil ? 1 : 0,
              cooldown_until: hostCooldownUntil,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) {
          return [{ count: 1n, id: "item-1" }];
        }
        return [];
      }),
      $executeRaw: vi.fn().mockResolvedValue(1),
    } as any;

    const mockVrlManager = {
      reserveSnapshot: vi.fn().mockResolvedValue({
        reservationId: testReservationId,
        version: 1,
        fencingToken: currentFencingToken,
        claimedItemCount: 1,
      }),
      freezeSnapshot: vi.fn().mockResolvedValue({
        digest: "corrected_digest",
        // Corrected payload under 4,096 bytes
        canonicalPayloadJson: '{"vrlVersion":1,"hostId":"' + testHostId + '","revokedVouchers":[]}',
        memberCount: 0,
      }),
      publishSnapshot: vi.fn().mockResolvedValue(undefined),
      failActiveReservation: vi.fn(),
      liftHostQuarantine: vi.fn().mockImplementation(async () => {
        hostCooldownUntil = null;
        currentFencingToken += 1;
        return { hostId: testHostId, newFencingToken: currentFencingToken };
      }),
    } as unknown as HostVrlManager;

    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: adapter,
      activeKeyId: testKid,
    });

    // 1. Prior to lift: host is in quarantine and skipped
    const skippedOutcome = await worker.processHost(testHostId);
    expect(skippedOutcome).toBe("SKIPPED");
    expect(mockVrlManager.reserveSnapshot).not.toHaveBeenCalled();

    // 2. Operator lifts quarantine
    const liftResult = await worker.liftHostQuarantine(testHostId);
    expect(liftResult.newFencingToken).toBe(3);
    expect(mockVrlManager.liftHostQuarantine).toHaveBeenCalledWith(testHostId);

    // 3. Post lift: host is processed and publishes successfully
    const publishedOutcome = await worker.processHost(testHostId);
    expect(publishedOutcome).toBe("PUBLISHED");
    expect(mockVrlManager.publishSnapshot).toHaveBeenCalledTimes(1);
  });
});
