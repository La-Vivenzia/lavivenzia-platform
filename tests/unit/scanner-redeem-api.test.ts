/* eslint-disable @typescript-eslint/no-explicit-any */
// Set test environment secrets before importing modules that touch @/lib/env
process.env.SESSION_SECRET =
  process.env.SESSION_SECRET ?? "0123456789012345678901234567890123456789012345678901234567890123";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
process.env.APP_URL = process.env.APP_URL ?? "http://localhost:3000";

import { describe, expect, it, vi, beforeEach } from "vitest";
import { LocalEd25519KmsAdapter } from "@/modules/voucher/kms-adapter";
import { DoorValidationService, hashDoorPin } from "@/modules/scanner/service";
import { packQrPayload, computeVoucherCanonicalBytesAndDigest } from "@/modules/voucher/serializer";
import type { VoucherClaimsPayload } from "@/modules/voucher/ports";

// ── Mock Container ──────────────────────────────────────────────────────────
let mockDoorService: DoorValidationService;
vi.mock("@/lib/container", () => ({
  getDoorValidationService: () => mockDoorService,
}));

describe("Scanner Redemption API (POST /api/v1/scanner/redeem)", () => {
  let localKms: LocalEd25519KmsAdapter;
  let activeShiftToken: string;
  let testDeviceId: string;
  let testHostId: string;
  let POST: (request: Request, context?: any) => Promise<Response>;

  // Mock database fixtures
  let mockVoucherRow: any;
  let mockAuditLogs: any[];
  let mockVoucherUpdates: any[];
  let mockAttendanceUpserts: any[];
  let mockDb: any;

  // Standard valid claims and signed QR payload
  let validClaims: VoucherClaimsPayload;
  let validQrPayload: string;

  beforeEach(async () => {
    const routeMod = await import("@/app/api/v1/scanner/redeem/route");
    POST = routeMod.POST;

    testDeviceId = "door-scanner-device-01";
    testHostId = "host-tenant-01";
    mockAuditLogs = [];
    mockVoucherUpdates = [];
    mockAttendanceUpserts = [];

    localKms = new LocalEd25519KmsAdapter("scanner-active-kid-1");

    validClaims = {
      voucherId: "e99391d4-8843-4e38-9289-e1610e6e7d6f",
      bookingId: "7cb52668-cb0e-4a6c-9411-ae9d71c84967",
      bookingReference: "BK-REDEEM-1234",
      experienceId: "a1a1a1a1-b2b2-c3c3-d4d4-e5e5e5e5e5e5",
      slotId: "f1f1f1f1-f2f2-f3f3-f4f4-f5f5f5f5f5f5",
      guestCount: 2,
      travellerEmail: "traveller@example.com",
      issuedAt: new Date(Date.now() - 3600 * 1000).toISOString(),
      expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    };

    const { canonicalJson, canonicalMessageBytes } =
      computeVoucherCanonicalBytesAndDigest(validClaims);
    const signResult = await localKms.sign({
      keyId: "scanner-active-kid-1",
      message: canonicalMessageBytes,
    });
    validQrPayload = packQrPayload("scanner-active-kid-1", canonicalJson, signResult.signature);

    mockVoucherRow = {
      voucher_id: validClaims.voucherId,
      booking_id: validClaims.bookingId,
      voucher_status: "ISSUED",
      voucher_expires_at: new Date(validClaims.expiresAt),
      host_id: testHostId,
      booking_reference: validClaims.bookingReference,
      guest_count: validClaims.guestCount,
    };

    const mockTx = {
      $queryRaw: vi.fn(async () => {
        return mockVoucherRow ? [mockVoucherRow] : [];
      }),
      redemptionLog: {
        create: vi.fn(async ({ data }: any) => {
          mockAuditLogs.push(data);
          return { id: "log-" + mockAuditLogs.length, ...data };
        }),
      },
      voucher: {
        update: vi.fn(async ({ where, data }: any) => {
          mockVoucherUpdates.push({ where, data });
          if (mockVoucherRow && mockVoucherRow.voucher_id === where.id) {
            mockVoucherRow.voucher_status = data.status;
          }
          return { id: where.id, ...data };
        }),
      },
      attendance: {
        upsert: vi.fn(async ({ where, create, update }: any) => {
          mockAttendanceUpserts.push({ where, create, update });
          return { id: "att-1", ...create };
        }),
      },
    };

    mockDb = {
      $transaction: vi.fn(async (cb: (tx: any) => Promise<any>) => cb(mockTx)),
    };

    const pinHash = await hashDoorPin("1234");
    mockDoorService = new DoorValidationService({
      db: mockDb,
      kms: localKms,
      inMemoryPartnerAccounts: new Map([[testHostId, { status: "ACTIVE", doorPinHash: pinHash }]]),
    });

    const shift = await mockDoorService.authenticateDoorDevice({
      deviceId: testDeviceId,
      pin: "1234",
      hostId: testHostId,
    });
    activeShiftToken = shift.token;
  });

  it("1. authorized scanner redeems valid voucher (HTTP 200)", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
        deviceId: testDeviceId,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.voucherId).toBe(validClaims.voucherId);
    expect(body.status).toBe("REDEEMED");
    expect(body.bookingReference).toBe(validClaims.bookingReference);
    expect(body.guestCount).toBe(2);
    expect(body.admittedAt).toBeDefined();

    // Verify database updates
    expect(mockVoucherUpdates.length).toBe(1);
    expect(mockVoucherUpdates[0].data.status).toBe("REDEEMED");

    expect(mockAttendanceUpserts.length).toBe(1);
    expect(mockAttendanceUpserts[0].create.status).toBe("ATTENDED");

    // Cache-Control headers check: strictly private and non-cacheable
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("pragma")).toBe("no-cache");
  });

  it("2. supports x-shift-token header alternative to Authorization: Bearer", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-shift-token": activeShiftToken,
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.status).toBe("REDEEMED");
  });

  it("3. rejects unauthenticated request with missing shift token (HTTP 401)", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(401);
  });

  it("4. rejects request with expired or revoked shift token (HTTP 401)", async () => {
    // Revoke the shift session
    await mockDoorService.revokeShiftSession(activeShiftToken);

    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(401);
  });

  it("5. rejects device ID mismatch when body.deviceId differs from session (HTTP 403)", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
        deviceId: "spoofed-device-999",
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.error.message).toMatch(/Device identity mismatch/);
  });

  it("6. rejects cross-tenant voucher and persists audit log in DB (HTTP 403)", async () => {
    // Voucher belongs to another host
    mockVoucherRow.host_id = "other-host-999";

    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
        deviceId: testDeviceId,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(403);

    // Audit log must have been durably persisted in database
    expect(mockAuditLogs.length).toBe(1);
    expect(mockAuditLogs[0].resultStatus).toBe("REJECTED");
    expect(mockAuditLogs[0].failureReason).toMatch(/Cross-tenant/);
    expect(mockAuditLogs[0].deviceId).toBe(testDeviceId);
  });

  it("7. rejects malformed QR payload (HTTP 400)", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: "INVALID_PREFIX.not.valid.base64",
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(400);
  });

  it("8. rejects QR payload with tampered cryptographic signature (HTTP 400)", async () => {
    const { canonicalJson } = computeVoucherCanonicalBytesAndDigest(validClaims);
    // Bad signature of 64 bytes
    const badSig = new Uint8Array(64).fill(0xee);
    const tamperedQr = packQrPayload("scanner-active-kid-1", canonicalJson, badSig);

    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: tamperedQr,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.message).toMatch(/signature verification failed/i);
  });

  it("9. rejects expired voucher payload (HTTP 400)", async () => {
    const expiredClaims: VoucherClaimsPayload = {
      ...validClaims,
      expiresAt: new Date(Date.now() - 3600 * 1000).toISOString(), // 1 hour ago
    };
    const { canonicalJson, canonicalMessageBytes } =
      computeVoucherCanonicalBytesAndDigest(expiredClaims);
    const signResult = await localKms.sign({
      keyId: "scanner-active-kid-1",
      message: canonicalMessageBytes,
    });
    const expiredQr = packQrPayload("scanner-active-kid-1", canonicalJson, signResult.signature);

    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: expiredQr,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.message).toMatch(/Voucher expired/);
  });

  it("10. rejects voucher signed with revoked KMS key (HTTP 400)", async () => {
    // Revoke the key in KMS
    await localKms.revokeKey("scanner-active-kid-1", "Key compromise test");

    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.message).toMatch(/revoked/);
  });

  it("11. rejects already redeemed voucher with double-spend protection (HTTP 409 Conflict)", async () => {
    // Voucher is already redeemed in database
    mockVoucherRow.voucher_status = "REDEEMED";

    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
        deviceId: testDeviceId,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(409);

    // Rejection audit log must be persisted in database
    expect(mockAuditLogs.length).toBe(1);
    expect(mockAuditLogs[0].resultStatus).toBe("REJECTED");
    expect(mockAuditLogs[0].failureReason).toMatch(/already been redeemed/);
  });

  it("12. rejects offline scan with future timestamp clock skew > 60s (HTTP 400)", async () => {
    const futureTimestamp = new Date(Date.now() + 120_000).toISOString(); // +2 minutes

    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
        isOfflineSync: true,
        offlineScannedAt: futureTimestamp,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.message).toMatch(/cannot be in the future/);
  });

  it("13. rejects stale offline scan older than 8 hours (HTTP 400)", async () => {
    const staleTimestamp = new Date(Date.now() - 9 * 3600 * 1000).toISOString(); // -9 hours

    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
        isOfflineSync: true,
        offlineScannedAt: staleTimestamp,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.message).toMatch(/Stale scanner lockout/);
  });

  it("14. guarantees audit privacy: rawPayload is null, zero PII, zero tokens logged", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/redeem", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${activeShiftToken}`,
        "User-Agent": "Lavivenzia-DoorScanner/1.0",
        "X-Forwarded-For": "192.168.1.100",
      },
      body: JSON.stringify({
        qrPayload: validQrPayload,
        deviceId: testDeviceId,
      }),
    });

    const response = await POST(request, {});
    expect(response.status).toBe(200);

    expect(mockAuditLogs.length).toBe(1);
    const auditRecord = mockAuditLogs[0];

    // Privacy invariants
    expect(auditRecord.rawPayload).toBeNull();
    expect(auditRecord.voucherId).toBe(validClaims.voucherId);
    expect(auditRecord.deviceId).toBe(testDeviceId);
    expect(auditRecord.ipAddress).toBe("192.168.1.100");
    expect(auditRecord.userAgent).toBe("Lavivenzia-DoorScanner/1.0");
    expect(auditRecord.resultStatus).toBe("REDEEMED");

    // Must never contain shift tokens or email addresses
    const serializedRecord = JSON.stringify(auditRecord);
    expect(serializedRecord).not.toContain(activeShiftToken);
    expect(serializedRecord).not.toContain("traveller@example.com");
  });
});
