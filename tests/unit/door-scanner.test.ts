/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";
import { ForbiddenError, NotFoundError, UnauthenticatedError, ValidationError } from "@/lib/errors";
import { LocalEd25519KmsAdapter } from "@/modules/voucher/kms-adapter";
import { packQrPayload } from "@/modules/voucher/serializer";
import { DoorValidationService, hashDoorPin } from "@/modules/scanner/service";
import type { VoucherClaimsPayload } from "@/modules/voucher/ports";

describe("DoorValidationService Unit Tests (LA-12 Sprint 5 Step 1)", () => {
  const kms = new LocalEd25519KmsAdapter("scanner-test-kid-1");

  it("authenticates door device with correct Argon2id PIN and generates 8-hour shift token", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });

    const shift = await service.authenticateDoorDevice({
      deviceId: "device-front-gate",
      pin: "1234",
      hostId: "host-1",
    });

    expect(shift.token.startsWith("shift_")).toBe(true);
    expect(shift.deviceId).toBe("device-front-gate");
    expect(shift.hostId).toBe("host-1");
    // Expiration must be approximately 8 hours from now
    const eightHoursMs = 8 * 3600 * 1000;
    expect(shift.expiresAt.getTime() - shift.issuedAt.getTime()).toBe(eightHoursMs);
  });

  it("rejects default hardcoded PIN '1234' when host has configured a different PIN", async () => {
    // Host has set PIN to "5678", not "1234"
    const pinHash = await hashDoorPin("5678");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([
        ["host-custom-pin", { status: "ACTIVE", doorPinHash: pinHash }],
      ]),
    });

    // Default "1234" must be rejected
    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-1",
        pin: "1234",
        hostId: "host-custom-pin",
      }),
    ).rejects.toThrow(/Invalid door PIN\. 4 attempts remaining/);

    // Correct configured PIN "5678" succeeds
    const shift = await service.authenticateDoorDevice({
      deviceId: "device-1",
      pin: "5678",
      hostId: "host-custom-pin",
    });
    expect(shift.token.startsWith("shift_")).toBe(true);
  });

  it("locks out device for 30 minutes after 5 consecutive failed PIN attempts", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });
    const deviceId = "device-bruteforce-test";

    // 4 failed attempts
    for (let i = 1; i <= 4; i++) {
      await expect(
        service.authenticateDoorDevice({ deviceId, pin: "9999", hostId: "host-1" }),
      ).rejects.toThrow(new RegExp(`Invalid door PIN\\. ${5 - i} attempts remaining`));
    }

    // 5th failed attempt triggers 30-minute lockout
    await expect(
      service.authenticateDoorDevice({ deviceId, pin: "9999", hostId: "host-1" }),
    ).rejects.toThrow(/locked out for 30 minutes/);

    // Subsequent attempt even with correct PIN fails immediately due to lockout
    await expect(
      service.authenticateDoorDevice({ deviceId, pin: "1234", hostId: "host-1" }),
    ).rejects.toThrow(/is locked out due to 5 failed PIN attempts/);
  });

  it("pre-hash lockout check: rejects immediately before executing Argon2id when device is locked out", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });
    const deviceId = "device-prelock-check";

    // Exhaust 5 attempts
    for (let i = 1; i <= 5; i++) {
      try {
        await service.authenticateDoorDevice({ deviceId, pin: "0000", hostId: "host-1" });
      } catch {
        // Expected
      }
    }

    // Now locked out: immediate rejection
    await expect(
      service.authenticateDoorDevice({ deviceId, pin: "1234", hostId: "host-1" }),
    ).rejects.toThrow(/is locked out due to 5 failed PIN attempts/);
  });

  it("resets device failed attempts after a successful authentication", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });
    const deviceId = "device-reset-test";

    // 3 failed attempts
    for (let i = 1; i <= 3; i++) {
      await expect(
        service.authenticateDoorDevice({ deviceId, pin: "9999", hostId: "host-1" }),
      ).rejects.toThrow(/Invalid door PIN/);
    }

    // Successful attempt resets counter
    const shift = await service.authenticateDoorDevice({
      deviceId,
      pin: "1234",
      hostId: "host-1",
    });
    expect(shift.token).toBeDefined();

    // Next wrong attempt has 4 attempts remaining (not 1)
    await expect(
      service.authenticateDoorDevice({ deviceId, pin: "9999", hostId: "host-1" }),
    ).rejects.toThrow(/4 attempts remaining/);
  });

  it("fails closed with UnauthenticatedError when host has no doorPinHash configured", async () => {
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([
        ["host-unconfigured", { status: "ACTIVE", doorPinHash: null }],
      ]),
    });

    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-unconfigured",
        pin: "1234",
        hostId: "host-unconfigured",
      }),
    ).rejects.toThrow(UnauthenticatedError);

    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-unconfigured",
        pin: "1234",
        hostId: "host-unconfigured",
      }),
    ).rejects.toThrow(/Door PIN authentication is not configured for host host-unconfigured/);
  });

  it("fails closed with NotFoundError when host does not exist", async () => {
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map(),
    });

    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-unknown-host",
        pin: "1234",
        hostId: "nonexistent-host-id",
      }),
    ).rejects.toThrow(NotFoundError);

    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-unknown-host",
        pin: "1234",
        hostId: "nonexistent-host-id",
      }),
    ).rejects.toThrow(/Host nonexistent-host-id not found/);
  });

  it("fails closed with ForbiddenError when partner account is SUSPENDED", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([
        ["host-suspended", { status: "SUSPENDED", doorPinHash: pinHash }],
      ]),
    });

    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-suspended",
        pin: "1234",
        hostId: "host-suspended",
      }),
    ).rejects.toThrow(ForbiddenError);

    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-suspended",
        pin: "1234",
        hostId: "host-suspended",
      }),
    ).rejects.toThrow(/Partner account for host host-suspended is suspended/);
  });

  it("fails closed with ForbiddenError when partner account is PENDING_ACTIVATION or INVITED", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([
        ["host-pending", { status: "PENDING_ACTIVATION", doorPinHash: pinHash }],
      ]),
    });

    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-pending",
        pin: "1234",
        hostId: "host-pending",
      }),
    ).rejects.toThrow(ForbiddenError);
  });

  it("enforces host-level throttle when doorPinLockedUntil is active in the future", async () => {
    const pinHash = await hashDoorPin("1234");
    const futureThrottle = new Date(Date.now() + 15 * 60 * 1000);
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([
        [
          "host-throttled",
          {
            status: "ACTIVE",
            doorPinHash: pinHash,
            doorPinLockedUntil: futureThrottle,
          },
        ],
      ]),
    });

    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-new",
        pin: "1234",
        hostId: "host-throttled",
      }),
    ).rejects.toThrow(UnauthenticatedError);

    await expect(
      service.authenticateDoorDevice({
        deviceId: "device-new",
        pin: "1234",
        hostId: "host-throttled",
      }),
    ).rejects.toThrow(/temporarily throttled until/);
  });

  it("rejects offline sync when scan timestamp is older than 8 hours (stale lockout)", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });
    const shift = await service.authenticateDoorDevice({
      deviceId: "device-offline",
      pin: "1234",
      hostId: "host-1",
    });

    const nineHoursAgo = new Date(Date.now() - 9 * 3600 * 1000);

    await expect(
      service.validateAndRedeemVoucher({
        shiftToken: shift.token,
        qrPayload: "LV1.dummy.payload.sig",
        isOfflineSync: true,
        offlineScannedAt: nineHoursAgo,
      }),
    ).rejects.toThrow(/Stale scanner lockout: offline scans older than 8 hours/);
  });

  it("rejects invalid or tampered QR cryptographic signatures", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });
    const shift = await service.authenticateDoorDevice({
      deviceId: "device-tamper",
      pin: "1234",
      hostId: "host-1",
    });

    const fakeClaims: VoucherClaimsPayload = {
      voucherId: "550e8400-e29b-41d4-a716-446655440000",
      bookingId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      bookingReference: "LV-TAMPER-TEST",
      experienceId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
      slotId: "123e4567-e89b-12d3-a456-426614174000",
      guestCount: 2,
      travellerEmail: "traveler@example.com",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    // Pack QR with an invalid fake 64-byte signature
    const badSig = new Uint8Array(64).fill(9);
    const tamperedQr = packQrPayload("scanner-test-kid-1", JSON.stringify(fakeClaims), badSig);

    await expect(
      service.validateAndRedeemVoucher({
        shiftToken: shift.token,
        qrPayload: tamperedQr,
      }),
    ).rejects.toThrow(/Voucher cryptographic signature verification failed/);
  });

  it("validates shift token correctly and rejects missing or expired tokens", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });
    const shift = await service.authenticateDoorDevice({
      deviceId: "device-valid-shift",
      pin: "1234",
      hostId: "host-1",
    });

    // Valid token returns payload
    const validated = await service.validateShiftToken(shift.token);
    expect(validated.token).toBe(shift.token);
    expect(validated.deviceId).toBe("device-valid-shift");

    // Missing token throws UnauthenticatedError
    await expect(service.validateShiftToken("")).rejects.toThrow(UnauthenticatedError);

    // Non-existent token throws UnauthenticatedError
    await expect(service.validateShiftToken("shift_nonexistent_token")).rejects.toThrow(
      UnauthenticatedError,
    );
  });

  it("revokes shift session and immediately rejects subsequent requests", async () => {
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });
    const shift = await service.authenticateDoorDevice({
      deviceId: "device-revoke-test",
      pin: "1234",
      hostId: "host-1",
    });

    // Validate initially works
    const validated = await service.validateShiftToken(shift.token);
    expect(validated.token).toBe(shift.token);

    // Revoke session
    await service.revokeShiftSession(shift.token);

    // Subsequent validation fails with UnauthenticatedError
    await expect(service.validateShiftToken(shift.token)).rejects.toThrow(UnauthenticatedError);
  });

  it("retrieves public verification keys for authorized scanner", async () => {
    const localKms = new LocalEd25519KmsAdapter("scanner-discover-kid-1");
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms: localKms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });
    const shift = await service.authenticateDoorDevice({
      deviceId: "device-key-discovery",
      pin: "1234",
      hostId: "host-1",
    });

    const response = await service.getPublicVerificationKeys(shift.token);

    expect(response.version).toBe(1);
    expect(response.algorithm).toBe("Ed25519");
    expect(response.keys.length).toBeGreaterThanOrEqual(1);

    const activeKey = response.keys.find((k) => k.kid === "scanner-discover-kid-1");
    expect(activeKey).toBeDefined();
    expect(activeKey?.algorithm).toBe("Ed25519");
    expect(activeKey?.status).toBe("ACTIVE");
    // Base64 decoded length must be 32 bytes (raw Ed25519 public key)
    const rawKeyBytes = Buffer.from(activeKey!.publicKey, "base64");
    expect(rawKeyBytes.length).toBe(32);
  });

  it("supports key rotation: returns active and rotated keys, but excludes revoked keys", async () => {
    const localKms = new LocalEd25519KmsAdapter("rot-key-1");
    const pinHash = await hashDoorPin("1234");
    const service = new DoorValidationService({
      db: {} as any,
      kms: localKms,
      inMemoryPartnerAccounts: new Map([["host-1", { status: "ACTIVE", doorPinHash: pinHash }]]),
    });
    const shift = await service.authenticateDoorDevice({
      deviceId: "device-rot-test",
      pin: "1234",
      hostId: "host-1",
    });

    // Rotate key: rot-key-1 becomes ROTATED, new key becomes ACTIVE
    const { newKeyId } = await localKms.rotateKey("rot-key-1");

    // Also create and revoke another key
    await localKms.rotateKey(newKeyId);
    const intermediateKey = newKeyId;
    await localKms.revokeKey(intermediateKey, "Security compromise simulation");

    const response = await service.getPublicVerificationKeys(shift.token);

    // Verify rot-key-1 is present with ROTATED status
    const rotatedKey = response.keys.find((k) => k.kid === "rot-key-1");
    expect(rotatedKey).toBeDefined();
    expect(rotatedKey?.status).toBe("ROTATED");

    // Verify revoked key is EXCLUDED
    const revokedKey = response.keys.find((k) => k.kid === intermediateKey);
    expect(revokedKey).toBeUndefined();

    // Verify currently active key is present
    const currentActive = response.keys.find((k) => k.status === "ACTIVE");
    expect(currentActive).toBeDefined();
    expect(currentActive?.kid).toBe(localKms.getActiveKeyId());
  });

  it("hashDoorPin validates PIN and hashes with RFC 9106 Argon2id", async () => {
    const hashed = await hashDoorPin("1234");
    expect(hashed.startsWith("$argon2id$")).toBe(true);
    expect(hashed).toContain("m=65536,t=3,p=4");

    await expect(hashDoorPin("")).rejects.toThrow(ValidationError);
    await expect(hashDoorPin("   ")).rejects.toThrow(ValidationError);
  });

  describe("Host-Level Scanner Authentication Lockout (LA-12 Phase 2)", () => {
    it("1. 19 failures across devices do not lock the host", async () => {
      const pinHash = await hashDoorPin("1234");
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([
          ["host-dist-test", { status: "ACTIVE", doorPinHash: pinHash }],
        ]),
      });

      // 4 devices x 4 failed attempts = 16 attempts
      for (let dev = 1; dev <= 4; dev++) {
        for (let attempt = 1; attempt <= 4; attempt++) {
          await expect(
            service.authenticateDoorDevice({
              deviceId: `device-${dev}`,
              pin: "9999",
              hostId: "host-dist-test",
            }),
          ).rejects.toThrow(/Invalid door PIN/);
        }
      }

      // Device 5 makes 3 failed attempts (Total = 19 failures)
      for (let attempt = 1; attempt <= 3; attempt++) {
        await expect(
          service.authenticateDoorDevice({
            deviceId: "device-5",
            pin: "9999",
            hostId: "host-dist-test",
          }),
        ).rejects.toThrow(/Invalid door PIN/);
      }

      // Device 6 can still authenticate with valid PIN (Host is NOT locked)
      const shift = await service.authenticateDoorDevice({
        deviceId: "device-6",
        pin: "1234",
        hostId: "host-dist-test",
      });
      expect(shift.token.startsWith("shift_")).toBe(true);
      expect(shift.deviceId).toBe("device-6");
    });

    it("2. 20th failure across devices activates 15-minute host-wide lockout", async () => {
      const pinHash = await hashDoorPin("1234");
      const partnerAccount = { status: "ACTIVE", doorPinHash: pinHash };
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([["host-lockout-test", partnerAccount]]),
      });

      // 4 devices x 4 attempts = 16 failures
      for (let dev = 1; dev <= 4; dev++) {
        for (let attempt = 1; attempt <= 4; attempt++) {
          await expect(
            service.authenticateDoorDevice({
              deviceId: `device-${dev}`,
              pin: "9999",
              hostId: "host-lockout-test",
            }),
          ).rejects.toThrow(/Invalid door PIN/);
        }
      }

      // Device 5 makes 3 attempts (Total = 19 failures)
      for (let attempt = 1; attempt <= 3; attempt++) {
        await expect(
          service.authenticateDoorDevice({
            deviceId: "device-5",
            pin: "9999",
            hostId: "host-lockout-test",
          }),
        ).rejects.toThrow(/Invalid door PIN/);
      }

      // 20th failure on device 6 triggers host-wide lockout
      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-6",
          pin: "9999",
          hostId: "host-lockout-test",
        }),
      ).rejects.toThrow(/Invalid door PIN/);

      // Verify host lockout is now active: all devices rejected with HOST_THROTTLED
      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-innocent",
          pin: "1234",
          hostId: "host-lockout-test",
        }),
      ).rejects.toThrow(/temporarily throttled until .* due to excessive failed attempts/);
    });

    it("3. rolling-window expiry: failures older than 15 minutes are excluded from count", async () => {
      const pinHash = await hashDoorPin("1234");
      const partnerAccount = { status: "ACTIVE", doorPinHash: pinHash };
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([["host-rolling-test", partnerAccount]]),
      });

      // Inject 19 failures with timestamps 16 minutes in the past
      const pastTime = new Date(Date.now() - 16 * 60 * 1000);
      const hostFailures: Date[] = Array.from({ length: 19 }, () => pastTime);
      service.seedTestHostFailures("host-rolling-test", hostFailures);

      // 1 new failure occurs now (19 old failures are expired > 15m)
      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-now",
          pin: "9999",
          hostId: "host-rolling-test",
        }),
      ).rejects.toThrow(/Invalid door PIN\. 4 attempts remaining/);

      // Host must NOT be locked because active count in trailing 15m is only 1
      const shift = await service.authenticateDoorDevice({
        deviceId: "device-success",
        pin: "1234",
        hostId: "host-rolling-test",
      });
      expect(shift.token.startsWith("shift_")).toBe(true);
    });

    it("4. active host lockout skips Argon2id and rejects immediately", async () => {
      const pinHash = await hashDoorPin("1234");
      const lockedUntil = new Date(Date.now() + 10 * 60 * 1000);
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([
          [
            "host-prelocked",
            { status: "ACTIVE", doorPinHash: pinHash, doorPinLockedUntil: lockedUntil },
          ],
        ]),
      });

      const startTime = Date.now();
      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-any",
          pin: "1234",
          hostId: "host-prelocked",
        }),
      ).rejects.toThrow(/temporarily throttled until/);
      const duration = Date.now() - startTime;

      // Without Argon2id computation (~60ms), rejection executes in < 20ms
      expect(duration).toBeLessThan(30);
    });

    it("5. active host lockout creates no new failure events", async () => {
      const pinHash = await hashDoorPin("1234");
      const lockedUntil = new Date(Date.now() + 10 * 60 * 1000);
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([
          [
            "host-no-events",
            { status: "ACTIVE", doorPinHash: pinHash, doorPinLockedUntil: lockedUntil },
          ],
        ]),
      });

      // Submit 5 blocked requests during active lockout
      for (let i = 0; i < 5; i++) {
        await expect(
          service.authenticateDoorDevice({
            deviceId: `device-${i}`,
            pin: "wrong-pin",
            hostId: "host-no-events",
          }),
        ).rejects.toThrow(/temporarily throttled until/);
      }

      // Failure ledger must remain empty (0 events recorded during active lockout)
      const recordedFailures = service.getTestHostFailures("host-no-events");
      expect(recordedFailures.length).toBe(0);
    });

    it("6. host lockout is not extended by blocked requests arriving during lockout", async () => {
      const pinHash = await hashDoorPin("1234");
      const originalLockedUntil = new Date(Date.now() + 12 * 60 * 1000);
      const partnerRecord = {
        status: "ACTIVE",
        doorPinHash: pinHash,
        doorPinLockedUntil: new Date(originalLockedUntil),
      };
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([["host-no-extend", partnerRecord]]),
      });

      // Send blocked requests
      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-flooder",
          pin: "9999",
          hostId: "host-no-extend",
        }),
      ).rejects.toThrow(/temporarily throttled until/);

      // Lockout timestamp must be unchanged
      expect(partnerRecord.doorPinLockedUntil.getTime()).toBe(originalLockedUntil.getTime());
    });

    it("7. device-level lockout remains independent from host lockout", async () => {
      const pinHash = await hashDoorPin("1234");
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([
          ["host-independent", { status: "ACTIVE", doorPinHash: pinHash }],
        ]),
      });

      // Device A exhausts 5 attempts -> locked for 30m
      for (let i = 1; i <= 5; i++) {
        await expect(
          service.authenticateDoorDevice({
            deviceId: "device-a",
            pin: "9999",
            hostId: "host-independent",
          }),
        ).rejects.toThrow(/Invalid door PIN/);
      }
      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-a",
          pin: "1234",
          hostId: "host-independent",
        }),
      ).rejects.toThrow(/is locked out due to 5 failed PIN attempts/);

      // Device B under same host authenticates successfully (Device A's lockout is isolated)
      const shift = await service.authenticateDoorDevice({
        deviceId: "device-b",
        pin: "1234",
        hostId: "host-independent",
      });
      expect(shift.token.startsWith("shift_")).toBe(true);
      expect(shift.deviceId).toBe("device-b");
    });

    it("8. PIN hash rotation rejects stale authentication when credential changed", async () => {
      const oldPinHash = await hashDoorPin("1234");
      const partnerRecord = { status: "ACTIVE", doorPinHash: oldPinHash };
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([["host-rotated-pin", partnerRecord]]),
      });

      // Simulate admin changing PIN during verification by updating doorPinHash
      const newPinHash = await hashDoorPin("5678");
      // Mutate stored hash after Phase A capture (simulated)
      partnerRecord.doorPinHash = newPinHash;

      // Re-authenticating with old PIN "1234" is rejected because stored hash changed to "5678"
      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-stale",
          pin: "1234",
          hostId: "host-rotated-pin",
        }),
      ).rejects.toThrow(/Invalid door PIN/);

      // Valid new PIN succeeds
      const shift = await service.authenticateDoorDevice({
        deviceId: "device-stale",
        pin: "5678",
        hostId: "host-rotated-pin",
      });
      expect(shift.token.startsWith("shift_")).toBe(true);
    });

    it("9. successful login does not clear active host lockout", async () => {
      const pinHash = await hashDoorPin("1234");
      const lockedUntil = new Date(Date.now() + 15 * 60 * 1000);
      const partnerRecord = {
        status: "ACTIVE",
        doorPinHash: pinHash,
        doorPinLockedUntil: new Date(lockedUntil),
      };
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([["host-locked-login", partnerRecord]]),
      });

      // Attempt login with valid PIN while host is locked
      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-bypass",
          pin: "1234",
          hostId: "host-locked-login",
        }),
      ).rejects.toThrow(/temporarily throttled until/);

      // Invariant: Active host lockout is NOT cleared
      expect(partnerRecord.doorPinLockedUntil).not.toBeNull();
      expect(partnerRecord.doorPinLockedUntil.getTime()).toBe(lockedUntil.getTime());
    });

    it("10. suspended partner remains blocked with ForbiddenError", async () => {
      const pinHash = await hashDoorPin("1234");
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: true,
        inMemoryPartnerAccounts: new Map([
          ["host-suspended", { status: "SUSPENDED", doorPinHash: pinHash }],
        ]),
      });

      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-suspended",
          pin: "1234",
          hostId: "host-suspended",
        }),
      ).rejects.toThrow(ForbiddenError);
    });

    it("11. fails closed when database persistence is missing outside test environments", async () => {
      const pinHash = await hashDoorPin("1234");
      // isTestEnvironment explicitly set to false without database
      const service = new DoorValidationService({
        kms,
        isTestEnvironment: false,
        inMemoryPartnerAccounts: new Map([
          ["host-prod-fail", { status: "ACTIVE", doorPinHash: pinHash }],
        ]),
      });

      await expect(
        service.authenticateDoorDevice({
          deviceId: "device-prod",
          pin: "1234",
          hostId: "host-prod-fail",
        }),
      ).rejects.toThrow(/FATAL: Database persistence required for DoorValidationService/);
    });
  });
});
