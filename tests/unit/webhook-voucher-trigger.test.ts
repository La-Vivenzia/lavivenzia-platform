import { describe, expect, it, vi, beforeEach } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import {
  WebhookEventProcessor,
  type WebhookEventProcessorDependencies,
} from "@/modules/booking/webhook-processor";
import type { WebhookJobQueuePort } from "@/modules/booking/webhook-ports";

describe("Webhook Confirmation -> Voucher Issuance Job Enqueue Tests", () => {
  const EVENT_ID = "evt_voucher_trigger_123";
  const ORDER_ID = "order_VOUCHER_123456";
  const PAYMENT_ID = "pay_VOUCHER_123456";
  const BOOKING_ID = "c9bf56d0-8339-4416-a197-f57ef518c728";
  const SLOT_ID = "550e8400-e29b-41d4-a716-446655440000";
  const INTERNAL_PAYMENT_ID = "33333333-4444-5555-6666-777777777777";
  const SIGNATURE = "valid_hex_signature";

  let mockDb: { $transaction: ReturnType<typeof vi.fn> };
  let mockTx: any;
  let mockLeaseManager: any;
  let mockGateway: any;
  let mockQueue: { send: ReturnType<typeof vi.fn> };
  let mockLogger: any;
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
      fetchOrder: vi.fn().mockResolvedValue({
        id: ORDER_ID,
        entity: "order",
        amount: 499900,
        amountPaid: 499900,
        amountDue: 0,
        currency: "INR",
        receipt: `rcpt_${INTERNAL_PAYMENT_ID}`,
        status: "paid",
        attempts: 1,
        notes: { paymentId: INTERNAL_PAYMENT_ID },
        createdAt: new Date(),
      }),
      fetchPayment: vi.fn(),
      fetchPaymentsForOrder: vi.fn(),
    };

    mockLeaseManager = {
      acquireOrReclaimLease: vi.fn().mockResolvedValue({
        acquired: true,
        fencingToken: 42,
        reason: "ACQUIRED",
      }),
      verifyAndElevateFencingToken: vi.fn().mockResolvedValue(undefined),
      finalizeEvent: vi.fn().mockResolvedValue(undefined),
      failEvent: vi.fn().mockResolvedValue(undefined),
    };

    mockDb = {
      $transaction: vi.fn(async (cb: (tx: any) => Promise<unknown>) => cb(mockTx)),
    };

    mockQueue = {
      send: vi.fn().mockResolvedValue("job-voucher-123"),
    };

    mockLogger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };

    processor = new WebhookEventProcessor({
      db: mockDb as unknown as PrismaClient,
      leaseManager: mockLeaseManager,
      gateway: mockGateway,
      queue: mockQueue as unknown as WebhookJobQueuePort,
      transactionalDb: (tx) => ({ mockTxDb: true }),
      workerId: "worker-test-1",
      now: () => new Date("2026-11-13T10:00:00.000Z"),
      logger: mockLogger,
    });
  });

  function setupSlotAndBookingMocks(options: {
    bookingStatus?: string;
    heldUntil?: Date | null;
    capacity?: number;
    reservedCount?: number;
  }) {
    const {
      bookingStatus = "HELD",
      heldUntil = new Date("2026-11-13T10:05:00.000Z"), // Active hold (> 10:00:00)
      capacity = 10,
      reservedCount = 2,
    } = options;

    mockTx.$queryRaw.mockImplementation((sql: any) => {
      const sqlText = String(sql?.strings ? sql.strings.join(" ") : sql);
      if (sqlText.includes("FROM experience_slots")) {
        return Promise.resolve([
          {
            id: SLOT_ID,
            capacity,
            reservedCount,
            status: "OPEN",
          },
        ]);
      }
      if (sqlText.includes("FROM bookings")) {
        return Promise.resolve([
          {
            id: BOOKING_ID,
            bookingReference: "LV-TEST-001",
            userId: "user-123",
            slotId: SLOT_ID,
            guestCount: 2,
            status: bookingStatus,
            heldUntil,
            totalAmountMinorUnits: 499900,
            currency: "INR",
          },
        ]);
      }
      if (sqlText.includes("FROM payments")) {
        return Promise.resolve([
          {
            id: INTERNAL_PAYMENT_ID,
            bookingId: BOOKING_ID,
            razorpayOrderId: ORDER_ID,
            razorpayPaymentId: PAYMENT_ID,
            amountMinorUnits: 499900,
            currency: "INR",
            status: "INITIATED",
            refundStatus: null,
          },
        ]);
      }
      return Promise.resolve([]);
    });

    mockTx.payment.findUnique.mockResolvedValue({
      id: INTERNAL_PAYMENT_ID,
      bookingId: BOOKING_ID,
      razorpayOrderId: ORDER_ID,
      razorpayPaymentId: PAYMENT_ID,
      amountMinorUnits: 499900,
      currency: "INR",
      status: "INITIATED",
    });
  }

  function createCapturedPayload() {
    return JSON.stringify({
      id: EVENT_ID,
      event: "payment.captured",
      payload: {
        payment: {
          entity: {
            id: PAYMENT_ID,
            order_id: ORDER_ID,
            amount: 499900,
            currency: "INR",
            status: "captured",
            method: "upi",
            captured_at: 1731492000,
          },
        },
      },
    });
  }

  it("enqueues voucher.issue.booking transactionally on successful active hold confirmation", async () => {
    const rawBody = createCapturedPayload();
    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.captured",
      payload: JSON.parse(rawBody).payload,
    });

    setupSlotAndBookingMocks({ bookingStatus: "HELD" });

    const result = await processor.processWebhook(rawBody, SIGNATURE);

    expect(result.success).toBe(true);
    expect(result.bookingStatus).toBe("CONFIRMED");
    expect(result.paymentStatus).toBe("CAPTURED");

    expect(mockQueue.send).toHaveBeenCalledTimes(1);
    expect(mockQueue.send).toHaveBeenCalledWith(
      "voucher.issue.booking",
      { bookingId: BOOKING_ID },
      expect.objectContaining({
        db: { mockTxDb: true },
        singletonKey: `voucher-issue-${BOOKING_ID}`,
        retryLimit: 3,
        retryDelay: 15,
        expireInSeconds: 60,
      }),
    );
  });

  it("enqueues voucher.issue.booking transactionally on late capture when capacity is available", async () => {
    const rawBody = createCapturedPayload();
    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.captured",
      payload: JSON.parse(rawBody).payload,
    });

    // Expired hold (heldUntil in the past: 09:55:00 < now 10:00:00), but slot capacity available (capacity 10, reserved 2)
    setupSlotAndBookingMocks({
      bookingStatus: "HELD",
      heldUntil: new Date("2026-11-13T09:55:00.000Z"),
      capacity: 10,
      reservedCount: 2,
    });

    const result = await processor.processWebhook(rawBody, SIGNATURE);

    expect(result.success).toBe(true);
    expect(result.bookingStatus).toBe("CONFIRMED");

    expect(mockQueue.send).toHaveBeenCalledTimes(1);
    expect(mockQueue.send).toHaveBeenCalledWith(
      "voucher.issue.booking",
      { bookingId: BOOKING_ID },
      expect.objectContaining({
        singletonKey: `voucher-issue-${BOOKING_ID}`,
      }),
    );
  });

  it("does NOT enqueue voucher job when payment fails (payment.failed)", async () => {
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
          },
        },
      },
    });

    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.failed",
      payload: JSON.parse(rawBody).payload,
    });

    setupSlotAndBookingMocks({ bookingStatus: "HELD" });

    const result = await processor.processWebhook(rawBody, SIGNATURE);

    expect(result.success).toBe(true);
    expect(result.paymentStatus).toBe("FAILED");
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it("does NOT enqueue voucher job when payment is only authorized (payment.authorized)", async () => {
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
      payload: JSON.parse(rawBody).payload,
    });

    setupSlotAndBookingMocks({ bookingStatus: "HELD" });

    const result = await processor.processWebhook(rawBody, SIGNATURE);

    expect(result.success).toBe(true);
    expect(result.paymentStatus).toBe("AUTHORIZED");
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it("does NOT enqueue duplicate voucher job when booking is already CONFIRMED", async () => {
    const rawBody = createCapturedPayload();
    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.captured",
      payload: JSON.parse(rawBody).payload,
    });

    // Booking already confirmed from prior processing
    setupSlotAndBookingMocks({ bookingStatus: "CONFIRMED" });

    const result = await processor.processWebhook(rawBody, SIGNATURE);

    expect(result.success).toBe(true);
    expect(result.bookingStatus).toBe("CONFIRMED");
    expect(mockQueue.send).not.toHaveBeenCalled();
  });

  it("does NOT enqueue voucher job when late capture occurs on a sold-out slot (EXPIRED_UNFULFILLED)", async () => {
    const rawBody = createCapturedPayload();
    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.captured",
      payload: JSON.parse(rawBody).payload,
    });

    // Expired hold, capacity is 10, reservedCount is already 10 (SOLD OUT)
    setupSlotAndBookingMocks({
      bookingStatus: "HELD",
      heldUntil: new Date("2026-11-13T09:55:00.000Z"),
      capacity: 10,
      reservedCount: 10,
    });

    const result = await processor.processWebhook(rawBody, SIGNATURE);

    expect(result.success).toBe(true);
    expect(result.bookingStatus).toBe("EXPIRED_UNFULFILLED");
    expect(result.paymentStatus).toBe("CAPTURED");

    // Must NOT enqueue voucher issuance
    expect(mockQueue.send).not.toHaveBeenCalled();
    // Must enqueue RefundTask instead
    expect(mockTx.refundTask.create).toHaveBeenCalledTimes(1);
    expect(mockTx.refundTask.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          paymentId: INTERNAL_PAYMENT_ID,
          reason: "HOLD_EXPIRED",
          status: "PENDING",
        }),
      }),
    );
  });

  it("rolls back the transaction and aborts confirmation if queue.send fails", async () => {
    const rawBody = createCapturedPayload();
    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.captured",
      payload: JSON.parse(rawBody).payload,
    });

    setupSlotAndBookingMocks({ bookingStatus: "HELD" });

    mockQueue.send.mockRejectedValueOnce(new Error("pg-boss DB connection error"));

    await expect(processor.processWebhook(rawBody, SIGNATURE)).rejects.toThrow(
      "pg-boss DB connection error",
    );

    // Confirms queue.send failure was not swallowed
    expect(mockQueue.send).toHaveBeenCalledTimes(1);
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: BOOKING_ID }),
      "failed to transactionally enqueue voucher issuance job",
    );
  });

  it("fails the transaction and rolls back booking confirmation when queue is missing on active hold confirmation", async () => {
    const rawBody = createCapturedPayload();
    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.captured",
      payload: JSON.parse(rawBody).payload,
    });

    setupSlotAndBookingMocks({ bookingStatus: "HELD" });

    // Instantiate processor without queue dependency
    const processorWithoutQueue = new WebhookEventProcessor({
      db: mockDb as unknown as PrismaClient,
      leaseManager: mockLeaseManager,
      gateway: mockGateway,
      // queue omitted
      workerId: "worker-test-no-queue",
      now: () => new Date("2026-11-13T10:00:00.000Z"),
      logger: mockLogger,
    });

    await expect(processorWithoutQueue.processWebhook(rawBody, SIGNATURE)).rejects.toThrow(
      `Queue dependency is unavailable for booking confirmation voucher issuance (bookingId: ${BOOKING_ID})`,
    );

    // Verify error was logged with diagnostic context
    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: BOOKING_ID }),
      "cannot enqueue voucher issuance job: queue dependency is unavailable; failing transaction to prevent inconsistent booking confirmation",
    );
  });

  it("fails the transaction and rolls back booking confirmation when queue is missing on late capture with available capacity", async () => {
    const rawBody = createCapturedPayload();
    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.captured",
      payload: JSON.parse(rawBody).payload,
    });

    // Expired hold, but capacity is available
    setupSlotAndBookingMocks({
      bookingStatus: "HELD",
      heldUntil: new Date("2026-11-13T09:55:00.000Z"),
      capacity: 10,
      reservedCount: 2,
    });

    const processorWithoutQueue = new WebhookEventProcessor({
      db: mockDb as unknown as PrismaClient,
      leaseManager: mockLeaseManager,
      gateway: mockGateway,
      // queue omitted
      workerId: "worker-test-no-queue",
      now: () => new Date("2026-11-13T10:00:00.000Z"),
      logger: mockLogger,
    });

    await expect(processorWithoutQueue.processWebhook(rawBody, SIGNATURE)).rejects.toThrow(
      `Queue dependency is unavailable for booking confirmation voucher issuance (bookingId: ${BOOKING_ID})`,
    );

    expect(mockLogger.error).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: BOOKING_ID }),
      "cannot enqueue voucher issuance job: queue dependency is unavailable; failing transaction to prevent inconsistent booking confirmation",
    );
  });

  it("does not fail when queue is missing if event does not require voucher issuance (payment.failed)", async () => {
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
          },
        },
      },
    });

    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.failed",
      payload: JSON.parse(rawBody).payload,
    });

    setupSlotAndBookingMocks({ bookingStatus: "HELD" });

    const processorWithoutQueue = new WebhookEventProcessor({
      db: mockDb as unknown as PrismaClient,
      leaseManager: mockLeaseManager,
      gateway: mockGateway,
      // queue omitted
      workerId: "worker-test-no-queue",
      now: () => new Date("2026-11-13T10:00:00.000Z"),
      logger: mockLogger,
    });

    const result = await processorWithoutQueue.processWebhook(rawBody, SIGNATURE);

    expect(result.success).toBe(true);
    expect(result.paymentStatus).toBe("FAILED");
  });

  it("does not fail when queue is missing on sold-out late capture (EXPIRED_UNFULFILLED)", async () => {
    const rawBody = createCapturedPayload();
    mockGateway.verifyWebhook.mockResolvedValueOnce({
      eventId: EVENT_ID,
      eventType: "payment.captured",
      payload: JSON.parse(rawBody).payload,
    });

    // Expired hold, sold out
    setupSlotAndBookingMocks({
      bookingStatus: "HELD",
      heldUntil: new Date("2026-11-13T09:55:00.000Z"),
      capacity: 10,
      reservedCount: 10,
    });

    const processorWithoutQueue = new WebhookEventProcessor({
      db: mockDb as unknown as PrismaClient,
      leaseManager: mockLeaseManager,
      gateway: mockGateway,
      // queue omitted
      workerId: "worker-test-no-queue",
      now: () => new Date("2026-11-13T10:00:00.000Z"),
      logger: mockLogger,
    });

    const result = await processorWithoutQueue.processWebhook(rawBody, SIGNATURE);

    expect(result.success).toBe(true);
    expect(result.bookingStatus).toBe("EXPIRED_UNFULFILLED");
  });
});
