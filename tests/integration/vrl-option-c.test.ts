import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDb, testEmail, cleanupUsers, resetVrlSchema } from "./helpers";
import { HostVrlManager } from "@/modules/vrl/service";
import { VrlPublicationWorker } from "@/modules/vrl/worker";
import { computeVrlCanonicalPayloadAndDigest } from "@/modules/vrl/serializer";
import { generateKeyPairSync, sign } from "node:crypto";
import { Pool } from "pg";
import { ConflictError } from "@/lib/errors";
import { VoucherIssuanceService } from "@/modules/voucher/service";
import { LocalEd25519KmsAdapter } from "@/modules/voucher/kms-adapter";

describe("VRL Option C PostgreSQL 16 Integration Tests (Port 5435)", () => {
  const isDbConfigured = Boolean(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);
  const manager = new HostVrlManager({ db: testDb });

  let testHostId: string;
  let testVoucherId1: string;
  let testVoucherId2: string;

  // Local Ed25519 keypair for signing VRL digest in test
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");

  beforeEach(async () => {
    // 0. Clean and reset dedicated VRL schema
    await resetVrlSchema();

    // 1. Create Host User & Host
    const hostUser = await testDb.user.create({
      data: { email: testEmail("vrl-host") },
    });
    const host = await testDb.host.create({
      data: { userId: hostUser.id, displayName: `VRL-Host-${Date.now()}` },
    });
    testHostId = host.id;

    // 2. Create Experience, Slot & Bookings
    const experience = await testDb.experience.create({
      data: {
        hostId: host.id,
        title: "VRL Test Tour",
        slug: `vrl-tour-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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
        reservedCount: 2,
      },
    });

    const traveller = await testDb.user.create({
      data: { email: testEmail("vrl-traveller") },
    });

    const booking1 = await testDb.booking.create({
      data: {
        userId: traveller.id,
        experienceId: experience.id,
        slotId: slot.id,
        bookingReference: `BK-VRL-1-${Date.now()}`,
        guestCount: 1,
        totalAmountMinorUnits: 25000,
        currency: "INR",
        status: "CONFIRMED",
      },
    });

    const booking2 = await testDb.booking.create({
      data: {
        userId: traveller.id,
        experienceId: experience.id,
        slotId: slot.id,
        bookingReference: `BK-VRL-2-${Date.now()}`,
        guestCount: 1,
        totalAmountMinorUnits: 25000,
        currency: "INR",
        status: "CONFIRMED",
      },
    });

    // 3. Create Vouchers
    const voucher1 = await testDb.voucher.create({
      data: {
        bookingId: booking1.id,
        keyId: "test-kid-1",
        qrPayload: "dummy-qr-1",
        signature: "dummy-sig-1",
        status: "REVOKED",
        expiresAt: new Date(Date.now() + 26 * 3600 * 1000),
      },
    });

    const voucher2 = await testDb.voucher.create({
      data: {
        bookingId: booking2.id,
        keyId: "test-kid-1",
        qrPayload: "dummy-qr-2",
        signature: "dummy-sig-2",
        status: "REVOKED",
        expiresAt: new Date(Date.now() + 26 * 3600 * 1000),
      },
    });

    testVoucherId1 = voucher1.id;
    testVoucherId2 = voucher2.id;
  });

  afterEach(async () => {
    // Clean up VRL test schema and related data
    await resetVrlSchema();
    await testDb.$executeRaw`DELETE FROM vouchers`;
    await cleanupUsers();
  });

  it.runIf(isDbConfigured)(
    "Scenario 1: Full VRL Publication Lifecycle (Enqueue -> Reserve -> Freeze -> Sign -> Publish)",
    async () => {
      // 1. Enqueue revocations into outbox
      const outboxId1 = await manager.enqueueRevocation(
        testHostId,
        testVoucherId1,
        "CUSTOMER_CANCELLED",
      );
      const outboxId2 = await manager.enqueueRevocation(
        testHostId,
        testVoucherId2,
        "PAYMENT_DISPUTED",
      );
      expect(outboxId1).toBeDefined();
      expect(outboxId2).toBeDefined();

      // 2. Reserve Snapshot Version 1
      const reservation = await manager.reserveSnapshot(testHostId, "worker-node-1", 120);
      expect(reservation.version).toBe(1);
      expect(reservation.fencingToken).toBe(1);
      expect(reservation.claimedItemCount).toBe(2);

      // Verify outbox items transitioned to CLAIMED
      const claimedRows = await testDb.$queryRaw<{ status: string }[]>`
        SELECT status FROM vrl.vrl_outbox_items WHERE reservation_id = ${reservation.reservationId}::uuid
      `;
      expect(claimedRows).toHaveLength(2);
      expect(claimedRows.every((r) => r.status === "CLAIMED")).toBe(true);

      // 3. Freeze Snapshot
      const frozen = await manager.freezeSnapshot(reservation.reservationId);
      expect(frozen.memberCount).toBe(2);
      expect(frozen.digest).toBeDefined();
      expect(frozen.canonicalPayloadJson).toContain("CUSTOMER_CANCELLED");

      // Verify Trigger Barrier: An INSERT on frozen membership MUST fail with SQLSTATE 55000!
      await expect(
        testDb.$executeRaw`
          INSERT INTO vrl.vrl_snapshot_memberships (
            id, reservation_id, voucher_id, revoked_at, reason, item_digest, created_at
          ) VALUES (
            gen_random_uuid(), ${reservation.reservationId}::uuid, ${testVoucherId1}::uuid,
            clock_timestamp(), 'ILLEGAL_LATE_INSERT', 'dummy_hash', clock_timestamp()
          )
        `,
      ).rejects.toThrow();

      // Verify Trigger Barrier: UPDATE or DELETE on memberships MUST fail with SQLSTATE 55000!
      await expect(
        testDb.$executeRaw`
          UPDATE vrl.vrl_snapshot_memberships
          SET reason = 'TAMPERED'
          WHERE reservation_id = ${reservation.reservationId}::uuid
        `,
      ).rejects.toThrow();

      // 4. Cryptographic Ed25519 Signing over 32-byte SHA-256 Digest
      const { digestBytes } = computeVrlCanonicalPayloadAndDigest(frozen.payload);
      // PureEd25519 sign over the 32-byte digest
      const signatureBytes = sign(null, digestBytes, privateKey);
      expect(signatureBytes).toHaveLength(64);

      // 5. Atomic Publication via Stored Procedure
      await manager.publishSnapshot({
        hostId: testHostId,
        reservationId: reservation.reservationId,
        fencingToken: reservation.fencingToken,
        expectedRecordCount: 2,
        canonicalPayloadJson: frozen.canonicalPayloadJson,
        canonicalDigest: frozen.digest,
        signatureBytes,
        kmsKeyArn: "arn:aws:kms:ap-south-1:123456789012:key/test-key-id",
      });

      // 6. Verify PostgreSQL Database State:
      // a. HostVrlState current_published_version advanced to 1, gate cleared
      const hostState = await testDb.$queryRaw<
        {
          current_published_version: number;
          active_reservation_id: string | null;
        }[]
      >`
        SELECT current_published_version, active_reservation_id
        FROM vrl.vrl_host_states WHERE host_id = ${testHostId}::uuid
      `;
      expect(hostState[0]?.current_published_version).toBe(1);
      expect(hostState[0]?.active_reservation_id).toBeNull();

      // b. Outbox items transitioned to PUBLISHED
      const publishedOutbox = await testDb.$queryRaw<{ status: string }[]>`
        SELECT status FROM vrl.vrl_outbox_items WHERE reservation_id = ${reservation.reservationId}::uuid
      `;
      expect(publishedOutbox.every((r) => r.status === "PUBLISHED")).toBe(true);

      // c. Reservation marked COMMITTED with signature bytes
      const publishedRes = await testDb.$queryRaw<{ status: string; signature_bytes: Buffer }[]>`
        SELECT status, signature_bytes FROM vrl.vrl_reservations WHERE id = ${reservation.reservationId}::uuid
      `;
      expect(publishedRes[0]?.status).toBe("COMMITTED");
      expect(publishedRes[0]?.signature_bytes).toHaveLength(64);

      // 7. Verify Reader Query for Mobile Scanners
      const latestVrl = await manager.getLatestPublishedVrl(testHostId);
      expect(latestVrl).not.toBeNull();
      expect(latestVrl?.version).toBe(1);
      expect(latestVrl?.payloadJson).toBe(frozen.canonicalPayloadJson);
      expect(latestVrl?.signatureBytes).toEqual(new Uint8Array(signatureBytes));
    },
  );

  it.runIf(isDbConfigured)(
    "Scenario 2: Expired Reservation Takeover advances fencing token and reclaims outbox items",
    async () => {
      // 1. Enqueue outbox item
      await manager.enqueueRevocation(testHostId, testVoucherId1, "BOOKING_MODIFIED");

      // 2. Worker 1 reserves with short 1-second lease
      const initialRes = await manager.reserveSnapshot(testHostId, "worker-node-1", 1);
      expect(initialRes.version).toBe(1);
      expect(initialRes.fencingToken).toBe(1);

      // 3. Wait for lease to expire (1.2 seconds)
      await new Promise((r) => setTimeout(r, 1200));

      // 4. Worker 2 takes over the expired reservation
      const takeover = await manager.takeoverExpiredReservation({
        hostId: testHostId,
        expiredReservationId: initialRes.reservationId,
        observedFencingToken: initialRes.fencingToken,
        workerId: "worker-node-2",
        leaseDurationSeconds: 60,
      });

      expect(takeover.newFencingToken).toBe(2); // Advanced fencing token!
      expect(takeover.newReservationId).not.toBe(initialRes.reservationId);

      // Verify Old Reservation was marked ABANDONED
      const oldRes = await testDb.$queryRaw<{ status: string; abandoned_reason: string }[]>`
        SELECT status, abandoned_reason FROM vrl.vrl_reservations WHERE id = ${initialRes.reservationId}::uuid
      `;
      expect(oldRes[0]?.status).toBe("ABANDONED");
      expect(oldRes[0]?.abandoned_reason).toContain("LEASE_EXPIRED_TAKEOVER_BY_worker-node-2");

      // Verify Outbox Item was reset to PENDING and unlinked from old reservation
      const outbox = await testDb.$queryRaw<{ status: string; reservation_id: string | null }[]>`
        SELECT status, reservation_id FROM vrl.vrl_outbox_items WHERE host_id = ${testHostId}::uuid
      `;
      expect(outbox[0]?.status).toBe("PENDING");
      expect(outbox[0]?.reservation_id).toBeNull();
    },
  );

  it.runIf(isDbConfigured)(
    "Scenario 3: Immutability triggers reject TRUNCATE, UPDATE, and DELETE with SQLSTATE 55000",
    async () => {
      // 1. Populate a reservation and membership
      await manager.enqueueRevocation(testHostId, testVoucherId1, "TEST_IMMUTABILITY");
      const reservation = await manager.reserveSnapshot(testHostId, "worker-node-test", 120);

      // 2. Statement-level TRUNCATE protection verification
      await expect(
        testDb.$executeRawUnsafe('TRUNCATE TABLE "vrl"."vrl_snapshot_memberships" CASCADE'),
      ).rejects.toThrow();

      // Verify SQLSTATE 55000 in error detail
      try {
        await testDb.$executeRawUnsafe('TRUNCATE TABLE "vrl"."vrl_snapshot_memberships" CASCADE');
        expect.unreachable("TRUNCATE should have thrown");
      } catch (err: any) {
        expect(err.message).toMatch(/append-only ledger.*TRUNCATE is strictly prohibited|55000/);
      }

      // 3. Row-level UPDATE rejection verification
      try {
        await testDb.$executeRawUnsafe(
          `UPDATE "vrl"."vrl_snapshot_memberships" SET reason = 'MUTATED' WHERE reservation_id = '${reservation.reservationId}'`,
        );
        expect.unreachable("UPDATE should have thrown");
      } catch (err: any) {
        expect(err.message).toMatch(
          /append-only ledger.*UPDATE and DELETE are strictly prohibited|55000/,
        );
      }

      // 4. Row-level DELETE rejection verification
      try {
        await testDb.$executeRawUnsafe(
          `DELETE FROM "vrl"."vrl_snapshot_memberships" WHERE reservation_id = '${reservation.reservationId}'`,
        );
        expect.unreachable("DELETE should have thrown");
      } catch (err: any) {
        expect(err.message).toMatch(
          /append-only ledger.*UPDATE and DELETE are strictly prohibited|55000/,
        );
      }
    },
  );

  it.runIf(isDbConfigured)(
    "Scenario 4: Non-superuser application role security — cannot bypass immutability, drop triggers, or alter functions",
    async () => {
      // 1. Setup unprivileged application role in database
      await testDb.$executeRawUnsafe(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lavivenzia_app_role') THEN
            CREATE ROLE lavivenzia_app_role WITH LOGIN PASSWORD 'app_secure_pass_123' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
          END IF;
        END $$;
      `);

      await testDb.$executeRawUnsafe(`
        GRANT USAGE ON SCHEMA "public", "vrl" TO lavivenzia_app_role;
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA "public", "vrl" TO lavivenzia_app_role;
        GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA "vrl" TO lavivenzia_app_role;
        GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "vrl" TO lavivenzia_app_role;
      `);

      const testPort = process.env.TEST_DATABASE_PORT ?? "5435";
      const appPool = new Pool({
        connectionString: `postgresql://lavivenzia_app_role:app_secure_pass_123@localhost:${testPort}/lavivenzia_test`,
      });

      try {
        // 2. Populate an authentic reservation and membership
        await manager.enqueueRevocation(testHostId, testVoucherId1, "SECURITY_AUDIT_ITEM");
        const reservation = await manager.reserveSnapshot(testHostId, "worker-sec-audit", 120);

        // a. TRUNCATE as application role MUST be rejected by statement-level trigger (SQLSTATE 55000)
        try {
          await appPool.query('TRUNCATE TABLE "vrl"."vrl_snapshot_memberships" CASCADE;');
          expect.unreachable("TRUNCATE by app role should have thrown");
        } catch (err: any) {
          expect(err.code).toBe("55000");
          expect(err.message).toContain("TRUNCATE is strictly prohibited");
        }

        // b. UPDATE on membership row as application role MUST be rejected (SQLSTATE 55000)
        try {
          await appPool.query(
            `UPDATE "vrl"."vrl_snapshot_memberships" SET reason = 'TAMPERED' WHERE reservation_id = '${reservation.reservationId}';`,
          );
          expect.unreachable("UPDATE by app role should have thrown");
        } catch (err: any) {
          expect(err.code).toBe("55000");
          expect(err.message).toContain("UPDATE and DELETE are strictly prohibited");
        }

        // c. DELETE on membership row as application role MUST be rejected (SQLSTATE 55000)
        try {
          await appPool.query(
            `DELETE FROM "vrl"."vrl_snapshot_memberships" WHERE reservation_id = '${reservation.reservationId}';`,
          );
          expect.unreachable("DELETE by app role should have thrown");
        } catch (err: any) {
          expect(err.code).toBe("55000");
          expect(err.message).toContain("UPDATE and DELETE are strictly prohibited");
        }

        // d. Session variable bypass attempt MUST FAIL to unblock deletion
        try {
          await appPool.query("SET vrl.allow_cleanup = 'on';");
          await appPool.query(
            `DELETE FROM "vrl"."vrl_snapshot_memberships" WHERE reservation_id = '${reservation.reservationId}';`,
          );
          expect.unreachable("DELETE with allow_cleanup by app role should have thrown");
        } catch (err: any) {
          expect(err.code).toBe("55000");
          expect(err.message).toContain("UPDATE and DELETE are strictly prohibited");
        }

        // e. DDL tampering: application role cannot DISABLE trigger (42501 permission denied)
        try {
          await appPool.query(
            'ALTER TABLE "vrl"."vrl_snapshot_memberships" DISABLE TRIGGER trg_vrl_snapshot_membership_no_truncate;',
          );
          expect.unreachable("DISABLE TRIGGER by app role should have thrown");
        } catch (err: any) {
          expect(err.code).toBe("42501");
        }

        // f. DDL tampering: application role cannot DROP trigger (42501 permission denied)
        try {
          await appPool.query(
            'DROP TRIGGER trg_vrl_snapshot_membership_no_truncate ON "vrl"."vrl_snapshot_memberships";',
          );
          expect.unreachable("DROP TRIGGER by app role should have thrown");
        } catch (err: any) {
          expect(err.code).toBe("42501");
        }

        // g. DDL tampering: application role cannot ALTER PROCEDURE owner (42501 permission denied)
        try {
          await appPool.query(
            'ALTER PROCEDURE "vrl"."publish_host_vrl_snapshot"(UUID, UUID, INTEGER, INTEGER, TEXT, TEXT, BYTEA, TEXT) OWNER TO lavivenzia_app_role;',
          );
          expect.unreachable("ALTER PROCEDURE by app role should have thrown");
        } catch (err: any) {
          expect(err.code).toBe("42501");
        }
      } finally {
        await appPool.end();
      }
    },
  );

  it.runIf(isDbConfigured)(
    "Scenario 5: Real PostgreSQL MVCC Concurrent Enqueue Race Condition and Fresh Snapshot Visibility",
    async () => {
      // Execute two concurrent enqueueRevocation operations on the exact same voucher
      const [outboxIdA, outboxIdB] = await Promise.all([
        manager.enqueueRevocation(testHostId, testVoucherId1, "CONCURRENT_WORKER_A"),
        manager.enqueueRevocation(testHostId, testVoucherId1, "CONCURRENT_WORKER_B"),
      ]);

      // Under real PostgreSQL READ COMMITTED MVCC:
      // One statement wins INSERT; the second conflicts on uq_vrl_outbox_voucher_id (0 rows),
      // and Statement 2 establishes a fresh statement snapshot seeing the winner's committed row.
      expect(outboxIdA).toBeDefined();
      expect(outboxIdB).toBeDefined();
      expect(outboxIdA).toBe(outboxIdB);

      // Verify at the database level that exactly ONE row was created in vrl_outbox_items
      const rows = await testDb.$queryRaw<{ count: bigint }[]>`
        SELECT count(*)::bigint AS count
        FROM vrl.vrl_outbox_items
        WHERE voucher_id = ${testVoucherId1}::uuid
      `;
      expect(Number(rows[0]?.count)).toBe(1);

      // Idempotent retry: a third subsequent enqueue returns the canonical record without modifying it
      const outboxIdC = await manager.enqueueRevocation(
        testHostId,
        testVoucherId1,
        "LATER_SEQUENTIAL_RETRY",
      );
      expect(outboxIdC).toBe(outboxIdA);

      const rowsAfterRetry = await testDb.$queryRaw<{ count: bigint }[]>`
        SELECT count(*)::bigint AS count
        FROM vrl.vrl_outbox_items
        WHERE voucher_id = ${testVoucherId1}::uuid
      `;
      expect(Number(rowsAfterRetry[0]?.count)).toBe(1);
    },
  );

  it.runIf(isDbConfigured)(
    "Scenario 6: Real PostgreSQL Symmetrical Tenant Integrity & Cross-Tenant Rejection",
    async () => {
      // 1. Establish canonical outbox record for testHostId
      const canonicalId = await manager.enqueueRevocation(
        testHostId,
        testVoucherId1,
        "AUTHENTIC_HOST_REVOCATION",
      );
      expect(canonicalId).toBeDefined();

      // 2. Create a separate, fraudulent Host
      const fraudUser = await testDb.user.create({
        data: { email: testEmail("fraud-host") },
      });
      const fraudHost = await testDb.host.create({
        data: { userId: fraudUser.id, displayName: "Fraudulent Host Entity" },
      });

      // 3. Attempt cross-tenant revocation using fraudulent host
      await expect(
        manager.enqueueRevocation(fraudHost.id, testVoucherId1, "CROSS_TENANT_ATTEMPT"),
      ).rejects.toThrow(ConflictError);

      // 4. Invariant: The pre-existing canonical record MUST NOT be reassigned to fraudHost
      const outboxRow = await testDb.$queryRaw<{ host_id: string }[]>`
        SELECT host_id
        FROM vrl.vrl_outbox_items
        WHERE voucher_id = ${testVoucherId1}::uuid
      `;
      expect(outboxRow[0]?.host_id).toBe(testHostId);
      expect(outboxRow[0]?.host_id).not.toBe(fraudHost.id);
    },
  );

  it.runIf(isDbConfigured)(
    "Scenario 7: Real PostgreSQL Atomic Option C Voucher Replacement",
    async () => {
      // 1. Set up active voucher in ISSUED state
      const booking = await testDb.booking.findFirstOrThrow({
        where: { slot: { experience: { hostId: testHostId } } },
        include: { slot: { include: { experience: true } } },
      });

      // Delete existing test vouchers for this booking to have a clean active voucher
      await testDb.$executeRaw`DELETE FROM vouchers WHERE booking_id = ${booking.id}::uuid`;

      const predecessor = await testDb.voucher.create({
        data: {
          bookingId: booking.id,
          keyId: "local-kms-ed25519-v1",
          qrPayload: "active-qr-payload",
          signature: "active-sig-hex",
          status: "ISSUED",
          expiresAt: new Date(Date.now() + 24 * 3600 * 1000),
        },
      });

      // 2. Instantiate VoucherIssuanceService bound to real PostgreSQL and VRL Manager
      const kms = new LocalEd25519KmsAdapter("local-kms-ed25519-v1");
      const voucherService = new VoucherIssuanceService({
        db: testDb,
        kms,
        vrlManager: manager,
      });

      // 3. Execute atomic replacement
      const result = await voucherService.replaceVoucher(
        booking.id,
        "REAL_PG_REPLACEMENT_GUEST_UPGRADE",
      );

      expect(result.revokedVoucherId).toBe(predecessor.id);
      expect(result.newVoucher.voucherId).toBeDefined();

      // 4. Assert real PostgreSQL database records
      // a. Predecessor is REVOKED and points to successor
      const dbPredecessor = await testDb.voucher.findUniqueOrThrow({
        where: { id: predecessor.id },
      });
      expect(dbPredecessor.status).toBe("REVOKED");
      expect(dbPredecessor.replacedByVoucherId).toBe(result.newVoucher.voucherId);

      // b. Successor is ISSUED and points back to predecessor
      const dbSuccessor = await testDb.voucher.findUniqueOrThrow({
        where: { id: result.newVoucher.voucherId },
      });
      expect(dbSuccessor.status).toBe("ISSUED");
      expect(dbSuccessor.replacesVoucherId).toBe(predecessor.id);

      // c. VRL outbox item was enqueued atomically in the same database transaction
      const outbox = await testDb.$queryRaw<
        { voucher_id: string; host_id: string; status: string; reason: string }[]
      >`
        SELECT voucher_id, host_id, status, reason
        FROM vrl.vrl_outbox_items
        WHERE voucher_id = ${predecessor.id}::uuid
      `;
      expect(outbox).toHaveLength(1);
      expect(outbox[0]?.voucher_id).toBe(predecessor.id);
      expect(outbox[0]?.host_id).toBe(testHostId);
      expect(outbox[0]?.status).toBe("PENDING");
      expect(outbox[0]?.reason).toBe("REAL_PG_REPLACEMENT_GUEST_UPGRADE");
    },
  );

  it.runIf(isDbConfigured)(
    "Scenario 8: VrlPublicationWorker End-to-End Orchestration on Real PostgreSQL 16",
    async () => {
      // 1. Enqueue revocations into outbox
      await manager.enqueueRevocation(testHostId, testVoucherId1, "WORKER_INTEGRATION_TEST_1");
      await manager.enqueueRevocation(testHostId, testVoucherId2, "WORKER_INTEGRATION_TEST_2");

      const kms = new LocalEd25519KmsAdapter("local-kms-ed25519-v1");
      const worker = new VrlPublicationWorker({
        db: testDb,
        vrlManager: manager,
        kms,
        workerId: "integration-worker-node-1",
        leaseDurationSeconds: 60,
      });

      // 2. Discover candidates and verify testHostId is found with LRP priority
      const candidates = await worker.discoverEligibleHosts(10);
      expect(candidates.length).toBeGreaterThanOrEqual(1);
      const testCandidate = candidates.find((c) => c.hostId === testHostId);
      expect(testCandidate).toBeDefined();
      expect(testCandidate?.isExpiredLease).toBe(false);

      // 3. Process candidate host through full orchestration lifecycle
      const outcome = await worker.processHost(testHostId);
      expect(outcome).toBe("PUBLISHED");

      // 4. Verify durable database state in PostgreSQL 16
      const hostStateRows = await testDb.$queryRaw<
        {
          current_published_version: number;
          active_reservation_id: string | null;
          consecutive_failures: number;
          cooldown_until: Date | null;
        }[]
      >`
        SELECT current_published_version, active_reservation_id, consecutive_failures, cooldown_until
        FROM vrl.vrl_host_states
        WHERE host_id = ${testHostId}::uuid
      `;
      expect(hostStateRows[0]?.current_published_version).toBe(1);
      expect(hostStateRows[0]?.active_reservation_id).toBeNull();
      expect(hostStateRows[0]?.consecutive_failures).toBe(0);
      expect(hostStateRows[0]?.cooldown_until).toBeNull();

      // 5. Verify reservation committed in PostgreSQL
      const reservations = await testDb.$queryRaw<
        { status: string; allocated_version: number; signature_bytes: Buffer | null }[]
      >`
        SELECT status, allocated_version, signature_bytes
        FROM vrl.vrl_reservations
        WHERE host_id = ${testHostId}::uuid
      `;
      expect(reservations).toHaveLength(1);
      expect(reservations[0]?.status).toBe("COMMITTED");
      expect(reservations[0]?.allocated_version).toBe(1);
      expect(reservations[0]?.signature_bytes).toBeDefined();
      expect(reservations[0]?.signature_bytes?.length).toBe(64);

      // 6. Verify outbox items are PUBLISHED in PostgreSQL
      const outboxItems = await testDb.$queryRaw<{ status: string }[]>`
        SELECT status FROM vrl.vrl_outbox_items
        WHERE host_id = ${testHostId}::uuid
      `;
      expect(outboxItems).toHaveLength(2);
      expect(outboxItems.every((i) => i.status === "PUBLISHED")).toBe(true);

      // 7. Duplicate execution / Idempotency test:
      // Calling processHost again with no pending outbox items returns SKIPPED
      const duplicateOutcome = await worker.processHost(testHostId);
      expect(duplicateOutcome).toBe("SKIPPED");
    },
  );

  it.runIf(isDbConfigured)(
    "Scenario 9: Oversized Payload Permanent Quarantine and Operator Recovery on Real PostgreSQL 16",
    async () => {
      // 1. Enqueue revocation into outbox
      await manager.enqueueRevocation(testHostId, testVoucherId1, "QUARANTINE_TEST_REVOCATION");

      // 2. Reserve snapshot
      const res = await manager.reserveSnapshot(testHostId, "quarantine-worker-1", 60);
      expect(res.claimedItemCount).toBe(1);

      // 3. Mark failure as permanent (simulating oversized payload > 4,096 bytes)
      const failResult = await manager.failActiveReservation({
        hostId: testHostId,
        reservationId: res.reservationId,
        observedFencingToken: res.fencingToken,
        failureReason:
          "VRL canonical message size (5120 bytes) exceeds AWS KMS limit of 4096 bytes for Ed25519 RAW signing",
        isPermanentFailure: true,
      });

      expect(failResult.isQuarantined).toBe(true);
      expect(failResult.cooldownUntil.getUTCFullYear()).toBe(9999);

      // 4. Verify durable PostgreSQL 16 state:
      // - Reservation is ABANDONED
      const resRows = await testDb.$queryRaw<{ status: string; abandoned_reason: string }[]>`
        SELECT status, abandoned_reason FROM vrl.vrl_reservations WHERE id = ${res.reservationId}::uuid
      `;
      expect(resRows[0]?.status).toBe("ABANDONED");
      expect(resRows[0]?.abandoned_reason).toContain("exceeds AWS KMS limit of 4096 bytes");

      // - Outbox items reclaimed to PENDING
      const outboxRows = await testDb.$queryRaw<
        { status: string; reservation_id: string | null }[]
      >`
        SELECT status, reservation_id FROM vrl.vrl_outbox_items WHERE voucher_id = ${testVoucherId1}::uuid
      `;
      expect(outboxRows[0]?.status).toBe("PENDING");
      expect(outboxRows[0]?.reservation_id).toBeNull();

      // - Host state has permanent cooldown and incremented fencing token
      const hostRows = await testDb.$queryRaw<
        { fencing_token: number; cooldown_until: Date | null }[]
      >`
        SELECT fencing_token, cooldown_until FROM vrl.vrl_host_states WHERE host_id = ${testHostId}::uuid
      `;
      expect(hostRows[0]?.fencing_token).toBe(res.fencingToken + 1);
      expect(hostRows[0]?.cooldown_until?.getUTCFullYear()).toBe(9999);
      expect(await manager.isHostQuarantined(testHostId)).toBe(true);

      // 5. Verify no repeated retry:
      const kms = new LocalEd25519KmsAdapter("local-kms-ed25519-v1");
      const worker = new VrlPublicationWorker({
        db: testDb,
        vrlManager: manager,
        kms,
        workerId: "quarantine-worker-2",
      });

      // Sweeper candidate discovery excludes the quarantined host
      const candidates = await worker.discoverEligibleHosts(10);
      const isCandidate = candidates.some((c) => c.hostId === testHostId);
      expect(isCandidate).toBe(false);

      // Direct processHost skips immediately without calling KMS or acquiring locks
      const skippedOutcome = await worker.processHost(testHostId);
      expect(skippedOutcome).toBe("SKIPPED");

      // 6. Operator recovery:
      const liftResult = await manager.liftHostQuarantine(testHostId);
      expect(liftResult.hostId).toBe(testHostId);
      expect(liftResult.newFencingToken).toBe(res.fencingToken + 2);

      expect(await manager.isHostQuarantined(testHostId)).toBe(false);

      // Host is now re-eligible for sweeper candidate discovery
      const reEligibleCandidates = await worker.discoverEligibleHosts(10);
      expect(reEligibleCandidates.some((c) => c.hostId === testHostId)).toBe(true);
    },
  );
});
