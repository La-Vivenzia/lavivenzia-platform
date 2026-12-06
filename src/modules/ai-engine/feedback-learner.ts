import { DEFAULT_RANKING_WEIGHTS, type RankingWeights } from "@/modules/ai-engine/hybrid-ranker";

/**
 * Closed-loop feedback optimizer: turns real patron outcomes (`clicked`,
 * `saved`, `booked` vs `dismissed`, `swapped`, ignored impressions) into updated
 * hybrid ranking weights bounded smoothly onto the probability simplex.
 */

export type RecommendationOutcomeType =
  "shown" | "clicked" | "dismissed" | "swapped" | "saved" | "booked";

export interface OutcomeFeatureSnapshot {
  readonly outcome: RecommendationOutcomeType;
  readonly rankPosition?: number;
  readonly dominantSignal?: keyof RankingWeights;
}

const OUTCOME_REWARDS: Readonly<Record<RecommendationOutcomeType, number>> = {
  booked: 1.0,
  saved: 0.65,
  clicked: 0.35,
  shown: -0.04,
  swapped: -0.4,
  dismissed: -0.5,
};

const WEIGHT_KEYS: readonly (keyof RankingWeights)[] = [
  "semantic",
  "lexical",
  "sensory",
  "taste",
  "novelty",
];

const MIN_SIGNAL_WEIGHT = 0.05;
const MAX_SIGNAL_WEIGHT = 0.52;
const LEARNING_STEP = 0.03;

/** Clamp each component safely and project onto the unit simplex summing to 1. */
export function normalizeRankingWeights(raw: Partial<RankingWeights>): RankingWeights {
  const clamped: Record<keyof RankingWeights, number> = {
    semantic: clampWeight(raw.semantic ?? DEFAULT_RANKING_WEIGHTS.semantic),
    lexical: clampWeight(raw.lexical ?? DEFAULT_RANKING_WEIGHTS.lexical),
    sensory: clampWeight(raw.sensory ?? DEFAULT_RANKING_WEIGHTS.sensory),
    taste: clampWeight(raw.taste ?? DEFAULT_RANKING_WEIGHTS.taste),
    novelty: clampWeight(raw.novelty ?? DEFAULT_RANKING_WEIGHTS.novelty),
  };

  const total = WEIGHT_KEYS.reduce((sum, key) => sum + clamped[key], 0);
  if (!Number.isFinite(total) || total <= 0) return DEFAULT_RANKING_WEIGHTS;

  return {
    semantic: Number((clamped.semantic / total).toFixed(4)),
    lexical: Number((clamped.lexical / total).toFixed(4)),
    sensory: Number((clamped.sensory / total).toFixed(4)),
    taste: Number((clamped.taste / total).toFixed(4)),
    novelty: Number((clamped.novelty / total).toFixed(4)),
  };
}

function clampWeight(value: number): number {
  if (!Number.isFinite(value)) return MIN_SIGNAL_WEIGHT;
  return Math.min(MAX_SIGNAL_WEIGHT, Math.max(MIN_SIGNAL_WEIGHT, value));
}

/**
 * Calibrate ranking weights incrementally from a batch of logged recommendation
 * outcomes. Positive outcomes reward the dominant contributing signal; negative
 * dismissals damp over-aggressive signals gracefully.
 */
export function calibrateRankingWeights(
  outcomes: readonly OutcomeFeatureSnapshot[],
  current: RankingWeights = DEFAULT_RANKING_WEIGHTS,
): { readonly weights: RankingWeights; readonly ndcgEstimate: number } {
  if (outcomes.length === 0) {
    return { weights: normalizeRankingWeights(current), ndcgEstimate: 0 };
  }

  const next: Record<keyof RankingWeights, number> = { ...current };
  let totalDcg = 0;
  let idealDcg = 0;

  for (const item of outcomes) {
    const reward = OUTCOME_REWARDS[item.outcome];
    if (item.dominantSignal) {
      next[item.dominantSignal] = clampWeight(next[item.dominantSignal] + LEARNING_STEP * reward);
    }
    const pos = Math.max(1, item.rankPosition ?? 1);
    const positiveReward = Math.max(0, reward);
    totalDcg += positiveReward / Math.log2(pos + 1);
    idealDcg += positiveReward;
  }

  const ndcgEstimate = idealDcg > 0 ? Number(Math.min(1, totalDcg / idealDcg).toFixed(4)) : 0.5;
  return { weights: normalizeRankingWeights(next), ndcgEstimate };
}
