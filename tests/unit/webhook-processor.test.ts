import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  WebhookEventProcessor,
  type WebhookEventProcessorDependencies,
} from "@/modules/booking/webhook-processor";
import type { WebhookJobQueuePort } from "@/modules/booking/webhook-ports";
import { FencingTokenExpiredError } from "@/modules/booking/webhook-errors";
import { ConflictError, UnauthenticatedError } from "@/lib/errors";
import type { PrismaClient } from "@/generated/prisma/client";

interface MockTx {
  payment: {
    findUnique: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  booking: {
    findUnique: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    aggregate: ReturnType<typeof vi.fn>;
  };
  experienceSlot: {
    update: ReturnType<typeof vi.fn>;
  };
  refundTask: {
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
  $queryRaw: ReturnType<typeof vi.fn>;
}

interface MockGateway {
  verifyWebhook: ReturnType<typeof vi.fn>;
  fetchOrder: ReturnType<typeof vi.fn>;
  fetchPayment: ReturnType<typeof vi.fn>;
  fetchPaymentsForOrder: ReturnType<typeof vi.fn>;
}

interface MockLeaseManager {
  acquireOrReclaimLease: ReturnType<typeof vi.fn>;
  verifyAndElevateFencingToken: ReturnType<typeof vi.fn>;
  finalizeEvent: ReturnType<typeof vi.fn>;
  failEvent: ReturnType<typeof vi.fn>;
}

describe("WebhookEventProcessor Unit Tests (LA-12 Phase 2 Sprint 4 Stage 3)", () => {
  const EVENT_ID = "evt_processor_test_123";
  const ORDER_ID = "order_MNOP1234567890";
  const PAYMENT_ID = "pay_ABCD1234567890";
  const BOOKING_ID = "c9bf56d0-8339-4416-a197-f57ef518c728";
  const SLOT_ID = "550e8400-e29b-41d4-a716-446655440000";
  const INTERNAL_PAYMENT_ID = "33333333-4444-5555-6666-777777777777";
  const SIGNATURE = "valid_hex_signature";

  let mockDb: { $transaction: ReturnType<typeof vi.fn> };
  let mockTx: MockTx;
  let mockLeaseManager: MockLeaseManager;
  let mockGateway: MockGateway;
  let mockLogger: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
  let processor: WebhookEventProcessor;

  beforeEach(() => {
    mockTx = {
      payment: {
        findUnique: vi.fn(),
        update: vi.fn(),
      },
      booking: {
        findUnique: vi.fn().mockResolvedValue({ id: BOOKING_ID, slotId: SLOT_ID }),
        update: vi.fn(),
        aggregate: vi.fn().mockResolvedValue({ _sum: { guestCount: 0 } }),
      },
      experienceSlot: {
        update: vi.fn(),
      },
      refundTask: {
        findFirst: vi.fn().mockResolvedValue(null),
        create: vi.fn(),
      },
      $queryRaw: vi.fn(),
    };

    mockGateway = {
      verifyWebhook: vi.fn(),
      fetchOrder: vi.fn(),
      fetchPayment: vi.fn(),
      fetchPaymentsForOrder: vi.fn(),
    };

    mockLeaseManager = {
      acquireOrReclaimLease: vi.fn(),
      verifyAndElevateFencingToken: vi.fn(),
      finalizeEvent: vi.fn(),
      failEvent: vi.fn(),
    };

    mockDb = {
      $transaction: vi.fn(async (cb: (tx: MockTx) => Promise<unknown>) => cb(mockTx)),
    };

    mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    const mockQueue: WebhookJobQueuePort = {
      send: vi.fn().mockResolvedValue("job-test-voucher-123"),
    };

    processor = new WebhookEventProcessor({
      db: mockDb as unknown as PrismaClient,
      leaseManager:
        mockLeaseManager as unknown as WebhookEventProcessorDependencies["leaseManager"],
      gateway: mockGateway as unknown as WebhookEventProcessorDependencies["gateway"],
      queue: mockQueue,
      transactionalDb: (tx) => ({ mockTxDb: true }),
      workerId: "worker-test-1",
      now: () => new Date("2026-11-13T10:00:00.000Z"),
      logger: mockLogger as unknown as WebhookEventProcessorDependencies["logger"],
    });
  });

  function createCapturedPayload(amount = 499900, currency = "INR") {
    return JSON.stringify({
      id: EVENT_ID,
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: PAYMENT_ID,
            order_id: ORDER_ID,
            amount,
            currency,
            status: "captured",
            method: "upi",
            captured_at: 1731492000,
          },
        },
      },
    });
  }

