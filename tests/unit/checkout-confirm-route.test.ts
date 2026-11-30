process.env.SESSION_SECRET =
  process.env.SESSION_SECRET ?? "0123456789012345678901234567890123456789012345678901234567890123";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
process.env.APP_URL = process.env.APP_URL ?? "http://localhost:3000";

import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Principal } from "@/modules/auth/authorization";

const mockRequirePrincipal = vi.fn();
const mockAssertSameOrigin = vi.fn();
vi.mock("@/lib/auth-context", () => ({
  requirePrincipal: () => mockRequirePrincipal(),
  assertSameOrigin: (url: string) => mockAssertSameOrigin(url),
}));

const mockIssueVoucherForConfirmedBooking = vi.fn();
vi.mock("@/lib/container", () => ({
  getVoucherIssuanceService: () => ({
    issueVoucherForConfirmedBooking: mockIssueVoucherForConfirmedBooking,
  }),
}));

const mockBookingFindFirst = vi.fn();
const mockBookingUpdate = vi.fn();
const mockSlotUpdate = vi.fn();
const mockPaymentUpdate = vi.fn();
const mockTransaction = vi.fn(async (callback) => {
  return callback({
    booking: { update: mockBookingUpdate },
    experienceSlot: { update: mockSlotUpdate },
    payment: { update: mockPaymentUpdate },
  });
});

vi.mock("@/lib/db", () => ({
  prisma: {
    booking: {
      findFirst: (...args: unknown[]) => mockBookingFindFirst(...args),
      update: (...args: unknown[]) => mockBookingUpdate(...args),
    },
    experienceSlot: {
      update: (...args: unknown[]) => mockSlotUpdate(...args),
    },
    payment: {
      update: (...args: unknown[]) => mockPaymentUpdate(...args),
    },
    $transaction: (fn: unknown) => mockTransaction(fn as any),
  },
}));

vi.mock("@/modules/notifications/service", () => ({
  emitNotification: vi.fn(),
}));

describe("POST /api/v1/checkout/confirm Route Handler", () => {
  const dummyPrincipal: Principal = {
    userId: "u-auth-traveller-1",
    email: "traveller@lavivenzia.com",
    sessionId: "sess-abc",
    roles: ["traveller"],
    permissions: new Set(["booking:create"]),
    mfaSatisfied: false,
    lastAuthenticatedAt: new Date(),
  };

  const validBookingId = "8b9487c6-2c93-4e42-998e-4a64860b21a8";

  beforeEach(() => {
    vi.clearAllMocks();
    mockRequirePrincipal.mockResolvedValue(dummyPrincipal);
    mockAssertSameOrigin.mockResolvedValue(undefined);
  });

  function createRequest(body: unknown, origin = "http://localhost:3000"): Request {
    return new Request("http://localhost:3000/api/v1/checkout/confirm", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  it("confirms a HELD booking and issues an Ed25519 voucher", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");

    const futureHeldUntil = new Date(Date.now() + 300_000);
    mockBookingFindFirst.mockResolvedValue({
      id: validBookingId,
      bookingReference: "BKG-9A2X4Z",
      userId: dummyPrincipal.userId,
      slotId: "slot-uuid-1",
      guestCount: 2,
      status: "HELD",
      heldUntil: futureHeldUntil,
      experience: {
        title: "Artisanal Weekend Brunch",
        slug: "hyatt-regency-brunch",
        host: { displayName: "Hyatt Regency" },
      },
      payments: [{ id: "payment-uuid-1" }],
      vouchers: [],
    });

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
        orderId: "order_demo_12345",
      }),
      undefined,
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.bookingReference).toBe("BKG-9A2X4Z");
    expect(body.status).toBe("CONFIRMED");

    expect(mockTransaction).toHaveBeenCalledTimes(1);
    expect(mockBookingUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: validBookingId },
        data: expect.objectContaining({ status: "CONFIRMED" }),
      }),
    );
    expect(mockSlotUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "slot-uuid-1" },
        data: { reservedCount: { increment: 2 } },
      }),
    );
    expect(mockIssueVoucherForConfirmedBooking).toHaveBeenCalledWith(validBookingId);
  });

  it("handles idempotent re-confirmation when booking is already CONFIRMED", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");

    mockBookingFindFirst.mockResolvedValue({
      id: validBookingId,
      bookingReference: "BKG-9A2X4Z",
      userId: dummyPrincipal.userId,
      slotId: "slot-uuid-1",
      guestCount: 2,
      status: "CONFIRMED",
      heldUntil: null,
      experience: {
        title: "Artisanal Weekend Brunch",
        slug: "hyatt-regency-brunch",
        host: { displayName: "Hyatt Regency" },
      },
      payments: [{ id: "payment-uuid-1" }],
      vouchers: [{ id: "v-1" }],
    });

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
      }),
      undefined,
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.status).toBe("CONFIRMED");
    expect(mockTransaction).not.toHaveBeenCalled();
  });

  it("returns 409 Conflict if booking hold has expired", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");

    const pastHeldUntil = new Date(Date.now() - 60_000);
    mockBookingFindFirst.mockResolvedValue({
      id: validBookingId,
      bookingReference: "BKG-9A2X4Z",
      userId: dummyPrincipal.userId,
      slotId: "slot-uuid-1",
      guestCount: 2,
      status: "HELD",
      heldUntil: pastHeldUntil,
      experience: {
        title: "Artisanal Weekend Brunch",
        slug: "hyatt-regency-brunch",
        host: { displayName: "Hyatt Regency" },
      },
      payments: [{ id: "payment-uuid-1" }],
      vouchers: [],
    });

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
      }),
      undefined,
    );

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error.message).toContain("expired");
  });
});
