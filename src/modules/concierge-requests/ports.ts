import type { PricingUnit } from "@/modules/experiences/readiness";
import type { ConciergeRequestStatus, ConciergeSourceType } from "./types";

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

export interface ConciergeRequestRepository {
  create(data: CreateConciergeRequestData): Promise<CreateConciergeRequestOutcome>;
  listByUserId(userId: string): Promise<readonly PersistedConciergeRequest[]>;
  cancelIfCancellable(id: string, userId: string): Promise<CancelConciergeRequestOutcome>;
}
