import { randomBytes } from "node:crypto";
import { z } from "zod";
import { PILOT_EXPERIENCES, type PilotExperienceInput } from "@/data/pune-pilot";
import { ConflictError, InternalError, NotFoundError, ValidationError } from "@/lib/errors";
import { formatClock } from "@/lib/format";
import {
  assembleItinerary,
  assertChronological,
  budgetCapMinor,
  interpretPreferences,
  scheduleSequence,
  sumMinor,
  toCandidate,
  type Candidate,
} from "@/modules/itinerary/generator";
import { handleItineraryRequest } from "@/modules/itinerary/service";
import {
  ITINERARY_NOTICE,
  ITINERARY_STOPS,
  ItineraryPreferences,
  type ItineraryResult,
} from "@/modules/itinerary/types";
import type { CreateReactionData, PersistedPlanWithReactions, PlanRepository } from "./ports";
import {
  MAX_REACTIONS_PER_PLAN,
  SHARE_CODE_REGEX,
  type CreatePlanRequest,
  type CreatePlanResponse,
  type EveningPlanView,
  type PlanReactionRecord,
  type PlanReactionTally,
  type ReactPlanRequest,
  type ReactPlanResponse,
} from "./types";

const DEFAULT_TITLE = "Evening Plan";
const MAX_SHARE_CODE_ATTEMPTS = 5;

const StoredPreferencesObject = z.record(z.string(), z.unknown());

function defaultTitleFor(preferences: ItineraryPreferences): string {
  const intent = preferences.intent?.trim();
  return intent && intent.length > 0 ? intent.slice(0, 80) : DEFAULT_TITLE;
}

function defaultGenerateShareCode(): string {
  return randomBytes(9).toString("base64url");
}

function assertValidShareCode(shareCode: string): string {
  const trimmed = shareCode.trim();
  if (!SHARE_CODE_REGEX.test(trimmed)) {
    throw new ValidationError("Invalid share code format.");
  }
  return trimmed;
}

function isUniqueConstraintError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "P2002"
  );
}

export function tallyReactions(reactions: readonly PlanReactionRecord[]): PlanReactionTally {
  let approved = 0;
  let swapSuggested = 0;
  for (const item of reactions) {
    if (item.reaction === "approved") approved += 1;
    else if (item.reaction === "swap_suggested") swapSuggested += 1;
  }
  return { approved, swapSuggested, total: approved + swapSuggested };
}

/**
 * Recompute timing and integer-minor pricing for an ordered list of stop slugs
 * using the deterministic itinerary generator. Never trusts client times/prices.
 */
export function recomputePlanItinerary(
  preferences: ItineraryPreferences,
  stopSlugs: readonly string[],
  catalogue: readonly PilotExperienceInput[] = PILOT_EXPERIENCES,
): ItineraryResult {
  if (stopSlugs.length === 0 || stopSlugs.length > ITINERARY_STOPS.max) {
    throw new ValidationError(`A plan must include between 1 and ${ITINERARY_STOPS.max} stops.`);
  }
  if (new Set(stopSlugs).size !== stopSlugs.length) {
    throw new ValidationError("A plan cannot visit the same experience twice.");
  }

  const interpretation = interpretPreferences(preferences);
  const excluded = new Set(preferences.exclude);
  const bySlug = new Map(catalogue.map((listing) => [listing.slug, listing]));

  const candidates: Candidate[] = stopSlugs.map((slug) => {
    if (excluded.has(slug)) {
      throw new ValidationError(`"${slug}" is excluded by your plan preferences.`);
    }
    const listing = bySlug.get(slug);
    if (!listing) throw new ValidationError(`"${slug}" is not an experience we offer.`);
    const candidate = toCandidate(listing, preferences, interpretation);
    if (!candidate) {
      throw new ValidationError(
        `"${slug}" cannot accommodate a party of ${preferences.partySize}.`,
      );
    }
    return candidate;
  });

  const window = { startMinute: preferences.startTime, endMinute: preferences.endTime };
  const scheduled = scheduleSequence(candidates, window);
  if (!scheduled) {
    throw new ValidationError("Selected stops do not fit within the requested time window.");
  }

  const capMinor = budgetCapMinor(preferences);
  const totalMinor = sumMinor(candidates.map((candidate) => candidate.partyTotalMinor));
  if (capMinor !== null && totalMinor > capMinor) {
    throw new ValidationError("Selected stops exceed the requested per-person budget.");
  }

  assertChronological(scheduled, window);
  const itinerary = assembleItinerary(scheduled, preferences);
  const isPartial = scheduled.length < preferences.stops;

  return {
    ...(isPartial
      ? {
          status: "partial" as const,
          itinerary,
          reason: "Selected stops are fewer than the requested stop count.",
        }
      : { status: "planned" as const, itinerary }),
    interpretation: { moods: interpretation.moods, terms: interpretation.terms },
    requestedStops: preferences.stops,
    notice: ITINERARY_NOTICE,
  };
}

