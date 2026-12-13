import { randomBytes } from "node:crypto";
import { ConflictError, InternalError, NotFoundError, ValidationError } from "@/lib/errors";
import { authorize, type Principal } from "@/modules/auth/authorization";
import { PERMISSIONS } from "@/modules/auth/permissions";
import { checkGuestCount, describeGuestProblem } from "@/modules/booking/guests";
import { quoteBooking } from "@/modules/booking/pricing";
import type { DiscoveryRepository } from "@/modules/discovery/ports";
import type {
  ConciergeRequestRepository,
  ConciergeSlaBreachCandidate,
  CreateConciergeRequestStopData,
  OpsConciergeRepository,
  PersistedConciergeRequest,
} from "./ports";
import {
  CONCIERGE_REFERENCE_PREFIX,
  parseCalendarDateToUtcDate,
  type CancelConciergeRequestResponse,
  type ConciergeRequestStatus,
  type ConciergeRequestView,
  type CreateConciergeRequestInput,
  type CreateConciergeRequestResponse,
  type ListConciergeRequestsResponse,
  type OpsConciergeDecisionAction,
  type OpsConciergeDecisionInput,
  type OpsConciergeDecisionResponse,
  type OpsConciergeRequestListResponse,
  type OpsConciergeRequestQueryInput,
} from "./types";

const MAX_REFERENCE_ATTEMPTS = 5;
const REFERENCE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CONCIERGE_SLA_THRESHOLD_MINUTES = 15;

const OPS_TRANSITIONS: Readonly<
  Record<
    OpsConciergeDecisionAction,
    {
      readonly allowedFromStatuses: readonly ConciergeRequestStatus[];
      readonly nextStatus: ConciergeRequestStatus;
    }
  >
> = {
  mark_confirming: {
    allowedFromStatuses: ["REQUESTED"],
    nextStatus: "CONFIRMING",
  },
  confirm: {
    allowedFromStatuses: ["REQUESTED", "CONFIRMING"],
    nextStatus: "CONFIRMED_AT_VENUE",
  },
  decline: {
    allowedFromStatuses: ["REQUESTED", "CONFIRMING"],
    nextStatus: "DECLINED",
  },
};

export interface OpsDecisionContext {
  readonly ipAddress: string | null;
  readonly correlationId: string | null;
}

export interface ConciergeSlaSweepResult {
  readonly checkedCount: number;
  readonly breachedCount: number;
  readonly breached: readonly ConciergeSlaBreachCandidate[];
}

function defaultGenerateReference(): string {
  const bytes = randomBytes(6);
  let suffix = "";
  for (let i = 0; i < 6; i += 1) {
    suffix += REFERENCE_ALPHABET[bytes[i]! % REFERENCE_ALPHABET.length]!;
  }
  return `${CONCIERGE_REFERENCE_PREFIX}${suffix}`;
}

function formatUtcDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function toRequestView(record: PersistedConciergeRequest): ConciergeRequestView {
  return {
    id: record.id,
    reference: record.reference,
    sourceType: record.sourceType,
    planShareCode: record.planShareCode,
    patronName: record.patronName,
    patronPhone: record.patronPhone,
    requestedDate: formatUtcDate(record.requestedDate),
    preferredWindow: record.preferredWindow,
    guestCount: record.guestCount,
    estimatedTotalMinor: record.estimatedTotalMinor,
    currency: record.currency,
    specialNotes: record.specialNotes,
    status: record.status,
    opsConfirmationRef: record.opsConfirmationRef,
    opsTableNote: record.opsTableNote,
    confirmedAt: record.confirmedAt ? record.confirmedAt.toISOString() : null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    stops: [...record.stops]
      .sort((a, b) => a.stepOrder - b.stepOrder)
      .map((stop) => ({
        id: stop.id,
        stepOrder: stop.stepOrder,
        experienceId: stop.experienceId,
        experienceSlug: stop.experienceSlug,
        title: stop.title,
        unitPriceMinor: stop.unitPriceMinor,
        pricingUnit: stop.pricingUnit,
      })),
  };
}

