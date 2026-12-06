import { randomUUID } from "node:crypto";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createPlanRepository } from "@/adapters/persistence/prisma/plan-repositories";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { ItineraryPreferences } from "@/modules/itinerary/types";
import { PlanService } from "@/modules/plans/service";
import { CreatePlanRequest, ReactPlanRequest } from "@/modules/plans/types";
import { testDb, testEmail } from "./helpers";

describe("Evening Plans PostgreSQL 16 Integration, Data Integrity & Concurrency Tests", () => {
  const isDbConfigured = Boolean(process.env.TEST_DATABASE_URL || process.env.DATABASE_URL);
  const createdShareCodes: string[] = [];
  const createdEmails: string[] = [];

  function makeService(): PlanService {
    return new PlanService({ repository: createPlanRepository(testDb) });
  }

  afterEach(async () => {
    if (createdShareCodes.length > 0) {
      const codes = createdShareCodes.splice(0, createdShareCodes.length);
      await testDb.eveningPlan.deleteMany({
        where: { shareCode: { in: codes } },
      });
    }
    if (createdEmails.length > 0) {
      const emails = createdEmails.splice(0, createdEmails.length);
      await testDb.user.deleteMany({
        where: { email: { in: emails } },
      });
    }
  });

  afterAll(async () => {
    await testDb.$disconnect();
  });

  // ── A. PostgreSQL persistence ─────────────────────────────────────────────

  it.runIf(isDbConfigured)(
    "QA-INT-A01: creates and retrieves a guest plan and recomputes itinerary across service instances",
    async () => {
      const writer = makeService();
      const created = await writer.createPlan(
        CreatePlanRequest.parse({
          title: "Guest Amanora Evening",
          preferences: {
            moods: ["nightlife", "gaming"],
            partySize: 2,
            startTime: "18:00",
            endTime: "23:00",
            stops: 2,
          },
        }),
        null,
      );
      createdShareCodes.push(created.shareCode);

      expect("userId" in created.plan).toBe(false);
      expect(created.plan.title).toBe("Guest Amanora Evening");
      expect(created.plan.stopSlugs).toHaveLength(2);

      const reader = makeService();
      const loaded = await reader.getPlan(created.shareCode);
      expect(loaded.id).toBe(created.plan.id);
      expect("userId" in loaded).toBe(false);
      expect(loaded.stopSlugs).toEqual(created.plan.stopSlugs);
      expect(loaded.itinerary).toEqual(created.plan.itinerary);
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-A02: creates a signed-in plan and persists reactions across service instances",
    async () => {
      const email = testEmail("plan-owner");
      createdEmails.push(email);
      const user = await testDb.user.create({ data: { email } });

      const writer = makeService();
      const created = await writer.createPlan(
        CreatePlanRequest.parse({
          title: "Saturday Co-Plan",
          preferences: {
            moods: ["nightlife", "gaming"],
            partySize: 2,
            startTime: "18:00",
            endTime: "23:00",
            stops: 2,
          },
        }),
        user.id,
      );
      createdShareCodes.push(created.shareCode);
      expect("userId" in created.plan).toBe(false);

      const dbRow = await testDb.eveningPlan.findUnique({ where: { id: created.plan.id } });
      expect(dbRow?.userId).toBe(user.id);

      const reactor = makeService();
      await reactor.reactToPlan(
        created.shareCode,
        ReactPlanRequest.parse({ voterName: "Riya", reaction: "approved" }),
      );

      const reader = makeService();
      const loaded = await reader.getPlan(created.shareCode);
      expect(loaded.reactions).toHaveLength(1);
      expect(loaded.reactionTally).toEqual({ approved: 1, swapSuggested: 0, total: 1 });
    },
  );

  // ── B. Foreign keys and constraints ───────────────────────────────────────

  it.runIf(isDbConfigured)(
    "QA-INT-B01: user deletion sets evening_plans.user_id to NULL (ON DELETE SET NULL)",
    async () => {
      const email = testEmail("plan-setnull");
      createdEmails.push(email);
      const user = await testDb.user.create({ data: { email } });

      const service = makeService();
      const created = await service.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
        user.id,
      );
      createdShareCodes.push(created.shareCode);

      await testDb.user.delete({ where: { id: user.id } });
      createdEmails.pop();

      const dbRowAfter = await testDb.eveningPlan.findUnique({ where: { id: created.plan.id } });
      expect(dbRowAfter?.userId).toBeNull();

      const loaded = await service.getPlan(created.shareCode);
      expect("userId" in loaded).toBe(false);
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-B02: plan deletion cascades to evening_plan_reactions (ON DELETE CASCADE)",
    async () => {
      const service = makeService();
      const created = await service.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
        null,
      );
      createdShareCodes.push(created.shareCode);

      await service.reactToPlan(
        created.shareCode,
        ReactPlanRequest.parse({ voterName: "Aarav", reaction: "approved" }),
      );

      await testDb.eveningPlan.delete({ where: { id: created.plan.id } });
      createdShareCodes.pop();

      const remainingReactions = await testDb.eveningPlanReaction.count({
        where: { planId: created.plan.id },
      });
      expect(remainingReactions).toBe(0);
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-B03: duplicate shareCode is rejected by PostgreSQL unique constraint",
    async () => {
      const repo = createPlanRepository(testDb);
      const shareCode = `dup_${Date.now()}`;
      createdShareCodes.push(shareCode);

      const preferences = ItineraryPreferences.parse({
        partySize: 2,
        startTime: "18:00",
        endTime: "23:00",
        stops: 2,
      });

      await repo.create({
        shareCode,
        userId: null,
        title: "First",
        preferences,
        stopSlugs: ["smaaash-vr-twilight-bowling-amanora"],
      });

      await expect(
        repo.create({
          shareCode,
          userId: null,
          title: "Duplicate",
          preferences,
          stopSlugs: ["smaaash-vr-twilight-bowling-amanora"],
        }),
      ).rejects.toThrow();
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-B04: reaction referencing an unknown planId is rejected by PostgreSQL FK constraint",
    async () => {
      const repo = createPlanRepository(testDb);
      await expect(
        repo.addReaction(randomUUID(), {
          voterName: "Ghost",
          reaction: "approved",
          note: null,
        }),
      ).rejects.toThrow();
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-B05: verifies required indexes and unique constraint exist in PostgreSQL",
    async () => {
      const rows = await testDb.$queryRaw<Array<{ indexname: string }>>`
        SELECT indexname
        FROM pg_indexes
        WHERE schemaname = 'public'
          AND tablename IN ('evening_plans', 'evening_plan_reactions')
      `;
      const names = new Set(rows.map((r) => r.indexname));
      expect(names.has("evening_plans_share_code_key")).toBe(true);
      expect(names.has("evening_plans_user_id_idx")).toBe(true);
      expect(names.has("evening_plan_reactions_plan_id_idx")).toBe(true);
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-B06: enforces SQL CHECK constraint on evening_plan_reactions.reaction",
    async () => {
      const service = makeService();
      const created = await service.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
        null,
      );
      createdShareCodes.push(created.shareCode);

      await expect(
        testDb.$executeRaw`
          INSERT INTO "evening_plan_reactions" ("id", "plan_id", "voter_name", "reaction")
          VALUES (${randomUUID()}::uuid, ${created.plan.id}::uuid, 'BadActor', 'invalid_vote')
        `,
      ).rejects.toThrow();

      const r1 = await service.reactToPlan(
        created.shareCode,
        ReactPlanRequest.parse({ voterName: "Alice", reaction: "approved" }),
      );
      const r2 = await service.reactToPlan(
        created.shareCode,
        ReactPlanRequest.parse({ voterName: "Bob", reaction: "swap_suggested" }),
      );
      expect(r1.reaction.reaction).toBe("approved");
      expect(r2.reaction.reaction).toBe("swap_suggested");
    },
  );

  // ── C. Reaction integrity ─────────────────────────────────────────────────

  it.runIf(isDbConfigured)(
    "QA-INT-C01: persists approved, swap_suggested, notes, duplicate voters, and rejects unknown shareCode",
    async () => {
      const service = makeService();
      await expect(service.getPlan("nonexistent-code")).rejects.toThrow(NotFoundError);

      const created = await service.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
        null,
      );
      createdShareCodes.push(created.shareCode);

      await service.reactToPlan(
        created.shareCode,
        ReactPlanRequest.parse({ voterName: "Kabir", reaction: "approved", note: "Looks great" }),
      );
      await service.reactToPlan(
        created.shareCode,
        ReactPlanRequest.parse({
          voterName: "Kabir",
          reaction: "swap_suggested",
          note: "Prefer rooftop second",
        }),
      );

      const loaded = await service.getPlan(created.shareCode);
      expect(loaded.reactions).toHaveLength(2);
      expect(loaded.reactions[0]?.note).toBe("Looks great");
      expect(loaded.reactions[1]?.note).toBe("Prefer rooftop second");
      expect(loaded.reactionTally).toEqual({ approved: 1, swapSuggested: 1, total: 2 });
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-C02: rejects invalid reaction values at the PostgreSQL CHECK constraint layer",
    async () => {
      const service = makeService();
      const created = await service.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
        null,
      );
      createdShareCodes.push(created.shareCode);

      await expect(
        testDb.eveningPlanReaction.create({
          data: {
            id: randomUUID(),
            planId: created.plan.id,
            voterName: "Corrupt",
            reaction: "corrupted_invalid_value",
            note: null,
          },
        }),
      ).rejects.toThrow(/evening_plan_reactions_reaction_check|23514/);
    },
  );

  // ── D. Concurrency ────────────────────────────────────────────────────────

  it.runIf(isDbConfigured)(
    "QA-INT-D01: 10 and 50 simultaneous plan creations produce distinct shareCodes",
    async () => {
      const service = makeService();
      const input = CreatePlanRequest.parse({
        preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
      });

      const batch10 = await Promise.all(
        Array.from({ length: 10 }, () => service.createPlan(input, null)),
      );
      const codes10 = batch10.map((r) => r.shareCode);
      createdShareCodes.push(...codes10);
      expect(new Set(codes10).size).toBe(10);

      const batch50 = await Promise.all(
        Array.from({ length: 50 }, () => service.createPlan(input, null)),
      );
      const codes50 = batch50.map((r) => r.shareCode);
      createdShareCodes.push(...codes50);
      expect(new Set(codes50).size).toBe(50);

      const persistedCount = await testDb.eveningPlan.count({
        where: { shareCode: { in: [...codes10, ...codes50] } },
      });
      expect(persistedCount).toBe(60);
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-D02: 2, 10, and 50 simultaneous reactions serialize cleanly with exact sequential totals",
    async () => {
      const service = makeService();
      const created = await service.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
        null,
      );
      createdShareCodes.push(created.shareCode);

      const res2 = await Promise.all(
        Array.from({ length: 2 }, (_, i) =>
          service.reactToPlan(
            created.shareCode,
            ReactPlanRequest.parse({ voterName: `Pair-${i}`, reaction: "approved" }),
          ),
        ),
      );
      expect(res2.map((r) => r.reactionTally.total).sort((a, b) => a - b)).toEqual([1, 2]);

      const res10 = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          service.reactToPlan(
            created.shareCode,
            ReactPlanRequest.parse({ voterName: `Voter-${i}`, reaction: "approved" }),
          ),
        ),
      );
      expect(res10.map((r) => r.reactionTally.total).sort((a, b) => a - b)).toEqual([
        3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ]);

      const res50 = await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          service.reactToPlan(
            created.shareCode,
            ReactPlanRequest.parse({ voterName: `Batch50-${i}`, reaction: "swap_suggested" }),
          ),
        ),
      );
      const totals50 = res50.map((r) => r.reactionTally.total).sort((a, b) => a - b);
      expect(totals50).toEqual(Array.from({ length: 50 }, (_, i) => 13 + i));

      const loaded = await service.getPlan(created.shareCode);
      expect(loaded.reactions).toHaveLength(62);
      expect(loaded.reactionTally).toEqual({ approved: 12, swapSuggested: 50, total: 62 });
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-D04: enforces 100-reaction cap atomically under concurrent requests in PostgreSQL",
    async () => {
      const service = makeService();
      const created = await service.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
        null,
      );
      createdShareCodes.push(created.shareCode);

      await testDb.eveningPlanReaction.createMany({
        data: Array.from({ length: 98 }, (_, i) => ({
          id: randomUUID(),
          planId: created.plan.id,
          voterName: `Seed-${i}`,
          reaction: "approved",
          note: null,
        })),
      });

      const settled = await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) =>
          service.reactToPlan(
            created.shareCode,
            ReactPlanRequest.parse({ voterName: `Race-${i}`, reaction: "approved" }),
          ),
        ),
      );

      const fulfilled = settled.filter((r) => r.status === "fulfilled");
      const rejected = settled.filter((r) => r.status === "rejected");
      expect(fulfilled).toHaveLength(2);
      expect(rejected).toHaveLength(3);
      for (const r of rejected) {
        expect(r.reason).toBeInstanceOf(ConflictError);
      }

      const persistedCount = await testDb.eveningPlanReaction.count({
        where: { planId: created.plan.id },
      });
      expect(persistedCount).toBe(100);
    },
  );

  it.runIf(isDbConfigured)(
    "QA-INT-D03: concurrent reactions on two different plans stay isolated and unknown plan throws 404",
    async () => {
      const service = makeService();
      const prefs = { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 };
      const [planA, planB] = await Promise.all([
        service.createPlan(CreatePlanRequest.parse({ preferences: prefs }), null),
        service.createPlan(CreatePlanRequest.parse({ preferences: prefs }), null),
      ]);
      createdShareCodes.push(planA.shareCode, planB.shareCode);

      await expect(
        service.reactToPlan(
          "unknown-share-code",
          ReactPlanRequest.parse({ voterName: "Ghost", reaction: "approved" }),
        ),
      ).rejects.toThrow(NotFoundError);

      await Promise.all([
        ...Array.from({ length: 5 }, (_, i) =>
          service.reactToPlan(
            planA.shareCode,
            ReactPlanRequest.parse({ voterName: `A-${i}`, reaction: "approved" }),
          ),
        ),
        ...Array.from({ length: 5 }, (_, i) =>
          service.reactToPlan(
            planB.shareCode,
            ReactPlanRequest.parse({ voterName: `B-${i}`, reaction: "swap_suggested" }),
          ),
        ),
      ]);

      const [loadedA, loadedB] = await Promise.all([
        service.getPlan(planA.shareCode),
        service.getPlan(planB.shareCode),
      ]);
      expect(loadedA.reactionTally).toEqual({ approved: 5, swapSuggested: 0, total: 5 });
      expect(loadedB.reactionTally).toEqual({ approved: 0, swapSuggested: 5, total: 5 });
    },
  );

  // ── E. Failure and cleanup ────────────────────────────────────────────────

  it.runIf(isDbConfigured)(
    "QA-INT-E01: failed validation and transaction rollback leave zero partial rows in PostgreSQL",
    async () => {
      const service = makeService();
      const beforePlans = await testDb.eveningPlan.count();

      await expect(
        service.createPlan(
          CreatePlanRequest.parse({
            preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
            stopSlugs: ["nonexistent-experience-slug"],
          }),
          null,
        ),
      ).rejects.toThrow(ValidationError);

      expect(await testDb.eveningPlan.count()).toBe(beforePlans);

      const created = await service.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
        null,
      );
      createdShareCodes.push(created.shareCode);

      await testDb.eveningPlanReaction.createMany({
        data: Array.from({ length: 100 }, (_, i) => ({
          id: randomUUID(),
          planId: created.plan.id,
          voterName: `Seed-${i}`,
          reaction: "approved",
          note: null,
        })),
      });

      const beforeReactions = await testDb.eveningPlanReaction.count({
        where: { planId: created.plan.id },
      });
      await expect(
        service.reactToPlan(
          created.shareCode,
          ReactPlanRequest.parse({ voterName: "RollbackCheck", reaction: "approved" }),
        ),
      ).rejects.toThrow(ConflictError);

      const afterReactions = await testDb.eveningPlanReaction.count({
        where: { planId: created.plan.id },
      });
      expect(afterReactions).toBe(beforeReactions);
    },
  );
});
