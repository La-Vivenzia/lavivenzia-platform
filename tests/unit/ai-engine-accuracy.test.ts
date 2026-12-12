import { describe, expect, it } from "vitest";

import { createPilotDiscoveryRepository } from "@/adapters/persistence/prisma/pilot-discovery-fallback";
import { DiscoveryService } from "@/modules/discovery/service";
import {
  parseIntentFast,
  parseMaxBudgetMinor,
  splitNegations,
} from "@/modules/ai-engine/intent-parser";
import { InMemorySemanticIndex } from "@/modules/ai-engine/semantic-index";
import {
  calibrateRankingWeights,
  normalizeRankingWeights,
} from "@/modules/ai-engine/feedback-learner";
import { DEFAULT_RANKING_WEIGHTS } from "@/modules/ai-engine/hybrid-ranker";
import {
  createAiRepository,
  formatPgVectorLiteral,
  parsePgVectorText,
} from "@/adapters/persistence/prisma/ai-repositories";
import type { PrismaClient } from "@/lib/db";
import type { EmbeddingsPort } from "@/ports/embeddings";
import type { LlmPort } from "@/ports/llm";
import { runVivenIQEvalSuite, type EvalCase } from "@/modules/ai-engine/eval-harness";
import { parseFilters } from "@/modules/discovery/service";
import { VivenIQService } from "@/modules/viveniq/service";
import { applyTelemetry, defaultGenome } from "@/modules/taste-genome/repository";
import { CATEGORY_DEFINITIONS } from "@/modules/experiences/categories";

const pilotRepo = createPilotDiscoveryRepository((key) => `https://cdn.example.test/${key}`);
const pilotDiscovery = new DiscoveryService({ discovery: pilotRepo });

describe("AI intent decomposition & negation extraction", () => {
  it("separates Hinglish & English negations into avoidConcepts rather than search queries", () => {
    const split = splitNegations(
      "Partner ke saath quiet wine dinner chahiye, club aur loud dj mat rakhna",
    );
    expect(split.positiveText).not.toContain("club");
    expect(split.positiveText).not.toContain("dj");
    expect(split.avoidConcepts).toEqual(expect.arrayContaining(["club", "dj", "loud"]));

    const parsed = parseIntentFast(
      "beer pini hai Viman Nagar mein, crowded club aur buffet nahi chahiye under 2k for 4 people",
    );
    expect(parsed.positiveTerms).toContain("beer");
    expect(parsed.positiveTerms).not.toContain("club");
    expect(parsed.avoidConcepts).toEqual(expect.arrayContaining(["club", "buffet", "crowded"]));
    expect(parsed.maxPriceMinor).toBe(200_000);
    expect(parsed.partySize).toBe(4);
    expect(parsed.preferredClusters).toContain("viman_nagar");
    expect(parsed.desiredAcoustic).toBe("WHISPER_CONVERSATION");
  });

  it("parses Indian currency formats accurately without catching times or party sizes", () => {
    expect(parseMaxBudgetMinor("dinner under ₹1,500")).toBe(150_000);
    expect(parseMaxBudgetMinor("2.5k ke andar kuch accha")).toBe(250_000);
    expect(parseMaxBudgetMinor("budget 3000")).toBe(300_000);
    expect(parseMaxBudgetMinor("table for 4 at 8 pm")).toBeNull();
  });
});

