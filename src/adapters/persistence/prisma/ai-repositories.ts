import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@/lib/db";
import { Prisma } from "@/generated/prisma/client";
import { DEFAULT_RANKING_WEIGHTS, type RankingWeights } from "@/modules/ai-engine/hybrid-ranker";
import {
  calibrateRankingWeights,
  normalizeRankingWeights,
  type RecommendationOutcomeType,
} from "@/modules/ai-engine/feedback-learner";

/**
 * Persistence helpers for pgvector experience embeddings, AI recommendation
 * outcome attribution logs, and calibrated ranking weights.
 *
 * Every read/write handles unmigrated environments gracefully so local dev and
 * offline fallbacks remain resilient without throwing 500s on missing tables.
 */

export function parsePgVectorText(raw: string): number[] | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) return null;
  const parts = inner.split(",").map((part) => {
    const clean = part.trim();
    return clean.length === 0 ? Number.NaN : Number(clean);
  });
  if (parts.length === 0 || parts.some((num) => !Number.isFinite(num))) return null;
  return parts;
}

export function formatPgVectorLiteral(values: readonly number[]): string {
  return `[${values.map((v) => (Number.isFinite(v) ? v.toFixed(6) : "0")).join(",")}]`;
}

export interface AiRepository {
  loadPrecomputedEmbeddings(): Promise<Map<string, readonly number[]>>;
  upsertExperienceEmbedding(input: {
    readonly experienceId: string;
    readonly model: string;
    readonly contentHash: string;
    readonly values: readonly number[];
  }): Promise<void>;
  listUnembeddedPublished(): Promise<
    readonly {
      readonly id: string;
      readonly slug: string;
      readonly title: string;
      readonly summary: string | null;
      readonly description: string | null;
      readonly city: string | null;
      readonly region: string | null;
      readonly categoryName: string | null;
      readonly inclusions: readonly string[];
      readonly existingHash: string | null;
    }[]
  >;
  logRecommendationEvent(input: {
    readonly surface: "viveniq" | "copilot" | "concierge" | "itinerary";
    readonly patronId: string;
    readonly queryText: string;
    readonly intentJson?: Record<string, unknown>;
    readonly candidateSlugs: readonly string[];
    readonly chosenSlugs: readonly string[];
    readonly outcome: RecommendationOutcomeType;
    readonly actedSlug?: string;
  }): Promise<void>;
  loadActiveRankingWeights(): Promise<RankingWeights>;
  runWeightCalibrationSweep(): Promise<{
    readonly sampleCount: number;
    readonly weights: RankingWeights;
    readonly ndcgEstimate: number;
  }>;
}

interface RawVectorRow {
  readonly experience_id: string;
  readonly vec_text: string;
}

export function createAiRepository(prisma: PrismaClient): AiRepository {
  return {
    async loadPrecomputedEmbeddings() {
      const map = new Map<string, readonly number[]>();
      try {
        const rows = await prisma.$queryRaw<RawVectorRow[]>`
          SELECT ee.experience_id::text AS experience_id, ee.embedding::text AS vec_text
          FROM experience_embeddings ee
          JOIN experiences e ON e.id = ee.experience_id
          WHERE e.status = 'PUBLISHED'
        `;
        for (const row of rows) {
          const parsed = parsePgVectorText(row.vec_text);
          if (parsed) map.set(row.experience_id, parsed);
        }
      } catch {
        // Table not migrated yet or Postgres offline: hybrid engine falls back to dynamic cache.
      }
      return map;
    },

    async upsertExperienceEmbedding(input) {
      const vectorLiteral = formatPgVectorLiteral(input.values);
      await prisma.$executeRaw`
        INSERT INTO "experience_embeddings" ("experience_id", "model", "content_hash", "embedding", "updated_at")
        VALUES (${input.experienceId}::uuid, ${input.model}, ${input.contentHash}, ${vectorLiteral}::vector, now())
        ON CONFLICT ("experience_id")
        DO UPDATE SET
          "model" = EXCLUDED."model",
          "content_hash" = EXCLUDED."content_hash",
          "embedding" = EXCLUDED."embedding",
          "updated_at" = now()
      `;
    },

    async listUnembeddedPublished() {
      const rows = await prisma.experience.findMany({
        where: { status: "PUBLISHED" },
        select: {
          id: true,
          slug: true,
          title: true,
          summary: true,
          description: true,
          city: true,
          region: true,
          inclusions: true,
          category: { select: { name: true } },
          embedding: { select: { contentHash: true } },
        },
      });

      return rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        title: row.title,
        summary: row.summary,
        description: row.description,
        city: row.city,
        region: row.region,
        categoryName: row.category?.name ?? null,
        inclusions: row.inclusions,
        existingHash: row.embedding?.contentHash ?? null,
      }));
    },

    async logRecommendationEvent(input) {
      try {
        await prisma.$executeRaw`
          INSERT INTO "ai_recommendation_events" (
            "id", "surface", "patron_id", "query_text", "intent_json",
            "candidate_slugs", "chosen_slugs", "outcome", "acted_slug", "created_at"
          )
          VALUES (
            ${randomUUID()}::uuid,
            ${input.surface},
            ${input.patronId},
            ${input.queryText.slice(0, 500)},
            ${JSON.stringify(input.intentJson ?? null)}::jsonb,
            ${Prisma.sql`${[...input.candidateSlugs]}::text[]`},
            ${Prisma.sql`${[...input.chosenSlugs]}::text[]`},
            ${input.outcome},
            ${input.actedSlug ?? null},
            now()
          )
        `;
      } catch {
        // Non-blocking telemetry: missing migration or pool spike must never fail requests.
      }
    },

    async loadActiveRankingWeights() {
      try {
        const row = await prisma.aiRankingProfile.findUnique({ where: { id: "default" } });
        if (row && row.weights && typeof row.weights === "object" && !Array.isArray(row.weights)) {
          return normalizeRankingWeights(row.weights as Partial<RankingWeights>);
        }
      } catch {
        // Fall back safely when table is absent or offline.
      }
      return DEFAULT_RANKING_WEIGHTS;
    },

    async runWeightCalibrationSweep() {
      const current = await this.loadActiveRankingWeights();
      const recent = await prisma.aiRecommendationEvent.findMany({
        orderBy: { createdAt: "desc" },
        take: 1_000,
        select: { outcome: true, chosenSlugs: true, actedSlug: true },
      });

      const snapshots = recent.map((row) => {
        const actedIndex = row.actedSlug ? row.chosenSlugs.indexOf(row.actedSlug) : -1;
        return {
          outcome: (row.outcome as RecommendationOutcomeType) ?? "shown",
          rankPosition: actedIndex >= 0 ? actedIndex + 1 : 1,
          dominantSignal: "semantic" as const,
        };
      });

      const result = calibrateRankingWeights(snapshots, current);
      await prisma.aiRankingProfile.upsert({
        where: { id: "default" },
        create: {
          id: "default",
          weights: result.weights as unknown as Prisma.InputJsonValue,
          sampleCount: snapshots.length,
          ndcgEstimate: result.ndcgEstimate,
        },
        update: {
          weights: result.weights as unknown as Prisma.InputJsonValue,
          sampleCount: snapshots.length,
          ndcgEstimate: result.ndcgEstimate,
          calibratedAt: new Date(),
        },
      });

      return { sampleCount: snapshots.length, ...result };
    },
  };
}
