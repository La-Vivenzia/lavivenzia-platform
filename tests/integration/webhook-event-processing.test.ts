import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb, testEmail, cleanupUsers } from "./helpers";
import { WebhookEventProcessor } from "@/modules/booking/webhook-processor";
import { WebhookLeaseManager } from "@/modules/booking/webhook-lease-manager";
import type {
  WebhookJobQueuePort,
  WebhookPaymentGatewayPort,
} from "@/modules/booking/webhook-ports";
import type {
  ProviderOrderDetails,
  ProviderPaymentDetails,
  VerifiedWebhookEvent,
} from "@/ports/payments";

describe("Webhook Event Processing & Reconciliation Integration Tests (PostgreSQL on port 5435)", () => {
  const isDbConfigured = Boolean(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);
  const SECRET = "whsec_integration_test_secret";
  const TEST_PREFIX = `wh_int_${Date.now()}`;
  let eventCounter = 0;

  function nextEventId(): string {
    eventCounter += 1;
    return `${TEST_PREFIX}_evt_${eventCounter}`;
  }

  function signPayload(body: string, secret = SECRET): string {
    return createHmac("sha256", secret).update(body).digest("hex");
  }

  const leaseManager = new WebhookLeaseManager(testDb, 5000);

  async function createFixture(options?: {
    holdExpired?: boolean;
    slotCapacity?: number;
    slotReservedCount?: number;
    guestCount?: number;
    amountMinorUnits?: number;
  }) {
    const guestCount = options?.guestCount ?? 2;
    const amountMinorUnits = options?.amountMinorUnits ?? 50000;
    const slotCapacity = options?.slotCapacity ?? 10;
    const slotReservedCount = options?.slotReservedCount ?? 0;

    const hostUser = await testDb.user.create({
      data: { email: testEmail("wh-host") },
    });
    const host = await testDb.host.create({
      data: { userId: hostUser.id, displayName: `Host-${Date.now()}` },
    });
    const experience = await testDb.experience.create({
      data: {
        hostId: host.id,
        title: "Integration Heritage Tour",
        slug: `webhook-tour-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        summary: "Summary for webhook integration test.",
        description: "Description for webhook integration test.",
        basePriceMinor: amountMinorUnits,
        currency: "INR",
        pricingUnit: "PER_PERSON",
        minGuests: 1,
        maxGuests: 20,
        durationMinutes: 120,
        status: "PUBLISHED",
      },
    });

    const slot = await testDb.experienceSlot.create({
      data: {
        experienceId: experience.id,
        startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        endsAt: new Date(Date.now() + 26 * 60 * 60 * 1000),
        capacity: slotCapacity,
        reservedCount: slotReservedCount,
      },
    });

    const traveller = await testDb.user.create({
      data: { email: testEmail("wh-traveller") },
    });

    const heldUntil = options?.holdExpired
      ? new Date(Date.now() - 60_000) // 1 minute in the past (expired)
      : new Date(Date.now() + 300_000); // 5 minutes in the future (active)

    const booking = await testDb.booking.create({
      data: {
        userId: traveller.id,
        experienceId: experience.id,
        slotId: slot.id,
        guestCount,
        bookingReference: `BK-WH-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        status: "HELD",
        heldUntil,
        totalAmountMinorUnits: amountMinorUnits,
        currency: "INR",
      },
    });

    const orderId = `order_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const payment = await testDb.payment.create({
      data: {
        bookingId: booking.id,
        razorpayOrderId: orderId,
        amountMinorUnits,
        currency: "INR",
        status: "INITIATED",
      },
    });

    return { hostUser, host, experience, slot, traveller, booking, payment, orderId };
  }

  function createTestQueue(): WebhookJobQueuePort & {
    readonly jobs: Array<{
      readonly name: string;
      readonly data: object;
      readonly options?: {
        db?: unknown;
        singletonKey?: string;
        retryLimit?: number;
        retryDelay?: number;
        expireInSeconds?: number;
      };
    }>;
  } {
    const jobs: Array<{
      readonly name: string;
      readonly data: object;
      readonly options?: {
        db?: unknown;
        singletonKey?: string;
        retryLimit?: number;
        retryDelay?: number;
        expireInSeconds?: number;
      };
    }> = [];
    return {
      jobs,
      send: async (name, data, options) => {
        jobs.push({ name, data, options });
        return `job_${jobs.length}`;
      },
    };
  }

  function createTestGateway(
    overrides?: Partial<WebhookPaymentGatewayPort>,
  ): WebhookPaymentGatewayPort {
    return {
      verifyWebhook: async (rawBody: string, signature: string): Promise<VerifiedWebhookEvent> => {
        const expected = createHmac("sha256", SECRET).update(rawBody).digest("hex");
        if (signature !== expected) {
          throw new Error("Invalid signature");
        }
        const parsed = JSON.parse(rawBody);
        return {
          eventId: parsed.id,
          eventType: parsed.event,
          payload: parsed,
        };
      },
      fetchOrder: async (orderId: string): Promise<ProviderOrderDetails> => {
        return {
          id: orderId,
          providerOrderId: orderId,
          amount: { amountMinor: 50000, currency: "INR" },
          status: "paid",
          receipt: null,
          notes: {},
          attempts: 1,
        };
      },
      fetchPayment: async (paymentId: string): Promise<ProviderPaymentDetails> => {
        return {
          id: paymentId,
          orderId: "order_mock",
          amount: { amountMinor: 50000, currency: "INR" },
          status: "captured",
        };
      },
      fetchPaymentsForOrder: async () => [],
      ...overrides,
    };
  }

  beforeEach(async () => {
    await testDb.paymentEvent.deleteMany({
      where: { eventId: { startsWith: TEST_PREFIX } },
    });
  });

  afterEach(async () => {
    await testDb.refundTask.deleteMany({});
    await testDb.paymentEvent.deleteMany({
      where: { eventId: { startsWith: TEST_PREFIX } },
    });
    await cleanupUsers();
  });

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario 1: Happy path payment.captured confirms booking and reserves seats
  // ──────────────────────────────────────────────────────────────────────────
  it.runIf(isDbConfigured)(
    "Scenario 1: Happy path payment.captured confirms booking and increments reservedCount under row locks",
    async () => {
      const { booking, payment, slot, orderId } = await createFixture();
      const eventId = nextEventId();
      const gatewayPaymentId = `pay_cap_${Date.now()}`;

      const rawBody = JSON.stringify({
        id: eventId,
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 50000,
              currency: "INR",
              status: "captured",
              method: "card",
              bank: "HDFC",
              captured_at: Math.floor(Date.now() / 1000),
            },
          },
        },
      });

      const signature = signPayload(rawBody);
      const gateway = createTestGateway({
        fetchOrder: async () => ({
          id: orderId,
          providerOrderId: orderId,
          amount: { amountMinor: 50000, currency: "INR" },
          status: "paid",
          receipt: `p_${payment.id}`,
          notes: { paymentId: payment.id },
          attempts: 1,
        }),
      });

      const queue = createTestQueue();
      const processor = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        queue,
        workerId: "worker-int-1",
      });

      const result = await processor.processWebhook(rawBody, signature);

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.bookingStatus).toBe("CONFIRMED");
      expect(result.paymentStatus).toBe("CAPTURED");

      // Verify PostgreSQL Database State:
      // 1. Payment is CAPTURED with gateway payment ID
      const updatedPayment = await testDb.payment.findUnique({ where: { id: payment.id } });
      expect(updatedPayment?.status).toBe("CAPTURED");
      expect(updatedPayment?.razorpayPaymentId).toBe(gatewayPaymentId);
      expect(updatedPayment?.capturedAt).not.toBeNull();

      // 2. Booking is CONFIRMED with confirmedAt timestamp
      const updatedBooking = await testDb.booking.findUnique({ where: { id: booking.id } });
      expect(updatedBooking?.status).toBe("CONFIRMED");
      expect(updatedBooking?.confirmedAt).not.toBeNull();
      // Crucial invariant: Booking status must NEVER be CHECKED_IN
      expect(updatedBooking?.status).not.toBe("CHECKED_IN");

      // 3. ExperienceSlot reservedCount incremented by booking.guestCount (2)
      const updatedSlot = await testDb.experienceSlot.findUnique({ where: { id: slot.id } });
      expect(updatedSlot?.reservedCount).toBe(2);

      // 4. PaymentEvent is finalized to PROCESSED
      const eventRecord = await testDb.paymentEvent.findUnique({ where: { eventId } });
      expect(eventRecord?.status).toBe("PROCESSED");
      expect(eventRecord?.errorMessage).toBeNull();
      expect(eventRecord?.processedAt).not.toBeNull();

      // 5. Voucher issuance job is enqueued exactly once
      expect(queue.jobs).toHaveLength(1);
      expect(queue.jobs[0]).toMatchObject({
        name: "voucher.issue.booking",
        data: { bookingId: booking.id },
        options: { singletonKey: `voucher-issue-${booking.id}` },
      });
    },
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario 2: Concurrent duplicate delivery serialization
  // ──────────────────────────────────────────────────────────────────────────
  it.runIf(isDbConfigured)(
    "Scenario 2: Concurrent duplicate delivery of payment.captured serializes cleanly; seats incremented exactly once",
    async () => {
      const { booking, payment, slot, orderId } = await createFixture();
      const eventId = nextEventId();
      const gatewayPaymentId = `pay_dup_${Date.now()}`;

      const rawBody = JSON.stringify({
        id: eventId,
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 50000,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });

      const signature = signPayload(rawBody);
      const gateway = createTestGateway({
        fetchOrder: async () => ({
          id: orderId,
          providerOrderId: orderId,
          amount: { amountMinor: 50000, currency: "INR" },
          status: "paid",
          receipt: `p_${payment.id}`,
          attempts: 1,
        }),
      });

      const queue = createTestQueue();
      const processor1 = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        queue,
        workerId: "worker-int-dup-1",
      });

      const processor2 = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        queue,
        workerId: "worker-int-dup-2",
      });

      // Dispatch both webhook arrivals concurrently
      const [result1, result2] = await Promise.all([
        processor1.processWebhook(rawBody, signature),
        processor2.processWebhook(rawBody, signature),
      ]);

      const results = [result1, result2];
      const processed = results.find((r) => r.reason === "PROCESSED");
      const deduplicated = results.find(
        (r) => r.reason === "ALREADY_PROCESSED" || r.reason === "LEASE_ACTIVE_ANOTHER_WORKER",
      );

      expect(processed).toBeDefined();
      expect(deduplicated).toBeDefined();

      // Database verification: Slot reservedCount incremented EXACTLY once (2 seats, not 4)
      const updatedSlot = await testDb.experienceSlot.findUnique({ where: { id: slot.id } });
      expect(updatedSlot?.reservedCount).toBe(2);

      const updatedBooking = await testDb.booking.findUnique({ where: { id: booking.id } });
      expect(updatedBooking?.status).toBe("CONFIRMED");

      // Concurrent duplicate deliveries must enqueue voucher issuance exactly once
      expect(queue.jobs).toHaveLength(1);
      expect(queue.jobs[0]).toMatchObject({
        name: "voucher.issue.booking",
        data: { bookingId: booking.id },
      });
    },
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario 3: payment.authorized marks payment AUTHORIZED without confirming booking
  // ──────────────────────────────────────────────────────────────────────────
  it.runIf(isDbConfigured)(
    "Scenario 3: payment.authorized marks payment AUTHORIZED without confirming booking or modifying capacity",
    async () => {
      const { booking, payment, slot, orderId } = await createFixture();
      const eventId = nextEventId();
      const gatewayPaymentId = `pay_auth_${Date.now()}`;

      const rawBody = JSON.stringify({
        id: eventId,
        event: "payment.authorized",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 50000,
              currency: "INR",
              status: "authorized",
            },
          },
        },
      });

      const signature = signPayload(rawBody);
      const gateway = createTestGateway();
      const queue = createTestQueue();
      const processor = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        queue,
        workerId: "worker-int-auth",
      });

      const result = await processor.processWebhook(rawBody, signature);

      expect(result.success).toBe(true);
      expect(result.paymentStatus).toBe("AUTHORIZED");
      expect(result.bookingStatus).toBe("HELD");

      const updatedPayment = await testDb.payment.findUnique({ where: { id: payment.id } });
      expect(updatedPayment?.status).toBe("AUTHORIZED");
      expect(updatedPayment?.razorpayPaymentId).toBe(gatewayPaymentId);

      const updatedBooking = await testDb.booking.findUnique({ where: { id: booking.id } });
      expect(updatedBooking?.status).toBe("HELD");
      expect(updatedBooking?.confirmedAt).toBeNull();

      // Reserved count remains 0
      const updatedSlot = await testDb.experienceSlot.findUnique({ where: { id: slot.id } });
      expect(updatedSlot?.reservedCount).toBe(0);
      expect(queue.jobs).toHaveLength(0);
    },
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario 4: payment.failed marks payment FAILED without decrementing capacity
  // ──────────────────────────────────────────────────────────────────────────
  it.runIf(isDbConfigured)(
    "Scenario 4: payment.failed marks payment FAILED without decrementing confirmed capacity",
    async () => {
      const { booking, payment, slot, orderId } = await createFixture();
      const eventId = nextEventId();
      const gatewayPaymentId = `pay_fail_${Date.now()}`;

      const rawBody = JSON.stringify({
        id: eventId,
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 50000,
              currency: "INR",
              status: "failed",
              error_code: "BAD_REQUEST_ERROR",
              error_description: "Card was declined",
            },
          },
        },
      });

      const signature = signPayload(rawBody);
      const gateway = createTestGateway();
      const queue = createTestQueue();
      const processor = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        queue,
        workerId: "worker-int-fail",
      });

      const result = await processor.processWebhook(rawBody, signature);

      expect(result.success).toBe(true);
      expect(result.paymentStatus).toBe("FAILED");

      const updatedPayment = await testDb.payment.findUnique({ where: { id: payment.id } });
      expect(updatedPayment?.status).toBe("FAILED");
      expect(updatedPayment?.errorCode).toBe("BAD_REQUEST_ERROR");
      expect(updatedPayment?.errorDescription).toBe("Card was declined");

      // Booking remains in HELD state
      const updatedBooking = await testDb.booking.findUnique({ where: { id: booking.id } });
      expect(updatedBooking?.status).toBe("HELD");

      // Capacity must never decrement
      const updatedSlot = await testDb.experienceSlot.findUnique({ where: { id: slot.id } });
      expect(updatedSlot?.reservedCount).toBe(0);
      expect(queue.jobs).toHaveLength(0);
    },
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario 5: Late successful capture on expired hold with available capacity
  // ──────────────────────────────────────────────────────────────────────────
  it.runIf(isDbConfigured)(
    "Scenario 5: Late successful capture on expired hold with available capacity confirms booking",
    async () => {
      const { booking, payment, slot, orderId } = await createFixture({
        holdExpired: true, // hold has expired!
        slotCapacity: 10,
        slotReservedCount: 4,
      });

      const eventId = nextEventId();
      const gatewayPaymentId = `pay_late_avail_${Date.now()}`;

      const rawBody = JSON.stringify({
        id: eventId,
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 50000,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });

      const signature = signPayload(rawBody);
      const gateway = createTestGateway();
      const queue = createTestQueue();
      const processor = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        queue,
        workerId: "worker-int-late-1",
      });

      const result = await processor.processWebhook(rawBody, signature);

      expect(result.success).toBe(true);
      expect(result.bookingStatus).toBe("CONFIRMED");
      expect(result.paymentStatus).toBe("CAPTURED");

      // Reserved count incremented from 4 to 6
      const updatedSlot = await testDb.experienceSlot.findUnique({ where: { id: slot.id } });
      expect(updatedSlot?.reservedCount).toBe(6);

      const updatedBooking = await testDb.booking.findUnique({ where: { id: booking.id } });
      expect(updatedBooking?.status).toBe("CONFIRMED");

      // No refund task created
      const refundTasks = await testDb.refundTask.findMany({ where: { paymentId: payment.id } });
      expect(refundTasks).toHaveLength(0);

      // Voucher issuance job is enqueued exactly once for late confirmation
      expect(queue.jobs).toHaveLength(1);
      expect(queue.jobs[0]).toMatchObject({
        name: "voucher.issue.booking",
        data: { bookingId: booking.id },
        options: { singletonKey: `voucher-issue-${booking.id}` },
      });
    },
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario 6: Late successful capture on expired hold with sold out capacity (Section 9.C)
  // ──────────────────────────────────────────────────────────────────────────
  it.runIf(isDbConfigured)(
    "Scenario 6: Late successful capture on sold out slot marks EXPIRED_UNFULFILLED and enqueues RefundTask",
    async () => {
      const { booking, payment, slot, orderId } = await createFixture({
        holdExpired: true, // hold has expired!
        slotCapacity: 10,
        slotReservedCount: 9, // only 1 seat left, but booking needs 2!
        guestCount: 2,
      });

      const eventId = nextEventId();
      const gatewayPaymentId = `pay_late_soldout_${Date.now()}`;

      const rawBody = JSON.stringify({
        id: eventId,
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 50000,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });

      const signature = signPayload(rawBody);
      const gateway = createTestGateway();
      const processor = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        workerId: "worker-int-late-2",
      });

      const result = await processor.processWebhook(rawBody, signature);

      expect(result.success).toBe(true);
      expect(result.paymentStatus).toBe("CAPTURED");
      expect(result.bookingStatus).toBe("EXPIRED_UNFULFILLED");

      // 1. Payment recorded as CAPTURED
      const updatedPayment = await testDb.payment.findUnique({ where: { id: payment.id } });
      expect(updatedPayment?.status).toBe("CAPTURED");
      expect(updatedPayment?.refundStatus).toBe("PENDING");

      // 2. Booking marked EXPIRED_UNFULFILLED (NOT confirmed, NEVER checked-in)
      const updatedBooking = await testDb.booking.findUnique({ where: { id: booking.id } });
      expect(updatedBooking?.status).toBe("EXPIRED_UNFULFILLED");

      // 3. RefundTask queued in outbox table
      const refundTasks = await testDb.refundTask.findMany({ where: { paymentId: payment.id } });
      expect(refundTasks).toHaveLength(1);
      expect(refundTasks[0]?.reason).toBe("HOLD_EXPIRED");
      expect(refundTasks[0]?.status).toBe("PENDING");
      expect(refundTasks[0]?.amountMinorUnits).toBe(50000);

      // 4. Capacity invariant: slot reservedCount remains 9 (NOT modified)
      const updatedSlot = await testDb.experienceSlot.findUnique({ where: { id: slot.id } });
      expect(updatedSlot?.reservedCount).toBe(9);
    },
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario 7: Financial amount mismatch rejection
  // ──────────────────────────────────────────────────────────────────────────
  it.runIf(isDbConfigured)(
    "Scenario 7: Financial amount mismatch marks event FAILED in ledger and leaves booking unchanged",
    async () => {
      const { booking, payment, slot, orderId } = await createFixture({
        amountMinorUnits: 50000,
      });

      const eventId = nextEventId();
      const gatewayPaymentId = `pay_mismatch_${Date.now()}`;

      // Webhook payload sends amount 30000 (mismatch vs expected 50000)
      const rawBody = JSON.stringify({
        id: eventId,
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 30000,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });

      const signature = signPayload(rawBody);
      const gateway = createTestGateway();
      const processor = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        workerId: "worker-int-mismatch",
      });

      const result = await processor.processWebhook(rawBody, signature);

      expect(result.success).toBe(false);
      expect(result.statusCode).toBe(200); // 200 acknowledged to stop gateway loop

      // Event marked FAILED with reason in database
      const eventRecord = await testDb.paymentEvent.findUnique({ where: { eventId } });
      expect(eventRecord?.status).toBe("FAILED");
      expect(eventRecord?.errorMessage).toContain("Amount mismatch");

      // Payment and Booking remain unchanged
      const updatedPayment = await testDb.payment.findUnique({ where: { id: payment.id } });
      expect(updatedPayment?.status).toBe("INITIATED");

      const updatedBooking = await testDb.booking.findUnique({ where: { id: booking.id } });
      expect(updatedBooking?.status).toBe("HELD");

      const updatedSlot = await testDb.experienceSlot.findUnique({ where: { id: slot.id } });
      expect(updatedSlot?.reservedCount).toBe(0);
    },
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario 8: Duplicate / distinct event deliveries for late capture on sold out slot
  // produce exactly one RefundTask (Finding P1.1 Idempotency)
  // ──────────────────────────────────────────────────────────────────────────
  it.runIf(isDbConfigured)(
    "Scenario 8: Two distinct events for late capture on sold-out slot create exactly one RefundTask (P1.1 idempotency)",
    async () => {
      const { booking, payment, slot, orderId } = await createFixture({
        holdExpired: true,
        slotCapacity: 10,
        slotReservedCount: 9, // Only 1 seat available, booking needs 2!
        guestCount: 2,
      });

      const gatewayPaymentId = `pay_late_dup_${Date.now()}`;

      // Event 1: payment.captured with eventId 1
      const eventId1 = nextEventId();
      const rawBody1 = JSON.stringify({
        id: eventId1,
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 50000,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });

      const signature1 = signPayload(rawBody1);
      const gateway = createTestGateway();
      const processor1 = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        workerId: "worker-int-p1-1",
      });

      const result1 = await processor1.processWebhook(rawBody1, signature1);

      expect(result1.success).toBe(true);
      expect(result1.statusCode).toBe(200);
      expect(result1.bookingId).toBe(booking.id);
      expect(result1.paymentStatus).toBe("CAPTURED");
      expect(result1.bookingStatus).toBe("EXPIRED_UNFULFILLED");

      // Verify slot reservedCount is NOT incremented (remains 9)
      const updatedSlot = await testDb.experienceSlot.findUnique({ where: { id: slot.id } });
      expect(updatedSlot?.reservedCount).toBe(9);

      // Verify exactly 1 RefundTask in PostgreSQL
      let refundTasks = await testDb.refundTask.findMany({ where: { paymentId: payment.id } });
      expect(refundTasks).toHaveLength(1);

      // Event 2: DISTINCT event delivery (e.g. order.paid or retry with distinct event ID)
      const eventId2 = nextEventId();
      const rawBody2 = JSON.stringify({
        id: eventId2,
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 50000,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });

      const signature2 = signPayload(rawBody2);
      const processor2 = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        workerId: "worker-int-p1-2",
      });

      const result2 = await processor2.processWebhook(rawBody2, signature2);

      expect(result2.success).toBe(true);
      expect(result2.statusCode).toBe(200);
      expect(result2.bookingStatus).toBe("EXPIRED_UNFULFILLED");
      expect(result2.paymentStatus).toBe("CAPTURED");

      // CRITICAL ASSERTION: Exactly ONE RefundTask in PostgreSQL — NO DUPLICATES!
      refundTasks = await testDb.refundTask.findMany({ where: { paymentId: payment.id } });
      expect(refundTasks).toHaveLength(1);
      expect(refundTasks[0]?.reason).toBe("HOLD_EXPIRED");
      expect(refundTasks[0]?.status).toBe("PENDING");
    },
  );

  // ──────────────────────────────────────────────────────────────────────────
  // Scenario 9: Late capture repair on EXPIRED_UNFULFILLED booking with missing RefundTask
  // (Finding P1.1 Repair)
  // ──────────────────────────────────────────────────────────────────────────
  it.runIf(isDbConfigured)(
    "Scenario 9: Late capture on EXPIRED_UNFULFILLED booking with missing RefundTask creates the task (P1.1 repair)",
    async () => {
      const { booking, payment, orderId } = await createFixture({
        holdExpired: true,
        slotCapacity: 10,
        slotReservedCount: 9,
        guestCount: 2,
      });

      // Put booking and payment in EXPIRED_UNFULFILLED / CAPTURED state WITHOUT a RefundTask
      await testDb.booking.update({
        where: { id: booking.id },
        data: { status: "EXPIRED_UNFULFILLED" },
      });
      await testDb.payment.update({
        where: { id: payment.id },
        data: { status: "CAPTURED", refundStatus: "PENDING" },
      });

      // Verify no refund tasks exist initially
      const initialTasks = await testDb.refundTask.findMany({ where: { paymentId: payment.id } });
      expect(initialTasks).toHaveLength(0);

      const eventId = nextEventId();
      const gatewayPaymentId = `pay_repair_${Date.now()}`;
      const rawBody = JSON.stringify({
        id: eventId,
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: gatewayPaymentId,
              order_id: orderId,
              amount: 50000,
              currency: "INR",
              status: "captured",
            },
          },
        },
      });

      const signature = signPayload(rawBody);
      const gateway = createTestGateway();
      const processor = new WebhookEventProcessor({
        db: testDb,
        leaseManager,
        gateway,
        workerId: "worker-int-repair",
      });

      const result = await processor.processWebhook(rawBody, signature);

      expect(result.success).toBe(true);
      expect(result.statusCode).toBe(200);
      expect(result.bookingStatus).toBe("EXPIRED_UNFULFILLED");
      expect(result.paymentStatus).toBe("CAPTURED");

      // Verify missing RefundTask was safely repaired in PostgreSQL
      const repairedTasks = await testDb.refundTask.findMany({ where: { paymentId: payment.id } });
      expect(repairedTasks).toHaveLength(1);
      expect(repairedTasks[0]?.reason).toBe("HOLD_EXPIRED");
      expect(repairedTasks[0]?.status).toBe("PENDING");
      expect(repairedTasks[0]?.amountMinorUnits).toBe(50000);
    },
  );
});