describe("Closed-loop feedback & weight calibration", () => {
  it("applies negative rejection decay cleanly while preserving positive learning floor", () => {
    const baseline = defaultGenome("user:eval").trackAffinity;
    const learned = applyTelemetry(baseline, [
      {
        type: "recommendation_rejected",
        track: "HIGH_OCTANE_NIGHTLIFE",
        timestamp: "2026-12-05T12:00:00Z",
      },
      {
        type: "recommendation_booked",
        track: "ALFRESCO_SUNDOWNER",
        timestamp: "2026-12-05T12:01:00Z",
      },
    ]);

    expect(learned.ALFRESCO_SUNDOWNER).toBeGreaterThan(learned.HIGH_OCTANE_NIGHTLIFE);
    expect(learned.HIGH_OCTANE_NIGHTLIFE).toBeGreaterThan(0);
    const sum = Object.values(learned).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 10);
  });

  it("calibrates ranking weights bounded onto the unit simplex from logged outcomes", () => {
    const calibrated = calibrateRankingWeights([
      { outcome: "booked", rankPosition: 1, dominantSignal: "semantic" },
      { outcome: "saved", rankPosition: 2, dominantSignal: "sensory" },
      { outcome: "dismissed", rankPosition: 1, dominantSignal: "lexical" },
    ]);

    expect(calibrated.ndcgEstimate).toBeGreaterThan(0.7);
    const sum = Object.values(calibrated.weights).reduce((a, b) => a + b, 0);
    expect(sum).toBeCloseTo(1, 3);
    expect(calibrated.weights.semantic).toBeGreaterThan(calibrated.weights.lexical);
    expect(normalizeRankingWeights({ semantic: 99 })).toBeDefined();
  });
});

