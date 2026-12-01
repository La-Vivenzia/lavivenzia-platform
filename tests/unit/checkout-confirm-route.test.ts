process.env.SESSION_SECRET =
  process.env.SESSION_SECRET ?? "0123456789012345678901234567890123456789012345678901234567890123";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
process.env.APP_URL = process.env.APP_URL ?? "http://localhost:3000";

import { describe, expect, it, vi, beforeEach } from "vitest";
import type { Principal } from "@/modules/auth/authorization";
import { DemoPaymentGatewayAdapter } from "@/adapters/payments/demo";

const mockRequirePrincipal = vi.fn();
const mockAssertSameOrigin = vi.fn();
vi.mock("@/lib/auth-context", () => ({
  requirePrincipal: () => mockRequirePrincipal(),
  assertSameOrigin: (url: string) => mockAssertSameOrigin(url),
}));

const mockEnv: {
  NODE_ENV: "development" | "test" | "production";
  APP_URL: string;
  BOOKING_CHECKOUT?: string;
} = {
  NODE_ENV: "test",
  APP_URL: "http://localhost:3000",
  BOOKING_CHECKOUT: "demo",
};

vi.mock("@/lib/env", () => ({
  get env() {
    return mockEnv;
  },
  isTest: true,
  get isProduction() {
    return mockEnv.NODE_ENV === "production";
  },
}));

const mockIssueVoucherForConfirmedBooking = vi.fn();
const mockVerifyCheckoutSignature = vi.fn();
const demoGateway = new DemoPaymentGatewayAdapter();
const razorpayMockGateway = {
  createOrder: vi.fn(),
  verifyCheckoutSignature: (...args: unknown[]) => mockVerifyCheckoutSignature(...args),
  verifyWebhook: vi.fn(),
  fetchPayment: vi.fn(),
  fetchOrder: vi.fn(),
  fetchPaymentsForOrder: vi.fn(),
};

let activeGateway: unknown = demoGateway;

vi.mock("@/lib/container", () => ({
  getEffectivePaymentGateway: () => activeGateway,
  getVoucherIssuanceService: () => ({
    issueVoucherForConfirmedBooking: mockIssueVoucherForConfirmedBooking,
  }),
}));

const mockBookingFindFirst = vi.fn();
const mockTxBookingFindFirst = vi.fn();
const mockBookingUpdateMany = vi.fn();
const mockSlotUpdate = vi.fn();
const mockPaymentUpdate = vi.fn();
const mockTransaction = vi.fn(async (callback) => {
  return callback({
    booking: {
      updateMany: (...args: unknown[]) => mockBookingUpdateMany(...args),
      findFirst: (...args: unknown[]) => mockTxBookingFindFirst(...args),
    },
    experienceSlot: { update: (...args: unknown[]) => mockSlotUpdate(...args) },
    payment: { update: (...args: unknown[]) => mockPaymentUpdate(...args) },
  });
});

