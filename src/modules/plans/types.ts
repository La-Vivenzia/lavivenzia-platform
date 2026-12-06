import { z } from "zod";
import {
  ITINERARY_STOPS,
  ItineraryPreferences,
  type ItineraryResult,
} from "@/modules/itinerary/types";

export const PLAN_REACTION_VALUES = ["approved", "swap_suggested"] as const;
export type PlanReactionValue = (typeof PLAN_REACTION_VALUES)[number];

export const MAX_REACTIONS_PER_PLAN = 100;
export const SHARE_CODE_REGEX = /^[A-Za-z0-9_-]{6,32}$/;

const stopSlug = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .regex(/^[a-z0-9-]+$/, "Not a listing slug.");

export const CreatePlanRequest = z.object({
  title: z
    .string()
    .trim()
    .max(120)
    .optional()
    .transform((value) => (value && value.length > 0 ? value : undefined)),
  preferences: ItineraryPreferences,
  stopSlugs: z.array(stopSlug).min(1).max(ITINERARY_STOPS.max).optional(),
});
export type CreatePlanRequest = z.output<typeof CreatePlanRequest>;

export const ReactPlanRequest = z.object({
  voterName: z.string().trim().min(1, "Voter name is required.").max(80),
  reaction: z.enum(PLAN_REACTION_VALUES),
  note: z
    .string()
    .trim()
    .max(200, "Note must be 200 characters or fewer.")
    .optional()
    .transform((value) => (value && value.length > 0 ? value : undefined)),
});
export type ReactPlanRequest = z.output<typeof ReactPlanRequest>;

export interface PlanReactionRecord {
  readonly id: string;
  readonly voterName: string;
  readonly reaction: PlanReactionValue;
  readonly note: string | null;
  readonly createdAt: string;
}

export interface PlanReactionTally {
  readonly approved: number;
  readonly swapSuggested: number;
  readonly total: number;
}

export interface EveningPlanView {
  readonly id: string;
  readonly shareCode: string;
  readonly title: string;
  readonly preferences: ItineraryPreferences;
  readonly stopSlugs: readonly string[];
  readonly itinerary: ItineraryResult;
  readonly reactionTally: PlanReactionTally;
  readonly reactions: readonly PlanReactionRecord[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreatePlanResponse {
  readonly shareCode: string;
  readonly plan: EveningPlanView;
}

export interface ReactPlanResponse {
  readonly shareCode: string;
  readonly reaction: PlanReactionRecord;
  readonly reactionTally: PlanReactionTally;
}