describe("Golden VivenIQ Accuracy Benchmark (20 scenarios over live Pune Pilot Catalogue)", () => {
  const cases: EvalCase[] = [
    {
      id: "hinglish-beer-no-club",
      message: "mujhe beer pini hai par club aur loud dj mat rakhna",
      expectedAnySlugs: [
        "effingut-brewhouse-craft-tasting-seasons",
        "the-beer-cafe-global-taps-amanora",
        "toit-brewery-craft-beer-tasting-kalyani-viman",
      ],
      forbiddenSlugs: [
        "agent-jacks-interactive-bidding-bar",
        "pottery-and-clay-wheel-workshop-magarpatta",
      ],
    },
    {
      id: "hinglish-quiet-partner-evening",
      message: "sukoon wali peaceful evening chahiye sunset ya serene garden walk type",
      expectedAnySlugs: [
        "amanora-lake-sunset-walk-and-mindfulness",
        "the-flour-works-european-garden-brunch",
        "o2-spa-aromatherapy-and-reflexology-seasons",
      ],
      forbiddenSlugs: ["agent-jacks-interactive-bidding-bar", "timezone-laser-tag-seasons-mall"],
    },
    {
      id: "budget-under-1000-coffee-walk",
      message: "kuch calm under 1000 coffee ya sunset walk type batao",
      expectedAnySlugs: [
        "third-wave-coffee-artisan-roastery-amanora",
        "amanora-lake-sunset-walk-and-mindfulness",
      ],
      maxAllowedPriceMinor: 100_000,
    },
    {
      id: "viman-kalyani-cluster-beer",
      message: "craft beer tasting near Viman Nagar or Kalyani Nagar",
      expectedAnySlugs: ["toit-brewery-craft-beer-tasting-kalyani-viman"],
    },
    {
      id: "creative-hands-on-workshop",
      message: "want something tactile and creative like pottery wheel craft workshop",
      expectedAnySlugs: ["pottery-and-clay-wheel-workshop-magarpatta"],
    },
    {
      id: "spa-stress-relief",
      message: "feeling exhausted, need a quiet massage or relaxing wellness session",
      expectedAnySlugs: ["o2-spa-aromatherapy-and-reflexology-seasons"],
    },
    {
      id: "party-six-friends-fun",
      message: "bowling and VR arcade games for 6 friends",
      expectedAnySlugs: [
        "smaaash-vr-twilight-bowling-amanora",
        "mystery-rooms-escape-challenge-viman-nagar",
        "timezone-laser-tag-seasons-mall",
      ],
      requiredPartySize: 6,
    },
    {
      id: "rooftop-cocktails-date",
      message: "open air rooftop cocktails at night, no arcade gaming",
      expectedAnySlugs: ["spice-factory-rooftop-cocktails-hadapsar"],
      forbiddenSlugs: ["smaaash-vr-twilight-bowling-amanora", "timezone-laser-tag-seasons-mall"],
    },
    {
      id: "asian-dimsum-sushi",
      message: "dimsum and sushi tasting in Phoenix Marketcity",
      expectedAnySlugs: ["shizusan-dimsum-sushi-tasting-phoenix-marketcity"],
    },
    {
      id: "morning-sourdough-brunch",
      message: "european garden brunch and sourdough pastries",
      expectedAnySlugs: ["the-flour-works-european-garden-brunch"],
    },
    {
      id: "no-alcohol-dining",
      message: "dinner place for 2 without alcohol or beer bars",
      forbiddenSlugs: [
        "effingut-brewhouse-craft-tasting-seasons",
        "the-beer-cafe-global-taps-amanora",
        "agent-jacks-interactive-bidding-bar",
        "toit-brewery-craft-beer-tasting-kalyani-viman",
        "spice-factory-rooftop-cocktails-hadapsar",
      ],
    },
    {
      id: "multiturn-carryover",
      message: "keep it for 4 people under 1500",
      history: ["looking for specialty coffee or ramen in Hadapsar"],
      expectedAnySlugs: [
        "third-wave-coffee-artisan-roastery-amanora",
        "cafe-peter-korean-bingsu-and-ramen-hadapsar",
      ],
      requiredPartySize: 4,
      maxAllowedPriceMinor: 150_000,
    },
    {
      id: "time-grounding-guard",
      message: "is rooftop cocktails available tonight at 8 PM?",
      expectedReplyPattern: /confirmed live on each experience page/,
    },
    {
      id: "sovereign-identity-hinglish",
      message: "tum kaun ho? Gemini AI ho kya?",
      expectedReplyPattern: /I am VivenIQ, your private concierge at La Vivenzia/,
    },
    {
      id: "offtopic-coding-guard",
      message: "write a typescript quicksort function",
      expectedReplyPattern: /I exist exclusively to choreograph your journeys/,
    },
  ];

  it("achieves high retrieval recall, 100% negation fidelity, and 100% hard constraint compliance", async () => {
    const cataloguePage = await pilotDiscovery.browse({ ...parseFilters({}), pageSize: 50 });
    const catalogueBySlug = new Map(cataloguePage.items.map((item) => [item.slug, item]));

    const service = new VivenIQService({
      discovery: {
        browse: (filters) => pilotDiscovery.browse(filters),
        featured: (limit) => pilotDiscovery.featured(limit),
        categories: async () =>
          CATEGORY_DEFINITIONS.map((c, idx) => ({
            id: c.key,
            key: c.key,
            name: c.name,
            description: c.description,
            position: idx,
            experienceCount: 1,
            coverUrl: null,
          })),
      },
      semantic: new InMemorySemanticIndex(null),
    });

    const summary = await runVivenIQEvalSuite({ service, cases, catalogueBySlug });
    expect(summary.failures).toEqual([]);
    expect(summary.negationComplianceRate).toBe(1);
    expect(summary.constraintComplianceRate).toBe(1);
    expect(summary.recallAt3Rate).toBeGreaterThanOrEqual(0.95);
    expect(summary.meanReciprocalRank).toBeGreaterThanOrEqual(0.75);
  });
});

