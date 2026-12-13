import type { PricingUnit } from "@/modules/experiences/readiness";
import type {
  ConciergeRequestStatus,
  ConciergeSourceType,
  OpsConciergeDecisionAction,
  OpsConciergeRequestStatusFilter,
} from "./types";

export interface PersistedConciergeRequestStop {
  readonly id: string;
  readonly stepOrder: number;
  readonly experienceId: string;
  readonly experienceSlug: string;
  readonly title: string;
  readonly unitPriceMinor: number;
  readonly pricingUnit: PricingUnit;
}

export interface PersistedConciergeRequest {
  readonly id: string;
  readonly reference: string;
  readonly userId: string;
  readonly sourceType: ConciergeSourceType;
  readonly planShareCode: string | null;
  readonly patronName: string;
  readonly patronPhone: string | null;
  readonly requestedDate: Date;
  readonly preferredWindow: string;
  readonly guestCount: number;
  readonly estimatedTotalMinor: number;
  readonly currency: string;
  readonly specialNotes: string | null;
  readonly status: ConciergeRequestStatus;
  readonly opsConfirmationRef: string | null;
  readonly opsTableNote: string | null;
  readonly confirmedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly stops: readonly PersistedConciergeRequestStop[];
}

export interface CreateConciergeRequestStopData {
  readonly stepOrder: number;
  readonly experienceId: string;
  readonly experienceSlug: string;
  readonly title: string;
  readonly unitPriceMinor: number;
  readonly pricingUnit: PricingUnit;
}

export interface CreateConciergeRequestData {
  readonly reference: string;
  readonly userId: string;
  readonly sourceType: ConciergeSourceType;
  readonly planShareCode: string | null;
  readonly patronName: string;
  readonly patronPhone: string | null;
  readonly requestedDate: Date;
  readonly preferredWindow: string;
  readonly guestCount: number;
  readonly estimatedTotalMinor: number;
  readonly currency: string;
  readonly specialNotes: string | null;
  readonly stops: readonly CreateConciergeRequestStopData[];
}

export type CreateConciergeRequestOutcome =
  | { readonly outcome: "created"; readonly request: PersistedConciergeRequest }
  | { readonly outcome: "reference_conflict" };

export type CancelConciergeRequestOutcome =
  | { readonly outcome: "cancelled"; readonly request: PersistedConciergeRequest }
  | { readonly outcome: "conflict" }
  | { readonly outcome: "not_found" };

export interface OpsConciergeDecisionData {
  readonly id: string;
  readonly action: OpsConciergeDecisionAction;
  readonly allowedFromStatuses: readonly ConciergeRequestStatus[];
  readonly nextStatus: ConciergeRequestStatus;
  readonly opsConfirmationRef: string | null;
  readonly opsTableNote: string | null;
  readonly declineReason: string | null;
  readonly confirmedAt: Date | null;
  readonly audit: {
    readonly actorId: string;
    readonly sessionId: string;
    readonly ipAddress: string | null;
    readonly correlationId: string | null;
  };
}

export type ApplyOpsDecisionOutcome =
  | { readonly outcome: "updated"; readonly request: PersistedConciergeRequest }
  | { readonly outcome: "conflict" }
  | { readonly outcome: "not_found" };

export interface ConciergeSlaBreachCandidate {
  readonly id: string;
  readonly reference: string;
  readonly createdAt: Date;
  readonly userId: string;
}

export interface ConciergeRequestRepository {
  create(data: CreateConciergeRequestData): Promise<CreateConciergeRequestOutcome>;
  listByUserId(userId: string): Promise<readonly PersistedConciergeRequest[]>;
  cancelIfCancellable(id: string, userId: string): Promise<CancelConciergeRequestOutcome>;
}

export interface OpsConciergeRepository {
  listForOps(
    status?: OpsConciergeRequestStatusFilter,
  ): Promise<readonly PersistedConciergeRequest[]>;
  applyOpsDecision(data: OpsConciergeDecisionData): Promise<ApplyOpsDecisionOutcome>;
  findStaleRequested(cutoff: Date): Promise<readonly ConciergeSlaBreachCandidate[]>;
  recordSlaBreachIfUnflagged(
    candidate: ConciergeSlaBreachCandidate,
    metadata: {
      readonly cutoff: Date;
      readonly thresholdMinutes: number;
      readonly ageMinutes: number;
      readonly correlationId: string;
    },
  ): Promise<boolean>;
}
