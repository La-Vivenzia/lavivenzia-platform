import { afterEach, describe, expect, it, vi } from "vitest";
import { PILOT_EXPERIENCES, type PilotExperienceInput } from "@/data/pune-pilot";
import { createPlanRepository } from "@/adapters/persistence/prisma/plan-repositories";
import type { PrismaClient } from "@/lib/db";
import { ConflictError, InternalError, NotFoundError, ValidationError } from "@/lib/errors";
import { ItineraryPreferences } from "@/modules/itinerary/types";
import type {
  CreatePlanData,
  CreateReactionData,
  PersistedPlan,
  PersistedPlanWithReactions,
  PlanRepository,
} from "@/modules/plans/ports";
import { formatPlanClock, PlanService, recomputePlanItinerary } from "@/modules/plans/service";
import {
  CreatePlanRequest,
  MAX_REACTIONS_PER_PLAN,
  ReactPlanRequest,
  type PlanReactionRecord,
} from "@/modules/plans/types";

const SLUG_BOWLING = "smaaash-vr-bowling-amanora";
const SLUG_BREWERY = "effingut-brewhouse-craft-tasting-koregaon-park";
const SLUG_CAFE = "blue-tokai-pour-over-koregaon-park";
const SLUG_MYSTERY = "mystery-rooms-escape-challenge-viman-nagar";

/**
 * Test-only priced fixture catalogue used purely to exercise multi-stop evening
 * plan scheduling while unverified production pilot listings remain null-priced.
 */
const PRICED_FIXTURE_CATALOGUE: readonly PilotExperienceInput[] = PILOT_EXPERIENCES.map(
  (listing, idx) => ({
    ...listing,
    basePriceMinor: listing.basePriceMinor ?? 50_000 + idx * 10_000,
  }),
);

function createInMemoryPlanRepo(): PlanRepository {
  const plans = new Map<string, PersistedPlanWithReactions>();
  let seq = 0;

  return {
    async create(data: CreatePlanData): Promise<PersistedPlan> {
      seq += 1;
      const now = new Date().toISOString();
      const record: PersistedPlanWithReactions = {
        id: `plan-${seq}`,
        shareCode: data.shareCode,
        userId: data.userId,
        title: data.title,
        preferences: data.preferences,
        stopSlugs: [...data.stopSlugs],
        createdAt: now,
        updatedAt: now,
        reactions: [],
      };
      plans.set(data.shareCode, record);
      return record;
    },

    async findByShareCode(shareCode: string): Promise<PersistedPlanWithReactions | null> {
      return plans.get(shareCode) ?? null;
    },

    async addReaction(planId: string, data: CreateReactionData): Promise<PlanReactionRecord> {
      seq += 1;
      const reaction: PlanReactionRecord = {
        id: `reaction-${seq}`,
        voterName: data.voterName,
        reaction: data.reaction,
        note: data.note,
        createdAt: new Date().toISOString(),
      };
      for (const [code, existing] of plans.entries()) {
        if (existing.id === planId) {
          plans.set(code, { ...existing, reactions: [...existing.reactions, reaction] });
          break;
        }
      }
      return reaction;
    },

    async addReactionWithTally(shareCode: string, data: CreateReactionData) {
      const existing = plans.get(shareCode);
      if (!existing) {
        throw new NotFoundError("Evening plan not found.");
      }
      if (existing.reactions.length >= MAX_REACTIONS_PER_PLAN) {
        throw new ConflictError(
          `This evening plan has reached the maximum of ${MAX_REACTIONS_PER_PLAN} reactions.`,
        );
      }
      seq += 1;
      const reaction: PlanReactionRecord = {
        id: `reaction-${seq}`,
        voterName: data.voterName,
        reaction: data.reaction,
        note: data.note,
        createdAt: new Date().toISOString(),
      };
      const updatedReactions = [...existing.reactions, reaction];
      plans.set(shareCode, { ...existing, reactions: updatedReactions });
      let approved = 0;
      let swapSuggested = 0;
      for (const item of updatedReactions) {
        if (item.reaction === "approved") approved += 1;
        else swapSuggested += 1;
      }
      return {
        reaction,
        reactionTally: { approved, swapSuggested, total: approved + swapSuggested },
      };
    },
  };
}

// ── A. Validation and input boundaries ──────────────────────────────────────