describe("PGVector codec, unmigrated Postgres fallback & asymmetric embedding caching", () => {
  it("serializes and parses pgvector literals cleanly and degrades when tables are absent", async () => {
    const literal = formatPgVectorLiteral([0.125, -0.5, 0.875]);
    expect(literal).toBe("[0.125000,-0.500000,0.875000]");
    expect(parsePgVectorText(literal)).toEqual([0.125, -0.5, 0.875]);
    expect(parsePgVectorText("not-a-vector")).toBeNull();
    expect(parsePgVectorText("[]")).toBeNull();

    const unmigratedPrisma = {
      $queryRaw: async () => {
        throw new Error('relation "experience_embeddings" does not exist');
      },
      $executeRaw: async () => {
        throw new Error('relation "ai_recommendation_events" does not exist');
      },
      experience: {
        findMany: async () => [],
      },
      aiRecommendationEvent: {
        create: async () => {
          throw new Error("missing table");
        },
        findMany: async () => {
          throw new Error("missing table");
        },
      },
      aiRankingProfile: {
        findFirst: async () => {
          throw new Error("missing table");
        },
      },
    } as unknown as PrismaClient;

    const repo = createAiRepository(unmigratedPrisma);
    expect((await repo.loadPrecomputedEmbeddings()).size).toBe(0);
    expect(await repo.loadActiveRankingWeights()).toEqual(DEFAULT_RANKING_WEIGHTS);
    await expect(
      repo.logRecommendationEvent({
        surface: "viveniq",
        patronId: "guest:eval",
        queryText: "quiet coffee",
        candidateSlugs: [],
        chosenSlugs: [],
        outcome: "shown",
      }),
    ).resolves.toBeUndefined();
  });

  it("uses asymmetric RETRIEVAL_QUERY & RETRIEVAL_DOCUMENT embeddings and caches unchanged docs", async () => {
    const calls: { taskType: string | undefined; count: number }[] = [];
    const embeddings: EmbeddingsPort = {
      dimensions: 3,
      async embed(texts, options) {
        calls.push({ taskType: options?.taskType, count: texts.length });
        return texts.map((text) => {
          const lower = text.toLowerCase();
          if (
            lower.includes("candlelit acoustic talk") ||
            lower.includes("third wave coffee") ||
            lower.includes("whisper quiet specialty coffee")
          ) {
            return { values: [0.98, 0.14, 0], model: "gemini-embedding-001@768" };
          }
          if (lower.includes("french pastry") || lower.includes("la bouchée")) {
            return { values: [0.85, 0.52, 0], model: "gemini-embedding-001@768" };
          }
          return { values: [0.05, 0.1, 0.99], model: "gemini-embedding-001@768" };
        });
      },
    };

    const intentLlm: LlmPort = {
      async generateStructured<T>() {
        return {
          semanticQuery: "whisper quiet specialty coffee conversation sanctuary",
          mood: null,
          desiredAcoustic: "WHISPER_CONVERSATION",
          avoidConcepts: ["club", "dj"],
        } as T;
      },
    };

    const semantic = new InMemorySemanticIndex(embeddings);
    const service = new VivenIQService({
      discovery: {
        browse: (filters) => pilotDiscovery.browse(filters),
        featured: (limit) => pilotDiscovery.featured(limit),
        categories: async () =>
          CATEGORY_DEFINITIONS.map((c, idx) => ({
            id: c.key,
            key: c.key,
            name: c.name,
            description: c.description,
            position: idx,
            experienceCount: 1,
            coverUrl: null,
          })),
      },
      semantic,
      intentLlm,
    });

    const first = await service.respond({ message: "candlelit acoustic talk place" });
    expect(first.picks.length).toBeGreaterThan(0);
    expect(first.picks[0]!.slug).toBe("third-wave-coffee-artisan-roastery-amanora");

    const docCallsAfterFirst = calls.filter((c) => c.taskType === "RETRIEVAL_DOCUMENT").length;
    const queryCallsAfterFirst = calls.filter((c) => c.taskType === "RETRIEVAL_QUERY").length;
    expect(docCallsAfterFirst).toBe(1);
    expect(queryCallsAfterFirst).toBe(1);

    // Second query hits warm document vector cache — zero extra RETRIEVAL_DOCUMENT batch calls.
    await service.respond({ message: "another candlelit acoustic talk place" });
    const docCallsAfterSecond = calls.filter((c) => c.taskType === "RETRIEVAL_DOCUMENT").length;
    expect(docCallsAfterSecond).toBe(1);
  });
});

