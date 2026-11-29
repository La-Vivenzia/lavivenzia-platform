import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb, testEmail, cleanupUsers, resetVrlSchema } from "./helpers";
import { LocalEd25519KmsAdapter } from "@/modules/voucher/kms-adapter";
import { VoucherIssuanceService } from "@/modules/voucher/service";
import { HostVrlManager } from "@/modules/vrl/service";
import { unpackQrPayload } from "@/modules/voucher/serializer";

describe("Voucher Issuance & Lifecycle Integration Tests (Port 5435)", () => {
  const kms = new LocalEd25519KmsAdapter("test-voucher-kms-v1");
  const vrlManager = new HostVrlManager({ db: testDb });
  const voucherService = new VoucherIssuanceService({
    db: testDb,
    kms,
    activeKeyId: "test-voucher-kms-v1",
    vrlManager,
  });

  let testHostId: string;
  let testBookingId: string;
  let testSlotEndsAt: Date;

  beforeEach(async () => {
    // 0. Ensure clean slate for test domain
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
    await cleanupUsers();

    // 1. Host user & host
    const hostUser = await testDb.user.create({
      data: { email: testEmail("v-host") },
    });
    const host = await testDb.host.create({
      data: { userId: hostUser.id, displayName: `Voucher-Host-${Date.now()}` },
    });
    testHostId = host.id;

    // 2. Experience & Slot
    const experience = await testDb.experience.create({
      data: {
        hostId: host.id,
        title: "Voucher Issuance Test Tour",
        slug: `v-tour-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        summary: "Summary",
        description: "Description",
        basePriceMinor: 30000,
        currency: "INR",
        pricingUnit: "PER_PERSON",
        minGuests: 1,
        maxGuests: 10,
        durationMinutes: 90,
        status: "PUBLISHED",
      },
    });

    testSlotEndsAt = new Date(Date.now() + 48 * 3600 * 1000);
    const slot = await testDb.experienceSlot.create({
      data: {
        experienceId: experience.id,
        startsAt: new Date(Date.now() + 46 * 3600 * 1000),
        endsAt: testSlotEndsAt,
        capacity: 10,
        reservedCount: 2,
      },
    });

    // 3. Traveller & Confirmed Booking
    const traveller = await testDb.user.create({
      data: { email: testEmail("v-traveller") },
    });

    const booking = await testDb.booking.create({
      data: {
        bookingReference: `BK-V-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        userId: traveller.id,
        experienceId: experience.id,
        slotId: slot.id,
        guestCount: 2,
        totalAmountMinorUnits: 60000,
        status: "CONFIRMED",
        confirmedAt: new Date(),
        customerEmail: traveller.email,
      },
    });
    testBookingId = booking.id;
  });

  afterEach(async () => {
    // 1. Clean up VRL data first due to FK constraints
    await resetVrlSchema();

    // 2. Clean up vouchers and attendance before bookings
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

    // 3. Clean up rest of fixtures
    await cleanupUsers();
  });

  it("issues a cryptographically signed voucher and attendance record in PostgreSQL", async () => {
    const issued = await voucherService.issueVoucherForConfirmedBooking(testBookingId);

    expect(issued.bookingId).toBe(testBookingId);
    expect(issued.keyId).toBe("test-voucher-kms-v1");
    expect(issued.qrPayload.startsWith("LV1.test-voucher-kms-v1.")).toBe(true);

    // Verify voucher row in PostgreSQL
    const voucherInDb = await testDb.voucher.findUnique({
      where: { id: issued.voucherId },
    });
    expect(voucherInDb).not.toBeNull();
    expect(voucherInDb!.status).toBe("ISSUED");
    expect(voucherInDb!.bookingId).toBe(testBookingId);

    // D-03: expiry must be slot.endsAt + 120 minutes
    const expectedExpiryTime = testSlotEndsAt.getTime() + 120 * 60 * 1000;
    expect(Math.abs(voucherInDb!.expiresAt.getTime() - expectedExpiryTime)).toBeLessThan(1000);

    // Attendance record verification
    const attendanceInDb = await testDb.attendance.findUnique({
      where: { bookingId: testBookingId },
    });
    expect(attendanceInDb).not.toBeNull();
    expect(attendanceInDb!.status).toBe("NOT_ARRIVED");
    expect(attendanceInDb!.guestCount).toBe(2);

    // Unpack and verify Ed25519 signature directly
    const unpacked = unpackQrPayload(issued.qrPayload);
    expect(unpacked.claims.voucherId).toBe(issued.voucherId);
    expect(unpacked.claims.guestCount).toBe(2);

    const verified = await kms.verify({
      keyId: issued.keyId,
      message: Buffer.from(`LV_VOUCHER_V1:${unpacked.canonicalJson}`, "utf8"),
      signature: unpacked.signatureBytes,
    });
    expect(verified).toBe(true);
  });

  it("is idempotent: subsequent issuance returns identical voucher without creating extra rows", async () => {
    const first = await voucherService.issueVoucherForConfirmedBooking(testBookingId);
    const second = await voucherService.issueVoucherForConfirmedBooking(testBookingId);

    expect(second.voucherId).toBe(first.voucherId);
    expect(second.qrPayload).toBe(first.qrPayload);

    const totalVouchers = await testDb.voucher.count({
      where: { bookingId: testBookingId },
    });
    expect(totalVouchers).toBe(1);
  });

  it("revokes voucher and enqueues revocation into Host VRL Option C outbox", async () => {
    const initial = await voucherService.issueVoucherForConfirmedBooking(testBookingId);

    const revokeResult = await voucherService.revokeVoucher(
      testBookingId,
      "Customer requested itinerary cancellation",
    );

    expect(revokeResult.revokedVoucherId).toBe(initial.voucherId);
    expect(revokeResult.status).toBe("REVOKED");

    // Old voucher must be REVOKED in DB
    const voucherInDb = await testDb.voucher.findUnique({
      where: { id: initial.voucherId },
    });
    expect(voucherInDb!.status).toBe("REVOKED");
    expect(voucherInDb!.revocationReason).toBe("Customer requested itinerary cancellation");
    expect(voucherInDb!.revokedAt).not.toBeNull();

    // VRL outbox item must have been enqueued for the host
    const outboxRows = await testDb.$queryRaw<{ voucher_id: string; reason: string }[]>`
      SELECT voucher_id, reason FROM vrl.vrl_outbox_items
      WHERE host_id = ${testHostId}::uuid AND voucher_id = ${initial.voucherId}::uuid
    `;
    expect(outboxRows.length).toBe(1);
    expect(outboxRows[0]!.reason).toBe("Customer requested itinerary cancellation");
  });

  it("Option C replacement: revokes active voucher, mints successor, links predecessor/successor pointers, and enqueues VRL revocation", async () => {
    // 1. Issue initial voucher
    const initial = await voucherService.issueVoucherForConfirmedBooking(testBookingId);

    // 2. Perform replacement
    const replacement = await voucherService.replaceVoucher(testBookingId, "GUEST_COUNT_UPGRADE");

    expect(replacement.revokedVoucherId).toBe(initial.voucherId);
    expect(replacement.newVoucher.voucherId).not.toBe(initial.voucherId);

    // 3. Inspect PostgreSQL records directly
    const oldVoucher = await testDb.voucher.findUnique({
      where: { id: initial.voucherId },
    });
    const newVoucher = await testDb.voucher.findUnique({
      where: { id: replacement.newVoucher.voucherId },
    });

    expect(oldVoucher!.status).toBe("REVOKED");
    expect(oldVoucher!.revocationReason).toBe("GUEST_COUNT_UPGRADE");
    expect(oldVoucher!.replacedByVoucherId).toBe(newVoucher!.id);
    expect(oldVoucher!.replacesVoucherId).toBeNull();

    expect(newVoucher!.status).toBe("ISSUED");
    expect(newVoucher!.replacesVoucherId).toBe(oldVoucher!.id);
    expect(newVoucher!.replacedByVoucherId).toBeNull();

    // 4. Verify exactly ONE active (ISSUED) voucher exists for this booking
    const activeCount = await testDb.voucher.count({
      where: { bookingId: testBookingId, status: "ISSUED" },
    });
    expect(activeCount).toBe(1);

    // 5. Verify total historical vouchers for this booking is 2
    const totalCount = await testDb.voucher.count({
      where: { bookingId: testBookingId },
    });
    expect(totalCount).toBe(2);

    // 6. Verify VRL outbox contains revocation item for predecessor
    const outboxRows = await testDb.$queryRaw<{ voucher_id: string; reason: string }[]>`
      SELECT voucher_id, reason FROM vrl.vrl_outbox_items
      WHERE host_id = ${testHostId}::uuid AND voucher_id = ${initial.voucherId}::uuid
    `;
    expect(outboxRows.length).toBe(1);
    expect(outboxRows[0]!.reason).toBe("GUEST_COUNT_UPGRADE");
  });

  it("Enforces partial unique index: rejects inserting a second active (ISSUED) voucher for same booking", async () => {
    // 1. Issue first voucher
    await voucherService.issueVoucherForConfirmedBooking(testBookingId);

    // 2. Attempt to directly insert a second ISSUED voucher for the same booking
    await expect(
      testDb.voucher.create({
        data: {
          bookingId: testBookingId,
          keyId: "test-voucher-kms-v1",
          qrPayload: "dummy-qr-second",
          signature: "dummy-sig-second",
          status: "ISSUED",
          expiresAt: new Date(Date.now() + 3600 * 1000),
        },
      }),
    ).rejects.toThrow();

    // Verify error violates uq_active_voucher_per_booking
    try {
      await testDb.voucher.create({
        data: {
          bookingId: testBookingId,
          keyId: "test-voucher-kms-v1",
          qrPayload: "dummy-qr-second",
          signature: "dummy-sig-second",
          status: "ISSUED",
          expiresAt: new Date(Date.now() + 3600 * 1000),
        },
      });
      expect.unreachable("Direct insert should have thrown");
    } catch (err: any) {
      expect(err.message).toMatch(/uq_active_voucher_per_booking|Unique constraint/i);
    }
  });

  it("Enforces same-booking replacement trigger: rejects replacing a voucher that belongs to another booking", async () => {
    // 1. Issue first voucher on booking 1
    const voucher1 = await voucherService.issueVoucherForConfirmedBooking(testBookingId);

    // 2. Create booking 2
    const booking2 = await testDb.booking.create({
      data: {
        bookingReference: `BK-V2-${Date.now()}`,
        userId: (await testDb.user.create({ data: { email: testEmail("v-other") } })).id,
        experienceId: (await testDb.booking.findUnique({ where: { id: testBookingId } }))!
          .experienceId,
        slotId: (await testDb.booking.findUnique({ where: { id: testBookingId } }))!.slotId,
        guestCount: 1,
        totalAmountMinorUnits: 30000,
        status: "CONFIRMED",
      },
    });

    // 3. Attempt to insert a voucher for booking 2 with replaces_voucher_id pointing to voucher1
    await expect(
      testDb.voucher.create({
        data: {
          bookingId: booking2.id,
          keyId: "test-voucher-kms-v1",
          qrPayload: "dummy-cross-booking",
          signature: "dummy-sig",
          status: "ISSUED",
          expiresAt: new Date(Date.now() + 3600 * 1000),
          replacesVoucherId: voucher1.voucherId,
        },
      }),
    ).rejects.toThrow();

    try {
      await testDb.voucher.create({
        data: {
          bookingId: booking2.id,
          keyId: "test-voucher-kms-v1",
          qrPayload: "dummy-cross-booking",
          signature: "dummy-sig",
          status: "ISSUED",
          expiresAt: new Date(Date.now() + 3600 * 1000),
          replacesVoucherId: voucher1.voucherId,
        },
      });
      expect.unreachable("Cross-booking replacement should have thrown");
    } catch (err: any) {
      expect(err.message).toMatch(/Voucher replacement must belong to the same booking/i);
    }
  });

  it("Enforces self-replacement check constraint", async () => {
    const voucher = await voucherService.issueVoucherForConfirmedBooking(testBookingId);

    await expect(
      testDb.$executeRawUnsafe(
        `UPDATE public.vouchers SET replaces_voucher_id = '${voucher.voucherId}' WHERE id = '${voucher.voucherId}'`,
      ),
    ).rejects.toThrow();

    try {
      await testDb.$executeRawUnsafe(
        `UPDATE public.vouchers SET replaces_voucher_id = '${voucher.voucherId}' WHERE id = '${voucher.voucherId}'`,
      );
      expect.unreachable("Self-replace should have thrown");
    } catch (err: any) {
      expect(err.message).toMatch(/chk_vouchers_no_self_replace|violates check constraint/i);
    }
  });

  it("Concurrent replacement requests cannot issue multiple successors", async () => {
    // 1. Issue initial voucher
    const initial = await voucherService.issueVoucherForConfirmedBooking(testBookingId);

    // 2. Fire two concurrent replacement requests simultaneously
    const results = await Promise.allSettled([
      voucherService.replaceVoucher(testBookingId, "CONCURRENT_REASON_A"),
      voucherService.replaceVoucher(testBookingId, "CONCURRENT_REASON_B"),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    // Exactly one must succeed, and the other must be rejected
    expect(fulfilled.length).toBe(1);
    expect(rejected.length).toBe(1);

    // Verify in database: exactly ONE active voucher exists
    const activeCount = await testDb.voucher.count({
      where: { bookingId: testBookingId, status: "ISSUED" },
    });
    expect(activeCount).toBe(1);

    // Verify predecessor was replaced by exactly one successor
    const predecessor = await testDb.voucher.findUnique({
      where: { id: initial.voucherId },
    });
    expect(predecessor!.status).toBe("REVOKED");
    expect(predecessor!.replacedByVoucherId).toBeDefined();

    // Verify exactly 2 vouchers total exist for this booking (initial revoked + 1 successor)
    const totalCount = await testDb.voucher.count({
      where: { bookingId: testBookingId },
    });
    expect(totalCount).toBe(2);
  });
});