describe("A. Validation and input boundaries", () => {
  it("QA-A01: accepts a valid create request and strips unexpected mass-assignment keys", () => {
    const parsed = CreatePlanRequest.parse({
      title: "  Friday Night  ",
      userId: "attacker-id",
      id: "forged-uuid",
      totalMinor: 1,
      preferences: {
        moods: ["nightlife", "gaming"],
        partySize: 2,
        startTime: "18:00",
        endTime: "23:00",
        stops: 2,
      },
      stopSlugs: [SLUG_BOWLING, SLUG_BREWERY],
    });

    expect(parsed.title).toBe("Friday Night");
    expect(parsed.stopSlugs).toEqual([SLUG_BOWLING, SLUG_BREWERY]);
    expect("userId" in parsed).toBe(false);
    expect("id" in parsed).toBe(false);
    expect("totalMinor" in parsed).toBe(false);
  });

  it("QA-A02: rejects missing, null, or invalid preferences type", () => {
    expect(() => CreatePlanRequest.parse({})).toThrow();
    expect(() => CreatePlanRequest.parse({ preferences: null })).toThrow();
    expect(() => CreatePlanRequest.parse({ preferences: "invalid" })).toThrow();
  });

  it("QA-A03: normalizes missing, empty, or whitespace-only title and enforces 120-char max", () => {
    const basePrefs = { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 };

    expect(CreatePlanRequest.parse({ preferences: basePrefs }).title).toBeUndefined();
    expect(CreatePlanRequest.parse({ title: "", preferences: basePrefs }).title).toBeUndefined();
    expect(CreatePlanRequest.parse({ title: "   ", preferences: basePrefs }).title).toBeUndefined();
    expect(
      CreatePlanRequest.parse({ title: "a".repeat(120), preferences: basePrefs }).title,
    ).toHaveLength(120);
    expect(() =>
      CreatePlanRequest.parse({ title: "a".repeat(121), preferences: basePrefs }),
    ).toThrow();
  });

  it("QA-A04: rejects invalid party sizes (0, negative, 13, decimal, string)", () => {
    const base = { startTime: "18:00", endTime: "23:00", stops: 2 };
    for (const partySize of [0, -1, 13, 2.5, "2"]) {
      expect(() => CreatePlanRequest.parse({ preferences: { ...base, partySize } })).toThrow();
    }
  });

  it("QA-A05: validates start/end times and stop count boundaries", () => {
    expect(() =>
      CreatePlanRequest.parse({
        preferences: { partySize: 2, startTime: "05:30", endTime: "20:00", stops: 2 },
      }),
    ).toThrow();
    expect(() =>
      CreatePlanRequest.parse({
        preferences: { partySize: 2, startTime: "18:00", endTime: "18:30", stops: 2 },
      }),
    ).toThrow();
    expect(() =>
      CreatePlanRequest.parse({
        preferences: { partySize: 2, startTime: "25:00", endTime: "23:00", stops: 2 },
      }),
    ).toThrow();
    for (const stops of [0, 5, 1.5]) {
      expect(() =>
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops },
        }),
      ).toThrow();
    }
  });

  it("QA-A06: rejects empty stopSlugs, > 4 stopSlugs, and malformed slug syntax", () => {
    const prefs = { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 };
    expect(() => CreatePlanRequest.parse({ preferences: prefs, stopSlugs: [] })).toThrow();
    expect(() =>
      CreatePlanRequest.parse({
        preferences: prefs,
        stopSlugs: [SLUG_BOWLING, SLUG_BREWERY, SLUG_CAFE, SLUG_MYSTERY, "extra-slug"],
      }),
    ).toThrow();
    expect(() =>
      CreatePlanRequest.parse({ preferences: prefs, stopSlugs: ["BAD SLUG!"] }),
    ).toThrow();
  });

  it("QA-A07: validates ReactPlanRequest reaction enum, voterName, note <= 200, and strips extra keys", () => {
    const valid = ReactPlanRequest.parse({
      voterName: "  Aarav  ",
      reaction: "approved",
      note: "a".repeat(200),
      planId: "forged-plan",
    });
    expect(valid.voterName).toBe("Aarav");
    expect(valid.note).toHaveLength(200);
    expect("planId" in valid).toBe(false);

    expect(
      ReactPlanRequest.parse({ voterName: "Aarav", reaction: "swap_suggested", note: "   " }).note,
    ).toBeUndefined();

    for (const reaction of ["maybe", "rejected", "", 1]) {
      expect(() => ReactPlanRequest.parse({ voterName: "Aarav", reaction })).toThrow();
    }
    for (const voterName of ["", "   ", "v".repeat(81)]) {
      expect(() => ReactPlanRequest.parse({ voterName, reaction: "approved" })).toThrow();
    }
    expect(() =>
      ReactPlanRequest.parse({
        voterName: "Aarav",
        reaction: "approved",
        note: "x".repeat(201),
      }),
    ).toThrow();
  });
});