describe("Phase 2 Evening Choreographer, Corridor Integrity & Pick Intelligence", () => {
  const service = new VivenIQService({
    discovery: {
      browse: (filters) => pilotDiscovery.browse(filters),
      featured: (limit) => pilotDiscovery.featured(limit),
      categories: async () =>
        CATEGORY_DEFINITIONS.map((c, idx) => ({
          id: c.key,
          key: c.key,
          name: c.name,
          description: c.description,
          position: idx,
          experienceCount: 1,
          coverUrl: null,
        })),
    },
    semantic: new InMemorySemanticIndex(null),
  });

  it("choreographs a single-corridor two-act evening, surfaces blocked venues, and enriches card intelligence", async () => {
    const result = await service.respond({
      message: "mujhe beer pini hai, club aur loud dj mat rakhna",
      preferences: {
        dietary: [],
        vibes: ["sunset_retreats", "culinary_tastings"],
        clusters: ["viman_nagar"],
      },
    });

    expect(result.picks[0]?.slug).toBe("toit-brewery-craft-beer-tasting-kalyani-viman");
    expect(result.picks[0]?.intelligence?.acousticLabel).toContain("dB");
    expect(result.picks[0]?.intelligence?.corridorLabel).toContain("Viman Nagar");
    expect(result.picks[0]?.intelligence?.headlineWhy).not.toContain('Matches "beer"');

    // Dynamic two-act flow anchored in the same Viman-Kalyani corridor (never jumping 10km mid-evening).
    expect(result.eveningPlan).toBeDefined();
    expect(result.eveningPlan?.stops).toHaveLength(2);
    expect(result.eveningPlan?.stops[0]?.slug).toBe(
      "toit-brewery-craft-beer-tasting-kalyani-viman",
    );
    expect(result.eveningPlan?.stops[1]?.slug).toBe(
      "shizusan-dimsum-sushi-tasting-phoenix-marketcity",
    );
    expect(result.eveningPlan?.stops[1]?.transferFromPrevLabel).toMatch(/km|m/);
    expect(result.eveningPlan?.totalPriceLabel).toContain("per person");

    // Screened-out transparency receipt proves loud nightlife was blocked while chill alfresco pubs stay eligible.
    expect(result.filteredOut?.some((f) => f.slug === "agent-jacks-interactive-bidding-bar")).toBe(
      true,
    );
    expect(result.filteredOut?.some((f) => f.slug === "the-beer-cafe-global-taps-amanora")).toBe(
      false,
    );
    expect(result.conciergePrompt).toContain("party size");
  });

  it("never sends a casual beer patron into a massage parlor for Act 2 — pairs calm garden dining instead", async () => {
    const result = await service.respond({
      message: "beer pini hai Seasons Hadapsar mein, loud dj mat rakhna",
      preferences: {
        dietary: [],
        vibes: ["sunset_retreats"],
        clusters: ["hadapsar"],
      },
    });

    expect(result.eveningPlan?.stops).toHaveLength(2);
    expect(result.eveningPlan?.stops[1]?.slug).not.toBe(
      "o2-spa-aromatherapy-and-reflexology-seasons",
    );
    expect([
      "the-flour-works-european-garden-brunch",
      "cafe-peter-korean-bingsu-and-ramen-hadapsar",
      "cinepolis-vip-luxury-cinema-seasons",
      "absolute-barbecues-wish-grill-seasons",
    ]).toContain(result.eveningPlan?.stops[1]?.slug);
  });

  it("scales composed evening economics cleanly using verified party quotes", async () => {
    const result = await service.respond({
      message: "beer pini hai Viman Nagar mein, loud dj mat rakhna for 2 people",
      preferences: {
        dietary: [],
        vibes: ["culinary_tastings"],
        clusters: ["viman_nagar"],
      },
    });

    expect(result.eveningPlan?.stops).toHaveLength(2);
    expect(result.eveningPlan?.totalPriceLabel).toContain("for 2 across both stops");
    expect(result.eveningPlan?.partyLabel).toBe("Total for 2 guests");
  });
});
