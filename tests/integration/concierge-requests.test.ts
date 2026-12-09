import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createConciergeRequestRepository } from "@/adapters/persistence/prisma/concierge-request-repositories";
import { createDiscoveryRepository } from "@/adapters/persistence/prisma/discovery-repositories";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { ConciergeRequestService } from "@/modules/concierge-requests/service";
import {
  CONCIERGE_REQUEST_STATUSES,
  CreateConciergeRequestInput,
} from "@/modules/concierge-requests/types";
import { testDb, testEmail } from "./helpers";

describe("Concierge Requests PostgreSQL 16 Integration, Constraints & Concurrency (LA-26)", () => {
  const isDbConfigured = Boolean(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);
  const createdUserEmails: string[] = [];
  const createdExperienceIds: string[] = [];
  const createdHostIds: string[] = [];

  function makeService(generateReference?: () => string): ConciergeRequestService {
    return new ConciergeRequestService({
      repository: createConciergeRequestRepository(testDb),
      discovery: createDiscoveryRepository(testDb, (key) => `https://media.test/${key}`),
      generateReference,
    });
  }

  async function seedUserAndPublishedExperience(overrides?: {
    slug?: string;
    title?: string;
    basePriceMinor?: number | null;
    pricingUnit?: "PER_PERSON" | "PER_GROUP";
    minGuests?: number;
    maxGuests?: number | null;
  }) {
    const email = testEmail("la26-patron");
    createdUserEmails.push(email);
    const user = await testDb.user.create({
      data: {
        id: randomUUID(),
        email,
        fullName: "LA-26 Patron",
        emailVerifiedAt: new Date(),
      },
    });

    const hostEmail = testEmail("la26-host");
    createdUserEmails.push(hostEmail);
    const hostUser = await testDb.user.create({
      data: {
        id: randomUUID(),
        email: hostEmail,
        fullName: "LA-26 Host",
        emailVerifiedAt: new Date(),
      },
    });

    const host = await testDb.host.create({
      data: {
        id: randomUUID(),
        userId: hostUser.id,
        displayName: "Curated Studio",
        legalName: "Curated Studio LLP",
        contactEmail: hostEmail,
        verificationStatus: "VERIFIED",
      },
    });
    createdHostIds.push(host.id);

    const slug = overrides?.slug ?? `la26-exp-${randomUUID().slice(0, 8)}`;
    const experience = await testDb.experience.create({
      data: {
        id: randomUUID(),
        hostId: host.id,
        slug,
        title: overrides?.title ?? "Candlelit Tasting",
        summary: "Evening curated table",
        city: "Pune",
        status: "PUBLISHED",
        minGuests: overrides?.minGuests ?? 2,
        maxGuests: overrides?.maxGuests === undefined ? 6 : overrides.maxGuests,
        basePriceMinor: overrides?.basePriceMinor === undefined ? 250000 : overrides.basePriceMinor,
        currency: "INR",
        pricingUnit: overrides?.pricingUnit ?? "PER_PERSON",
        publishedAt: new Date(),
      },
    });
    createdExperienceIds.push(experience.id);

    return { user, hostUser, host, experience };
  }

  afterEach(async () => {
    if (createdUserEmails.length > 0) {
      const emails = createdUserEmails.splice(0, createdUserEmails.length);
      await testDb.conciergeRequest.deleteMany({
        where: { user: { email: { in: emails } } },
      });
    }
    if (createdExperienceIds.length > 0) {
      const ids = createdExperienceIds.splice(0, createdExperienceIds.length);
      await testDb.experience.deleteMany({ where: { id: { in: ids } } });
    }
    if (createdHostIds.length > 0) {
      const ids = createdHostIds.splice(0, createdHostIds.length);
      await testDb.host.deleteMany({ where: { id: { in: ids } } });
    }
    // Delete any remaining seeded users
    await testDb.user.deleteMany({
      where: { email: { contains: "la26-" } },
    });
  });

  afterAll(async () => {
    await testDb.$disconnect();
  });

  it.runIf(isDbConfigured)(
    "TC-DB-01/03..07: enforces SQL CHECK constraints and unique indexes in PostgreSQL",
    async () => {
      const { user, experience } = await seedUserAndPublishedExperience();
      const service = makeService();

      const created = await service.createRequest(
        user.id,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          experienceSlugs: [experience.slug],
        }),
      );

      // Invalid source_type -> 23514
      await expect(
        testDb.$executeRaw`
          INSERT INTO "concierge_requests"
            ("id", "reference", "user_id", "source_type", "patron_name", "requested_date", "preferred_window", "guest_count", "estimated_total_minor", "updated_at")
          VALUES
            (${randomUUID()}::uuid, 'LV-CR-CHK001', ${user.id}::uuid, 'invalid_source', 'Aarav', '2026-12-20T00:00:00Z'::timestamptz, '19:00', 2, 1000, NOW())
        `,
      ).rejects.toThrow(/concierge_requests_source_type_check|23514/);

      // guest_count = 0 -> 23514
      await expect(
        testDb.$executeRaw`
          INSERT INTO "concierge_requests"
            ("id", "reference", "user_id", "source_type", "patron_name", "requested_date", "preferred_window", "guest_count", "estimated_total_minor", "updated_at")
          VALUES
            (${randomUUID()}::uuid, 'LV-CR-CHK002', ${user.id}::uuid, 'single_experience', 'Aarav', '2026-12-20T00:00:00Z'::timestamptz, '19:00', 0, 1000, NOW())
        `,
      ).rejects.toThrow(/concierge_requests_guest_count_check|23514/);

      // Negative estimated_total_minor -> 23514
      await expect(
        testDb.$executeRaw`
          INSERT INTO "concierge_requests"
            ("id", "reference", "user_id", "source_type", "patron_name", "requested_date", "preferred_window", "guest_count", "estimated_total_minor", "updated_at")
          VALUES
            (${randomUUID()}::uuid, 'LV-CR-CHK003', ${user.id}::uuid, 'single_experience', 'Aarav', '2026-12-20T00:00:00Z'::timestamptz, '19:00', 2, -1, NOW())
        `,
      ).rejects.toThrow(/concierge_requests_estimated_total_check|23514/);

      // Invalid step_order = 3 -> 23514
      await expect(
        testDb.$executeRaw`
          INSERT INTO "concierge_request_stops"
            ("id", "request_id", "step_order", "experience_id", "experience_slug", "title", "unit_price_minor", "pricing_unit")
          VALUES
            (${randomUUID()}::uuid, ${created.request.id}::uuid, 3, ${experience.id}::uuid, ${experience.slug}, 'Title', 1000, 'PER_PERSON')
        `,
      ).rejects.toThrow(/concierge_request_stops_step_order_check|23514/);

      // Negative unit_price_minor -> 23514
      await expect(
        testDb.$executeRaw`
          INSERT INTO "concierge_request_stops"
            ("id", "request_id", "step_order", "experience_id", "experience_slug", "title", "unit_price_minor", "pricing_unit")
          VALUES
            (${randomUUID()}::uuid, ${created.request.id}::uuid, 2, ${experience.id}::uuid, ${experience.slug}, 'Title', -5, 'PER_PERSON')
        `,
      ).rejects.toThrow(/concierge_request_stops_unit_price_check|23514/);

      // Duplicate (request_id, step_order) -> 23505
      await expect(
        testDb.$executeRaw`
          INSERT INTO "concierge_request_stops"
            ("id", "request_id", "step_order", "experience_id", "experience_slug", "title", "unit_price_minor", "pricing_unit")
          VALUES
            (${randomUUID()}::uuid, ${created.request.id}::uuid, 1, ${experience.id}::uuid, ${experience.slug}, 'Dup', 1000, 'PER_PERSON')
        `,
      ).rejects.toThrow(/concierge_request_stops_request_id_step_order_key|23505/);
    },
  );

  it.runIf(isDbConfigured)(
    "TC-DB-08/09 & Date Round-Trip: preserves snapshots, enforces Experience RESTRICT, cascades User deletion, and round-trips TIMESTAMPTZ",
    async () => {
      const { user, experience } = await seedUserAndPublishedExperience({
        title: "Original Venue Name",
        basePriceMinor: 300000,
      });
      const service = makeService();

      const created = await service.createRequest(
        user.id,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Meera",
          requestedDate: "2026-12-31",
          preferredWindow: "20:00-23:00",
          guestCount: 2,
          experienceSlugs: [experience.slug],
        }),
      );
      expect(created.request.requestedDate).toBe("2026-12-31");
      expect(created.request.estimatedTotalMinor).toBe(600000);

      // Mutate Experience afterwards -> snapshot must remain unchanged
      await testDb.experience.update({
        where: { id: experience.id },
        data: { title: "Updated Venue Name", basePriceMinor: 999999 },
      });
      const listed = await service.listUserRequests(user.id);
      expect(listed.requests[0]?.stops[0]?.title).toBe("Original Venue Name");
      expect(listed.requests[0]?.stops[0]?.unitPriceMinor).toBe(300000);
      expect(listed.requests[0]?.requestedDate).toBe("2026-12-31");

      // Experience ON DELETE RESTRICT
      await expect(testDb.experience.delete({ where: { id: experience.id } })).rejects.toThrow();

      // User ON DELETE CASCADE removes requests and stops
      await testDb.user.delete({ where: { id: user.id } });
      expect(await testDb.conciergeRequest.count({ where: { id: created.request.id } })).toBe(0);
      expect(
        await testDb.conciergeRequestStop.count({ where: { requestId: created.request.id } }),
      ).toBe(0);
    },
  );

  it.runIf(isDbConfigured)(
    "TC-PER-01..06: atomic rollback, real PostgreSQL P2002 reference retry, and newest-first user listing",
    async () => {
      const { user, experience } = await seedUserAndPublishedExperience();
      const repo = createConciergeRequestRepository(testDb);

      // Rollback when stop references missing experienceId
      const beforeCount = await testDb.conciergeRequest.count({ where: { userId: user.id } });
      await expect(
        repo.create({
          reference: `LV-CR-${randomUUID().slice(0, 6).toUpperCase()}`,
          userId: user.id,
          sourceType: "single_experience",
          planShareCode: null,
          patronName: "Aarav",
          patronPhone: null,
          requestedDate: new Date("2026-12-20T00:00:00Z"),
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          estimatedTotalMinor: 500000,
          currency: "INR",
          specialNotes: null,
          stops: [
            {
              stepOrder: 1,
              experienceId: randomUUID(),
              experienceSlug: "missing",
              title: "Missing",
              unitPriceMinor: 250000,
              pricingUnit: "PER_PERSON",
            },
          ],
        }),
      ).rejects.toThrow();
      expect(await testDb.conciergeRequest.count({ where: { userId: user.id } })).toBe(beforeCount);

      // Real PostgreSQL P2002 reference collision -> retries cleanly via adapter outcome
      const dupRef = `LV-CR-${randomUUID().slice(0, 6).toUpperCase()}`;
      const freshRef = `LV-CR-${randomUUID().slice(0, 6).toUpperCase()}`;
      const refs = [dupRef, dupRef, freshRef];
      let idx = 0;
      const service = makeService(() => refs[idx++] ?? freshRef);

      const first = await service.createRequest(
        user.id,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          experienceSlugs: [experience.slug],
        }),
      );
      expect(first.request.reference).toBe(dupRef);

      const second = await service.createRequest(
        user.id,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-21",
          preferredWindow: "20:00-23:00",
          guestCount: 2,
          experienceSlugs: [experience.slug],
        }),
      );
      expect(second.request.reference).toBe(freshRef);

      // Update ops fields & verify newest-first order
      await testDb.conciergeRequest.update({
        where: { id: second.request.id },
        data: {
          status: "CONFIRMED_AT_VENUE",
          opsConfirmationRef: "CONF-889",
          opsTableNote: "Corner booth reserved",
          confirmedAt: new Date("2026-12-09T18:00:00Z"),
        },
      });
      const listed = await service.listUserRequests(user.id);
      expect(listed.requests).toHaveLength(2);
      expect(listed.requests[0]?.id).toBe(second.request.id);
      expect(listed.requests[0]?.opsConfirmationRef).toBe("CONF-889");
      expect(listed.requests[0]?.opsTableNote).toBe("Corner booth reserved");
      expect(listed.requests[0]?.confirmedAt).toBe("2026-12-09T18:00:00.000Z");
    },
  );

  it.runIf(isDbConfigured)(
    "TC-CON-01..04: enforces atomic concurrent cancellation in PostgreSQL and rejects all finalized statuses",
    async () => {
      const { user: userA, experience } = await seedUserAndPublishedExperience();
      const { user: userB } = await seedUserAndPublishedExperience();
      const service = makeService();

      const req = await service.createRequest(
        userA.id,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          experienceSlugs: [experience.slug],
        }),
      );

      // Two simultaneous cancellations against PostgreSQL -> exactly 1 cancelled, 1 ConflictError
      const settled = await Promise.allSettled([
        service.cancelUserRequest(userA.id, req.request.id),
        service.cancelUserRequest(userA.id, req.request.id),
      ]);
      const fulfilled = settled.filter((r) => r.status === "fulfilled");
      const rejected = settled.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      if (rejected[0]?.status === "rejected") {
        expect(rejected[0].reason).toBeInstanceOf(ConflictError);
      }

      const rowAfter = await testDb.conciergeRequest.findUnique({ where: { id: req.request.id } });
      expect(rowAfter?.status).toBe("CANCELLED");

      // Other user -> NotFoundError
      await expect(service.cancelUserRequest(userB.id, req.request.id)).rejects.toThrow();

      // All 4 finalized statuses -> ConflictError
      for (const status of CONCIERGE_REQUEST_STATUSES.filter(
        (s) => s !== "REQUESTED" && s !== "CONFIRMING",
      )) {
        await testDb.conciergeRequest.update({
          where: { id: req.request.id },
          data: { status },
        });
        await expect(service.cancelUserRequest(userA.id, req.request.id)).rejects.toThrow(
          ConflictError,
        );
      }
    },
  );

  it.runIf(isDbConfigured)(
    "LA26-GAP-07: enforces cross-user PostgreSQL listing and cancellation isolation without mutating persisted state",
    async () => {
      const { user: userA, experience } = await seedUserAndPublishedExperience();
      const { user: userB } = await seedUserAndPublishedExperience();
      const service = makeService();

      const reqA = await service.createRequest(
        userA.id,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          experienceSlugs: [experience.slug],
        }),
      );

      const userBList = await service.listUserRequests(userB.id);
      expect(userBList.requests).toHaveLength(0);

      await expect(service.cancelUserRequest(userB.id, reqA.request.id)).rejects.toThrow(
        NotFoundError,
      );

      const persisted = await testDb.conciergeRequest.findUnique({
        where: { id: reqA.request.id },
      });
      expect(persisted?.status).toBe("REQUESTED");
      expect(persisted?.userId).toBe(userA.id);
    },
  );
});
