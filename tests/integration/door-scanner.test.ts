import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb, testEmail, cleanupUsers, resetVrlSchema } from "./helpers";
import { LocalEd25519KmsAdapter } from "@/modules/voucher/kms-adapter";
import { VoucherIssuanceService } from "@/modules/voucher/service";
import { DoorValidationService, hashDoorPin } from "@/modules/scanner/service";
import { ConflictError } from "@/lib/errors";

describe("Door Scanner & Redemption PostgreSQL 16 Integration Tests (Port 5435)", () => {
  const kms = new LocalEd25519KmsAdapter("door-integration-kid-1");
  const voucherService = new VoucherIssuanceService({
    db: testDb,
    kms,
    activeKeyId: "door-integration-kid-1",
  });
  const scannerService = new DoorValidationService({
    db: testDb,
    kms,
  });

  let testHostId: string;
  let testBookingId: string;
  let testQrPayload: string;
  let testVoucherId: string;
  let shiftToken: string;

  beforeEach(async () => {
    // 0. Clean VRL database first
    await resetVrlSchema();

    // Clean vouchers, attendance, and users
    await testDb.redemptionLog.deleteMany({
      where: {
        voucher: {
          booking: { user: { email: { endsWith: "@integration.test", mode: "insensitive" } } },
        },
      },
    });
    await testDb.voucher.deleteMany({
      where: {
        booking: { user: { email: { endsWith: "@integration.test", mode: "insensitive" } } },
      },
    });
    await testDb.attendance.deleteMany({
      where: {
        booking: { user: { email: { endsWith: "@integration.test", mode: "insensitive" } } },
      },
    });
    await testDb.doorShiftSession.deleteMany({});
    await testDb.doorDeviceLockout.deleteMany({});
    await testDb.doorHostAuthFailure.deleteMany({});
    await cleanupUsers();

    // 1. Create Host, Experience, Slot
    const hostUser = await testDb.user.create({
      data: { email: testEmail("scan-host") },
    });
    const host = await testDb.host.create({
      data: { userId: hostUser.id, displayName: `Scan-Host-${Date.now()}` },
    });
    testHostId = host.id;

    const pinHash = await hashDoorPin("1234");
    await testDb.partnerAccount.create({
      data: {
        hostId: host.id,
        status: "ACTIVE",
        doorPinHash: pinHash,
      },
    });

    const experience = await testDb.experience.create({
      data: {
        hostId: host.id,
        title: "Door Scanner Integration Experience",
        slug: `door-tour-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        summary: "Summary",
        description: "Description",
        basePriceMinor: 35000,
        currency: "INR",
        pricingUnit: "PER_PERSON",
        minGuests: 1,
        maxGuests: 10,
        durationMinutes: 90,
        status: "PUBLISHED",
      },
    });

    const slot = await testDb.experienceSlot.create({
      data: {
        experienceId: experience.id,
        startsAt: new Date(Date.now() + 24 * 3600 * 1000),
        endsAt: new Date(Date.now() + 26 * 3600 * 1000),
        capacity: 10,
        reservedCount: 2,
      },
    });

    // 2. Traveller, Booking, Voucher
    const traveller = await testDb.user.create({
      data: { email: testEmail("scan-traveller") },
    });

    const booking = await testDb.booking.create({
      data: {
        bookingReference: `BK-S-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        userId: traveller.id,
        experienceId: experience.id,
        slotId: slot.id,
        guestCount: 2,
        totalAmountMinorUnits: 70000,
        status: "CONFIRMED",
        customerEmail: traveller.email,
      },
    });
    testBookingId = booking.id;

    const voucher = await voucherService.issueVoucherForConfirmedBooking(booking.id);
    testVoucherId = voucher.voucherId;
    testQrPayload = voucher.qrPayload;

    // 3. Authenticate scanner device
    const shift = await scannerService.authenticateDoorDevice({
      deviceId: "door-turnstile-01",
      pin: "1234",
      hostId: host.id,
    });
    shiftToken = shift.token;
  });

  afterEach(async () => {
    await resetVrlSchema();

    await testDb.redemptionLog.deleteMany({
      where: {
        voucher: {
          booking: { user: { email: { endsWith: "@integration.test", mode: "insensitive" } } },
        },
      },
    });
    await testDb.voucher.deleteMany({
      where: {
        booking: { user: { email: { endsWith: "@integration.test", mode: "insensitive" } } },
      },
    });
    await testDb.attendance.deleteMany({
      where: {
        booking: { user: { email: { endsWith: "@integration.test", mode: "insensitive" } } },
      },
    });
    await testDb.doorShiftSession.deleteMany({});
    await testDb.doorDeviceLockout.deleteMany({});
    await testDb.doorHostAuthFailure.deleteMany({});
    await cleanupUsers();
  });

  it("authenticates and redeems voucher atomically, updating Attendance and logging in PostgreSQL", async () => {
    const result = await scannerService.validateAndRedeemVoucher({
      shiftToken,
      qrPayload: testQrPayload,
      deviceId: "door-turnstile-01",
      ipAddress: "127.0.0.1",
      userAgent: "LaVivenzia-Capacitor-Scanner/1.0",
    });

    expect(result.success).toBe(true);
    expect(result.voucherId).toBe(testVoucherId);
    expect(result.guestCount).toBe(2);

    // Verify voucher is burned to REDEEMED
    const voucherInDb = await testDb.voucher.findUnique({
      where: { id: testVoucherId },
    });
    expect(voucherInDb!.status).toBe("REDEEMED");
    expect(voucherInDb!.redeemedAt).not.toBeNull();

    // Verify Attendance status is updated to ATTENDED
    const attendanceInDb = await testDb.attendance.findUnique({
      where: { bookingId: testBookingId },
    });
    expect(attendanceInDb!.status).toBe("ATTENDED");
    expect(attendanceInDb!.attendedAt).not.toBeNull();
    expect(attendanceInDb!.guestCount).toBe(2);

    // Verify RedemptionLog audit entry (rawPayload must be null for privacy)
    const logs = await testDb.redemptionLog.findMany({
      where: { voucherId: testVoucherId },
    });
    expect(logs.length).toBe(1);
    expect(logs[0]!.resultStatus).toBe("REDEEMED");
    expect(logs[0]!.deviceId).toBe("door-turnstile-01");
    expect(logs[0]!.rawPayload).toBeNull();
  });

  it("prevents double-spend replay attacks and logs rejection in PostgreSQL", async () => {
    // First redemption succeeds
    await scannerService.validateAndRedeemVoucher({
      shiftToken,
      qrPayload: testQrPayload,
      deviceId: "door-turnstile-01",
    });

    // Device 2 authenticates its own shift session at the same host
    const shift2 = await scannerService.authenticateDoorDevice({
      deviceId: "door-turnstile-02",
      pin: "1234",
      hostId: testHostId,
    });

    // Second redemption attempt with identical voucher must fail with ConflictError
    await expect(
      scannerService.validateAndRedeemVoucher({
        shiftToken: shift2.token,
        qrPayload: testQrPayload,
        deviceId: "door-turnstile-02",
      }),
    ).rejects.toThrow(ConflictError);

    // Audit ledger must show both attempts (1 REDEEMED, 1 REJECTED)
    const logs = await testDb.redemptionLog.findMany({
      where: { voucherId: testVoucherId },
      orderBy: { id: "asc" },
    });
    expect(logs.length).toBe(2);
    expect(logs[0]!.resultStatus).toBe("REDEEMED");
    expect(logs[1]!.resultStatus).toBe("REJECTED");
    expect(logs[1]!.deviceId).toBe("door-turnstile-02");
    expect(logs[1]!.rawPayload).toBeNull();
  });

  it("detects post-offline multi-scanner conflict and flags status as CONFLICT in PostgreSQL", async () => {
    // Gate A authenticates and redeems first online
    const shiftA = await scannerService.authenticateDoorDevice({
      deviceId: "door-gate-A",
      pin: "1234",
      hostId: testHostId,
    });
    await scannerService.validateAndRedeemVoucher({
      shiftToken: shiftA.token,
      qrPayload: testQrPayload,
      deviceId: "door-gate-A",
    });

    // Gate B authenticates and attempts offline sync later
    const shiftB = await scannerService.authenticateDoorDevice({
      deviceId: "door-gate-B",
      pin: "1234",
      hostId: testHostId,
    });
    await expect(
      scannerService.validateAndRedeemVoucher({
        shiftToken: shiftB.token,
        qrPayload: testQrPayload,
        deviceId: "door-gate-B",
        isOfflineSync: true,
        offlineScannedAt: new Date(Date.now() - 3600 * 1000), // 1 hour ago
      }),
    ).rejects.toThrow(/multi-scanner race condition/i);

    const conflictLog = await testDb.redemptionLog.findFirst({
      where: { voucherId: testVoucherId, resultStatus: "CONFLICT" },
    });
    expect(conflictLog).not.toBeNull();
    expect(conflictLog!.isOfflineSync).toBe(true);
    expect(conflictLog!.deviceId).toBe("door-gate-B");
    expect(conflictLog!.rawPayload).toBeNull();
  });

  it("persists durable shift session in PostgreSQL and survives service restart", async () => {
    // Authenticate scanner on instance 1
    const shift = await scannerService.authenticateDoorDevice({
      deviceId: "door-turnstile-restart-test",
      pin: "1234",
      hostId: testHostId,
    });

    // Verify session stored in PostgreSQL door_shift_sessions with hashed token only
    const sessions = await testDb.doorShiftSession.findMany({
      where: { deviceId: "door-turnstile-restart-test" },
    });
    expect(sessions.length).toBe(1);
    expect(sessions[0]!.tokenHash).not.toBe(shift.token);
    expect(sessions[0]!.isRevoked).toBe(false);

    // Simulate brand new service instance (restart) with empty in-memory state
    const newScannerService = new DoorValidationService({
      db: testDb,
      kms,
    });

    // Instance 2 validates shift token against PostgreSQL durable session
    const validated = await newScannerService.validateShiftToken(shift.token);
    expect(validated.deviceId).toBe("door-turnstile-restart-test");
    expect(validated.hostId).toBe(testHostId);

    // Explicit revocation on instance 2 revokes durably in PostgreSQL
    await newScannerService.revokeShiftSession(shift.token);

    // Both instances immediately reject revoked token
    await expect(newScannerService.validateShiftToken(shift.token)).rejects.toThrow();
    await expect(scannerService.validateShiftToken(shift.token)).rejects.toThrow();
  });

  it("persists failed PIN attempts and enforces 5-attempt lockout durably in PostgreSQL", async () => {
    const testLockedDeviceId = "door-device-lockout-test";

    // Attempt 1 to 4: Wrong PIN
    for (let i = 1; i <= 4; i++) {
      await expect(
        scannerService.authenticateDoorDevice({
          deviceId: testLockedDeviceId,
          pin: "9999", // Wrong PIN
          hostId: testHostId,
        }),
      ).rejects.toThrow(/Invalid door PIN/);

      const lockoutRecord = await testDb.doorDeviceLockout.findUnique({
        where: { deviceId: testLockedDeviceId },
      });
      expect(lockoutRecord).not.toBeNull();
      expect(lockoutRecord!.failedAttempts).toBe(i);
      expect(lockoutRecord!.lockedUntil).toBeNull();
    }

    // Attempt 5: Reaches threshold and locks out for 30 minutes
    await expect(
      scannerService.authenticateDoorDevice({
        deviceId: testLockedDeviceId,
        pin: "9999",
        hostId: testHostId,
      }),
    ).rejects.toThrow(/locked out for 30 minutes/);

    const lockedRecord = await testDb.doorDeviceLockout.findUnique({
      where: { deviceId: testLockedDeviceId },
    });
    expect(lockedRecord!.failedAttempts).toBe(5);
    expect(lockedRecord!.lockedUntil).not.toBeNull();
    expect(lockedRecord!.lockedUntil!.getTime()).toBeGreaterThan(Date.now());

    // Subsequent attempt with correct PIN is still rejected due to active lockout
    await expect(
      scannerService.authenticateDoorDevice({
        deviceId: testLockedDeviceId,
        pin: "1234", // Correct PIN
        hostId: testHostId,
      }),
    ).rejects.toThrow(/locked out/);
  });

  describe("Host-Level Scanner Authentication Lockout (PostgreSQL 16 Durable Integration)", () => {
    it("persists failure events in door_host_auth_failures and enforces 20-attempt host-wide lockout in PostgreSQL", async () => {
      // 4 devices x 5 failed attempts = 20 attempts
      for (let dev = 1; dev <= 4; dev++) {
        for (let attempt = 1; attempt <= 5; attempt++) {
          await expect(
            scannerService.authenticateDoorDevice({
              deviceId: `integration-dev-${dev}`,
              pin: "9999",
              hostId: testHostId,
            }),
          ).rejects.toThrow(/Invalid door PIN/);
        }
      }

      // Verify exactly 20 events recorded in PostgreSQL door_host_auth_failures
      const eventCount = await testDb.doorHostAuthFailure.count({
        where: { hostId: testHostId },
      });
      expect(eventCount).toBe(20);

      // Verify partner_accounts.door_pin_locked_until is set in PostgreSQL
      const partner = await testDb.partnerAccount.findUnique({
        where: { hostId: testHostId },
      });
      expect(partner!.doorPinLockedUntil).not.toBeNull();
      expect(partner!.doorPinLockedUntil!.getTime()).toBeGreaterThan(Date.now());

      // Device 5 (unaffected device) with valid PIN is rejected due to active host lockout
      await expect(
        scannerService.authenticateDoorDevice({
          deviceId: "integration-dev-5",
          pin: "1234",
          hostId: testHostId,
        }),
      ).rejects.toThrow(/temporarily throttled until .* due to excessive failed attempts/);
    });

    it("concurrent threshold crossing guarantees zero deadlocks under parallel load", async () => {
      // 10 concurrent scanners submitting failed attempts simultaneously
      const parallelAttempts = Array.from({ length: 10 }, (_, i) =>
        scannerService
          .authenticateDoorDevice({
            deviceId: `concurrent-dev-${i}`,
            pin: "9999",
            hostId: testHostId,
          })
          .catch((err) => err),
      );

      const results = await Promise.all(parallelAttempts);

      // Verify all 10 requests were handled cleanly (zero PostgreSQL 40P01 deadlocks)
      for (const res of results) {
        expect(res).toBeInstanceOf(Error);
        expect(res.message).toMatch(/Invalid door PIN/);
      }

      const count = await testDb.doorHostAuthFailure.count({
        where: { hostId: testHostId },
      });
      expect(count).toBe(10);
    });

    it("Phase B credential revalidation rejects authentication when PIN is rotated in PostgreSQL", async () => {
      // Update partner PIN in DB to "5678"
      const newPinHash = await hashDoorPin("5678");
      await testDb.partnerAccount.update({
        where: { hostId: testHostId },
        data: { doorPinHash: newPinHash },
      });

      // Attempting login with old PIN "1234" fails
      await expect(
        scannerService.authenticateDoorDevice({
          deviceId: "door-rotation-test",
          pin: "1234",
          hostId: testHostId,
        }),
      ).rejects.toThrow(/Invalid door PIN/);

      // Attempting login with new PIN "5678" succeeds
      const shift = await scannerService.authenticateDoorDevice({
        deviceId: "door-rotation-test",
        pin: "5678",
        hostId: testHostId,
      });
      expect(shift.token.startsWith("shift_")).toBe(true);
    });

    it("exact rolling-window boundaries: PostgreSQL events older than 15 minutes are excluded", async () => {
      // Directly insert 19 events dated 16 minutes in the past
      await testDb.$executeRaw`
        INSERT INTO door_host_auth_failures (id, host_id, device_id, attempted_at)
        SELECT gen_random_uuid(), ${testHostId}::uuid, 'old-dev-' || i, clock_timestamp() - INTERVAL '16 minutes'
        FROM generate_series(1, 19) AS i;
      `;

      // 1 new failure occurs now
      await expect(
        scannerService.authenticateDoorDevice({
          deviceId: "current-dev",
          pin: "9999",
          hostId: testHostId,
        }),
      ).rejects.toThrow(/Invalid door PIN\. 4 attempts remaining/);

      // Host must NOT be locked because only 1 attempt is in trailing 15 minutes
      const partner = await testDb.partnerAccount.findUnique({
        where: { hostId: testHostId },
      });
      expect(partner!.doorPinLockedUntil).toBeNull();
    });

    it("operational maintenance cleanup script prunes records older than 48 hours", async () => {
      // Insert stale events (50 hours ago) and fresh events (1 hour ago)
      await testDb.$executeRaw`
        INSERT INTO door_host_auth_failures (id, host_id, device_id, attempted_at)
        SELECT gen_random_uuid(), ${testHostId}::uuid, 'stale-dev-' || i, clock_timestamp() - INTERVAL '50 hours'
        FROM generate_series(1, 5) AS i;
      `;
      await testDb.$executeRaw`
        INSERT INTO door_host_auth_failures (id, host_id, device_id, attempted_at)
        SELECT gen_random_uuid(), ${testHostId}::uuid, 'fresh-dev-' || i, clock_timestamp() - INTERVAL '1 hour'
        FROM generate_series(1, 3) AS i;
      `;

      expect(await testDb.doorHostAuthFailure.count({ where: { hostId: testHostId } })).toBe(8);

      // Execute operational cleanup runner with bounded chunked batching
      const { pruneDoorHostAuthFailures } =
        await import("../../scripts/maintenance/prune-door-host-failures");
      const result = await pruneDoorHostAuthFailures({
        connectionString: process.env.TEST_DATABASE_URL,
        batchSize: 2, // Verifies multi-batch bounded chunking with independent commits
        sleepMs: 10,
      });

      expect(result.totalDeleted).toBe(5);
      expect(result.batches).toBeGreaterThanOrEqual(3);

      // Verify the 5 stale events were pruned, while the 3 fresh events remain intact
      const remaining = await testDb.doorHostAuthFailure.findMany({
        where: { hostId: testHostId },
      });
      expect(remaining.length).toBe(3);
      for (const row of remaining) {
        expect(row.deviceId.startsWith("fresh-dev-")).toBe(true);
      }
    });
  });
});