// ── B. Itinerary correctness & PlanService business rules ───────────────────

describe("B. Itinerary correctness and PlanService", () => {
  it("QA-B01: synthesizes and persists a shareable plan when stopSlugs is omitted", async () => {
    const service = new PlanService({
      repository: createInMemoryPlanRepo(),
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });
    const parsed = CreatePlanRequest.parse({
      preferences: {
        intent: "Cocktails and games in Amanora",
        moods: ["nightlife", "gaming"],
        partySize: 2,
        startTime: "18:00",
        endTime: "23:00",
        stops: 2,
      },
    });

    const created = await service.createPlan(parsed, null);
    expect(created.shareCode).toBeTruthy();
    expect(created.shareCode.length).toBe(12);
    expect(created.plan.shareCode).toBe(created.shareCode);
    expect(created.plan.title).toBe("Cocktails and games in Amanora");
    expect("userId" in created.plan).toBe(false);
    expect(created.plan.stopSlugs).toHaveLength(2);
    expect(created.plan.itinerary.status).toBe("planned");
    expect(created.plan.reactionTally).toEqual({ approved: 0, swapSuggested: 0, total: 0 });
  });

  it("QA-B02: defaults title to 'Evening Plan' when both title and intent are absent", async () => {
    const service = new PlanService({
      repository: createInMemoryPlanRepo(),
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });
    const parsed = CreatePlanRequest.parse({
      preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
    });

    const created = await service.createPlan(parsed, "user-123");
    expect(created.plan.title).toBe("Evening Plan");
    expect("userId" in created.plan).toBe(false);
  });

  it("QA-B03: recomputes timings/prices deterministically on POST and GET", async () => {
    const service = new PlanService({
      repository: createInMemoryPlanRepo(),
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });
    const parsed = CreatePlanRequest.parse({
      title: "Custom Amanora Night",
      preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
      stopSlugs: [SLUG_BOWLING, SLUG_BREWERY],
    });

    const created = await service.createPlan(parsed, null);
    const loaded = await service.getPlan(created.shareCode);

    expect(loaded.stopSlugs).toEqual([SLUG_BOWLING, SLUG_BREWERY]);
    expect(loaded.itinerary).toEqual(created.plan.itinerary);
    expect(loaded.itinerary.status).toBe("planned");
    if (loaded.itinerary.status !== "unfulfillable") {
      expect(loaded.itinerary.itinerary.totalMinor).toBeGreaterThan(0);
      expect(loaded.itinerary.itinerary.stops.map((s) => s.slug)).toEqual([
        SLUG_BOWLING,
        SLUG_BREWERY,
      ]);
    }
  });

  it("QA-B04: rejects unknown, duplicate, unpriced, party-ineligible, out-of-window, and over-budget stops", () => {
    const prefs = ItineraryPreferences.parse({
      partySize: 2,
      startTime: "18:00",
      endTime: "23:00",
      stops: 2,
    });

    expect(() =>
      recomputePlanItinerary(prefs, ["does-not-exist"], PRICED_FIXTURE_CATALOGUE),
    ).toThrow(ValidationError);
    expect(() =>
      recomputePlanItinerary(prefs, [SLUG_BOWLING, SLUG_BOWLING], PRICED_FIXTURE_CATALOGUE),
    ).toThrow(ValidationError);
    // Unpriced production venue is rejected rather than scheduled at ₹0
    expect(() => recomputePlanItinerary(prefs, [SLUG_BOWLING], PILOT_EXPERIENCES)).toThrow(
      ValidationError,
    );

    const tightPrefs = ItineraryPreferences.parse({
      partySize: 2,
      startTime: "08:00",
      endTime: "09:00",
      stops: 1,
    });
    expect(() =>
      recomputePlanItinerary(tightPrefs, [SLUG_BREWERY], PRICED_FIXTURE_CATALOGUE),
    ).toThrow(ValidationError);

    const tinyBudget = ItineraryPreferences.parse({
      partySize: 2,
      budgetPerPersonRupees: 1,
      startTime: "18:00",
      endTime: "23:00",
      stops: 1,
    });
    expect(() =>
      recomputePlanItinerary(tinyBudget, [SLUG_BREWERY], PRICED_FIXTURE_CATALOGUE),
    ).toThrow(ValidationError);

    const ineligibleParty = ItineraryPreferences.parse({
      partySize: 12,
      startTime: "10:00",
      endTime: "18:00",
      stops: 1,
    });
    expect(() =>
      recomputePlanItinerary(ineligibleParty, [SLUG_CAFE], PRICED_FIXTURE_CATALOGUE),
    ).toThrow(ValidationError);
  });

  it("QA-B05: rejects unfulfillable synthesized preferences and returns partial status for fewer stops", async () => {
    const service = new PlanService({
      repository: createInMemoryPlanRepo(),
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });

    await expect(
      service.createPlan(
        CreatePlanRequest.parse({
          preferences: {
            partySize: 2,
            budgetPerPersonRupees: 1,
            startTime: "18:00",
            endTime: "23:00",
            stops: 2,
          },
        }),
        null,
      ),
    ).rejects.toThrow(ValidationError);

    const partial = await service.createPlan(
      CreatePlanRequest.parse({
        preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 3 },
        stopSlugs: [SLUG_BOWLING, SLUG_BREWERY],
      }),
      null,
    );
    expect(partial.plan.itinerary.status).toBe("partial");
  });

  it("QA-B06: throws NotFoundError for unknown shareCode and tallies approved/swap_suggested reactions", async () => {
    const service = new PlanService({
      repository: createInMemoryPlanRepo(),
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });

    await expect(service.getPlan("missing-code")).rejects.toThrow(NotFoundError);
    await expect(
      service.reactToPlan(
        "missing-code",
        ReactPlanRequest.parse({ voterName: "Aarav", reaction: "approved" }),
      ),
    ).rejects.toThrow(NotFoundError);

    const created = await service.createPlan(
      CreatePlanRequest.parse({
        preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
      }),
      null,
    );

    const r1 = await service.reactToPlan(
      created.shareCode,
      ReactPlanRequest.parse({ voterName: "Aarav", reaction: "approved" }),
    );
    expect(r1.reactionTally).toEqual({ approved: 1, swapSuggested: 0, total: 1 });

    const r2 = await service.reactToPlan(
      created.shareCode,
      ReactPlanRequest.parse({
        voterName: "Meera",
        reaction: "swap_suggested",
        note: "Try a rooftop spot instead",
      }),
    );
    expect(r2.reaction.note).toBe("Try a rooftop spot instead");
    expect(r2.reactionTally).toEqual({ approved: 1, swapSuggested: 1, total: 2 });

    const loaded = await service.getPlan(created.shareCode);
    expect(loaded.reactions).toHaveLength(2);
    expect(loaded.reactionTally).toEqual({ approved: 1, swapSuggested: 1, total: 2 });
  });

  it("QA-B07: endTime '24:00' round-trips through getPlan without midnight wrap", async () => {
    const service = new PlanService({
      repository: createInMemoryPlanRepo(),
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });
    const created = await service.createPlan(
      CreatePlanRequest.parse({
        preferences: { partySize: 2, startTime: "18:00", endTime: "24:00", stops: 2 },
      }),
      null,
    );

    const loaded = await service.getPlan(created.shareCode);
    expect(loaded.preferences.endTime).toBe(1440);
    expect(loaded.itinerary.status).toBe("planned");
  });

  it("QA-B08: rejects stopSlugs present in preferences.exclude, malformed stored prefs, and invalid shareCode", async () => {
    const prefs = ItineraryPreferences.parse({
      partySize: 2,
      startTime: "18:00",
      endTime: "23:00",
      stops: 2,
      exclude: [SLUG_BOWLING],
    });
    expect(() =>
      recomputePlanItinerary(prefs, [SLUG_BOWLING, SLUG_BREWERY], PRICED_FIXTURE_CATALOGUE),
    ).toThrow(ValidationError);

    const repo = createInMemoryPlanRepo();
    const findSpy = vi.spyOn(repo, "findByShareCode");
    const service = new PlanService({ repository: repo, catalogue: PRICED_FIXTURE_CATALOGUE });
    await expect(service.getPlan("../bad")).rejects.toThrow(ValidationError);
    await expect(
      service.reactToPlan("ab", ReactPlanRequest.parse({ voterName: "A", reaction: "approved" })),
    ).rejects.toThrow(ValidationError);
    expect(findSpy).not.toHaveBeenCalled();

    const corruptRepo: PlanRepository = {
      ...createInMemoryPlanRepo(),
      async findByShareCode(shareCode) {
        return {
          id: "p-corrupt",
          shareCode,
          userId: null,
          title: "Corrupt",
          preferences: { partySize: "bad-type" },
          stopSlugs: [SLUG_BOWLING],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          reactions: [],
        };
      },
    };
    const corruptService = new PlanService({
      repository: corruptRepo,
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });
    await expect(corruptService.getPlan("k9m2x7pq")).rejects.toThrow(InternalError);
  });

  it("QA-B09: handles catalogue drift gracefully on GET and retries P2002 shareCode collisions", async () => {
    const repo = createInMemoryPlanRepo();
    let attempts = 0;
    const collisionRepo: PlanRepository = {
      ...repo,
      async create(data) {
        attempts += 1;
        if (attempts === 1) {
          throw Object.assign(new Error("Unique constraint"), { code: "P2002" });
        }
        return repo.create(data);
      },
    };

    const codes = ["dupCode12345", "freshCode678"];
    let idx = 0;
    const writer = new PlanService({
      repository: collisionRepo,
      catalogue: PRICED_FIXTURE_CATALOGUE,
      generateShareCode: () => codes[idx++]!,
    });
    const created = await writer.createPlan(
      CreatePlanRequest.parse({
        preferences: {
          partySize: 2,
          budgetPerPersonRupees: 2500,
          startTime: "18:00",
          endTime: "23:00",
          stops: 2,
        },
        stopSlugs: [SLUG_BOWLING, SLUG_BREWERY],
      }),
      null,
    );
    expect(attempts).toBe(2);
    expect(created.shareCode).toBe("freshCode678");

    // Simulate catalogue drift where the first stop was removed or priced out
    const driftedCatalogue = PRICED_FIXTURE_CATALOGUE.filter((item) => item.slug !== SLUG_BOWLING);
    const driftedReader = new PlanService({
      repository: collisionRepo,
      catalogue: driftedCatalogue,
    });
    const loaded = await driftedReader.getPlan(created.shareCode);
    expect(loaded.itinerary.status).toBe("unfulfillable");

    // Exhausting all P2002 retries throws ConflictError
    const alwaysCollideRepo: PlanRepository = {
      ...repo,
      async create() {
        throw Object.assign(new Error("Unique constraint"), { code: "P2002" });
      },
    };
    const failingWriter = new PlanService({
      repository: alwaysCollideRepo,
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });
    await expect(
      failingWriter.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
        null,
      ),
    ).rejects.toThrow(ConflictError);
  });

  it("QA-B10: enforces 100-reaction cap in PlanService fallback", async () => {
    const service = new PlanService({
      repository: createInMemoryPlanRepo(),
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });
    const created = await service.createPlan(
      CreatePlanRequest.parse({
        preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
      }),
      null,
    );
    for (let i = 0; i < 100; i += 1) {
      await service.reactToPlan(
        created.shareCode,
        ReactPlanRequest.parse({ voterName: `V-${i}`, reaction: "approved" }),
      );
    }
    await expect(
      service.reactToPlan(
        created.shareCode,
        ReactPlanRequest.parse({ voterName: "V-101", reaction: "approved" }),
      ),
    ).rejects.toThrow(ConflictError);
  });

  it("QA-B11: enforces stop-count consistency for matching, fewer, more, and empty stopSlugs", async () => {
    const service = new PlanService({
      repository: createInMemoryPlanRepo(),
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });

    // Matching stop count -> planned with requestedStops === 2
    const exactPrefs = ItineraryPreferences.parse({
      partySize: 2,
      startTime: "18:00",
      endTime: "23:00",
      stops: 2,
    });
    const exact = recomputePlanItinerary(
      exactPrefs,
      [SLUG_BOWLING, SLUG_BREWERY],
      PRICED_FIXTURE_CATALOGUE,
    );
    expect(exact.status).toBe("planned");
    expect(exact.requestedStops).toBe(2);
    if (exact.status === "planned") {
      expect(exact.itinerary.stops).toHaveLength(2);
    }

    // Fewer stops than requested -> partial with requestedStops === 3
    const fewerPrefs = ItineraryPreferences.parse({
      partySize: 2,
      startTime: "18:00",
      endTime: "23:00",
      stops: 3,
    });
    const fewer = recomputePlanItinerary(
      fewerPrefs,
      [SLUG_BOWLING, SLUG_BREWERY],
      PRICED_FIXTURE_CATALOGUE,
    );
    expect(fewer.status).toBe("partial");
    expect(fewer.requestedStops).toBe(3);
    if (fewer.status === "partial") {
      expect(fewer.itinerary.stops).toHaveLength(2);
    }

    // More stops than requested -> ValidationError
    expect(() =>
      recomputePlanItinerary(
        exactPrefs,
        [SLUG_BOWLING, SLUG_BREWERY, SLUG_CAFE],
        PRICED_FIXTURE_CATALOGUE,
      ),
    ).toThrow(ValidationError);
    await expect(
      service.createPlan(
        CreatePlanRequest.parse({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
          stopSlugs: [SLUG_BOWLING, SLUG_BREWERY, SLUG_CAFE],
        }),
        null,
      ),
    ).rejects.toThrow(ValidationError);

    // Empty stop list -> ValidationError
    expect(() => recomputePlanItinerary(exactPrefs, [], PRICED_FIXTURE_CATALOGUE)).toThrow(
      ValidationError,
    );
  });

  it("QA-B12: formatPlanClock validates 0..1440 integer range and rejects corrupted clocks", async () => {
    expect(formatPlanClock(0)).toBe("00:00");
    expect(formatPlanClock(60)).toBe("01:00");
    expect(formatPlanClock(720)).toBe("12:00");
    expect(formatPlanClock(1439)).toBe("23:59");
    expect(formatPlanClock(1440)).toBe("24:00");

    for (const invalid of [-1, -60, 1441, 2000, 60.5]) {
      expect(() => formatPlanClock(invalid)).toThrow(InternalError);
    }

    const corruptRepo: PlanRepository = {
      ...createInMemoryPlanRepo(),
      async findByShareCode(shareCode) {
        return {
          id: "p-bad-clock",
          shareCode,
          userId: null,
          title: "Corrupt Clock",
          preferences: { partySize: 2, startTime: -60, endTime: 2000, stops: 2 },
          stopSlugs: [SLUG_BOWLING, SLUG_BREWERY],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          reactions: [],
        };
      },
    };
    const service = new PlanService({
      repository: corruptRepo,
      catalogue: PRICED_FIXTURE_CATALOGUE,
    });
    await expect(service.getPlan("k9m2x7pq")).rejects.toThrow(InternalError);
  });

  it("QA-B13: PlanRepository exposes typed addReactionWithTally without runtime casts", async () => {
    const repo: PlanRepository = createInMemoryPlanRepo();
    const service = new PlanService({ repository: repo, catalogue: PRICED_FIXTURE_CATALOGUE });
    const created = await service.createPlan(
      CreatePlanRequest.parse({
        preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
      }),
      null,
    );

    const direct = await repo.addReactionWithTally(created.shareCode, {
      voterName: "TypedCaller",
      reaction: "swap_suggested",
      note: "Try second venue",
    });
    expect(direct.reaction.reaction).toBe("swap_suggested");
    expect(direct.reactionTally).toEqual({ approved: 0, swapSuggested: 1, total: 1 });
  });
});