/** Hostless Concierge Reservation Request Engine (LA-26 / LA-32). */
export class ConciergeRequestService {
  readonly #repository: ConciergeRequestRepository;
  readonly #opsRepository: OpsConciergeRepository | undefined;
  readonly #discovery: DiscoveryRepository;
  readonly #generateReference: () => string;
  readonly #now: () => Date;

  constructor(deps: {
    readonly repository: ConciergeRequestRepository;
    readonly opsRepository?: OpsConciergeRepository;
    readonly discovery: DiscoveryRepository;
    readonly generateReference?: () => string;
    readonly now?: () => Date;
  }) {
    this.#repository = deps.repository;
    this.#opsRepository = deps.opsRepository;
    this.#discovery = deps.discovery;
    this.#generateReference = deps.generateReference ?? defaultGenerateReference;
    this.#now = deps.now ?? (() => new Date());
  }

  #requireOpsRepository(): OpsConciergeRepository {
    if (!this.#opsRepository) {
      throw new InternalError("Ops concierge repository is not configured.");
    }
    return this.#opsRepository;
  }

  async createRequest(
    userId: string,
    input: CreateConciergeRequestInput,
  ): Promise<CreateConciergeRequestResponse> {
    const requestedDate = parseCalendarDateToUtcDate(input.requestedDate);
    if (!requestedDate) {
      throw new ValidationError(
        "Requested date must be a valid calendar date in YYYY-MM-DD format.",
      );
    }

    if (input.sourceType === "single_experience" && input.experienceSlugs.length !== 1) {
      throw new ValidationError("A single experience request must include exactly 1 experience.");
    }
    if (new Set(input.experienceSlugs).size !== input.experienceSlugs.length) {
      throw new ValidationError("A two-act request cannot include the same experience twice.");
    }

    const experiences = await Promise.all(
      input.experienceSlugs.map((slug) => this.#discovery.findExperienceBySlug(slug)),
    );

    const stops: CreateConciergeRequestStopData[] = [];
    let estimatedTotalMinor = 0;
    let currency: string | null = null;

    for (let index = 0; index < experiences.length; index += 1) {
      const experience = experiences[index];
      if (!experience) {
        throw new NotFoundError("Experience not found.");
      }

      const partyRules = {
        minGuests: experience.minGuests,
        maxGuests: experience.maxGuests,
        seatsRemaining: Number.MAX_SAFE_INTEGER,
      };
      const guestProblem = checkGuestCount(input.guestCount, partyRules);
      if (guestProblem) {
        throw new ValidationError(describeGuestProblem(guestProblem, partyRules));
      }

      const quote = quoteBooking({
        basePriceMinor: experience.basePriceMinor,
        currency: experience.currency,
        pricingUnit: experience.pricingUnit,
        guests: input.guestCount,
      });

      if (currency === null) {
        currency = quote.currency;
      } else if (currency !== quote.currency) {
        throw new ValidationError("Selected experiences must use the same currency.");
      }

      estimatedTotalMinor += quote.totalMinor;
      if (!Number.isSafeInteger(estimatedTotalMinor)) {
        throw new ValidationError("Estimated total is too large to process.");
      }

      stops.push({
        stepOrder: index + 1,
        experienceId: experience.id,
        experienceSlug: experience.slug,
        title: experience.title,
        unitPriceMinor: experience.basePriceMinor!,
        pricingUnit: experience.pricingUnit,
      });
    }

    for (let attempt = 0; attempt < MAX_REFERENCE_ATTEMPTS; attempt += 1) {
      const result = await this.#repository.create({
        reference: this.#generateReference(),
        userId,
        sourceType: input.sourceType,
        planShareCode: input.planShareCode ?? null,
        patronName: input.patronName,
        patronPhone: input.patronPhone ?? null,
        requestedDate,
        preferredWindow: input.preferredWindow,
        guestCount: input.guestCount,
        estimatedTotalMinor,
        currency: currency ?? "INR",
        specialNotes: input.specialNotes ?? null,
        stops,
      });

      if (result.outcome === "created") {
        return { request: toRequestView(result.request) };
      }
    }

    throw new ConflictError("Unable to allocate a unique request reference. Please try again.");
  }

  async listUserRequests(userId: string): Promise<ListConciergeRequestsResponse> {
    const records = await this.#repository.listByUserId(userId);
    return { requests: records.map(toRequestView) };
  }

  async cancelUserRequest(
    userId: string,
    requestId: string,
  ): Promise<CancelConciergeRequestResponse> {
    const trimmedId = requestId.trim();
    if (!UUID_REGEX.test(trimmedId)) {
      throw new ValidationError("Invalid concierge request ID format.");
    }

    const outcome = await this.#repository.cancelIfCancellable(trimmedId, userId);
    if (outcome.outcome === "not_found") {
      throw new NotFoundError("Concierge request not found.");
    }
    if (outcome.outcome === "conflict") {
      throw new ConflictError(
        "This concierge request has already been finalized and cannot be cancelled.",
      );
    }

    return { request: toRequestView(outcome.request) };
  }

  async listOpsRequests(
    principal: Principal,
    query: OpsConciergeRequestQueryInput,
  ): Promise<OpsConciergeRequestListResponse> {
    authorize(principal, PERMISSIONS.EXPERIENCE_READ_ALL);
    const records = await this.#requireOpsRepository().listForOps(query.status);
    return { requests: records.map(toRequestView) };
  }

  async decideOnOpsRequest(
    principal: Principal,
    requestId: string,
    input: OpsConciergeDecisionInput,
    context: OpsDecisionContext,
  ): Promise<OpsConciergeDecisionResponse> {
    authorize(principal, PERMISSIONS.EXPERIENCE_READ_ALL);

    const trimmedId = requestId.trim();
    if (!UUID_REGEX.test(trimmedId)) {
      throw new ValidationError("Invalid concierge request ID format.");
    }

    const transition = OPS_TRANSITIONS[input.action];
    const confirmedAt = input.action === "confirm" ? this.#now() : null;

    const outcome = await this.#requireOpsRepository().applyOpsDecision({
      id: trimmedId,
      action: input.action,
      allowedFromStatuses: transition.allowedFromStatuses,
      nextStatus: transition.nextStatus,
      opsConfirmationRef: input.opsConfirmationRef ?? null,
      opsTableNote: input.opsTableNote ?? null,
      declineReason: input.declineReason ?? null,
      confirmedAt,
      audit: {
        actorId: principal.userId,
        sessionId: principal.sessionId,
        ipAddress: context.ipAddress,
        correlationId: context.correlationId,
      },
    });

    if (outcome.outcome === "not_found") {
      throw new NotFoundError("Concierge request not found.");
    }
    if (outcome.outcome === "conflict") {
      throw new ConflictError(
        `Cannot apply '${input.action}' to this concierge request in its current state.`,
      );
    }

    return { request: toRequestView(outcome.request) };
  }

  async runSlaWatch(correlationId: string): Promise<ConciergeSlaSweepResult> {
    const now = this.#now();
    const cutoff = new Date(now.getTime() - CONCIERGE_SLA_THRESHOLD_MINUTES * 60_000);
    const candidates = await this.#requireOpsRepository().findStaleRequested(cutoff);
    const breached: ConciergeSlaBreachCandidate[] = [];

    for (const candidate of candidates) {
      const ageMinutes = Math.floor((now.getTime() - candidate.createdAt.getTime()) / 60_000);
      const flagged = await this.#requireOpsRepository().recordSlaBreachIfUnflagged(candidate, {
        cutoff,
        thresholdMinutes: CONCIERGE_SLA_THRESHOLD_MINUTES,
        ageMinutes,
        correlationId,
      });
      if (flagged) {
        breached.push(candidate);
      }
    }

    return {
      checkedCount: candidates.length,
      breachedCount: breached.length,
      breached,
    };
  }
}
