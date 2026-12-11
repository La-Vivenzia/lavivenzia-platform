import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@/lib/db";
import { InternalError } from "@/lib/errors";
import {
  CONCIERGE_REQUEST_STATUSES,
  CONCIERGE_SOURCE_TYPES,
  type ConciergeRequestStatus,
  type ConciergeSourceType,
} from "@/modules/concierge-requests/types";
import type {
  CancelConciergeRequestOutcome,
  ConciergeRequestRepository,
  CreateConciergeRequestOutcome,
  PersistedConciergeRequest,
  PersistedConciergeRequestStop,
} from "@/modules/concierge-requests/ports";
import type { PricingUnit } from "@/modules/experiences/readiness";

const VALID_STATUSES = new Set<string>(CONCIERGE_REQUEST_STATUSES);
const VALID_SOURCE_TYPES = new Set<string>(CONCIERGE_SOURCE_TYPES);

function parseStatus(value: string): ConciergeRequestStatus {
  if (VALID_STATUSES.has(value)) return value as ConciergeRequestStatus;
  throw new InternalError("Corrupted concierge request status.");
}

function parseSourceType(value: string): ConciergeSourceType {
  if (VALID_SOURCE_TYPES.has(value)) return value as ConciergeSourceType;
  throw new InternalError("Corrupted concierge request source type.");
}

function parsePricingUnit(value: string): PricingUnit {
  if (value === "PER_PERSON" || value === "PER_GROUP") return value;
  throw new InternalError("Corrupted concierge request pricing unit.");
}

function isReferenceUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  if ((error as { code?: unknown }).code !== "P2002") {
    return false;
  }

  const meta = "meta" in error ? (error as { meta?: unknown }).meta : undefined;
  if (typeof meta === "object" && meta !== null) {
    if ("target" in meta) {
      const target = (meta as { target?: unknown }).target;
      if (Array.isArray(target)) {
        return target.some(
          (entry) => entry === "reference" || entry === "concierge_requests_reference_key",
        );
      }
      if (typeof target === "string") {
        return target === "reference" || target === "concierge_requests_reference_key";
      }
    }

    const driverCause = (
      meta as {
        driverAdapterError?: { cause?: { constraint?: { fields?: unknown } } };
      }
    ).driverAdapterError?.cause?.constraint?.fields;
    if (Array.isArray(driverCause)) {
      return driverCause.length === 1 && driverCause[0] === "reference";
    }
  }

  const message =
    "message" in error && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "";
  return (
    message.includes("concierge_requests_reference_key") ||
    message.includes("fields: (`reference`)")
  );
}

function toPersistedStop(row: {
  id: string;
  stepOrder: number;
  experienceId: string;
  experienceSlug: string;
  title: string;
  unitPriceMinor: number;
  pricingUnit: string;
}): PersistedConciergeRequestStop {
  return {
    id: row.id,
    stepOrder: row.stepOrder,
    experienceId: row.experienceId,
    experienceSlug: row.experienceSlug,
    title: row.title,
    unitPriceMinor: row.unitPriceMinor,
    pricingUnit: parsePricingUnit(row.pricingUnit),
  };
}

function toPersistedRequest(row: {
  id: string;
  reference: string;
  userId: string;
  sourceType: string;
  planShareCode: string | null;
  patronName: string;
  patronPhone: string | null;
  requestedDate: Date;
  preferredWindow: string;
  guestCount: number;
  estimatedTotalMinor: number;
  currency: string;
  specialNotes: string | null;
  status: string;
  opsConfirmationRef: string | null;
  opsTableNote: string | null;
  confirmedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  stops: Array<{
    id: string;
    stepOrder: number;
    experienceId: string;
    experienceSlug: string;
    title: string;
    unitPriceMinor: number;
    pricingUnit: string;
  }>;
}): PersistedConciergeRequest {
  return {
    id: row.id,
    reference: row.reference,
    userId: row.userId,
    sourceType: parseSourceType(row.sourceType),
    planShareCode: row.planShareCode,
    patronName: row.patronName,
    patronPhone: row.patronPhone,
    requestedDate: row.requestedDate,
    preferredWindow: row.preferredWindow,
    guestCount: row.guestCount,
    estimatedTotalMinor: row.estimatedTotalMinor,
    currency: row.currency,
    specialNotes: row.specialNotes,
    status: parseStatus(row.status),
    opsConfirmationRef: row.opsConfirmationRef,
    opsTableNote: row.opsTableNote,
    confirmedAt: row.confirmedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    stops: row.stops.map(toPersistedStop),
  };
}

/** Prisma-backed repository for Hostless Concierge Reservation Requests (LA-26). */
export function createConciergeRequestRepository(prisma: PrismaClient): ConciergeRequestRepository {
  return {
    async create(data): Promise<CreateConciergeRequestOutcome> {
      try {
        const created = await prisma.$transaction(async (tx) => {
          return tx.conciergeRequest.create({
            data: {
              id: randomUUID(),
              reference: data.reference,
              userId: data.userId,
              sourceType: data.sourceType,
              planShareCode: data.planShareCode,
              patronName: data.patronName,
              patronPhone: data.patronPhone,
              requestedDate: data.requestedDate,
              preferredWindow: data.preferredWindow,
              guestCount: data.guestCount,
              estimatedTotalMinor: data.estimatedTotalMinor,
              currency: data.currency,
              specialNotes: data.specialNotes,
              stops: {
                create: data.stops.map((stop) => ({
                  id: randomUUID(),
                  stepOrder: stop.stepOrder,
                  experienceId: stop.experienceId,
                  experienceSlug: stop.experienceSlug,
                  title: stop.title,
                  unitPriceMinor: stop.unitPriceMinor,
                  pricingUnit: stop.pricingUnit,
                })),
              },
            },
            include: { stops: { orderBy: { stepOrder: "asc" } } },
          });
        });

        return { outcome: "created", request: toPersistedRequest(created) };
      } catch (error) {
        if (isReferenceUniqueConstraintError(error)) {
          return { outcome: "reference_conflict" };
        }
        throw error;
      }
    },

    async listByUserId(userId): Promise<readonly PersistedConciergeRequest[]> {
      const rows = await prisma.conciergeRequest.findMany({
        where: { userId },
        orderBy: { createdAt: "desc" },
        include: { stops: { orderBy: { stepOrder: "asc" } } },
      });
      return rows.map(toPersistedRequest);
    },

    async cancelIfCancellable(id, userId): Promise<CancelConciergeRequestOutcome> {
      return prisma.$transaction(async (tx) => {
        const updated = await tx.conciergeRequest.updateMany({
          where: {
            id,
            userId,
            status: { in: ["REQUESTED", "CONFIRMING"] },
          },
          data: { status: "CANCELLED" },
        });

        if (updated.count === 1) {
          const row = await tx.conciergeRequest.findUnique({
            where: { id },
            include: { stops: { orderBy: { stepOrder: "asc" } } },
          });
          if (!row) {
            return { outcome: "not_found" };
          }
          return { outcome: "cancelled", request: toPersistedRequest(row) };
        }

        const existing = await tx.conciergeRequest.findFirst({
          where: { id, userId },
          select: { id: true },
        });
        if (!existing) {
          return { outcome: "not_found" };
        }
        return { outcome: "conflict" };
      });
    },
  };
}
