import { z } from "zod";
import { EXPERIENCE_LIMITS, type PricingUnit } from "@/modules/experiences/readiness";

export const CONCIERGE_REQUEST_STATUSES = [
  "REQUESTED",
  "CONFIRMING",
  "CONFIRMED_AT_VENUE",
  "DECLINED",
  "CANCELLED",
  "COMPLETED",
] as const;
export type ConciergeRequestStatus = (typeof CONCIERGE_REQUEST_STATUSES)[number];

export const CANCELLABLE_CONCIERGE_STATUSES: ReadonlySet<ConciergeRequestStatus> = new Set([
  "REQUESTED",
  "CONFIRMING",
]);

export const CONCIERGE_SOURCE_TYPES = ["single_experience", "evening_plan"] as const;
export type ConciergeSourceType = (typeof CONCIERGE_SOURCE_TYPES)[number];

export const CONCIERGE_MAX_STOPS = 2;
export const CONCIERGE_REFERENCE_PREFIX = "LV-CR-";
export const CONCIERGE_REFERENCE_REGEX = /^LV-CR-[A-Z0-9]{6}$/;

const CALENDAR_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;
const SLUG_REGEX = /^[a-z0-9-]+$/;
const SHARE_CODE_REGEX = /^[A-Za-z0-9_-]{6,32}$/;

/**
 * Parse a strict `YYYY-MM-DD` calendar date into a UTC midnight `Date`,
 * rejecting impossible calendar dates such as `2026-02-30`.
 */
export function parseCalendarDateToUtcDate(value: string): Date | null {
  const match = CALENDAR_DATE_REGEX.exec(value);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() !== month - 1 ||
    candidate.getUTCDate() !== day
  ) {
    return null;
  }

  return candidate;
}

const experienceSlugSchema = z
  .string()
  .trim()
  .min(1, "Experience slug is required.")
  .max(96, "Experience slug is too long.")
  .regex(SLUG_REGEX, "Invalid experience slug format.");

function optionalNormalizedString(schema: z.ZodString) {
  return z.preprocess(
    (value) => (typeof value === "string" && value.trim() === "" ? undefined : value),
    schema.refine((value) => !value.includes("\u0000"), "Invalid control character.").optional(),
  );
}

export const CreateConciergeRequestInput = z
  .object({
    sourceType: z.enum(CONCIERGE_SOURCE_TYPES),
    planShareCode: optionalNormalizedString(
      z.string().trim().regex(SHARE_CODE_REGEX, "Invalid plan share code format."),
    ),
    patronName: z
      .string()
      .trim()
      .min(1, "Patron name is required.")
      .max(120, "Patron name must be 120 characters or fewer."),
    patronPhone: optionalNormalizedString(
      z
        .string()
        .trim()
        .min(6, "Patron phone is too short.")
        .max(32, "Patron phone must be 32 characters or fewer."),
    ),
    requestedDate: z
      .string()
      .trim()
      .refine((value) => parseCalendarDateToUtcDate(value) !== null, {
        message: "Requested date must be a valid calendar date in YYYY-MM-DD format.",
      }),
    preferredWindow: z
      .string()
      .trim()
      .min(1, "Preferred window is required.")
      .max(80, "Preferred window must be 80 characters or fewer."),
    guestCount: z
      .number()
      .int("Guest count must be a whole number.")
      .min(1, "Guest count must be at least 1.")
      .max(
        EXPERIENCE_LIMITS.guests.max,
        `Guest count cannot exceed ${EXPERIENCE_LIMITS.guests.max}.`,
      ),
    specialNotes: optionalNormalizedString(
      z.string().trim().max(500, "Special notes must be 500 characters or fewer."),
    ),
    experienceSlugs: z
      .array(experienceSlugSchema)
      .min(1, "Select at least 1 experience.")
      .max(
        CONCIERGE_MAX_STOPS,
        `A request can include at most ${CONCIERGE_MAX_STOPS} experiences.`,
      ),
  })
  .superRefine((data, ctx) => {
    if (data.sourceType === "single_experience" && data.experienceSlugs.length !== 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["experienceSlugs"],
        message: "A single experience request must include exactly 1 experience.",
      });
    }
    if (new Set(data.experienceSlugs).size !== data.experienceSlugs.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["experienceSlugs"],
        message: "A two-act request cannot include the same experience twice.",
      });
    }
  });
