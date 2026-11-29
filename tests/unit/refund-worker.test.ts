import { describe, expect, it, vi } from "vitest";
import {
  IdempotencyConflictError,
  NonRetryableRefundError,
  ReconciliationUnavailableError,
  RefundExecutionWorker,
  StaleWorkerFencedOutError,
} from "@/modules/refund/worker";
import type { RefundGatewayPort } from "@/modules/refund/ports";

describe("RefundExecutionWorker Unit Tests", () => {
  const fakePayment = {
    id: "pay-123",
    bookingId: "book-123",
    razorpayPaymentId: "pay_rzp_12345",
    amountMinorUnits: 50000,
    refundedAmountMinorUnits: 0,
    status: "CAPTURED",
    refundStatus: "PENDING",
  };

  const fakeTask = {
    id: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    paymentId: "pay-123",
    amountMinorUnits: 50000,
    currency: "INR",
    reason: "Customer cancelled within refund window",
    status: "PENDING",
    attempts: 0,
    maxAttempts: 5,
    nextAttemptAt: null,
    updatedAt: new Date(),
    payment: fakePayment,
  };

  function createMockDb(taskOverrides = {}, updateManyCount = 1) {
    const currentTask = { ...fakeTask, ...taskOverrides };
    let capturedTaskData: any = null;
    let capturedPaymentData: any = null;

    const mockDb: any = {
      refundTask: {
        findUnique: vi.fn().mockImplementation(() => Promise.resolve({ ...currentTask })),
        update: vi.fn().mockImplementation(({ data }) => {
          capturedTaskData = data;
          Object.assign(currentTask, data);
          return Promise.resolve(currentTask);
        }),
        updateMany: vi.fn().mockImplementation(({ where, data }) => {
          capturedTaskData = data;
          if (updateManyCount > 0) {
            Object.assign(currentTask, data);
          }
          return Promise.resolve({ count: updateManyCount });
        }),
        findMany: vi.fn().mockImplementation(() => Promise.resolve([{ ...currentTask }])),
      },
      payment: {
        update: vi.fn().mockImplementation(({ data }) => {
          capturedPaymentData = data;
          return Promise.resolve(data);
        }),
        updateMany: vi.fn().mockImplementation(({ data }) => {
          capturedPaymentData = data;
          return Promise.resolve({ count: 1 });
        }),
      },
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockDb)),
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi
        .fn()
        .mockResolvedValue([{ id: currentTask.id, attempts: (currentTask.attempts || 0) + 1 }]),
      getCapturedTaskData: () => capturedTaskData,
      getCapturedPaymentData: () => capturedPaymentData,
      getCurrentTask: () => currentTask,
    };

    return mockDb;
  }

  it("1. processes refund successfully with stable X-Refund-Idempotency header format", async () => {
    const mockDb = createMockDb();
    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn().mockResolvedValue({
        refundId: "rfr_mock_98765",
        amountMinorUnits: 50000,
        status: "processed",
      }),
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("COMPLETED");
    expect(mockGateway.createRefund).toHaveBeenCalledWith(
      expect.objectContaining({
        gatewayPaymentId: "pay_rzp_12345",
        idempotencyKey: "rcpt_7c9e6679742540de944be07fc1f90ae7",
        amountMinorUnits: 50000,
      }),
    );

    const taskData = mockDb.getCapturedTaskData();
    const paymentData = mockDb.getCapturedPaymentData();
    expect(taskData.status).toBe("COMPLETED");
    expect(taskData.razorpayRefundId).toBe("rfr_mock_98765");
    expect(paymentData.refundStatus).toBe("PROCESSED");
    expect(paymentData.status).toBe("REFUNDED");
  });

  it("2. handles transient failure by incrementing attempts, setting exponential backoff, and marking PROCESSING_UNCERTAIN", async () => {
    const mockDb = createMockDb({ attempts: 1 });
    const mockGateway: RefundGatewayPort = {
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue(null),
      createRefund: vi.fn().mockRejectedValue(new Error("Network timeout contacting Razorpay API")),
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("RETRIED");
    const taskData = mockDb.getCapturedTaskData();
    const paymentData = mockDb.getCapturedPaymentData();
    expect(taskData.status).toBe("PENDING");
    expect(taskData.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(taskData.lastError).toContain("Network timeout");
    expect(paymentData.refundStatus).toBe("PROCESSING_UNCERTAIN");
  });

  it("3. Rule 6: mandatory gateway reconciliation before retry avoids calling createRefund if refund already exists", async () => {
    const mockDb = createMockDb({
      attempts: 1,
      payment: { ...fakePayment, refundStatus: "PROCESSING_UNCERTAIN" },
    });

    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn(), // MUST NOT be called!
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue({
        refundId: "rfr_reconciled_existing_123",
        amountMinorUnits: 50000,
        status: "processed",
      }),
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("COMPLETED");
    expect(mockGateway.fetchRefundByPaymentAndIdempotencyKey).toHaveBeenCalledWith(
      "pay_rzp_12345",
      "rcpt_7c9e6679742540de944be07fc1f90ae7",
    );
    expect(mockGateway.createRefund).not.toHaveBeenCalled();

    const taskData = mockDb.getCapturedTaskData();
    expect(taskData.status).toBe("COMPLETED");
    expect(taskData.razorpayRefundId).toBe("rfr_reconciled_existing_123");
  });

  it("4. Finding 1: uncertain retry refuses to call createRefund if reconciliation method is unavailable", async () => {
    const mockDb = createMockDb({
      attempts: 1,
      payment: { ...fakePayment, refundStatus: "PROCESSING_UNCERTAIN" },
    });

    // Gateway adapter without fetchRefundByPaymentAndIdempotencyKey
    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn(), // MUST NOT be called blindly!
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("RETRIED");
    expect(mockGateway.createRefund).not.toHaveBeenCalled();

    const taskData = mockDb.getCapturedTaskData();
    expect(taskData.lastError).toContain("Gateway reconciliation method is unavailable");
  });

  it("5. Requirement 1: missing payment ID during an uncertain retry escalates to MANUAL_REVIEW and MANUAL_RECONCILIATION_REQUIRED", async () => {
    const mockDb = createMockDb({
      attempts: 1,
      payment: { ...fakePayment, razorpayPaymentId: null, refundStatus: "PROCESSING_UNCERTAIN" },
    });

    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn(),
      fetchRefundByPaymentAndIdempotencyKey: vi.fn(),
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("MANUAL_REVIEW");
    expect(mockGateway.createRefund).not.toHaveBeenCalled();
    expect(mockGateway.fetchRefundByPaymentAndIdempotencyKey).not.toHaveBeenCalled();

    const taskData = mockDb.getCapturedTaskData();
    const paymentData = mockDb.getCapturedPaymentData();
    expect(taskData.status).toBe("MANUAL_REVIEW");
    expect(taskData.lastError).toContain("missing razorpayPaymentId during uncertain/retry state");
    expect(paymentData.refundStatus).toBe("MANUAL_RECONCILIATION_REQUIRED");
  });

  it("5b. Requirement 1: missing payment ID on initial clean attempt transitions to FAILED safely", async () => {
    const mockDb = createMockDb({
      attempts: 0,
      payment: { ...fakePayment, razorpayPaymentId: null, refundStatus: "PENDING" },
    });

    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn(),
      fetchRefundByPaymentAndIdempotencyKey: vi.fn(),
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("FAILED");
    expect(mockGateway.createRefund).not.toHaveBeenCalled();

    const taskData = mockDb.getCapturedTaskData();
    const paymentData = mockDb.getCapturedPaymentData();
    expect(taskData.status).toBe("FAILED");
    expect(paymentData.refundStatus).toBe("FAILED");
  });

  it("6. Requirement 2: idempotency payload immutability across retries and worker restarts", async () => {
    const capturedInputs: any[] = [];

    // Attempt 1 fails with transient network error
    const mockDb1 = createMockDb();
    const mockGateway1: RefundGatewayPort = {
      createRefund: vi.fn().mockImplementation(async (input) => {
        capturedInputs.push(JSON.parse(JSON.stringify(input)));
        throw new Error("Network connection dropped");
      }),
    };

    const worker1 = new RefundExecutionWorker({ db: mockDb1, gateway: mockGateway1 });
    await worker1.processSingleRefundTask(fakeTask.id);

    // Attempt 2: Same worker retries after backoff
    mockGateway1.createRefund = vi.fn().mockImplementation(async (input) => {
      capturedInputs.push(JSON.parse(JSON.stringify(input)));
      throw new Error("504 Gateway Timeout");
    });
    mockGateway1.fetchRefundByPaymentAndIdempotencyKey = vi.fn().mockResolvedValue(null);
    await worker1.processSingleRefundTask(fakeTask.id);

    // Attempt 3: Worker process crashes and restarts (new instance worker2)
    const mockDb2 = createMockDb({ attempts: 2 });
    const mockGateway2: RefundGatewayPort = {
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue(null),
      createRefund: vi.fn().mockImplementation(async (input) => {
        capturedInputs.push(JSON.parse(JSON.stringify(input)));
        return { refundId: "rfr_restarted_success", amountMinorUnits: 50000, status: "processed" };
      }),
    };

    const worker2 = new RefundExecutionWorker({ db: mockDb2, gateway: mockGateway2 });
    const outcome = await worker2.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("COMPLETED");
    expect(capturedInputs.length).toBe(3);

    // Assert strict immutability across all retries and instances:
    const [req1, req2, req3] = capturedInputs;

    // 1. Same idempotency key
    expect(req1.idempotencyKey).toBe("rcpt_7c9e6679742540de944be07fc1f90ae7");
    expect(req2.idempotencyKey).toBe(req1.idempotencyKey);
    expect(req3.idempotencyKey).toBe(req1.idempotencyKey);

    // 2. Complete request body is identical across retries
    expect(req1).toEqual(req2);
    expect(req2).toEqual(req3);

    // 3. Amount, payment ID, currency, and receipt/notes cannot change
    expect(req1.amountMinorUnits).toBe(50000);
    expect(req2.amountMinorUnits).toBe(50000);
    expect(req3.amountMinorUnits).toBe(50000);

    expect(req1.gatewayPaymentId).toBe("pay_rzp_12345");
    expect(req2.gatewayPaymentId).toBe("pay_rzp_12345");
    expect(req3.gatewayPaymentId).toBe("pay_rzp_12345");

    expect(req1.currency).toBe("INR");
    expect(req2.currency).toBe("INR");
    expect(req3.currency).toBe("INR");

    expect(req1.notes).toEqual({
      refund_task_id: fakeTask.id,
      booking_id: fakePayment.bookingId,
    });
    expect(req2.notes).toEqual(req1.notes);
    expect(req3.notes).toEqual(req1.notes);
  });

  it("7. Finding 2: handles Razorpay HTTP 409 when refund is currently being processed", async () => {
    const mockDb = createMockDb();
    const err409: any = new Error(
      "An identical request is currently being processed, please try again in a while",
    );
    err409.status = 409;
    err409.code = "IDEMPOTENCY_CONFLICT";

    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn().mockRejectedValue(err409),
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    // Must NOT mark FAILED! Must mark RETRIED and PROCESSING_UNCERTAIN
    expect(outcome).toBe("RETRIED");
    const taskData = mockDb.getCapturedTaskData();
    const paymentData = mockDb.getCapturedPaymentData();
    expect(taskData.status).toBe("PENDING");
    expect(taskData.lastError).toContain("Razorpay HTTP 409");
    expect(paymentData.refundStatus).toBe("PROCESSING_UNCERTAIN");
  });

  it("8. Requirement 3: lease fencing: stale worker cannot modify either RefundTask or Payment outcome state", async () => {
    // updateMany returns { count: 0 } simulating Worker B already committed with higher attempt
    const mockDb: any = createMockDb({}, 0);

    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn().mockResolvedValue({
        refundId: "rfr_worker_a_too_late",
        amountMinorUnits: 50000,
        status: "processed",
      }),
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });

    // Worker A's commit attempt must fail with StaleWorkerFencedOutError
    await expect(worker.processSingleRefundTask(fakeTask.id)).rejects.toThrow(
      StaleWorkerFencedOutError,
    );

    // CRITICAL: Stale worker was fenced out before touching Payment outcome
    const processedPaymentCalls = mockDb.payment.update.mock.calls.filter(
      (call: any) => call[0]?.data?.refundStatus === "PROCESSED",
    );
    expect(processedPaymentCalls.length).toBe(0);

    // CRITICAL: RefundTask in DB was not modified by the stale worker
    const currentTask = mockDb.getCurrentTask();
    expect(currentTask.status).not.toBe("COMPLETED");
  });

  it("9. Finding 4: gateway returning pending is NOT treated as financially completed", async () => {
    const mockDb = createMockDb();
    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn().mockResolvedValue({
        refundId: "rfr_pending_rail_123",
        amountMinorUnits: 50000,
        status: "pending", // Bank settlement still in-flight
      }),
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("RETRIED");
    const taskData = mockDb.getCapturedTaskData();
    const paymentData = mockDb.getCapturedPaymentData();
    expect(taskData.status).toBe("PENDING");
    expect(taskData.razorpayRefundId).toBe("rfr_pending_rail_123");
    // Payment must NOT be PROCESSED or REFUNDED yet!
    expect(paymentData.refundStatus).toBe("PROCESSING");
  });

  it("10. Finding 4: gateway pending followed later by processed transitions to COMPLETED", async () => {
    // Call 2: Reconciliation discovers the pending refund is now processed
    const mockDb = createMockDb({
      attempts: 1,
      razorpayRefundId: "rfr_pending_rail_123",
    });

    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn(),
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue({
        refundId: "rfr_pending_rail_123",
        amountMinorUnits: 50000,
        status: "processed", // Now settled!
      }),
    };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("COMPLETED");
    const taskData = mockDb.getCapturedTaskData();
    const paymentData = mockDb.getCapturedPaymentData();
    expect(taskData.status).toBe("COMPLETED");
    expect(paymentData.refundStatus).toBe("PROCESSED");
    expect(paymentData.status).toBe("REFUNDED");
  });

  it("11. Finding 4: manual-review task cannot be picked up or retried", async () => {
    const mockDb = createMockDb({ status: "MANUAL_REVIEW" });
    const mockGateway: RefundGatewayPort = { createRefund: vi.fn() };

    const worker = new RefundExecutionWorker({ db: mockDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(fakeTask.id);

    expect(outcome).toBe("MANUAL_REVIEW");
    expect(mockGateway.createRefund).not.toHaveBeenCalled();
  });
});