  describe("A. Signature Verification & Raw-Body Handling", () => {
    it("rejects empty or missing signature before gateway verification", async () => {
      await expect(processor.processWebhook("{}", "")).rejects.toThrow(UnauthenticatedError);
      expect(mockGateway.verifyWebhook).not.toHaveBeenCalled();
    });

    it("propagates UnauthenticatedError when signature verification fails", async () => {
      mockGateway.verifyWebhook.mockRejectedValueOnce(
        new UnauthenticatedError("Invalid webhook signature"),
      );

      await expect(processor.processWebhook("{}", "bad_sig")).rejects.toThrow(UnauthenticatedError);
      expect(mockLeaseManager.acquireOrReclaimLease).not.toHaveBeenCalled();
    });
  });

  describe("B. Idempotency Leasing & Deduplication", () => {
    it("returns HTTP 200 with ALREADY_PROCESSED when event has already completed", async () => {
      const rawBody = createCapturedPayload();
      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: false,
        reason: "ALREADY_PROCESSED",
      });

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.reason).toBe("ALREADY_PROCESSED");
      expect(result.retryable).toBe(false);
      expect(mockDb.$transaction).not.toHaveBeenCalled();
    });

    it("returns HTTP 429 when another worker holds an active lease", async () => {
      const rawBody = createCapturedPayload();
      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: false,
        reason: "LEASE_ACTIVE_ANOTHER_WORKER",
      });

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(429);
      expect(result.reason).toBe("LEASE_ACTIVE_ANOTHER_WORKER");
      expect(result.retryable).toBe(true);
      expect(mockDb.$transaction).not.toHaveBeenCalled();
    });
  });

  describe("C. Event Classification & Processing", () => {
    it("handles unsupported events by finalizing the lease without payment mutations", async () => {
      const rawBody = JSON.stringify({
        id: EVENT_ID,
        event: "order.paid",
        payload: {},
      });

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "order.paid",
        payload: {},
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.reason).toBe("UNSUPPORTED_EVENT_RECORDED");
      expect(mockLeaseManager.verifyAndElevateFencingToken).toHaveBeenCalledWith(
        expect.anything(),
        EVENT_ID,
        "worker-test-1",
        1,
      );
      expect(mockLeaseManager.finalizeEvent).toHaveBeenCalled();
    });

    it("processes payment.authorized: marks payment AUTHORIZED without confirming booking", async () => {
      const rawBody = JSON.stringify({
        id: EVENT_ID,
        event: "payment.authorized",
        payload: {
          payment: {
            entity: {
              id: PAYMENT_ID,
              order_id: ORDER_ID,
              amount: 499900,
              currency: "INR",
              status: "authorized",
            },
          },
        },
      });

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.authorized",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "INITIATED",
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 0,
            status: "OPEN",
          },
        ])
        // 2. Lock booking
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "HELD",
            heldUntil: new Date("2026-11-13T10:05:00.000Z"),
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: null,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "INITIATED",
          },
        ]);

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.paymentStatus).toBe("AUTHORIZED");
      expect(result.bookingStatus).toBe("HELD"); // Invariant: booking is NOT confirmed

      expect(mockTx.payment.update).toHaveBeenCalledWith({
        where: { id: INTERNAL_PAYMENT_ID },
        data: expect.objectContaining({
          status: "AUTHORIZED",
          razorpayPaymentId: PAYMENT_ID,
        }),
      });

      // Verify slot reservedCount was NOT modified
      expect(mockTx.experienceSlot.update).not.toHaveBeenCalled();
      expect(mockTx.booking.update).not.toHaveBeenCalled();
    });

    it("processes payment.failed: marks payment FAILED without decrementing capacity", async () => {
      const rawBody = JSON.stringify({
        id: EVENT_ID,
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: PAYMENT_ID,
              order_id: ORDER_ID,
              amount: 499900,
              currency: "INR",
              status: "failed",
              error_code: "BAD_REQUEST_ERROR",
              error_description: "Payment failed at bank",
            },
          },
        },
      });

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.failed",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "INITIATED",
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 0,
            status: "OPEN",
          },
        ])
        // 2. Lock booking
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "HELD",
            heldUntil: new Date("2026-11-13T10:05:00.000Z"),
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: null,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "INITIATED",
          },
        ]);

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.paymentStatus).toBe("FAILED");
      expect(mockTx.payment.update).toHaveBeenCalledWith({
        where: { id: INTERNAL_PAYMENT_ID },
        data: expect.objectContaining({
          status: "FAILED",
          errorCode: "BAD_REQUEST_ERROR",
        }),
      });

      // Reserved count must never be decremented on payment failure
      expect(mockTx.experienceSlot.update).not.toHaveBeenCalled();
    });

    it("processes payment.captured: confirms booking and increments reservedCount when hold is active", async () => {
      const rawBody = createCapturedPayload(499900, "INR");

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockGateway.fetchOrder.mockResolvedValueOnce({
        id: ORDER_ID,
        receipt: `p_${INTERNAL_PAYMENT_ID}`,
        notes: { paymentId: INTERNAL_PAYMENT_ID },
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "INITIATED",
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 0,
            status: "OPEN",
          },
        ])
        // 2. Lock booking (hold expires in 5 mins: active!)
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "HELD",
            heldUntil: new Date("2026-11-13T10:05:00.000Z"),
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: null,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "INITIATED",
          },
        ]);

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.paymentStatus).toBe("CAPTURED");
      expect(result.bookingStatus).toBe("CONFIRMED");

      expect(mockTx.payment.update).toHaveBeenCalledWith({
        where: { id: INTERNAL_PAYMENT_ID },
        data: expect.objectContaining({
          status: "CAPTURED",
          razorpayPaymentId: PAYMENT_ID,
        }),
      });

      expect(mockTx.booking.update).toHaveBeenCalledWith({
        where: { id: BOOKING_ID },
        data: expect.objectContaining({
          status: "CONFIRMED",
        }),
      });

      expect(mockTx.experienceSlot.update).toHaveBeenCalledWith({
        where: { id: SLOT_ID },
        data: {
          reservedCount: { increment: 2 },
        },
      });

      expect(mockLeaseManager.finalizeEvent).toHaveBeenCalled();
    });
  });

  describe("D. Financial & Metadata Invariants", () => {
    it("rejects amount mismatch with FinancialMismatchError and records failure", async () => {
      const rawBody = createCapturedPayload(299900, "INR"); // Mismatch: 299900 vs expected 499900

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "INITIATED",
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 0,
            status: "OPEN",
          },
        ])
        // 2. Lock booking
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "HELD",
            heldUntil: new Date("2026-11-13T10:05:00.000Z"),
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: null,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "INITIATED",
          },
        ]);

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(200); // 200 acknowledged to stop gateway loop
      expect(result.reason).toContain("Amount mismatch");

      // Verify failEvent recorded in database
      expect(mockLeaseManager.failEvent).toHaveBeenCalledWith(
        expect.anything(),
        EVENT_ID,
        1,
        expect.stringContaining("Amount mismatch"),
        expect.anything(),
      );

      // Verify no booking or slot updates occurred
      expect(mockTx.booking.update).not.toHaveBeenCalled();
      expect(mockTx.experienceSlot.update).not.toHaveBeenCalled();
    });

    it("rejects currency mismatch with FinancialMismatchError", async () => {
      const rawBody = createCapturedPayload(499900, "USD"); // Mismatch: USD vs expected INR

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "INITIATED",
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 0,
            status: "OPEN",
          },
        ])
        // 2. Lock booking
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "HELD",
            heldUntil: new Date("2026-11-13T10:05:00.000Z"),
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: null,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "INITIATED",
          },
        ]);

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(false);
      expect(result.reason).toContain("Currency mismatch");
      expect(mockLeaseManager.failEvent).toHaveBeenCalled();
    });
  });

  describe("E. Late Capture & Capacity Exceeded Handling (Section 9.C)", () => {
    it("fulfills late capture when hold expired but capacity is still available", async () => {
      const rawBody = createCapturedPayload();

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "INITIATED",
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 4,
            status: "OPEN",
          },
        ])
        // 2. Lock booking (Hold expired 10 minutes ago)
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "HELD",
            heldUntil: new Date("2026-11-13T09:50:00.000Z"), // Expired!
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: null,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "INITIATED",
          },
        ]);

      // Active held seats = 0; Available capacity = 10 - 4 - 0 = 6 >= 2
      mockTx.booking.aggregate.mockResolvedValueOnce({ _sum: { guestCount: 0 } });

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.bookingStatus).toBe("CONFIRMED");
      expect(mockTx.booking.update).toHaveBeenCalledWith({
        where: { id: BOOKING_ID },
        data: expect.objectContaining({ status: "CONFIRMED" }),
      });
      expect(mockTx.experienceSlot.update).toHaveBeenCalledWith({
        where: { id: SLOT_ID },
        data: { reservedCount: { increment: 2 } },
      });
      expect(mockTx.refundTask.create).not.toHaveBeenCalled();
    });

    it("marks booking EXPIRED_UNFULFILLED and creates RefundTask when hold expired and slot is sold out", async () => {
      const rawBody = createCapturedPayload();

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "INITIATED",
      });

      // 1. Lock slot (Slot capacity = 10, already 9 reserved)
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 9,
            status: "OPEN",
          },
        ])
        // 2. Lock booking (Hold expired; guestCount = 2)
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "HELD",
            heldUntil: new Date("2026-11-13T09:50:00.000Z"), // Expired!
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: null,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "INITIATED",
          },
        ]);

      // Active held seats = 0; Available capacity = 10 - 9 - 0 = 1 < 2!
      mockTx.booking.aggregate.mockResolvedValueOnce({ _sum: { guestCount: 0 } });

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.paymentStatus).toBe("CAPTURED");
      expect(result.bookingStatus).toBe("EXPIRED_UNFULFILLED");

      // Payment captured
      expect(mockTx.payment.update).toHaveBeenCalledWith({
        where: { id: INTERNAL_PAYMENT_ID },
        data: expect.objectContaining({
          status: "CAPTURED",
        }),
      });

      // Booking marked EXPIRED_UNFULFILLED
      expect(mockTx.booking.update).toHaveBeenCalledWith({
        where: { id: BOOKING_ID },
        data: {
          status: "EXPIRED_UNFULFILLED",
        },
      });

      // Payment marked refundStatus = PENDING
      expect(mockTx.payment.update).toHaveBeenCalledWith({
        where: { id: INTERNAL_PAYMENT_ID },
        data: {
          refundStatus: "PENDING",
        },
      });

      // Enqueue RefundTask outbox record
      expect(mockTx.refundTask.create).toHaveBeenCalledWith({
        data: {
          paymentId: INTERNAL_PAYMENT_ID,
          amountMinorUnits: 499900,
          currency: "INR",
          reason: "HOLD_EXPIRED",
          status: "PENDING",
        },
      });

      // ExperienceSlot reservedCount must NOT be modified
      expect(mockTx.experienceSlot.update).not.toHaveBeenCalled();
    });
  });

  describe("F. Fencing Token & Concurrency Invariants", () => {
    it("rolls back transaction when fencing token elevation fails (stale worker)", async () => {
      const rawBody = createCapturedPayload();

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      // Simulate fencing token expired error during elevation
      mockLeaseManager.verifyAndElevateFencingToken.mockRejectedValueOnce(
        new FencingTokenExpiredError("Fencing token expired: lease lost or superseded"),
      );

      await expect(processor.processWebhook(rawBody, SIGNATURE)).rejects.toThrow(
        FencingTokenExpiredError,
      );

      // Verify no business mutations were executed
      expect(mockTx.booking.update).not.toHaveBeenCalled();
      expect(mockTx.payment.update).not.toHaveBeenCalled();
      expect(mockLeaseManager.finalizeEvent).not.toHaveBeenCalled();
    });
  });

  describe("G. Stage 3.1 Hardening Verifications", () => {
    it("payment.authorized does not downgrade a CAPTURED payment and returns paymentStatus: CAPTURED (P3.1)", async () => {
      const rawBody = JSON.stringify({
        id: EVENT_ID,
        event: "payment.authorized",
        payload: {
          payment: {
            entity: {
              id: PAYMENT_ID,
              order_id: ORDER_ID,
              amount: 499900,
              currency: "INR",
              status: "authorized",
            },
          },
        },
      });

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.authorized",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: PAYMENT_ID,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "CAPTURED", // Already CAPTURED
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 2,
            status: "OPEN",
          },
        ])
        // 2. Lock booking
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "CONFIRMED",
            heldUntil: null,
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: PAYMENT_ID,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "CAPTURED", // Already CAPTURED
          },
        ]);

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.paymentStatus).toBe("CAPTURED"); // True persisted status, not "AUTHORIZED"
      expect(mockTx.payment.update).not.toHaveBeenCalled();
    });

    it("payment.failed does not downgrade a CAPTURED payment and returns paymentStatus: CAPTURED (P3.1)", async () => {
      const rawBody = JSON.stringify({
        id: EVENT_ID,
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: PAYMENT_ID,
              order_id: ORDER_ID,
              amount: 499900,
              currency: "INR",
              status: "failed",
              error_code: "BAD_REQUEST_ERROR",
              error_description: "Payment failed",
            },
          },
        },
      });

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.failed",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: PAYMENT_ID,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "CAPTURED", // Already CAPTURED
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 2,
            status: "OPEN",
          },
        ])
        // 2. Lock booking
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "CONFIRMED",
            heldUntil: null,
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: PAYMENT_ID,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "CAPTURED", // Already CAPTURED
          },
        ]);

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.paymentStatus).toBe("CAPTURED"); // True persisted status, not "FAILED"
      expect(mockTx.payment.update).not.toHaveBeenCalled();
    });

    it("late capture on already EXPIRED_UNFULFILLED booking does NOT create duplicate RefundTask if one exists (P1.1)", async () => {
      const rawBody = createCapturedPayload();

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "CAPTURED",
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 10,
            status: "OPEN",
          },
        ])
        // 2. Lock booking (Already EXPIRED_UNFULFILLED)
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "EXPIRED_UNFULFILLED",
            heldUntil: new Date("2026-11-13T09:50:00.000Z"),
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: PAYMENT_ID,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "CAPTURED",
            refundStatus: "PENDING",
          },
        ]);

      // Existing task found!
      mockTx.refundTask.findFirst.mockResolvedValueOnce({
        id: "task-existing-1",
        status: "PENDING",
      });

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.bookingStatus).toBe("EXPIRED_UNFULFILLED");
      expect(result.paymentStatus).toBe("CAPTURED");
      // Zero duplicate tasks created
      expect(mockTx.refundTask.create).not.toHaveBeenCalled();
    });

    it("late capture on already EXPIRED_UNFULFILLED booking repairs missing RefundTask if none exists (P1.1)", async () => {
      const rawBody = createCapturedPayload();

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "CAPTURED",
      });

      // 1. Lock slot
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 10,
            status: "OPEN",
          },
        ])
        // 2. Lock booking (Already EXPIRED_UNFULFILLED)
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: SLOT_ID,
            guestCount: 2,
            status: "EXPIRED_UNFULFILLED",
            heldUntil: new Date("2026-11-13T09:50:00.000Z"),
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ])
        // 3. Lock payment
        .mockResolvedValueOnce([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: PAYMENT_ID,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "CAPTURED",
            refundStatus: "NONE",
          },
        ]);

      // Missing task!
      mockTx.refundTask.findFirst.mockResolvedValueOnce(null);

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.bookingStatus).toBe("EXPIRED_UNFULFILLED");
      expect(result.paymentStatus).toBe("CAPTURED");
      // Created exactly once to repair
      expect(mockTx.refundTask.create).toHaveBeenCalledTimes(1);
      expect(mockTx.refundTask.create).toHaveBeenCalledWith({
        data: {
          paymentId: INTERNAL_PAYMENT_ID,
          amountMinorUnits: 499900,
          currency: "INR",
          reason: "HOLD_EXPIRED",
          status: "PENDING",
        },
      });
    });

    it("strictly acquires locks in global hierarchy: slot -> booking -> payment (P2.2)", async () => {
      const rawBody = createCapturedPayload();

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "INITIATED",
      });

      const lockOrder: string[] = [];

      mockTx.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
        const queryText = strings.join(" ");
        if (queryText.includes("experience_slots")) {
          lockOrder.push("SLOT");
          return [{ id: SLOT_ID, capacity: 10, reservedCount: 0, status: "OPEN" }];
        }
        if (queryText.includes("bookings")) {
          lockOrder.push("BOOKING");
          return [
            {
              id: BOOKING_ID,
              bookingReference: "LV-1234-ABCD",
              userId: "user-1",
              slotId: SLOT_ID,
              guestCount: 2,
              status: "HELD",
              heldUntil: new Date("2026-11-13T10:05:00.000Z"),
              totalAmountMinorUnits: 499900,
              currency: "INR",
            },
          ];
        }
        if (queryText.includes("payments")) {
          lockOrder.push("PAYMENT");
          return [
            {
              id: INTERNAL_PAYMENT_ID,
              bookingId: BOOKING_ID,
              razorpayOrderId: ORDER_ID,
              razorpayPaymentId: null,
              amountMinorUnits: 499900,
              currency: "INR",
              status: "INITIATED",
            },
          ];
        }
        return [];
      });

      const result = await processor.processWebhook(rawBody, SIGNATURE);

      expect(result.success).toBe(true);
      expect(lockOrder).toEqual(["SLOT", "BOOKING", "PAYMENT"]);
    });

    it("throws ConflictError if booking slot association changes concurrently (P2.2)", async () => {
      const rawBody = createCapturedPayload();

      mockGateway.verifyWebhook.mockResolvedValueOnce({
        eventId: EVENT_ID,
        eventType: "payment.captured",
        payload: JSON.parse(rawBody),
      });

      mockLeaseManager.acquireOrReclaimLease.mockResolvedValueOnce({
        acquired: true,
        fencingToken: 1,
        reason: "ACQUIRED",
      });

      mockTx.payment.findUnique.mockResolvedValueOnce({
        id: INTERNAL_PAYMENT_ID,
        bookingId: BOOKING_ID,
        razorpayOrderId: ORDER_ID,
        razorpayPaymentId: null,
        amountMinorUnits: 499900,
        currency: "INR",
        status: "INITIATED",
      });

      // Pre-read returns SLOT_ID
      mockTx.booking.findUnique.mockResolvedValueOnce({ id: BOOKING_ID, slotId: SLOT_ID });

      // 1. Lock slot returns SLOT_ID
      mockTx.$queryRaw
        .mockResolvedValueOnce([
          {
            id: SLOT_ID,
            capacity: 10,
            reservedCount: 0,
            status: "OPEN",
          },
        ])
        // 2. Lock booking returns DIFFERENT slot ID!
        .mockResolvedValueOnce([
          {
            id: BOOKING_ID,
            bookingReference: "LV-1234-ABCD",
            userId: "user-1",
            slotId: "660e8400-e29b-41d4-a716-446655449999", // Changed concurrently!
            guestCount: 2,
            status: "HELD",
            heldUntil: new Date("2026-11-13T10:05:00.000Z"),
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ]);

      await expect(processor.processWebhook(rawBody, SIGNATURE)).rejects.toThrow(ConflictError);
    });
  });
});
