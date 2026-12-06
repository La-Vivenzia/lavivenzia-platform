import { PILOT_EXPERIENCES } from "@/data/pune-pilot";
import type { ExperienceSummary } from "@/modules/discovery/ports";
import type { CurationTrack } from "@/modules/discovery/curation";
import { HOTSPOTS } from "@/modules/concierge/options";
import { distanceMetres } from "@/modules/concierge/places";
import type { Coordinates } from "@/modules/discovery/geo";
import { listCuratedJourneys, type SensoryProfile } from "@/modules/journeys/data";
import { computeSensoryMatch } from "@/modules/viveniq/sensory-vector";
import type { AcousticComfort, SeatingPreference, TasteGenome } from "@/modules/taste-genome/types";
import {
  CLUSTER_OPTIONS,
  type ClusterKey,
  type TravelPreferences,
} from "@/modules/user-profile/profile";
import type { ParsedIntent } from "@/modules/ai-engine/intent-parser";
import { tasteAffinity } from "@/modules/viveniq/tracks";

/**
 * Multi-signal hybrid ranker fusing semantic similarity, lexical match quality,
 * inferred sensory room feel, living Taste Genome weights, negation avoidance,
 * and budget/capacity constraints.
 */

export interface RankingWeights {
  readonly semantic: number;
  readonly lexical: number;
  readonly sensory: number;
  readonly taste: number;
  readonly novelty: number;
}

export const DEFAULT_RANKING_WEIGHTS: RankingWeights = {
  semantic: 0.36,
  lexical: 0.32,
  sensory: 0.14,
  taste: 0.12,
  novelty: 0.06,
};

export interface RankCandidateInput {
  readonly experience: ExperienceSummary;
  readonly matchedTerms: ReadonlySet<string>;
  readonly inCategory: boolean;
  readonly discoveryRank: number;
  readonly semanticScore: number; // [0, 1]
}

export interface RankedResult {
  readonly candidate: RankCandidateInput;
  readonly totalScore: number;
  readonly violatesAvoid: boolean;
  readonly exceedsBudget: boolean;
  readonly excludeReasons: readonly string[];
  readonly matchedCluster: ClusterKey | null;
  readonly reasonHints: readonly string[];
}

export interface VenueGeo {
  readonly latitude: number;
  readonly longitude: number;
  readonly addressLine: string;
}

const PILOT_GEO_BY_SLUG: ReadonlyMap<string, VenueGeo> = new Map(
  PILOT_EXPERIENCES.map((exp) => [
    exp.slug,
    { latitude: exp.latitude, longitude: exp.longitude, addressLine: exp.addressLine },
  ]),
);

const hotspot = (id: "seasons" | "amanora" | "viman_nagar"): Coordinates => {
  const found = HOTSPOTS.find((entry) => entry.id === id)!;
  return { latitude: found.latitude, longitude: found.longitude };
};

export const CLUSTER_COORDINATES: Readonly<Record<ClusterKey, Coordinates>> = {
  viman_nagar: hotspot("viman_nagar"),
  kalyani_nagar: { latitude: 18.5482, longitude: 73.9033 },
  hadapsar: hotspot("seasons"),
  amanora: hotspot("amanora"),
};

/** Resolve verified lat/lng coordinates and street line for known catalogue venues. */
export function resolveVenueGeo(experience: Pick<ExperienceSummary, "slug">): VenueGeo | null {
  return PILOT_GEO_BY_SLUG.get(experience.slug) ?? null;
}

/** Geodesic distance in metres from a venue to the nearest requested neighborhood corridor. */
export function corridorDistanceMetres(
  experience: Pick<ExperienceSummary, "slug">,
  clusters: readonly ClusterKey[],
): number | null {
  if (clusters.length === 0) return null;
  const geo = resolveVenueGeo(experience);
  if (!geo) return null;
  let best = Infinity;
  for (const cluster of clusters) {
    const d = distanceMetres(geo, CLUSTER_COORDINATES[cluster]);
    if (d < best) best = d;
  }
  return Number.isFinite(best) ? best : null;
}