function toPlanView(
  plan: PersistedPlanWithReactions,
  preferences: ItineraryPreferences,
  itinerary: ItineraryResult,
): EveningPlanView {
  return {
    id: plan.id,
    shareCode: plan.shareCode,
    title: plan.title,
    preferences,
    stopSlugs: plan.stopSlugs,
    itinerary,
    reactionTally: tallyReactions(plan.reactions),
    reactions: plan.reactions,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

function formatPlanClock(minuteOfDay: number): string {
  return minuteOfDay === 1440 ? "24:00" : formatClock(minuteOfDay);
}

function parseStoredPreferences(raw: unknown): ItineraryPreferences {
  const objParsed = StoredPreferencesObject.safeParse(raw);
  if (!objParsed.success) {
    throw new InternalError("Corrupted evening plan preferences.");
  }

  const obj = objParsed.data;
  const normalized: Record<string, unknown> = { ...obj };
  if (typeof obj.startTime === "number") {
    normalized.startTime = formatPlanClock(obj.startTime);
  }
  if (typeof obj.endTime === "number") {
    normalized.endTime = formatPlanClock(obj.endTime);
  }

  const parsed = ItineraryPreferences.safeParse(normalized);
  if (!parsed.success) {
    throw new InternalError("Corrupted evening plan preferences.");
  }
  return parsed.data;
}

/** Shareable evening plans persistence and co-planning service (LA-23). */
export class PlanService {
  readonly #repository: PlanRepository;
  readonly #catalogue: readonly PilotExperienceInput[];
  readonly #generateShareCode: () => string;

  constructor(deps: {
    readonly repository: PlanRepository;
    readonly catalogue?: readonly PilotExperienceInput[];
    readonly generateShareCode?: () => string;
  }) {
    this.#repository = deps.repository;
    this.#catalogue = deps.catalogue ?? PILOT_EXPERIENCES;
    this.#generateShareCode = deps.generateShareCode ?? defaultGenerateShareCode;
  }

  async createPlan(input: CreatePlanRequest, userId: string | null): Promise<CreatePlanResponse> {
    const { preferences } = input;

    let stopSlugs: readonly string[];
    let itinerary: ItineraryResult;

    if (input.stopSlugs) {
      itinerary = recomputePlanItinerary(preferences, input.stopSlugs, this.#catalogue);
      stopSlugs = input.stopSlugs;
    } else {
      itinerary = handleItineraryRequest({ preferences }, this.#catalogue);
      if (itinerary.status === "unfulfillable") {
        throw new ValidationError(itinerary.reason);
      }
      stopSlugs = itinerary.itinerary.stops.map((stop) => stop.slug);
    }

    let created = null;
    for (let attempt = 0; attempt < MAX_SHARE_CODE_ATTEMPTS; attempt += 1) {
      try {
        created = await this.#repository.create({
          shareCode: this.#generateShareCode(),
          userId,
          title: input.title ?? defaultTitleFor(preferences),
          preferences,
          stopSlugs,
        });
        break;
      } catch (error) {
        if (isUniqueConstraintError(error) && attempt < MAX_SHARE_CODE_ATTEMPTS - 1) {
          continue;
        }
        if (isUniqueConstraintError(error)) {
          throw new ConflictError("Unable to allocate a unique share code. Please try again.");
        }
        throw error;
      }
    }

    if (!created) {
      throw new ConflictError("Unable to allocate a unique share code. Please try again.");
    }

    const plan = toPlanView({ ...created, reactions: [] }, preferences, itinerary);
    return { shareCode: plan.shareCode, plan };
  }

  async getPlan(shareCode: string): Promise<EveningPlanView> {
    const validCode = assertValidShareCode(shareCode);
    const record = await this.#repository.findByShareCode(validCode);
    if (!record) {
      throw new NotFoundError("Evening plan not found.");
    }

    const preferences = parseStoredPreferences(record.preferences);
    let itinerary: ItineraryResult;
    try {
      itinerary = recomputePlanItinerary(preferences, record.stopSlugs, this.#catalogue);
    } catch (error) {
      if (!(error instanceof ValidationError)) throw error;
      const interpretation = interpretPreferences(preferences);
      itinerary = {
        status: "unfulfillable",
        reason: error.message,
        interpretation: { moods: interpretation.moods, terms: interpretation.terms },
        requestedStops: preferences.stops,
        notice: ITINERARY_NOTICE,
      };
    }
    return toPlanView(record, preferences, itinerary);
  }

  async reactToPlan(shareCode: string, input: ReactPlanRequest): Promise<ReactPlanResponse> {
    const validCode = assertValidShareCode(shareCode);
    const payload: CreateReactionData = {
      voterName: input.voterName,
      reaction: input.reaction,
      note: input.note ?? null,
    };

    const repoWithLock = this.#repository as PlanRepository & {
      addReactionWithTally?: (
        code: string,
        data: CreateReactionData,
      ) => Promise<{
        readonly reaction: PlanReactionRecord;
        readonly reactionTally: PlanReactionTally;
      }>;
    };

    if (typeof repoWithLock.addReactionWithTally === "function") {
      const { reaction, reactionTally } = await repoWithLock.addReactionWithTally(
        validCode,
        payload,
      );
      return { shareCode: validCode, reaction, reactionTally };
    }

    const record = await this.#repository.findByShareCode(validCode);
    if (!record) {
      throw new NotFoundError("Evening plan not found.");
    }
    if (record.reactions.length >= MAX_REACTIONS_PER_PLAN) {
      throw new ConflictError(
        `This evening plan has reached the maximum of ${MAX_REACTIONS_PER_PLAN} reactions.`,
      );
    }

    const reaction = await this.#repository.addReaction(record.id, payload);
    const reactionTally = tallyReactions([...record.reactions, reaction]);
    return { shareCode: record.shareCode, reaction, reactionTally };
  }
}
