import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb, testEmail } from "./helpers";
import { WebhookLeaseManager } from "@/modules/booking/webhook-lease-manager";
import { PrismaWebhookPaymentRepository } from "@/adapters/persistence/prisma/webhook-payment-repositories";
import {
  FencingTokenCompromisedError,
  FencingTokenExpiredError,
  PaymentOrderMismatchError,
  PaymentStateConflictError,
} from "@/modules/booking/webhook-errors";

describe("Webhook Lease & Repository Concurrency (PostgreSQL on port 5435)", () => {
  const TEST_PREFIX = `test_evt_${Date.now()}`;
  let eventCounter = 0;

  function nextEventId(): string {
    eventCounter += 1;
    return `${TEST_PREFIX}_${eventCounter}`;
  }

  const leaseManager = new WebhookLeaseManager(testDb, 5000);
  const repository = new PrismaWebhookPaymentRepository(testDb);

  beforeEach(async () => {
    // Clean up test events
    await testDb.paymentEvent.deleteMany({
      where: { eventId: { startsWith: TEST_PREFIX } },
    });
  });

  afterEach(async () => {
    await testDb.paymentEvent.deleteMany({
      where: { eventId: { startsWith: TEST_PREFIX } },
    });
  });

  describe("WebhookLeaseManager Concurrency & Fencing", () => {
    it("Scenario 1: Acquires initial lease with fencingToken=1 on a fresh event", async () => {
      const eventId = nextEventId();
      const result = await leaseManager.acquireOrReclaimLease(eventId, "worker-1", {
        eventType: "payment.captured",
        orderId: "order_test_1",
      });

      expect(result.acquired).toBe(true);
      expect(result.fencingToken).toBe(1);
      expect(result.reason).toBe("ACQUIRED");
      expect(result.leasedUntilEpochMs).toBeGreaterThan(Date.now());

      const persisted = await testDb.paymentEvent.findUnique({ where: { eventId } });
      expect(persisted).not.toBeNull();
      expect(persisted?.status).toBe("RECEIVED");
      expect(persisted?.errorMessage).toContain("CLAIMED:worker-1:token=1:expires=");
    });

    it("Scenario 2: Allows same worker to renew lease, advancing fencing token", async () => {
      const eventId = nextEventId();
      const first = await leaseManager.acquireOrReclaimLease(eventId, "worker-1", {
        leaseDurationMs: 10000,
      });
      expect(first.acquired).toBe(true);
      expect(first.fencingToken).toBe(1);

      const renewed = await leaseManager.acquireOrReclaimLease(eventId, "worker-1", {
        leaseDurationMs: 10000,
      });
      expect(renewed.acquired).toBe(true);
      expect(renewed.fencingToken).toBe(2);
      expect(renewed.reason).toBe("RENEWED");
    });

    it("Scenario 3: Concurrent acquisition attempt by two workers serializes cleanly; exactly one wins", async () => {
      const eventId = nextEventId();

      // Launch two truly concurrent acquisition calls simultaneously
      const [worker1Result, worker2Result] = await Promise.all([
        leaseManager.acquireOrReclaimLease(eventId, "worker-competing-1", {
          leaseDurationMs: 8000,
        }),
        leaseManager.acquireOrReclaimLease(eventId, "worker-competing-2", {
          leaseDurationMs: 8000,
        }),
      ]);

      const outcomes = [worker1Result, worker2Result];
      const winners = outcomes.filter((r) => r.acquired);
      const losers = outcomes.filter((r) => !r.acquired);

      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(winners[0]!.fencingToken).toBe(1);
      expect(losers[0]!.reason).toBe("LEASE_ACTIVE_ANOTHER_WORKER");
    });

    it("Scenario 4: Reclaims expired lease, advancing the monotonically increasing fencing token", async () => {
      const eventId = nextEventId();

      // Worker 1 acquires with a very short 100ms lease
      const initial = await leaseManager.acquireOrReclaimLease(eventId, "worker-short", {
        leaseDurationMs: 100,
      });
      expect(initial.acquired).toBe(true);
      expect(initial.fencingToken).toBe(1);

      // Wait for 150ms so PostgreSQL server time passes expiration
      await new Promise((r) => setTimeout(r, 150));

      // Worker 2 attempts acquisition on expired lease
      const reclaimed = await leaseManager.acquireOrReclaimLease(eventId, "worker-reclaimer", {
        leaseDurationMs: 5000,
      });

      expect(reclaimed.acquired).toBe(true);
      expect(reclaimed.fencingToken).toBe(2);
      expect(reclaimed.reason).toBe("RECLAIMED_EXPIRED");

      const event = await testDb.paymentEvent.findUnique({ where: { eventId } });
      expect(event?.errorMessage).toContain("CLAIMED:worker-reclaimer:token=2:expires=");
    });

    it("Scenario 5: Preempts stale worker; rejects elevation with FencingTokenExpiredError", async () => {
      const eventId = nextEventId();

      // Worker 1 acquires token 1 with 100ms lease
      await leaseManager.acquireOrReclaimLease(eventId, "worker-stale", {
        leaseDurationMs: 100,
      });

      // Wait for expiration
      await new Promise((r) => setTimeout(r, 150));

      // Worker 2 steals lease, acquiring token 2
      const stolen = await leaseManager.acquireOrReclaimLease(eventId, "worker-new", {
        leaseDurationMs: 5000,
      });
      expect(stolen.fencingToken).toBe(2);

      // Worker 1 attempts to elevate with stale token 1 inside a transaction
      await expect(
        testDb.$transaction(async (tx) => {
          await leaseManager.verifyAndElevateFencingToken(tx, eventId, "worker-stale", 1);
        }),
      ).rejects.toThrow(FencingTokenExpiredError);

      // Assert event was NOT modified by stale worker
      const event = await testDb.paymentEvent.findUnique({ where: { eventId } });
      expect(event?.errorMessage).toContain("CLAIMED:worker-new:token=2:expires=");
    });

    it("Scenario 6: Atomically finalizes event to PROCESSED and rejects stale finalization", async () => {
      const eventId = nextEventId();

      // Acquire and elevate
      const lease = await leaseManager.acquireOrReclaimLease(eventId, "worker-fin", {
        leaseDurationMs: 5000,
      });
      expect(lease.fencingToken).toBe(1);

      // Successful finalization inside business transaction
      await testDb.$transaction(async (tx) => {
        await leaseManager.verifyAndElevateFencingToken(tx, eventId, "worker-fin", 1);
        await leaseManager.finalizeEvent(tx, eventId, 1);
      });

      const processedEvent = await testDb.paymentEvent.findUnique({ where: { eventId } });
      expect(processedEvent?.status).toBe("PROCESSED");
      expect(processedEvent?.errorMessage).toBeNull();
      expect(processedEvent?.processedAt).not.toBeNull();

      // Subsequent attempt to re-finalize or elevate fails
      await expect(
        testDb.$transaction(async (tx) => {
          await leaseManager.finalizeEvent(tx, eventId, 1);
        }),
      ).rejects.toThrow(FencingTokenCompromisedError);
    });
  });

  describe("PrismaWebhookPaymentRepository Database Methods", () => {
    async function createPaymentFixture() {
      const user = await testDb.user.create({
        data: { email: testEmail("webhook-pay-test") },
      });
      const host = await testDb.host.create({
        data: { userId: user.id, displayName: `Host-${Date.now()}` },
      });
      const experience = await testDb.experience.create({
        data: {
          hostId: host.id,
          title: "Webhook Test Tour",
          slug: `webhook-tour-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          summary: "Summary",
          description: "Description",
          basePriceMinor: 25000,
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
          startsAt: new Date(Date.now() + 24 * 3600 * 1000),
          endsAt: new Date(Date.now() + 26 * 3600 * 1000),
          capacity: 10,
          reservedCount: 0,
        },
      });
      const booking = await testDb.booking.create({
        data: {
          userId: user.id,
          experienceId: experience.id,
          slotId: slot.id,
          bookingReference: `BK-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          guestCount: 2,
          totalAmountMinorUnits: 50000,
          currency: "INR",
          status: "HELD",
        },
      });
      const payment = await testDb.payment.create({
        data: {
          bookingId: booking.id,
          razorpayOrderId: `order_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          amountMinorUnits: 50000,
          currency: "INR",
          status: "INITIATED",
        },
      });

      return { user, host, experience, slot, booking, payment };
    }

    it("Scenario 7: Row-level locking on payment and guarded atomic status transition", async () => {
      const fixture = await createPaymentFixture();
      const uniquePaymentId = `pay_cap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

      await repository.runInTransaction(async (txRepo) => {
        // 1. Lock payment row
        const locked = await txRepo.findAndLockPayment(fixture.payment.id);
        expect(locked).not.toBeNull();
        expect(locked?.id).toBe(fixture.payment.id);
        expect(locked?.status).toBe("INITIATED");

        // 2. Perform guarded transition INITIATED -> CAPTURED
        const affected = await txRepo.updatePaymentStatus(
          fixture.payment.id,
          "INITIATED",
          "CAPTURED",
          {
            razorpayPaymentId: uniquePaymentId,
            capturedAt: new Date(),
          },
        );
        expect(affected).toBe(1);

        // 3. Second transition with stale currentStatus (INITIATED) affects 0 rows
        const staleAffected = await txRepo.updatePaymentStatus(
          fixture.payment.id,
          "INITIATED",
          "CAPTURED",
        );
        expect(staleAffected).toBe(0);
      });

      const updated = await repository.findPaymentById(fixture.payment.id);
      expect(updated?.status).toBe("CAPTURED");
      expect(updated?.razorpayPaymentId).toBe(uniquePaymentId);
    });

    it("Scenario 8: Prevents cross-order re-association with PaymentOrderMismatchError", async () => {
      const fixture = await createPaymentFixture();

      // Correlating same order succeeds
      await repository.correlatePaymentOrderId(
        fixture.payment.id,
        fixture.payment.razorpayOrderId!,
      );

      // Correlating different order throws PaymentOrderMismatchError
      await expect(
        repository.correlatePaymentOrderId(fixture.payment.id, "order_COMPLETELY_DIFFERENT"),
      ).rejects.toThrow(PaymentOrderMismatchError);
    });

    it("Scenario 9: Handles duplicate PaymentEvent insertion cleanly via P2002 error discrimination", async () => {
      const eventId = nextEventId();

      // First insertion succeeds
      const created = await repository.createPaymentEvent({
        eventId,
        eventType: "payment.captured",
        payload: { test: 1 },
      });
      expect(created.eventId).toBe(eventId);

      // Concurrent duplicate insertion raises PaymentStateConflictError with isDuplicate: true
      await expect(
        repository.createPaymentEvent({
          eventId,
          eventType: "payment.captured",
          payload: { test: 2 },
        }),
      ).rejects.toThrow(PaymentStateConflictError);

      // Re-reading preserves original immutable payload
      const readEvent = await repository.findPaymentEvent(eventId);
      expect(readEvent?.payload).toEqual({ test: 1 });
    });
  });
});
