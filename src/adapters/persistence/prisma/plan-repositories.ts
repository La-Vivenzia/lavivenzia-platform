import { randomUUID } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import type { PrismaClient } from "@/lib/db";
import { ConflictError, InternalError, NotFoundError } from "@/lib/errors";
import type {
  CreateReactionData,
  PersistedPlan,
  PersistedPlanWithReactions,
  PlanRepository,
} from "@/modules/plans/ports";
import {
  MAX_REACTIONS_PER_PLAN,
  type PlanReactionRecord,
  type PlanReactionTally,
  type PlanReactionValue,
} from "@/modules/plans/types";

function parseReactionValue(value: string): PlanReactionValue {
  if (value === "approved" || value === "swap_suggested") {
    return value;
  }
  throw new InternalError("Corrupted evening plan reaction state.");
}

function toReactionRecord(row: {
  id: string;
  voterName: string;
  reaction: string;
  note: string | null;
  createdAt: Date;
}): PlanReactionRecord {
  return {
    id: row.id,
    voterName: row.voterName,
    reaction: parseReactionValue(row.reaction),
    note: row.note,
    createdAt: row.createdAt.toISOString(),
  };
}

function toPersistedPlan(row: {
  id: string;
  shareCode: string;
  userId: string | null;
  title: string;
  preferences: unknown;
  stopSlugs: string[];
  createdAt: Date;
  updatedAt: Date;
}): PersistedPlan {
  return {
    id: row.id,
    shareCode: row.shareCode,
    userId: row.userId,
    title: row.title,
    preferences: row.preferences,
    stopSlugs: row.stopSlugs,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export interface AtomicReactionPlanRepository extends PlanRepository {
  addReactionWithTally(
    shareCode: string,
    data: CreateReactionData,
  ): Promise<{ readonly reaction: PlanReactionRecord; readonly reactionTally: PlanReactionTally }>;
}

/** Prisma-backed repository for shareable evening plans and co-planner reactions. */
export function createPlanRepository(prisma: PrismaClient): AtomicReactionPlanRepository {
  return {
    async create(data) {
      const row = await prisma.eveningPlan.create({
        data: {
          id: randomUUID(),
          shareCode: data.shareCode,
          userId: data.userId,
          title: data.title,
          preferences: data.preferences as unknown as Prisma.InputJsonValue,
          stopSlugs: [...data.stopSlugs],
        },
      });
      return toPersistedPlan(row);
    },

    async findByShareCode(shareCode): Promise<PersistedPlanWithReactions | null> {
      const row = await prisma.eveningPlan.findUnique({
        where: { shareCode },
        include: { reactions: { orderBy: { createdAt: "asc" } } },
      });
      if (!row) return null;
      return {
        ...toPersistedPlan(row),
        reactions: row.reactions.map(toReactionRecord),
      };
    },

    async addReaction(planId, data) {
      const row = await prisma.eveningPlanReaction.create({
        data: {
          id: randomUUID(),
          planId,
          voterName: data.voterName,
          reaction: data.reaction,
          note: data.note,
        },
      });
      return toReactionRecord(row);
    },

    async addReactionWithTally(shareCode, data) {
      return prisma.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "evening_plans" WHERE "share_code" = ${shareCode} FOR UPDATE
        `;
        const parent = locked[0];
        if (!parent) {
          throw new NotFoundError("Evening plan not found.");
        }

        const existingRows = await tx.eveningPlanReaction.findMany({
          where: { planId: parent.id },
          select: { reaction: true },
        });
        if (existingRows.length >= MAX_REACTIONS_PER_PLAN) {
          throw new ConflictError(
            `This evening plan has reached the maximum of ${MAX_REACTIONS_PER_PLAN} reactions.`,
          );
        }

        const row = await tx.eveningPlanReaction.create({
          data: {
            id: randomUUID(),
            planId: parent.id,
            voterName: data.voterName,
            reaction: data.reaction,
            note: data.note,
          },
        });

        let approved = 0;
        let swapSuggested = 0;
        for (const item of [...existingRows, { reaction: row.reaction }]) {
          const valid = parseReactionValue(item.reaction);
          if (valid === "approved") approved += 1;
          else swapSuggested += 1;
        }

        return {
          reaction: toReactionRecord(row),
          reactionTally: { approved, swapSuggested, total: approved + swapSuggested },
        };
      });
    },
  };
}
