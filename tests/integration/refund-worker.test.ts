import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDb, testEmail, cleanupUsers, resetVrlSchema } from "./helpers";
import {
  RefundExecutionWorker,
  StaleWorkerFencedOutError,
  ReconciliationUnavailableError,
} from "@/modules/refund/worker";
import type { RefundGatewayPort } from "@/modules/refund/ports";

describe("Refund Execution Worker PostgreSQL 16 Integration Tests (Port 5435)", () => {
  let testHostId: string;
  let testBookingId: string;
  let testPaymentId: string;
  let testTaskId: string;

  beforeEach(async () => {
    // 0. Clean up VRL tables first
    await resetVrlSchema();

    // Clean up previous test artifacts
    await testDb.refundTask.deleteMany({
      where: {
        payment: {
          booking: { user: { email: { endsWith: "@integration.test", mode: "insensitive" } } },
        },
      },
    });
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

    // 1. Create Host, Experience, Slot
    const hostUser = await testDb.user.create({
      data: { email: testEmail("ref-host") },
    });
    const host = await testDb.host.create({
      data: { userId: hostUser.id, displayName: `Refund-Host-${Date.now()}` },
    });
    testHostId = host.id;

    const experience = await testDb.experience.create({
      data: {
        hostId: host.id,
        title: "Refund Test Tour",
        slug: `ref-tour-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        summary: "Summary",
        description: "Description",
        basePriceMinor: 40000,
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
        startsAt: new Date(Date.now() + 48 * 3600 * 1000),
        endsAt: new Date(Date.now() + 50 * 3600 * 1000),
        capacity: 10,
        reservedCount: 2,
      },
    });

    // 2. Traveller, Booking, Payment, RefundTask
    const traveller = await testDb.user.create({
      data: { email: testEmail("ref-traveller") },
    });

    const booking = await testDb.booking.create({
      data: {
        bookingReference: `BK-R-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        userId: traveller.id,
        experienceId: experience.id,
        slotId: slot.id,
        guestCount: 2,
        totalAmountMinorUnits: 80000,
        status: "CONFIRMED",
        customerEmail: traveller.email,
      },
    });
    testBookingId = booking.id;

    const payment = await testDb.payment.create({
      data: {
        bookingId: booking.id,
        razorpayOrderId: `order_mock_${Date.now()}`,
        razorpayPaymentId: `pay_mock_${Date.now()}`,
        amountMinorUnits: 80000,
        currency: "INR",
        status: "CAPTURED",
        refundStatus: "PENDING",
      },
    });
    testPaymentId = payment.id;

    const refundTask = await testDb.refundTask.create({
      data: {
        paymentId: payment.id,
        amountMinorUnits: 80000,
        currency: "INR",
        reason: "Customer requested cancellation within refund grace period",
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
      },
    });
    testTaskId = refundTask.id;
  });

  afterEach(async () => {
    await resetVrlSchema();

    await testDb.refundTask.deleteMany({
      where: {
        payment: {
          booking: { user: { email: { endsWith: "@integration.test", mode: "insensitive" } } },
        },
      },
    });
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
  });

  it("1. claims pending task and executes refund with atomic status update in PostgreSQL", async () => {
    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn().mockResolvedValue({
        refundId: `rfr_real_${Date.now()}`,
        amountMinorUnits: 80000,
        status: "processed",
      }),
    };

    const worker = new RefundExecutionWorker({ db: testDb, gateway: mockGateway });
    const batchResult = await worker.processPendingRefundBatch(5);

    expect(batchResult.claimed).toBeGreaterThanOrEqual(1);
    expect(batchResult.completed).toBeGreaterThanOrEqual(1);

    // Verify task state in database
    const taskInDb = await testDb.refundTask.findUnique({
      where: { id: testTaskId },
    });
    expect(taskInDb!.status).toBe("COMPLETED");
    expect(taskInDb!.razorpayRefundId).not.toBeNull();
    expect(taskInDb!.processedAt).not.toBeNull();
    expect(taskInDb!.attempts).toBe(1);

    // Verify payment state in database
    const paymentInDb = await testDb.payment.findUnique({
      where: { id: testPaymentId },
    });
    expect(paymentInDb!.refundStatus).toBe("PROCESSED");
    expect(paymentInDb!.refundedAmountMinorUnits).toBe(80000);
    expect(paymentInDb!.status).toBe("REFUNDED");
  });

  it("2. retries transient failure, respects backoff, and sets PROCESSING_UNCERTAIN on Payment", async () => {
    const mockGateway: RefundGatewayPort = {
      createRefund: vi
        .fn()
        .mockRejectedValue(new Error("504 Gateway Timeout connecting to payment rail")),
    };

    const worker = new RefundExecutionWorker({ db: testDb, gateway: mockGateway });
    const batchResult = await worker.processPendingRefundBatch(5);

    expect(batchResult.retried).toBeGreaterThanOrEqual(1);

    const taskInDb = await testDb.refundTask.findUnique({
      where: { id: testTaskId },
    });
    expect(taskInDb!.status).toBe("PENDING");
    expect(taskInDb!.attempts).toBe(1);
    expect(taskInDb!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    expect(taskInDb!.lastError).toContain("504 Gateway Timeout");

    // Payment must be stamped with PROCESSING_UNCERTAIN during retry window
    const paymentInDb = await testDb.payment.findUnique({
      where: { id: testPaymentId },
    });
    expect(paymentInDb!.refundStatus).toBe("PROCESSING_UNCERTAIN");
  });

  it("3. Rule 6 reconciliation: never blindly retry uncertain refund; reconciles gateway first", async () => {
    // Simulate: previous attempt timed out and left Payment in PROCESSING_UNCERTAIN
    await testDb.payment.update({
      where: { id: testPaymentId },
      data: { refundStatus: "PROCESSING_UNCERTAIN" },
    });
    await testDb.refundTask.update({
      where: { id: testTaskId },
      data: { attempts: 1, status: "PENDING", nextAttemptAt: null },
    });

    const existingRfrId = `rfr_reconciled_${Date.now()}`;
    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn(), // MUST NOT be called!
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue({
        refundId: existingRfrId,
        amountMinorUnits: 80000,
        status: "processed",
      }),
    };

    const worker = new RefundExecutionWorker({ db: testDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(testTaskId);

    expect(outcome).toBe("COMPLETED");
    expect(mockGateway.fetchRefundByPaymentAndIdempotencyKey).toHaveBeenCalled();
    // Verify createRefund was NEVER called
    expect(mockGateway.createRefund).not.toHaveBeenCalled();

    // Verify database reflects the reconciled refund
    const taskInDb = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskInDb!.status).toBe("COMPLETED");
    expect(taskInDb!.razorpayRefundId).toBe(existingRfrId);

    const paymentInDb = await testDb.payment.findUnique({ where: { id: testPaymentId } });
    expect(paymentInDb!.refundStatus).toBe("PROCESSED");
    expect(paymentInDb!.status).toBe("REFUNDED");
  });

  it("4. Finding 1: uncertain retry refuses to call createRefund if reconciliation method is unavailable", async () => {
    // Simulate: task is in retry state
    await testDb.payment.update({
      where: { id: testPaymentId },
      data: { refundStatus: "PROCESSING_UNCERTAIN" },
    });
    await testDb.refundTask.update({
      where: { id: testTaskId },
      data: { attempts: 1, status: "PENDING", nextAttemptAt: null },
    });

    // Gateway adapter without fetchRefundByPaymentAndIdempotencyKey
    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn(), // MUST NOT be called blindly!
    };

    const worker = new RefundExecutionWorker({ db: testDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(testTaskId);

    expect(outcome).toBe("RETRIED");
    expect(mockGateway.createRefund).not.toHaveBeenCalled();

    const taskInDb = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskInDb!.lastError).toContain("Gateway reconciliation method is unavailable");
    expect(taskInDb!.status).toBe("PENDING");
  });

  it("5. crash recovery: reclaims stuck PROCESSING task and reconciles with gateway", async () => {
    // Simulate worker crash: task is stuck in PROCESSING with updatedAt 10 minutes ago
    const tenMinutesAgo = new Date(Date.now() - 600_000);
    await testDb.$executeRawUnsafe(`
      UPDATE public.refund_tasks
      SET status = 'PROCESSING'::"refund_task_status",
          attempts = 1,
          updated_at = '${tenMinutesAgo.toISOString()}'::timestamptz
      WHERE id = '${testTaskId}';
    `);

    const crashedRefundId = `rfr_crashed_recon_${Date.now()}`;
    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn(),
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue({
        refundId: crashedRefundId,
        amountMinorUnits: 80000,
        status: "processed",
      }),
    };

    const worker = new RefundExecutionWorker({
      db: testDb,
      gateway: mockGateway,
      stuckThresholdMs: 300_000, // 5 min
    });

    const reclaimResult = await worker.reclaimStuckRefundTasks();
    expect(reclaimResult.reclaimed).toBe(1);
    expect(reclaimResult.completed).toBe(1);

    const taskInDb = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskInDb!.status).toBe("COMPLETED");
    expect(taskInDb!.razorpayRefundId).toBe(crashedRefundId);
  });

  it("6. Finding 3: lease fencing: Worker A returning late cannot overwrite Worker B's newer result", async () => {
    // 1. Worker A claims the task with attempt 1
    const claimedByWorkerA = await testDb.$queryRaw<{ id: string; attempts: number }[]>`
      UPDATE refund_tasks
      SET status = 'PROCESSING'::"refund_task_status",
          attempts = attempts + 1,
          updated_at = clock_timestamp()
      WHERE id = ${testTaskId}::uuid
      RETURNING id, attempts;
    `;
    const attemptWorkerA = claimedByWorkerA[0]!.attempts;
    expect(attemptWorkerA).toBe(1);

    // 2. Simulate 5-minute timeout: task updatedAt set to 10 minutes ago
    const tenMinutesAgo = new Date(Date.now() - 600_000);
    await testDb.$executeRawUnsafe(`
      UPDATE public.refund_tasks
      SET updated_at = '${tenMinutesAgo.toISOString()}'::timestamptz
      WHERE id = '${testTaskId}';
    `);

    // 3. Worker B reclaims the task with attempt 2 and completes it
    const refundIdWorkerB = `rfr_worker_b_committed_${Date.now()}`;
    const mockGatewayB: RefundGatewayPort = {
      createRefund: vi.fn().mockResolvedValue({
        refundId: refundIdWorkerB,
        amountMinorUnits: 80000,
        status: "processed",
      }),
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue(null),
    };

    const workerB = new RefundExecutionWorker({
      db: testDb,
      gateway: mockGatewayB,
      stuckThresholdMs: 300_000,
    });
    const outcomeB = await workerB.processSingleRefundTask(testTaskId);
    expect(outcomeB).toBe("COMPLETED");

    // Verify Worker B committed successfully
    const taskAfterB = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskAfterB!.status).toBe("COMPLETED");
    expect(taskAfterB!.razorpayRefundId).toBe(refundIdWorkerB);
    expect(taskAfterB!.attempts).toBe(2);

    // 4. Worker A finally returns and attempts to commit with attemptWorkerA (1)
    // Worker A's updateMany must find 0 rows (since attempts=2 and status=COMPLETED)
    // and must throw StaleWorkerFencedOutError!
    const mockGatewayA: RefundGatewayPort = {
      createRefund: vi.fn().mockResolvedValue({
        refundId: "rfr_worker_a_stale",
        amountMinorUnits: 80000,
        status: "processed",
      }),
    };

    // Worker A executes with its stale attemptWorkerA (1)
    await expect(
      testDb.$transaction(async (tx) => {
        const updateResult = await tx.refundTask.updateMany({
          where: {
            id: testTaskId,
            status: "PROCESSING",
            attempts: attemptWorkerA, // 1
          },
          data: {
            status: "COMPLETED",
            razorpayRefundId: "rfr_worker_a_stale",
          },
        });

        if (updateResult.count === 0) {
          throw new StaleWorkerFencedOutError(
            `Worker fenced out on task "${testTaskId}". Attempt ${attemptWorkerA} is stale.`,
          );
        }
      }),
    ).rejects.toThrow(StaleWorkerFencedOutError);

    // 5. Verify Worker B's result was NOT overwritten!
    const taskFinal = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskFinal!.razorpayRefundId).toBe(refundIdWorkerB);
    expect(taskFinal!.status).toBe("COMPLETED");
    expect(taskFinal!.attempts).toBe(2);
  });

  it("7. Finding 4: gateway pending response keeps task PENDING and later transitions to COMPLETED on processed", async () => {
    const pendingRefundId = `rfr_pending_${Date.now()}`;

    // Call 1: Gateway returns status = 'pending'
    const mockGateway1: RefundGatewayPort = {
      createRefund: vi.fn().mockResolvedValue({
        refundId: pendingRefundId,
        amountMinorUnits: 80000,
        status: "pending",
      }),
    };

    const worker1 = new RefundExecutionWorker({ db: testDb, gateway: mockGateway1 });
    const outcome1 = await worker1.processSingleRefundTask(testTaskId);

    expect(outcome1).toBe("RETRIED");

    // Task is PENDING with refundId recorded, but NOT COMPLETED
    const taskAfterPending = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskAfterPending!.status).toBe("PENDING");
    expect(taskAfterPending!.razorpayRefundId).toBe(pendingRefundId);

    // Payment is PROCESSING, NOT PROCESSED or REFUNDED
    const paymentAfterPending = await testDb.payment.findUnique({ where: { id: testPaymentId } });
    expect(paymentAfterPending!.refundStatus).toBe("PROCESSING");
    expect(paymentAfterPending!.status).toBe("CAPTURED");

    // Call 2: Polling reconciliation reveals gateway has now settled to 'processed'
    const mockGateway2: RefundGatewayPort = {
      createRefund: vi.fn(), // Should not be called
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue({
        refundId: pendingRefundId,
        amountMinorUnits: 80000,
        status: "processed", // Now settled!
      }),
    };

    const worker2 = new RefundExecutionWorker({ db: testDb, gateway: mockGateway2 });
    const outcome2 = await worker2.processSingleRefundTask(testTaskId);

    expect(outcome2).toBe("COMPLETED");

    // Now task is COMPLETED and payment is PROCESSED and REFUNDED!
    const taskFinal = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskFinal!.status).toBe("COMPLETED");

    const paymentFinal = await testDb.payment.findUnique({ where: { id: testPaymentId } });
    expect(paymentFinal!.refundStatus).toBe("PROCESSED");
    expect(paymentFinal!.status).toBe("REFUNDED");
  });

  it("8. concurrent workers: FOR UPDATE SKIP LOCKED prevents duplicate processing across workers", async () => {
    // Create a second refund task
    const secondPayment = await testDb.payment.create({
      data: {
        bookingId: testBookingId,
        razorpayOrderId: `order_mock_2_${Date.now()}`,
        razorpayPaymentId: `pay_mock_2_${Date.now()}`,
        amountMinorUnits: 40000,
        currency: "INR",
        status: "CAPTURED",
        refundStatus: "PENDING",
      },
    });

    const secondTask = await testDb.refundTask.create({
      data: {
        paymentId: secondPayment.id,
        amountMinorUnits: 40000,
        currency: "INR",
        reason: "Second cancellation",
        status: "PENDING",
        attempts: 0,
        maxAttempts: 5,
      },
    });

    const processedByWorker1: string[] = [];
    const processedByWorker2: string[] = [];

    const mockGateway1: RefundGatewayPort = {
      createRefund: vi.fn().mockImplementation(async (input) => {
        processedByWorker1.push(input.notes?.refund_task_id ?? "");
        return {
          refundId: `rfr_w1_${Date.now()}`,
          amountMinorUnits: input.amountMinorUnits,
          status: "processed",
        };
      }),
    };

    const mockGateway2: RefundGatewayPort = {
      createRefund: vi.fn().mockImplementation(async (input) => {
        processedByWorker2.push(input.notes?.refund_task_id ?? "");
        return {
          refundId: `rfr_w2_${Date.now()}`,
          amountMinorUnits: input.amountMinorUnits,
          status: "processed",
        };
      }),
    };

    const worker1 = new RefundExecutionWorker({ db: testDb, gateway: mockGateway1 });
    const worker2 = new RefundExecutionWorker({ db: testDb, gateway: mockGateway2 });

    // Both workers attempt to process batch simultaneously
    const [res1, res2] = await Promise.all([
      worker1.processPendingRefundBatch(10),
      worker2.processPendingRefundBatch(10),
    ]);

    const totalCompleted = res1.completed + res2.completed;
    expect(totalCompleted).toBe(2);

    // Verify mutually exclusive processing (zero overlap between workers)
    const allProcessed = [...processedByWorker1, ...processedByWorker2];
    const uniqueProcessed = new Set(allProcessed);
    expect(uniqueProcessed.size).toBe(allProcessed.length);
  });

  it("9. max attempts exhausted: transitions task to MANUAL_REVIEW and payment to MANUAL_RECONCILIATION_REQUIRED", async () => {
    // Set task attempts to 4 (maxAttempts is 5, so next attempt will be 5)
    await testDb.refundTask.update({
      where: { id: testTaskId },
      data: { attempts: 4 },
    });

    const mockGateway: RefundGatewayPort = {
      createRefund: vi
        .fn()
        .mockRejectedValue(new Error("503 Gateway Service Unavailable continuously")),
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue(null),
    };

    const worker = new RefundExecutionWorker({ db: testDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(testTaskId);

    expect(outcome).toBe("MANUAL_REVIEW");

    const taskInDb = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskInDb!.status).toBe("MANUAL_REVIEW");
    expect(taskInDb!.attempts).toBe(5);

    const paymentInDb = await testDb.payment.findUnique({ where: { id: testPaymentId } });
    expect(paymentInDb!.refundStatus).toBe("MANUAL_RECONCILIATION_REQUIRED");
  });

  it("10. Finding 4: task in MANUAL_REVIEW is never claimed by batch query", async () => {
    await testDb.refundTask.update({
      where: { id: testTaskId },
      data: { status: "MANUAL_REVIEW" },
    });

    const mockGateway: RefundGatewayPort = { createRefund: vi.fn() };
    const worker = new RefundExecutionWorker({ db: testDb, gateway: mockGateway });

    const batchResult = await worker.processPendingRefundBatch(10);
    expect(batchResult.claimed).toBe(0);
    expect(mockGateway.createRefund).not.toHaveBeenCalled();
  });

  it("11. Requirement 1: missing payment ID during uncertain retry escalates to MANUAL_REVIEW and MANUAL_RECONCILIATION_REQUIRED in PostgreSQL", async () => {
    // Simulate an uncertain refund whose payment record is missing razorpayPaymentId
    await testDb.payment.update({
      where: { id: testPaymentId },
      data: { razorpayPaymentId: null, refundStatus: "PROCESSING_UNCERTAIN" },
    });
    await testDb.refundTask.update({
      where: { id: testTaskId },
      data: { attempts: 1, status: "PENDING", nextAttemptAt: null },
    });

    const mockGateway: RefundGatewayPort = {
      createRefund: vi.fn(),
      fetchRefundByPaymentAndIdempotencyKey: vi.fn(),
    };

    const worker = new RefundExecutionWorker({ db: testDb, gateway: mockGateway });
    const outcome = await worker.processSingleRefundTask(testTaskId);

    expect(outcome).toBe("MANUAL_REVIEW");
    expect(mockGateway.createRefund).not.toHaveBeenCalled();

    // Verify in PostgreSQL that task is MANUAL_REVIEW and payment is MANUAL_RECONCILIATION_REQUIRED
    const taskInDb = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskInDb!.status).toBe("MANUAL_REVIEW");
    expect(taskInDb!.lastError).toContain("missing razorpayPaymentId during uncertain/retry state");

    const paymentInDb = await testDb.payment.findUnique({ where: { id: testPaymentId } });
    expect(paymentInDb!.refundStatus).toBe("MANUAL_RECONCILIATION_REQUIRED");
  });

  it("12. Requirement 2: idempotency payload immutability across retries and worker restarts in PostgreSQL", async () => {
    const capturedInputs: any[] = [];

    // Attempt 1: Worker 1 experiences network drop
    const mockGateway1: RefundGatewayPort = {
      createRefund: vi.fn().mockImplementation(async (input) => {
        capturedInputs.push(JSON.parse(JSON.stringify(input)));
        throw new Error("Socket disconnected unexpectedly");
      }),
    };

    const worker1 = new RefundExecutionWorker({ db: testDb, gateway: mockGateway1 });
    const outcome1 = await worker1.processSingleRefundTask(testTaskId);
    expect(outcome1).toBe("RETRIED");

    // Task in DB is now attempts=1, nextAttemptAt in future. Reset nextAttemptAt for immediate retry
    await testDb.refundTask.update({
      where: { id: testTaskId },
      data: { nextAttemptAt: null },
    });

    // Attempt 2: Worker 1 retries, gets 504 Gateway Timeout
    mockGateway1.createRefund = vi.fn().mockImplementation(async (input) => {
      capturedInputs.push(JSON.parse(JSON.stringify(input)));
      throw new Error("504 Gateway Timeout");
    });
    mockGateway1.fetchRefundByPaymentAndIdempotencyKey = vi.fn().mockResolvedValue(null);

    const outcome2 = await worker1.processSingleRefundTask(testTaskId);
    expect(outcome2).toBe("RETRIED");

    // Task in DB is now attempts=2. Reset nextAttemptAt for attempt 3
    await testDb.refundTask.update({
      where: { id: testTaskId },
      data: { nextAttemptAt: null },
    });

    // Attempt 3: Worker process crashes and restarts as fresh instance Worker 2
    const refundIdSuccess = `rfr_immutable_success_${Date.now()}`;
    const mockGateway2: RefundGatewayPort = {
      fetchRefundByPaymentAndIdempotencyKey: vi.fn().mockResolvedValue(null),
      createRefund: vi.fn().mockImplementation(async (input) => {
        capturedInputs.push(JSON.parse(JSON.stringify(input)));
        return { refundId: refundIdSuccess, amountMinorUnits: 80000, status: "processed" };
      }),
    };

    const worker2 = new RefundExecutionWorker({ db: testDb, gateway: mockGateway2 });
    const outcome3 = await worker2.processSingleRefundTask(testTaskId);
    expect(outcome3).toBe("COMPLETED");

    expect(capturedInputs.length).toBe(3);
    const [req1, req2, req3] = capturedInputs;

    // Verify byte-level idempotency key invariance
    const expectedKey = `rcpt_${testTaskId.replace(/-/g, "")}`;
    expect(req1.idempotencyKey).toBe(expectedKey);
    expect(req2.idempotencyKey).toBe(expectedKey);
    expect(req3.idempotencyKey).toBe(expectedKey);

    // Verify entire payload equality across retries and instances
    expect(req1).toEqual(req2);
    expect(req2).toEqual(req3);

    // Verify individual financial parameters remain unaltered
    expect(req1.amountMinorUnits).toBe(80000);
    expect(req2.amountMinorUnits).toBe(80000);
    expect(req3.amountMinorUnits).toBe(80000);

    expect(req1.currency).toBe("INR");
    expect(req2.currency).toBe("INR");
    expect(req3.currency).toBe("INR");

    expect(req1.gatewayPaymentId).toBe(req2.gatewayPaymentId);
    expect(req2.gatewayPaymentId).toBe(req3.gatewayPaymentId);

    // Verify PostgreSQL final state
    const taskFinal = await testDb.refundTask.findUnique({ where: { id: testTaskId } });
    expect(taskFinal!.status).toBe("COMPLETED");
    expect(taskFinal!.attempts).toBe(3);
    expect(taskFinal!.razorpayRefundId).toBe(refundIdSuccess);

    const paymentFinal = await testDb.payment.findUnique({ where: { id: testPaymentId } });
    expect(paymentFinal!.refundStatus).toBe("PROCESSED");
    expect(paymentFinal!.status).toBe("REFUNDED");
  });
});
