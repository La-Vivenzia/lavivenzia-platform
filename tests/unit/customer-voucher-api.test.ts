// Set test environment secrets before importing any modules that touch @/lib/env
process.env.SESSION_SECRET =
  process.env.SESSION_SECRET ?? "0123456789012345678901234567890123456789012345678901234567890123";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
process.env.APP_URL = process.env.APP_URL ?? "http://localhost:3000";

import { describe, expect, it, vi, beforeEach } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import {
  VoucherRetrievalService,
  type CustomerVoucherDTO,
} from "@/modules/voucher/retrieval-service";
import { NotFoundError, UnauthenticatedError, ValidationError } from "@/lib/errors";
import type { Principal } from "@/modules/auth/authorization";

// ── Mock Auth Context ────────────────────────────────────────────────────────
const mockRequirePrincipal = vi.fn();
vi.mock("@/lib/auth-context", () => ({
  requirePrincipal: () => mockRequirePrincipal(),
}));

// ── Mock Container ──────────────────────────────────────────────────────────
const mockGetCustomerVoucher = vi.fn();
vi.mock("@/lib/container", () => ({
  getVoucherRetrievalService: () => ({
    getCustomerVoucher: mockGetCustomerVoucher,
  }),
}));

describe("Customer Voucher Retrieval API (LA-12 Phase 2 Sprint 4 Step 2)", () => {
  const CUSTOMER_A_ID = "11111111-1111-4111-a111-111111111111";
  const CUSTOMER_B_ID = "22222222-2222-4222-a222-222222222222";
  const BOOKING_A_ID = "33333333-3333-4333-a333-333333333333";
  const BOOKING_B_ID = "44444444-4444-4444-a444-444444444444";
  const VOUCHER_1_ID = "55555555-5555-4555-a555-555555555555";
  const VOUCHER_2_ID = "66666666-6666-4666-a666-666666666666";

  const customerAPrincipal: Principal = {
    userId: CUSTOMER_A_ID,
    email: "customer-a@lavivenzia.com",
    sessionId: "sess-cust-a",
    roles: ["traveller"],
    permissions: new Set(["booking:create"]),
    mfaSatisfied: false,
    lastAuthenticatedAt: new Date(),
  };

  const sampleIssuedVoucherDTO: CustomerVoucherDTO = {
    id: VOUCHER_1_ID,
    bookingId: BOOKING_A_ID,
    bookingReference: "LV-2026-BOO1",
    serialNumber: "LV-2026-BOO1",
    status: "ISSUED",
    qrPayload: "LV1.kms-key-1.eyJjbGFpbXMiOiJ0ZXN0In0.valid_sig_bytes",
    issuedAt: "2026-11-27T10:00:00.000Z",
    expiresAt: "2026-11-27T16:00:00.000Z",
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockRequirePrincipal.mockResolvedValue(customerAPrincipal);
  });

  // ────────────────────────────────────────────────────────────────────────────
  // Section A: HTTP Route Handler Tests
  // ────────────────────────────────────────────────────────────────────────────
  describe("Route Handler (GET /api/v1/bookings/:id/voucher)", () => {
    function createGetRequest(bookingId: string): {
      request: Request;
      context: { params: Promise<{ id: string }> };
    } {
      const request = new Request(`http://localhost:3000/api/v1/bookings/${bookingId}/voucher`, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
        },
      });
      const context = {
        params: Promise.resolve({ id: bookingId }),
      };
      return { request, context };
    }

    it("1. Authenticated owner retrieves their active issued voucher (HTTP 200)", async () => {
      const { GET } = await import("@/app/api/v1/bookings/[id]/voucher/route");
      mockGetCustomerVoucher.mockResolvedValueOnce(sampleIssuedVoucherDTO);

      const { request, context } = createGetRequest(BOOKING_A_ID);
      const response = await GET(request, context);

      expect(response.status).toBe(200);
      const json = await response.json();
      expect(json.voucher).toEqual(sampleIssuedVoucherDTO);
      expect(mockGetCustomerVoucher).toHaveBeenCalledWith({
        bookingId: BOOKING_A_ID,
        userId: CUSTOMER_A_ID,
      });
    });

    it("2. Unauthenticated request is rejected (HTTP 401)", async () => {
      const { GET } = await import("@/app/api/v1/bookings/[id]/voucher/route");
      mockRequirePrincipal.mockRejectedValueOnce(
        new UnauthenticatedError("Authentication required"),
      );

      const { request, context } = createGetRequest(BOOKING_A_ID);
      const response = await GET(request, context);

      expect(response.status).toBe(401);
      const json = await response.json();
      expect(json.error.code).toBe("UNAUTHENTICATED");
      expect(mockGetCustomerVoucher).not.toHaveBeenCalled();
    });

    it("5. Invalid booking UUID is rejected (HTTP 400)", async () => {
      const { GET } = await import("@/app/api/v1/bookings/[id]/voucher/route");

      const { request, context } = createGetRequest("not-a-valid-uuid");
      const response = await GET(request, context);

      expect(response.status).toBe(400);
      const json = await response.json();
      expect(json.error.code).toBe("VALIDATION_FAILED");
      expect(mockGetCustomerVoucher).not.toHaveBeenCalled();
    });

    it("6. Nonexistent booking returns standardized response (HTTP 404)", async () => {
      const { GET } = await import("@/app/api/v1/bookings/[id]/voucher/route");
      mockGetCustomerVoucher.mockRejectedValueOnce(
        new NotFoundError("Booking not found", {
          code: "BOOKING_NOT_FOUND",
          bookingId: BOOKING_A_ID,
        }),
      );

      const { request, context } = createGetRequest(BOOKING_A_ID);
      const response = await GET(request, context);

      expect(response.status).toBe(404);
      const json = await response.json();
      expect(json.error.code).toBe("NOT_FOUND");
      expect(json.error.message).toBe("Booking not found");
    });

    it("12. Response does not expose private signing keys, internal job metadata or sensitive fields", async () => {
      const { GET } = await import("@/app/api/v1/bookings/[id]/voucher/route");
      mockGetCustomerVoucher.mockResolvedValueOnce(sampleIssuedVoucherDTO);

      const { request, context } = createGetRequest(BOOKING_A_ID);
      const response = await GET(request, context);

      const json = await response.json();
      const voucher = json.voucher;

      // Approved public fields present
      expect(voucher.id).toBe(VOUCHER_1_ID);
      expect(voucher.bookingId).toBe(BOOKING_A_ID);
      expect(voucher.bookingReference).toBe("LV-2026-BOO1");
      expect(voucher.serialNumber).toBe("LV-2026-BOO1");
      expect(voucher.status).toBe("ISSUED");
      expect(voucher.qrPayload).toBeDefined();
      expect(voucher.issuedAt).toBeDefined();
      expect(voucher.expiresAt).toBeDefined();

      // Sensitive / internal fields strictly absent
      expect(voucher.keyId).toBeUndefined();
      expect(voucher.privateKey).toBeUndefined();
      expect(voucher.privateKeyRaw).toBeUndefined();
      expect(voucher.kmsKeyArn).toBeUndefined();
      expect(voucher.signatureHex).toBeUndefined();
      expect(voucher.rawSignature).toBeUndefined();
      expect(voucher.workerId).toBeUndefined();
      expect(voucher.jobId).toBeUndefined();
      expect(voucher.attempt).toBeUndefined();
      expect(voucher.fencingToken).toBeUndefined();
      expect(voucher.paymentId).toBeUndefined();
      expect(voucher.razorpayPaymentId).toBeUndefined();
      expect(voucher.auditHash).toBeUndefined();
    });
  });

  // ────────────────────────────────────────────────────────────────────────────
  // Section B: Domain Service Logic & Data Integrity Tests
  // ────────────────────────────────────────────────────────────────────────────
  describe("VoucherRetrievalService", () => {
    let mockDb: any;
    let mockLogger: any;
    let service: VoucherRetrievalService;

    beforeEach(() => {
      mockDb = {
        booking: {
          findFirst: vi.fn(),
        },
        voucher: {
          create: vi.fn(),
          update: vi.fn(),
          delete: vi.fn(),
        },
      };

      mockLogger = {
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      };

      service = new VoucherRetrievalService({
        db: mockDb as unknown as PrismaClient,
        logger: mockLogger,
      });
    });

    it("3. Customer A cannot retrieve Customer B's voucher (strict ownership check / 404)", async () => {
      // Realistic multi-tenant mock DB: implements real predicate evaluation across tenants and customers
      const databaseState = [
        {
          id: BOOKING_A_ID,
          bookingReference: "LV-2026-BOO1",
          userId: CUSTOMER_A_ID,
          status: "CONFIRMED",
          experience: { hostId: "host-tenant-alpha" },
          vouchers: [
            {
              id: VOUCHER_1_ID,
              bookingId: BOOKING_A_ID,
              status: "ISSUED",
              replacesVoucherId: null,
              replacedByVoucherId: null,
              qrPayload: "LV1.tenant-a.qr",
              issuedAt: new Date("2026-11-27T10:00:00.000Z"),
              expiresAt: new Date("2026-11-27T16:00:00.000Z"),
            },
          ],
        },
        {
          id: BOOKING_B_ID,
          bookingReference: "LV-2026-BOO2",
          userId: CUSTOMER_B_ID,
          status: "CONFIRMED",
          experience: { hostId: "host-tenant-beta" },
          vouchers: [
            {
              id: VOUCHER_2_ID,
              bookingId: BOOKING_B_ID,
              status: "ISSUED",
              replacesVoucherId: null,
              replacedByVoucherId: null,
              qrPayload: "LV1.tenant-b.qr",
              issuedAt: new Date("2026-11-27T10:00:00.000Z"),
              expiresAt: new Date("2026-11-27T16:00:00.000Z"),
            },
          ],
        },
      ];

      // Prisma findFirst simulation evaluating actual SQL where predicates
      mockDb.booking.findFirst.mockImplementation(async ({ where }: any) => {
        return (
          databaseState.find((b) => {
            if (where.id && b.id !== where.id) return false;
            if (where.userId && b.userId !== where.userId) return false;
            if (where.experience?.hostId && b.experience.hostId !== where.experience.hostId) {
              return false;
            }
            return true;
          }) ?? null
        );
      });

      // Customer A attempts to fetch Customer B's booking
      await expect(
        service.getCustomerVoucher({
          bookingId: BOOKING_B_ID,
          userId: CUSTOMER_A_ID,
        }),
      ).rejects.toThrow(NotFoundError);

      expect(mockDb.booking.findFirst).toHaveBeenCalledWith({
        where: {
          id: BOOKING_B_ID,
          userId: CUSTOMER_A_ID,
        },
        include: {
          experience: {
            select: {
              hostId: true,
            },
          },
          vouchers: {
            orderBy: { createdAt: "desc" },
          },
        },
      });

      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: "CUSTOMER_VOUCHER_BOOKING_NOT_FOUND" }),
        expect.any(String),
      );
    });

    it("4. Cross-tenant access is rejected with 404 (does not leak existence of another tenant's booking)", async () => {
      const databaseState = [
        {
          id: BOOKING_A_ID,
          bookingReference: "LV-2026-BOO1",
          userId: CUSTOMER_A_ID,
          status: "CONFIRMED",
          experience: { hostId: "host-tenant-alpha" },
          vouchers: [
            {
              id: VOUCHER_1_ID,
              bookingId: BOOKING_A_ID,
              status: "ISSUED",
              replacesVoucherId: null,
              replacedByVoucherId: null,
              qrPayload: "LV1.tenant-a.qr",
              issuedAt: new Date("2026-11-27T10:00:00.000Z"),
              expiresAt: new Date("2026-11-27T16:00:00.000Z"),
            },
          ],
        },
      ];

      mockDb.booking.findFirst.mockImplementation(async ({ where }: any) => {
        return (
          databaseState.find((b) => {
            if (where.id && b.id !== where.id) return false;
            if (where.userId && b.userId !== where.userId) return false;
            if (where.experience?.hostId && b.experience.hostId !== where.experience.hostId) {
              return false;
            }
            return true;
          }) ?? null
        );
      });

      // Scenario A: Customer A queries their own booking with mismatched tenant constraint
      await expect(
        service.getCustomerVoucher({
          bookingId: BOOKING_A_ID,
          userId: CUSTOMER_A_ID,
          tenantHostId: "host-tenant-beta", // Foreign tenant
        }),
      ).rejects.toThrow(NotFoundError);

      // Scenario B: Attacker user queries Tenant Alpha's booking
      await expect(
        service.getCustomerVoucher({
          bookingId: BOOKING_A_ID,
          userId: "attacker-user-id",
        }),
      ).rejects.toThrow(NotFoundError);

      // Scenario C: Customer A queries their own booking with matching tenant constraint -> Succeeds
      const result = await service.getCustomerVoucher({
        bookingId: BOOKING_A_ID,
        userId: CUSTOMER_A_ID,
        tenantHostId: "host-tenant-alpha",
      });
      expect(result.id).toBe(VOUCHER_1_ID);
    });

    it("7. Unconfirmed booking does not return a voucher (status: HELD / DRAFT / CANCELLED)", async () => {
      mockDb.booking.findFirst.mockResolvedValue({
        id: BOOKING_A_ID,
        bookingReference: "LV-2026-HELD",
        userId: CUSTOMER_A_ID,
        status: "HELD",
        vouchers: [],
      });

      await expect(
        service.getCustomerVoucher({
          bookingId: BOOKING_A_ID,
          userId: CUSTOMER_A_ID,
        }),
      ).rejects.toThrow(ValidationError);

      try {
        await service.getCustomerVoucher({
          bookingId: BOOKING_A_ID,
          userId: CUSTOMER_A_ID,
        });
      } catch (err: any) {
        expect(err.message).toContain("booking must be CONFIRMED");
      }
    });

    it("8. Confirmed booking with pending voucher issuance returns the correct not-ready response (404 VOUCHER_PENDING)", async () => {
      mockDb.booking.findFirst.mockResolvedValueOnce({
        id: BOOKING_A_ID,
        bookingReference: "LV-2026-BOO1",
        userId: CUSTOMER_A_ID,
        status: "CONFIRMED",
        vouchers: [], // Worker has not executed yet
      });

      await expect(
        service.getCustomerVoucher({
          bookingId: BOOKING_A_ID,
          userId: CUSTOMER_A_ID,
        }),
      ).rejects.toThrow(NotFoundError);

      try {
        mockDb.booking.findFirst.mockResolvedValueOnce({
          id: BOOKING_A_ID,
          bookingReference: "LV-2026-BOO1",
          userId: CUSTOMER_A_ID,
          status: "CONFIRMED",
          vouchers: [],
        });
        await service.getCustomerVoucher({
          bookingId: BOOKING_A_ID,
          userId: CUSTOMER_A_ID,
        });
      } catch (err: any) {
        expect(err.message).toContain("Voucher has not been issued yet");
        expect(err.context?.code).toBe("VOUCHER_PENDING");
      }
    });

    it("9. Revoked voucher is NOT returned as active (404 VOUCHER_REVOKED when only revoked records exist)", async () => {
      mockDb.booking.findFirst.mockResolvedValueOnce({
        id: BOOKING_A_ID,
        bookingReference: "LV-2026-REV",
        userId: CUSTOMER_A_ID,
        status: "CONFIRMED",
        vouchers: [
          {
            id: VOUCHER_1_ID,
            bookingId: BOOKING_A_ID,
            status: "REVOKED",
            replacesVoucherId: null,
            replacedByVoucherId: null,
            qrPayload: "LV1.revoked.qr",
            issuedAt: new Date("2026-11-20T10:00:00.000Z"),
            expiresAt: new Date("2026-11-20T14:00:00.000Z"),
          },
        ],
      });

      await expect(
        service.getCustomerVoucher({
          bookingId: BOOKING_A_ID,
          userId: CUSTOMER_A_ID,
        }),
      ).rejects.toThrow(NotFoundError);

      try {
        mockDb.booking.findFirst.mockResolvedValueOnce({
          id: BOOKING_A_ID,
          bookingReference: "LV-2026-REV",
          userId: CUSTOMER_A_ID,
          status: "CONFIRMED",
          vouchers: [
            {
              id: VOUCHER_1_ID,
              bookingId: BOOKING_A_ID,
              status: "REVOKED",
              replacesVoucherId: null,
              replacedByVoucherId: null,
              qrPayload: "LV1.revoked.qr",
              issuedAt: new Date("2026-11-20T10:00:00.000Z"),
              expiresAt: new Date("2026-11-20T14:00:00.000Z"),
            },
          ],
        });
        await service.getCustomerVoucher({
          bookingId: BOOKING_A_ID,
          userId: CUSTOMER_A_ID,
        });
      } catch (err: any) {
        expect(err.message).toContain("No active voucher found");
        expect(err.context?.code).toBe("VOUCHER_REVOKED");
      }
    });

    it("10. Replaced voucher follows existing replacement-chain rules (returns active successor, not predecessor)", async () => {
      // Predecessor voucher was revoked and replaced by successor
      const predecessorVoucher = {
        id: VOUCHER_1_ID,
        bookingId: BOOKING_A_ID,
        status: "REVOKED",
        replacesVoucherId: null,
        replacedByVoucherId: VOUCHER_2_ID,
        qrPayload: "LV1.predecessor.qr",
        issuedAt: new Date("2026-11-26T10:00:00.000Z"),
        expiresAt: new Date("2026-11-26T16:00:00.000Z"),
      };

      const successorActiveVoucher = {
        id: VOUCHER_2_ID,
        bookingId: BOOKING_A_ID,
        status: "ISSUED",
        replacesVoucherId: VOUCHER_1_ID,
        replacedByVoucherId: null, // Active head of replacement chain
        qrPayload: "LV1.successor.qr",
        issuedAt: new Date("2026-11-27T10:00:00.000Z"),
        expiresAt: new Date("2026-11-27T16:00:00.000Z"),
      };

      mockDb.booking.findFirst.mockResolvedValueOnce({
        id: BOOKING_A_ID,
        bookingReference: "LV-2026-REPLACED",
        userId: CUSTOMER_A_ID,
        status: "CONFIRMED",
        vouchers: [successorActiveVoucher, predecessorVoucher],
      });

      const result = await service.getCustomerVoucher({
        bookingId: BOOKING_A_ID,
        userId: CUSTOMER_A_ID,
      });

      // Must return successor (VOUCHER_2_ID), NEVER predecessor (VOUCHER_1_ID)
      expect(result.id).toBe(VOUCHER_2_ID);
      expect(result.status).toBe("ISSUED");
      expect(result.qrPayload).toBe("LV1.successor.qr");
    });

    it("11. Expired voucher follows existing domain policy (returns persisted record without silent status mutation)", async () => {
      const expiredVoucher = {
        id: VOUCHER_1_ID,
        bookingId: BOOKING_A_ID,
        status: "EXPIRED",
        replacesVoucherId: null,
        replacedByVoucherId: null,
        qrPayload: "LV1.expired.qr",
        issuedAt: new Date("2026-11-01T10:00:00.000Z"),
        expiresAt: new Date("2026-11-01T14:00:00.000Z"), // Passed cutoff
      };

      mockDb.booking.findFirst.mockResolvedValueOnce({
        id: BOOKING_A_ID,
        bookingReference: "LV-2026-EXPIRED",
        userId: CUSTOMER_A_ID,
        status: "CONFIRMED",
        vouchers: [expiredVoucher],
      });

      const result = await service.getCustomerVoucher({
        bookingId: BOOKING_A_ID,
        userId: CUSTOMER_A_ID,
      });

      expect(result.id).toBe(VOUCHER_1_ID);
      expect(result.status).toBe("EXPIRED");
      // Zero DB update mutations
      expect(mockDb.voucher.update).not.toHaveBeenCalled();
    });

    it("13. Retrieval does not create or modify voucher records (strictly read-only)", async () => {
      const activeVoucher = {
        id: VOUCHER_1_ID,
        bookingId: BOOKING_A_ID,
        status: "ISSUED",
        replacesVoucherId: null,
        replacedByVoucherId: null,
        qrPayload: "LV1.active.qr",
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 3600_000),
      };

      mockDb.booking.findFirst.mockResolvedValueOnce({
        id: BOOKING_A_ID,
        bookingReference: "LV-2026-READONLY",
        userId: CUSTOMER_A_ID,
        status: "CONFIRMED",
        vouchers: [activeVoucher],
      });

      await service.getCustomerVoucher({
        bookingId: BOOKING_A_ID,
        userId: CUSTOMER_A_ID,
      });

      // Assert zero mutation calls
      expect(mockDb.voucher.create).not.toHaveBeenCalled();
      expect(mockDb.voucher.update).not.toHaveBeenCalled();
      expect(mockDb.voucher.delete).not.toHaveBeenCalled();
    });
  });
});
