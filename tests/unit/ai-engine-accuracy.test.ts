import { describe, expect, it } from "vitest";

import { PILOT_EXPERIENCES } from "@/data/pune-pilot";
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
        "effingut-brewhouse-craft-tasting-koregaon-park",
        "toit-brewery-craft-tasting-kalyani-nagar",
        "elephant-and-co-alfresco-kalyani-nagar",
      ],
      forbiddenSlugs: ["smaaash-vr-bowling-amanora", "timezone-arcade-bowling-phoenix-marketcity"],
    },
    {
      id: "hinglish-quiet-partner-evening",
      message: "sukoon wali peaceful evening chahiye serene tea courtyard ya garden brunch type",
      expectedAnySlugs: [
        "bai-mu-dan-tea-house-koregaon-park",
        "the-flour-works-garden-brunch-kalyani-nagar",
        "conrad-spa-wellness-ritual-koregaon-park",
        "tattva-spa-aromatherapy-novotel-viman-nagar",
      ],
      forbiddenSlugs: ["smaaash-vr-bowling-amanora", "timezone-arcade-bowling-phoenix-marketcity"],
    },
    {
      id: "budget-under-1000-coffee-tea",
      message: "kuch calm under 1000 specialty pour-over coffee ya tea house batao",
      expectedAnySlugs: [
        "blue-tokai-pour-over-koregaon-park",
        "bai-mu-dan-tea-house-koregaon-park",
      ],
      forbiddenSlugs: [
        "conrad-spa-wellness-ritual-koregaon-park",
        "tattva-spa-aromatherapy-novotel-viman-nagar",
      ],
      maxAllowedPriceMinor: 100_000,
    },
    {
      id: "viman-kalyani-cluster-beer",
      message: "craft beer tasting near Viman Nagar or Kalyani Nagar",
      expectedAnySlugs: ["toit-brewery-craft-tasting-kalyani-nagar"],
    },
    {
      id: "brazilian-churrasco-grill",
      message: "want fire-roasted Brazilian churrasco grill and steakhouse dinner",
      expectedAnySlugs: ["boteco-churrasco-grill-koregaon-park"],
    },
    {
      id: "spa-stress-relief",
      message: "feeling exhausted, need a quiet massage or relaxing wellness spa session",
      expectedAnySlugs: [
        "conrad-spa-wellness-ritual-koregaon-park",
        "tattva-spa-aromatherapy-novotel-viman-nagar",
      ],
    },
    {
      id: "party-six-friends-fun",
      message: "bowling and VR arcade games for 6 friends",
      expectedAnySlugs: [
        "smaaash-vr-bowling-amanora",
        "mystery-rooms-escape-challenge-viman-nagar",
        "timezone-arcade-bowling-phoenix-marketcity",
      ],
      requiredPartySize: 6,
    },
    {
      id: "rooftop-cocktails-date",
      message: "open air rooftop cocktails at night, no arcade gaming",
      expectedAnySlugs: [
        "spice-factory-rooftop-kharadi",
        "aasmana-rooftop-lounge-ritz-carlton-pune",
      ],
      forbiddenSlugs: ["smaaash-vr-bowling-amanora", "timezone-arcade-bowling-phoenix-marketcity"],
    },
    {
      id: "asian-dimsum-sushi",
      message: "dimsum and sushi tasting in Phoenix Marketcity",
      expectedAnySlugs: ["shizusan-dimsum-sushi-phoenix-marketcity"],
    },
    {
      id: "morning-sourdough-brunch",
      message: "european garden brunch and sourdough pastries",
      expectedAnySlugs: ["the-flour-works-garden-brunch-kalyani-nagar"],
    },
    {
      id: "no-alcohol-dining",
      message: "dinner place for 2 without alcohol or beer bars",
      forbiddenSlugs: [
        "effingut-brewhouse-craft-tasting-koregaon-park",
        "toit-brewery-craft-tasting-kalyani-nagar",
        "cobbler-and-crew-craft-cocktails-kalyani-nagar",
        "elephant-and-co-alfresco-kalyani-nagar",
        "spice-factory-rooftop-kharadi",
        "aasmana-rooftop-lounge-ritz-carlton-pune",
      ],
    },
    {
      id: "multiturn-carryover",
      message: "keep it for 4 people under 1500",
      history: ["looking for specialty coffee or Korean ramen and bingsu"],
      expectedAnySlugs: [
        "blue-tokai-pour-over-koregaon-park",
        "cafe-peter-ramen-bingsu-magarpatta",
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
            lower.includes("blue tokai") ||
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
    expect(first.picks[0]!.slug).toBe("blue-tokai-pour-over-koregaon-park");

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
  // Test-only priced discovery wrapper so two-stop evening economics can be tested
  // while unverified production pilot listings keep basePriceMinor: null.
  const withTestFixturePrices = <
    T extends { readonly slug: string; readonly basePriceMinor: number | null },
  >(
    item: T,
    idx: number,
  ): T => ({
    ...item,
    basePriceMinor: item.basePriceMinor ?? 60_000 + idx * 10_000,
  });

  const service = new VivenIQService({
    discovery: {
      browse: async (filters) => {
        const res = await pilotDiscovery.browse(filters);
        return { ...res, items: res.items.map(withTestFixturePrices) };
      },
      featured: async (limit) => (await pilotDiscovery.featured(limit)).map(withTestFixturePrices),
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

  it("omits combined two-stop spend estimates when anchor venues are unpriced in production", async () => {
    const unpricedService = new VivenIQService({
      discovery: {
        browse: (filters) => pilotDiscovery.browse(filters),
        featured: (limit) => pilotDiscovery.featured(limit),
        categories: async () => [],
      },
      semantic: new InMemorySemanticIndex(null),
    });
    const result = await unpricedService.respond({
      message: "mujhe beer pini hai, club aur loud dj mat rakhna",
    });
    expect(result.picks.length).toBeGreaterThan(0);
    expect(result.eveningPlan).toBeUndefined();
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

    expect(result.picks[0]?.slug).toBe("toit-brewery-craft-tasting-kalyani-nagar");
    expect(result.picks[0]?.intelligence?.acousticLabel).toContain("dB");
    expect(result.picks[0]?.intelligence?.corridorLabel).toContain("Viman Nagar");
    expect(result.picks[0]?.intelligence?.headlineWhy).not.toContain('Matches "beer"');

    // Dynamic two-act flow anchored in the same Viman-Kalyani corridor (never jumping 10km mid-evening).
    expect(result.eveningPlan).toBeDefined();
    expect(result.eveningPlan?.stops).toHaveLength(2);
    expect(result.eveningPlan?.stops[0]?.slug).toBe("toit-brewery-craft-tasting-kalyani-nagar");
    expect([
      "the-flour-works-garden-brunch-kalyani-nagar",
      "shizusan-dimsum-sushi-phoenix-marketcity",
    ]).toContain(result.eveningPlan?.stops[1]?.slug);
    expect(result.eveningPlan?.stops[1]?.transferFromPrevLabel).toMatch(/km|m/);
    expect(result.eveningPlan?.totalPriceLabel).toContain("per person");

    // Safety check: no high-octane nightlife venue appears in picks, and Toit is never screened out.
    const bySlug = new Map(PILOT_EXPERIENCES.map((item) => [item.slug, item]));
    for (const pick of result.picks) {
      expect(bySlug.get(pick.slug)?.curation.curationTrack).not.toBe("HIGH_OCTANE_NIGHTLIFE");
    }
    expect(
      (result.filteredOut ?? []).some((f) => f.slug === "toit-brewery-craft-tasting-kalyani-nagar"),
    ).toBe(false);
    expect(result.conciergePrompt).toContain("party size");
  });

  it("never sends a casual beer patron into a massage parlor for Act 2 — pairs calm garden dining instead", async () => {
    const result = await service.respond({
      message: "craft beer brewery pini hai, loud dj mat rakhna",
      preferences: {
        dietary: [],
        vibes: ["sunset_retreats"],
        clusters: ["kalyani_nagar"],
      },
    });

    expect(result.eveningPlan?.stops).toHaveLength(2);
    expect([
      "toit-brewery-craft-tasting-kalyani-nagar",
      "elephant-and-co-alfresco-kalyani-nagar",
      "effingut-brewhouse-craft-tasting-koregaon-park",
    ]).toContain(result.eveningPlan?.stops[0]?.slug);
    expect(result.eveningPlan?.stops[1]?.slug).not.toBe("conrad-spa-wellness-ritual-koregaon-park");
    expect(result.eveningPlan?.stops[1]?.slug).not.toBe(
      "tattva-spa-aromatherapy-novotel-viman-nagar",
    );
    const bySlug = new Map(PILOT_EXPERIENCES.map((item) => [item.slug, item]));
    const act2Track = bySlug.get(result.eveningPlan!.stops[1]!.slug)?.curation.curationTrack;
    expect(act2Track).toBeDefined();
    expect(act2Track).not.toBe("MINDFUL_WELLNESS");
    expect(act2Track).not.toBe("HIGH_OCTANE_NIGHTLIFE");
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