const CLUSTER_TEXT: Readonly<Record<ClusterKey, RegExp>> = {
  kalyani_nagar: /kalyani/i,
  viman_nagar: /viman|phoenix|marketcity/i,
  hadapsar: /hadapsar|magarpatta|seasons/i,
  amanora: /amanora/i,
};

/**
 * Infer room acoustic, seating privacy, lighting lux, and contrast for any listing
 * using verified curated journey profiles first, falling back cleanly to catalogue copy.
 */
export function inferExperienceSensory(experience: ExperienceSummary): SensoryProfile {
  const track = experience.curation?.curationTrack;
  const text = `${experience.title} ${experience.summary ?? ""}`.toLowerCase();

  const baseByTrack: Readonly<Record<CurationTrack, SensoryProfile>> = {
    MINDFUL_WELLNESS: {
      acousticDecibels: 44,
      seatingPrivacy: "secluded",
      lightingLux: 55,
      sensoryContrast: 0.25,
      secretRitual: "",
    },
    ARTISANAL_FOCUS: {
      acousticDecibels: 56,
      seatingPrivacy: "semi-private",
      lightingLux: 180,
      sensoryContrast: 0.35,
      secretRitual: "",
    },
    CONNOISSEUR: {
      acousticDecibels: 60,
      seatingPrivacy: "semi-private",
      lightingLux: 85,
      sensoryContrast: 0.45,
      secretRitual: "",
    },
    ALFRESCO_SUNDOWNER: {
      acousticDecibels: 65,
      seatingPrivacy: "open",
      lightingLux: 110,
      sensoryContrast: 0.5,
      secretRitual: "",
    },
    HIGH_OCTANE_NIGHTLIFE: {
      acousticDecibels: 82,
      seatingPrivacy: "open",
      lightingLux: 220,
      sensoryContrast: 0.85,
      secretRitual: "",
    },
  };

  // Derive each venue's own sensory envelope from its curated mood track and copy,
  // avoiding cross-contamination from multi-tempo packaged journeys.
  const profile: SensoryProfile = track
    ? { ...baseByTrack[track] }
    : {
        acousticDecibels: 62,
        seatingPrivacy: "semi-private",
        lightingLux: 120,
        sensoryContrast: 0.4,
        secretRitual: "",
      };

  const matchedJourney = listCuratedJourneys().find((journey) =>
    journey.chapters.some((ch) => ch.experienceSlug === experience.slug),
  );
  const contrastNote = matchedJourney?.sensoryProfile.secretRitual ?? "";

  if (/\b(spa|massage|sound healing|reflexology|quiet|mindful|lake|sunset walk)\b/.test(text)) {
    return {
      ...profile,
      acousticDecibels: Math.min(profile.acousticDecibels, 45),
      seatingPrivacy: "secluded",
      lightingLux: 55,
      secretRitual: contrastNote,
    };
  }
  if (/\b(bowling|arcade|vr|laser|bidding|dj|nightlife|party|club)\b/.test(text)) {
    return {
      ...profile,
      acousticDecibels: 82,
      seatingPrivacy: "open",
      lightingLux: 200,
      secretRitual: contrastNote,
    };
  }
  if (/\b(coffee|espresso|roastery|brunch|sourdough|pottery|clay|workshop)\b/.test(text)) {
    return {
      ...profile,
      acousticDecibels: Math.min(profile.acousticDecibels, 54),
      secretRitual: contrastNote,
    };
  }
  if (/\b(rooftop|terrace|alfresco|garden|open-air)\b/.test(text)) {
    return {
      ...profile,
      acousticDecibels: Math.min(profile.acousticDecibels, 64),
      seatingPrivacy: "open",
      lightingLux: 100,
      secretRitual: contrastNote,
    };
  }
  return { ...profile, secretRitual: contrastNote };
}