vi.mock("@/lib/db", () => ({
  prisma: {
    booking: {
      findFirst: (...args: unknown[]) => mockBookingFindFirst(...args),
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

  function makeHeldBooking(overrides: Record<string, unknown> = {}) {
    return {
      id: validBookingId,
      bookingReference: "BKG-9A2X4Z",
      userId: dummyPrincipal.userId,
      slotId: "slot-uuid-1",
      guestCount: 2,
      status: "HELD",
      heldUntil: new Date(Date.now() + 300_000),
      experience: {
        title: "Artisanal Weekend Brunch",
        slug: "hyatt-regency-brunch",
        host: { displayName: "Hyatt Regency" },
      },
      payments: [{ id: "payment-uuid-1", razorpayOrderId: "order_demo_12345" }],
      vouchers: [],
      ...overrides,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockEnv.NODE_ENV = "test";
    mockEnv.BOOKING_CHECKOUT = "demo";
    activeGateway = demoGateway;
    mockRequirePrincipal.mockResolvedValue(dummyPrincipal);
    mockAssertSameOrigin.mockResolvedValue(undefined);
    mockBookingUpdateMany.mockResolvedValue({ count: 1 });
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

  it("confirms a HELD booking and issues an Ed25519 voucher in non-production demo mode", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");
    mockBookingFindFirst.mockResolvedValue(makeHeldBooking());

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
    expect(mockBookingUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: validBookingId,
          userId: dummyPrincipal.userId,
          status: "HELD",
        }),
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

  it("rejects demo order confirmation in production even if demo gateway is injected", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");
    mockEnv.NODE_ENV = "production";
    activeGateway = razorpayMockGateway;
    mockBookingFindFirst.mockResolvedValue(
      makeHeldBooking({ payments: [{ id: "payment-uuid-1", razorpayOrderId: "order_rzp_real" }] }),
    );

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
        orderId: "order_demo_forged",
      }),
      undefined,
    );

    expect(response.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockSlotUpdate).not.toHaveBeenCalled();
    expect(mockIssueVoucherForConfirmedBooking).not.toHaveBeenCalled();
  });

  it("rejects missing Razorpay signature when real Razorpay gateway is active", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");
    mockEnv.NODE_ENV = "production";
    activeGateway = razorpayMockGateway;
    mockBookingFindFirst.mockResolvedValue(
      makeHeldBooking({ payments: [{ id: "payment-uuid-1", razorpayOrderId: "order_rzp_1" }] }),
    );

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
        orderId: "order_rzp_1",
        paymentId: "pay_rzp_1",
      }),
      undefined,
    );

    expect(response.status).toBe(400);
    expect(mockVerifyCheckoutSignature).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockIssueVoucherForConfirmedBooking).not.toHaveBeenCalled();
  });

  it("rejects invalid Razorpay signature and does not issue voucher", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");
    mockEnv.NODE_ENV = "production";
    activeGateway = razorpayMockGateway;
    mockVerifyCheckoutSignature.mockReturnValue(false);
    mockBookingFindFirst.mockResolvedValue(
      makeHeldBooking({ payments: [{ id: "payment-uuid-1", razorpayOrderId: "order_rzp_1" }] }),
    );

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
        orderId: "order_rzp_1",
        paymentId: "pay_rzp_1",
        signature: "bad_sig",
      }),
      undefined,
    );

    expect(response.status).toBe(400);
    expect(mockVerifyCheckoutSignature).toHaveBeenCalledWith({
      orderId: "order_rzp_1",
      paymentId: "pay_rzp_1",
      signature: "bad_sig",
    });
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockSlotUpdate).not.toHaveBeenCalled();
    expect(mockIssueVoucherForConfirmedBooking).not.toHaveBeenCalled();
  });

  it("confirms real Razorpay payment only after valid HMAC signature verification", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");
    mockEnv.NODE_ENV = "production";
    activeGateway = razorpayMockGateway;
    mockVerifyCheckoutSignature.mockReturnValue(true);
    mockBookingFindFirst.mockResolvedValue(
      makeHeldBooking({ payments: [{ id: "payment-uuid-1", razorpayOrderId: "order_rzp_1" }] }),
    );

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
        orderId: "order_rzp_1",
        paymentId: "pay_rzp_1",
        signature: "valid_hmac_sig",
      }),
      undefined,
    );

    expect(response.status).toBe(200);
    expect(mockPaymentUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "CAPTURED",
          isSimulated: false,
          razorpayPaymentId: "pay_rzp_1",
          razorpaySignature: "valid_hmac_sig",
        }),
      }),
    );
    expect(mockIssueVoucherForConfirmedBooking).toHaveBeenCalledTimes(1);
  });

  it("rejects mismatched order ID / payment belonging to another booking", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");
    mockEnv.NODE_ENV = "production";
    activeGateway = razorpayMockGateway;
    mockBookingFindFirst.mockResolvedValue(
      makeHeldBooking({ payments: [{ id: "payment-uuid-1", razorpayOrderId: "order_rzp_mine" }] }),
    );

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
        orderId: "order_rzp_other_booking",
        paymentId: "pay_rzp_other",
        signature: "sig_for_other_booking",
      }),
      undefined,
    );

    expect(response.status).toBe(400);
    expect(mockVerifyCheckoutSignature).not.toHaveBeenCalled();
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockIssueVoucherForConfirmedBooking).not.toHaveBeenCalled();
  });

  it("rejects mismatched order ID in non-production demo mode when booking has recorded order", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");
    mockBookingFindFirst.mockResolvedValue(
      makeHeldBooking({ payments: [{ id: "payment-uuid-1", razorpayOrderId: "order_demo_mine" }] }),
    );

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
        orderId: "order_demo_other_booking",
      }),
      undefined,
    );

    expect(response.status).toBe(400);
    expect(mockTransaction).not.toHaveBeenCalled();
    expect(mockIssueVoucherForConfirmedBooking).not.toHaveBeenCalled();
  });

  it("handles duplicate confirmation idempotently when booking is already CONFIRMED", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");

    mockBookingFindFirst.mockResolvedValue(
      makeHeldBooking({
        status: "CONFIRMED",
        heldUntil: null,
        vouchers: [{ id: "v-1" }],
      }),
    );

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
    expect(mockSlotUpdate).not.toHaveBeenCalled();
    expect(mockIssueVoucherForConfirmedBooking).not.toHaveBeenCalled();
  });

  it("handles concurrent confirmation atomically: increments reservedCount and issues voucher exactly once", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");
    mockBookingFindFirst.mockResolvedValue(makeHeldBooking());

    // First concurrent winner updates 1 row; second concurrent request gets count=0 and sees CONFIRMED.
    mockBookingUpdateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    mockTxBookingFindFirst.mockResolvedValueOnce({
      status: "CONFIRMED",
      heldUntil: new Date(Date.now() + 300_000),
    });

    const [res1, res2] = await Promise.all([
      POST(createRequest({ bookingId: validBookingId, orderId: "order_demo_12345" }), undefined),
      POST(createRequest({ bookingId: validBookingId, orderId: "order_demo_12345" }), undefined),
    ]);

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(mockSlotUpdate).toHaveBeenCalledTimes(1);
    expect(mockIssueVoucherForConfirmedBooking).toHaveBeenCalledTimes(1);
  });

  it("returns 409 Conflict if booking hold has expired", async () => {
    const { POST } = await import("@/app/api/v1/checkout/confirm/route");

    mockBookingFindFirst.mockResolvedValue(
      makeHeldBooking({ heldUntil: new Date(Date.now() - 60_000) }),
    );

    const response = await POST(
      createRequest({
        bookingId: validBookingId,
      }),
      undefined,
    );

    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error.message).toContain("expired");
    expect(mockIssueVoucherForConfirmedBooking).not.toHaveBeenCalled();
  });
});