export type CreateConciergeRequestInput = z.output<typeof CreateConciergeRequestInput>;

export interface ConciergeRequestStopView {
  readonly id: string;
  readonly stepOrder: number;
  readonly experienceId: string;
  readonly experienceSlug: string;
  readonly title: string;
  readonly unitPriceMinor: number;
  readonly pricingUnit: PricingUnit;
}

export interface ConciergeRequestView {
  readonly id: string;
  readonly reference: string;
  readonly sourceType: ConciergeSourceType;
  readonly planShareCode: string | null;
  readonly patronName: string;
  readonly patronPhone: string | null;
  readonly requestedDate: string;
  readonly preferredWindow: string;
  readonly guestCount: number;
  readonly estimatedTotalMinor: number;
  readonly currency: string;
  readonly specialNotes: string | null;
  readonly status: ConciergeRequestStatus;
  readonly opsConfirmationRef: string | null;
  readonly opsTableNote: string | null;
  readonly confirmedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stops: readonly ConciergeRequestStopView[];
}

export interface CreateConciergeRequestResponse {
  readonly request: ConciergeRequestView;
}

export interface ListConciergeRequestsResponse {
  readonly requests: readonly ConciergeRequestView[];
}

export interface CancelConciergeRequestResponse {
  readonly request: ConciergeRequestView;
}

export const OPS_CONCIERGE_QUEUE_STATUSES = [
  "REQUESTED",
  "CONFIRMING",
  "CONFIRMED_AT_VENUE",
  "DECLINED",
] as const;
export type OpsConciergeRequestStatusFilter = (typeof OPS_CONCIERGE_QUEUE_STATUSES)[number];

export const OpsConciergeRequestQueryInput = z
  .object({
    status: z.enum(OPS_CONCIERGE_QUEUE_STATUSES).optional(),
  })
  .strict();
export type OpsConciergeRequestQueryInput = z.output<typeof OpsConciergeRequestQueryInput>;

export const OPS_CONCIERGE_DECISION_ACTIONS = ["mark_confirming", "confirm", "decline"] as const;
export type OpsConciergeDecisionAction = (typeof OPS_CONCIERGE_DECISION_ACTIONS)[number];

export const OpsConciergeDecisionInput = z
  .object({
    action: z.enum(OPS_CONCIERGE_DECISION_ACTIONS),
    opsConfirmationRef: optionalNormalizedString(
      z.string().trim().max(120, "Confirmation reference must be 120 characters or fewer."),
    ),
    opsTableNote: optionalNormalizedString(
      z.string().trim().max(500, "Table note must be 500 characters or fewer."),
    ),
    declineReason: optionalNormalizedString(
      z.string().trim().max(500, "Decline reason must be 500 characters or fewer."),
    ),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.action === "mark_confirming" && data.opsConfirmationRef !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["opsConfirmationRef"],
        message: "Confirmation reference is not valid for mark_confirming.",
      });
    }
    if (data.action !== "decline" && data.declineReason !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["declineReason"],
        message: "Decline reason is only valid when action is decline.",
      });
    }
    if (data.action === "decline" && data.opsConfirmationRef !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["opsConfirmationRef"],
        message: "Confirmation reference is not valid when declining a request.",
      });
    }
  });
export type OpsConciergeDecisionInput = z.output<typeof OpsConciergeDecisionInput>;

export interface OpsConciergeRequestListResponse {
  readonly requests: readonly ConciergeRequestView[];
}

export interface OpsConciergeDecisionResponse {
  readonly request: ConciergeRequestView;
}