/**
 * Human-readable acoustic & room-setting tags grounded in `inferExperienceSensory`.
 */
export function describeVenueSensory(experience: ExperienceSummary): {
  readonly sensory: SensoryProfile;
  readonly acousticLabel: string;
  readonly settingLabel: string;
} {
  const sensory = inferExperienceSensory(experience);
  const db = Math.round(sensory.acousticDecibels);
  const acousticLabel =
    db <= 48
      ? `Whisper quiet (~${db} dB)`
      : db <= 64
        ? `Conversation-safe (~${db} dB)`
        : db <= 72
          ? `Warm social buzz (~${db} dB)`
          : `High-energy sound (~${db} dB)`;

  const text = `${experience.title} ${experience.summary ?? ""}`.toLowerCase();
  const settingLabel = /\b(rooftop|terrace|alfresco|open-air|patio)\b/.test(text)
    ? "Open-air terrace"
    : /\b(garden|lake)\b/.test(text)
      ? "Garden sanctuary"
      : sensory.seatingPrivacy === "secluded"
        ? "Secluded setting"
        : sensory.seatingPrivacy === "semi-private"
          ? "Semi-private seating"
          : "Lively social floor";

  return { sensory, acousticLabel, settingLabel };
}

function findAvoidReasons(
  experience: ExperienceSummary,
  avoidConcepts: readonly string[],
): string[] {
  if (avoidConcepts.length === 0) return [];
  const track = experience.curation?.curationTrack ?? "";
  const sensory = inferExperienceSensory(experience);
  const haystack = [
    experience.title,
    experience.summary ?? "",
    experience.categoryName ?? "",
    track.toLowerCase(),
    experience.curation?.curatorSecret ?? "",
  ]
    .join(" ")
    .toLowerCase();

  const reasons = new Set<string>();
  for (const avoid of avoidConcepts) {
    if (avoid === "loud" || avoid === "noisy" || avoid === "dj" || avoid === "club") {
      if (track === "HIGH_OCTANE_NIGHTLIFE" || sensory.acousticDecibels >= 78) {
        reasons.add(`High-energy room (~${Math.round(sensory.acousticDecibels)} dB club/DJ floor)`);
      }
      continue;
    }
    if (avoid === "alcohol" && /\b(beer|brew|wine|cocktail|bar|pub|taproom)\b/.test(haystack)) {
      reasons.add("Alcohol-focused bar setting");
      continue;
    }
    if (new RegExp(`\\b${avoid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i").test(haystack)) {
      reasons.add(`Matches excluded "${avoid}"`);
    }
  }
  return [...reasons];
}

function scoreSensoryIntentAndGenome(input: {
  readonly experience: ExperienceSummary;
  readonly intent: ParsedIntent;
  readonly genome?: TasteGenome | null;
}): number {
  const venueSensory = inferExperienceSensory(input.experience);

  // Build synthetic taste profile blending query intent overrides with user's declared genome.
  const acoustic: AcousticComfort | null =
    input.intent.desiredAcoustic ?? input.genome?.taste.acoustic ?? null;
  const seating: SeatingPreference | null =
    input.intent.desiredSeating ?? input.genome?.taste.seating ?? null;

  if (!acoustic && !seating && !input.genome?.calibrated) return 0.5;

  const syntheticGenome: TasteGenome = {
    patronId: input.genome?.patronId ?? "anon",
    calibrated: true,
    interactionCount: input.genome?.interactionCount ?? 0,
    updatedAt: input.genome?.updatedAt ?? new Date(0).toISOString(),
    trackAffinity: input.genome?.trackAffinity ?? {
      CONNOISSEUR: 0.2,
      ALFRESCO_SUNDOWNER: 0.2,
      HIGH_OCTANE_NIGHTLIFE: 0.2,
      MINDFUL_WELLNESS: 0.2,
      ARTISANAL_FOCUS: 0.2,
    },
    taste: {
      dietary: input.genome?.taste.dietary ?? null,
      beverages: input.genome?.taste.beverages ?? [],
      seating,
      acoustic,
    },
  };

  const match = computeSensoryMatch(syntheticGenome, { sensoryProfile: venueSensory });
  return match.score !== null ? match.score / 100 : 0.5;
}

function lexicalScore(
  candidate: RankCandidateInput,
  intent: ParsedIntent,
): { readonly normalized: number; readonly matchedHits: number } {
  const titleLower = candidate.experience.title.toLowerCase();
  const summaryLower = (candidate.experience.summary ?? "").toLowerCase();

  let raw = candidate.inCategory ? 1.5 : 0;
  let hits = candidate.matchedTerms.size;

  for (const term of intent.positiveTerms) {
    if (titleLower.includes(term)) {
      raw += 1.8;
      hits++;
    } else if (summaryLower.includes(term)) {
      raw += 0.9;
      hits++;
    }
  }

  raw += Math.min(2, candidate.matchedTerms.size * 0.8);
  const maxPossible = Math.max(2, intent.positiveTerms.length * 1.8 + 2);
  return { normalized: Math.min(1, raw / maxPossible), matchedHits: hits };
}

function genomeAndProfileAffinity(input: {
  readonly experience: ExperienceSummary;
  readonly intent: ParsedIntent;
  readonly preferences?: TravelPreferences | null;
  readonly genome?: TasteGenome | null;
}): {
  readonly score: number;
  readonly clusterMatch: ClusterKey | null;
  readonly explicitCorridorMismatch: boolean;
} {
  const profileBoost = tasteAffinity(input.experience, input.preferences); // [-1, 1.5]
  const track = input.experience.curation?.curationTrack;
  const genomeTrackScore =
    track && input.genome ? (input.genome.trackAffinity[track] ?? 0.2) * 2.5 : 0.5;

  const targetClusters =
    input.intent.preferredClusters.length > 0
      ? input.intent.preferredClusters
      : (input.preferences?.clusters ?? []);

  const text = `${input.experience.title} ${input.experience.summary ?? ""}`;
  const textCluster = targetClusters.find((c) => CLUSTER_TEXT[c].test(text)) ?? null;
  const distMetres = corridorDistanceMetres(input.experience, targetClusters);
  const geoCluster =
    distMetres !== null && distMetres <= 3_800
      ? (targetClusters.reduce<ClusterKey | null>((best, key) => {
          const geo = resolveVenueGeo(input.experience);
          if (!geo) return best;
          if (!best) return key;
          return distanceMetres(geo, CLUSTER_COORDINATES[key]) <
            distanceMetres(geo, CLUSTER_COORDINATES[best])
            ? key
            : best;
        }, null) ?? textCluster)
      : null;

  const clusterMatch = geoCluster ?? textCluster;
  const explicitCorridorMismatch =
    input.intent.preferredClusters.length > 0 && distMetres !== null && distMetres > 6_000;
  const clusterBoost = clusterMatch ? 0.5 : explicitCorridorMismatch ? -0.35 : 0;

  // Normalize roughly into [0, 1]
  const raw = Math.max(
    0,
    0.35 + profileBoost * 0.25 + (genomeTrackScore - 0.5) * 0.35 + clusterBoost,
  );
  return { score: Math.min(1, raw), clusterMatch, explicitCorridorMismatch };
}

/** Rank candidate experiences and retain transparent audit receipts for excluded alternatives. */
export function rankHybridWithAudit(input: {
  readonly candidates: readonly RankCandidateInput[];
  readonly intent: ParsedIntent;
  readonly preferences?: TravelPreferences | null;
  readonly genome?: TasteGenome | null;
  readonly seen: ReadonlySet<string>;
  readonly weights?: RankingWeights;
}): {
  readonly ranked: RankedResult[];
  readonly excluded: RankedResult[];
} {
  const w = input.weights ?? DEFAULT_RANKING_WEIGHTS;

  const results = input.candidates.map((candidate): RankedResult => {
    const { experience } = candidate;
    const avoidReasons = findAvoidReasons(experience, input.intent.avoidConcepts);
    const violatesAvoid = avoidReasons.length > 0;
    const exceedsBudget =
      input.intent.maxPriceMinor !== null &&
      experience.basePriceMinor !== null &&
      experience.basePriceMinor > input.intent.maxPriceMinor;

    const excludeReasons = [
      ...avoidReasons,
      ...(exceedsBudget ? ["Above your budget ceiling"] : []),
    ];

    const lexical = lexicalScore(candidate, input.intent);
    const sensoryScore = scoreSensoryIntentAndGenome({
      experience,
      intent: input.intent,
      genome: input.genome,
    });
    const taste = genomeAndProfileAffinity({
      experience,
      intent: input.intent,
      preferences: input.preferences,
      genome: input.genome,
    });
    const noveltyScore = input.seen.has(experience.slug) ? 0 : 1;

    let totalScore =
      w.semantic * candidate.semanticScore +
      w.lexical * lexical.normalized +
      w.sensory * sensoryScore +
      w.taste * taste.score +
      w.novelty * noveltyScore;

    if (taste.explicitCorridorMismatch) totalScore -= 0.25;

    if (input.intent.wantsOutdoor) {
      const venueText = `${experience.title} ${experience.summary ?? ""}`.toLowerCase();
      if (/\b(rooftop|terrace|lake|garden|alfresco|open-air)\b/.test(venueText)) {
        totalScore += 0.14;
      }
    }

    if (violatesAvoid) totalScore -= 3;
    if (exceedsBudget) totalScore -= 1.5;

    const reasonHints: string[] = [];
    if (taste.clusterMatch) {
      const label = CLUSTER_OPTIONS.find((c) => c.value === taste.clusterMatch)?.label;
      if (label) reasonHints.push(`Near ${label}`);
    }
    if (input.intent.desiredAcoustic === "WHISPER_CONVERSATION" && sensoryScore >= 0.75) {
      reasonHints.push("Conversation-friendly setting");
    }

    return {
      candidate,
      totalScore,
      violatesAvoid,
      exceedsBudget,
      excludeReasons,
      matchedCluster: taste.clusterMatch,
      reasonHints,
    };
  });

  // Sort strictly descending by score, keeping deterministic tie-break on discovery rank.
  results.sort(
    (a, b) => b.totalScore - a.totalScore || a.candidate.discoveryRank - b.candidate.discoveryRank,
  );

  // Enforce hard negative & budget exclusions whenever viable compliant results exist.
  const cleanCompliant = results.filter((r) => !r.violatesAvoid && !r.exceedsBudget);
  const avoidFree = results.filter((r) => !r.violatesAvoid);

  const ranked =
    cleanCompliant.length > 0 ? cleanCompliant : avoidFree.length > 0 ? avoidFree : results;
  const chosenIds = new Set(ranked.map((r) => r.candidate.experience.id));
  const excluded = results.filter(
    (r) => !chosenIds.has(r.candidate.experience.id) && r.excludeReasons.length > 0,
  );

  return { ranked, excluded };
}

/** Rank candidate experiences across semantic, lexical, sensory, taste, and constraint axes. */
export function rankHybridCandidates(input: {
  readonly candidates: readonly RankCandidateInput[];
  readonly intent: ParsedIntent;
  readonly preferences?: TravelPreferences | null;
  readonly genome?: TasteGenome | null;
  readonly seen: ReadonlySet<string>;
  readonly weights?: RankingWeights;
}): RankedResult[] {
  return rankHybridWithAudit(input).ranked;
}
