import type { ItineraryPreferences } from "@/modules/itinerary/types";
import type { PlanReactionRecord, PlanReactionTally, PlanReactionValue } from "./types";

export interface PersistedPlan {
  readonly id: string;
  readonly shareCode: string;
  readonly userId: string | null;
  readonly title: string;
  readonly preferences: unknown;
  readonly stopSlugs: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface PersistedPlanWithReactions extends PersistedPlan {
  readonly reactions: readonly PlanReactionRecord[];
}

export interface CreatePlanData {
  readonly shareCode: string;
  readonly userId: string | null;
  readonly title: string;
  readonly preferences: ItineraryPreferences;
  readonly stopSlugs: readonly string[];
}

export interface CreateReactionData {
  readonly voterName: string;
  readonly reaction: PlanReactionValue;
  readonly note: string | null;
}

export interface PlanRepository {
  create(data: CreatePlanData): Promise<PersistedPlan>;
  findByShareCode(shareCode: string): Promise<PersistedPlanWithReactions | null>;
  addReaction(planId: string, data: CreateReactionData): Promise<PlanReactionRecord>;
  addReactionWithTally(
    shareCode: string,
    data: CreateReactionData,
  ): Promise<{ readonly reaction: PlanReactionRecord; readonly reactionTally: PlanReactionTally }>;
}