// ── C. Direct HTTP route tests & D. Failure / edge-case tests ───────────────

describe("C & D. Direct HTTP route handlers and failure handling", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function setupRouteMocks(overrides?: {
    principal?: { userId: string } | null;
    enforceIpRateLimit?: () => Promise<void>;
    assertSameOrigin?: () => Promise<void>;
    planService?: Partial<PlanService>;
  }) {
    vi.resetModules();
    const errors = await import("@/lib/errors");
    const enforceIpRateLimit = vi.fn(overrides?.enforceIpRateLimit ?? (async () => {}));
    const assertSameOrigin = vi.fn(overrides?.assertSameOrigin ?? (async () => {}));
    const getPrincipal = vi.fn(async () => overrides?.principal ?? null);

    vi.doMock("@/lib/env", () => ({ env: { APP_URL: "http://localhost:3000" } }));
    vi.doMock("@/lib/logger", () => ({
      getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      withLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
    }));
    vi.doMock("@/lib/rate-limit", () => ({ enforceIpRateLimit }));
    vi.doMock("@/lib/auth-context", () => ({ assertSameOrigin, getPrincipal }));
    vi.doMock("@/lib/container", () => ({
      env: { APP_URL: "http://localhost:3000" },
      getPlanService: () => overrides?.planService ?? {},
    }));

    const { POST: createPlanRoute } = await import("@/app/api/v1/plans/route");
    const { GET: getPlanRoute } = await import("@/app/api/v1/plans/[code]/route");
    const { POST: reactPlanRoute } = await import("@/app/api/v1/plans/[code]/react/route");

    return {
      createPlanRoute,
      getPlanRoute,
      reactPlanRoute,
      enforceIpRateLimit,
      assertSameOrigin,
      getPrincipal,
      errors,
    };
  }

  it("QA-C01: POST /api/v1/plans handles guest & signed-in creation and skips same-origin for guests", async () => {
    const createPlan = vi.fn(async () => ({ shareCode: "abc12345", plan: { id: "p1" } }));
    const guestMocks = await setupRouteMocks({
      principal: null,
      planService: { createPlan: createPlan as never },
    });

    const guestRes = await guestMocks.createPlanRoute(
      new Request("http://localhost/api/v1/plans", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
      }),
      undefined,
    );
    expect(guestRes.status).toBe(201);
    expect(guestRes.headers.get("x-correlation-id")).toBeTruthy();
    expect(guestMocks.assertSameOrigin).not.toHaveBeenCalled();
    expect(createPlan).toHaveBeenCalledWith(expect.any(Object), null);

    const authMocks = await setupRouteMocks({
      principal: { userId: "user-99" },
      planService: { createPlan: createPlan as never },
    });
    const authRes = await authMocks.createPlanRoute(
      new Request("http://localhost/api/v1/plans", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost:3000" },
        body: JSON.stringify({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
      }),
      undefined,
    );
    expect(authRes.status).toBe(201);
    expect(authMocks.assertSameOrigin).toHaveBeenCalledTimes(1);
    expect(createPlan).toHaveBeenLastCalledWith(expect.any(Object), "user-99");
  });

  it("QA-C02: POST /api/v1/plans returns 400 on malformed JSON and invalid body", async () => {
    const { createPlanRoute } = await setupRouteMocks();

    const badJsonRes = await createPlanRoute(
      new Request("http://localhost/api/v1/plans", {
        method: "POST",
        body: "{not-json",
      }),
      undefined,
    );
    expect(badJsonRes.status).toBe(400);
    expect(badJsonRes.headers.get("x-correlation-id")).toBeTruthy();

    const invalidBodyRes = await createPlanRoute(
      new Request("http://localhost/api/v1/plans", {
        method: "POST",
        body: JSON.stringify({ preferences: { partySize: 99 } }),
      }),
      undefined,
    );
    expect(invalidBodyRes.status).toBe(400);
    const body = await invalidBodyRes.json();
    expect(body.error.code).toBe("VALIDATION_FAILED");
  });

  it("QA-C03: GET /api/v1/plans/[code] returns 200 for existing plan and 404 for unknown shareCode", async () => {
    let notFoundCtor: typeof NotFoundError = NotFoundError;
    const getPlan = vi.fn(async (code: string) => {
      if (code === "missing") throw new notFoundCtor("Evening plan not found.");
      return { shareCode: code, title: "Evening Plan" };
    });
    const { getPlanRoute, errors } = await setupRouteMocks({
      planService: { getPlan: getPlan as never },
    });
    notFoundCtor = errors.NotFoundError;

    const okRes = await getPlanRoute(new Request("http://localhost/api/v1/plans/k9m2x7pq"), {
      params: Promise.resolve({ code: "k9m2x7pq" }),
    });
    expect(okRes.status).toBe(200);
    expect((await okRes.json()).shareCode).toBe("k9m2x7pq");

    const notFoundRes = await getPlanRoute(new Request("http://localhost/api/v1/plans/missing"), {
      params: Promise.resolve({ code: "missing" }),
    });
    expect(notFoundRes.status).toBe(404);
    expect((await notFoundRes.json()).error.code).toBe("NOT_FOUND");
  });

  it("QA-C04: POST /api/v1/plans/[code]/react enforces same-origin (403), rate limit (429), and 201", async () => {
    const reactToPlan = vi.fn(async () => ({
      shareCode: "k9m2x7pq",
      reaction: { id: "r1", voterName: "Aarav", reaction: "approved", note: null },
      reactionTally: { approved: 1, swapSuggested: 0, total: 1 },
    }));

    const originFail = await setupRouteMocks({
      assertSameOrigin: async () => {
        throw new originFail.errors.ForbiddenError("Cross-origin request rejected.");
      },
      planService: { reactToPlan: reactToPlan as never },
    });
    const res403 = await originFail.reactPlanRoute(
      new Request("http://localhost/api/v1/plans/k9m2x7pq/react", {
        method: "POST",
        headers: { origin: "https://evil.example" },
        body: JSON.stringify({ voterName: "Aarav", reaction: "approved" }),
      }),
      { params: Promise.resolve({ code: "k9m2x7pq" }) },
    );
    expect(res403.status).toBe(403);
    expect(reactToPlan).not.toHaveBeenCalled();

    const rateFail = await setupRouteMocks({
      enforceIpRateLimit: async () => {
        throw new rateFail.errors.RateLimitedError("Too many requests.");
      },
      planService: { reactToPlan: reactToPlan as never },
    });
    const res429 = await rateFail.reactPlanRoute(
      new Request("http://localhost/api/v1/plans/k9m2x7pq/react", {
        method: "POST",
        body: JSON.stringify({ voterName: "Aarav", reaction: "approved" }),
      }),
      { params: Promise.resolve({ code: "k9m2x7pq" }) },
    );
    expect(res429.status).toBe(429);

    const ok = await setupRouteMocks({ planService: { reactToPlan: reactToPlan as never } });
    const res201 = await ok.reactPlanRoute(
      new Request("http://localhost/api/v1/plans/k9m2x7pq/react", {
        method: "POST",
        body: JSON.stringify({ voterName: "Aarav", reaction: "approved" }),
      }),
      { params: Promise.resolve({ code: "k9m2x7pq" }) },
    );
    expect(res201.status).toBe(201);
    expect((await res201.json()).reactionTally.approved).toBe(1);
  });

  it("QA-D01: returns opaque 500 INTERNAL without leaking stack traces on DB/repository errors", async () => {
    const createPlan = vi.fn(async () => {
      throw new Error("secret-db-connection-string-leak");
    });
    const getPlan = vi.fn(async () => {
      throw Object.assign(new Error("Unique constraint failed"), { code: "P2002" });
    });

    const mocks = await setupRouteMocks({
      planService: { createPlan: createPlan as never, getPlan: getPlan as never },
    });

    const postRes = await mocks.createPlanRoute(
      new Request("http://localhost/api/v1/plans", {
        method: "POST",
        body: JSON.stringify({
          preferences: { partySize: 2, startTime: "18:00", endTime: "23:00", stops: 2 },
        }),
      }),
      undefined,
    );
    expect(postRes.status).toBe(500);
    const postText = await postRes.text();
    expect(postText).not.toContain("secret-db-connection-string-leak");
    expect(JSON.parse(postText).error.code).toBe("INTERNAL");

    const getRes = await mocks.getPlanRoute(new Request("http://localhost/api/v1/plans/abc"), {
      params: Promise.resolve({ code: "abc" }),
    });
    expect(getRes.status).toBe(500);
    expect((await getRes.json()).error.code).toBe("INTERNAL");
  });

  it("QA-D02: repository rejects unrecognized stored reaction strings with InternalError without leaking value", async () => {
    const mockPrisma = {
      eveningPlan: {
        findUnique: vi.fn(async () => ({
          id: "plan-1",
          shareCode: "k9m2x7pq",
          userId: null,
          title: "Evening Plan",
          preferences: { partySize: 2, startTime: 1080, endTime: 1380, stops: 2, exclude: [] },
          stopSlugs: [SLUG_BOWLING, SLUG_BREWERY],
          createdAt: new Date("2026-12-04T00:00:00.000Z"),
          updatedAt: new Date("2026-12-04T00:00:00.000Z"),
          reactions: [
            {
              id: "r-bad",
              voterName: "Aarav",
              reaction: "corrupt_db_value",
              note: null,
              createdAt: new Date("2026-12-04T00:01:00.000Z"),
            },
          ],
        })),
      },
    } as unknown as PrismaClient;

    const repo = createPlanRepository(mockPrisma);
    await expect(repo.findByShareCode("k9m2x7pq")).rejects.toThrow(InternalError);
    await expect(repo.findByShareCode("k9m2x7pq")).rejects.not.toThrow("corrupt_db_value");
  });
});
