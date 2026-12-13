import type { Logger } from "pino";
import { z } from "zod";
import { getAiRepository } from "@/lib/container";
import { createEmbeddingsAdapter } from "@/adapters/embeddings";
import { buildExperienceDocument, hashDocument } from "@/modules/ai-engine/semantic-index";
import { env } from "@/lib/env";
import { CONCIERGE_SLA_WATCH_JOB_NAME, conciergeSlaWatchJob } from "@/jobs/concierge-sla-watch";

/**
 * Job registry.
 *
 * Background work runs on a PostgreSQL-backed queue (pg-boss), not Redis —
 * ADR-0001. Every job handler is idempotent and safely retryable.
 */

export const JOB_NAMES = {
  AI_SYNC_EMBEDDINGS: "ai.sync-embeddings",
  AI_CALIBRATE_WEIGHTS: "ai.calibrate-weights",
  CONCIERGE_SLA_WATCH: CONCIERGE_SLA_WATCH_JOB_NAME,
} as const;

export type JobName = (typeof JOB_NAMES)[keyof typeof JOB_NAMES];

export interface JobContext {
  readonly logger: Logger;
  readonly correlationId: string;
  readonly attempt: number;
}

export type JobHandler<TPayload> = (payload: TPayload, context: JobContext) => Promise<void>;

export interface JobDefinition<TPayload> {
  readonly name: string;
  readonly schedule?: string;
  readonly parse: (raw: unknown) => TPayload;
  readonly handler: JobHandler<TPayload>;
  readonly options?: JobOptions;
}

export interface JobOptions {
  readonly retryLimit?: number;
  readonly retryDelaySeconds?: number;
  readonly expireInSeconds?: number;
}

export const DEFAULT_JOB_OPTIONS: Required<JobOptions> = {
  retryLimit: 5,
  retryDelaySeconds: 30,
  expireInSeconds: 120,
};

const emptyPayloadSchema = z.object({}).passthrough();

const syncEmbeddingsJob: JobDefinition<Record<string, unknown>> = {
  name: JOB_NAMES.AI_SYNC_EMBEDDINGS,
  parse: (raw) => emptyPayloadSchema.parse(raw ?? {}),
  handler: async (_payload, context) => {
    const adapter = createEmbeddingsAdapter(env);
    if (!adapter) {
      context.logger.info("skipping embedding sync: no embeddings key configured");
      return;
    }

    const repo = getAiRepository();
    const published = await repo.listUnembeddedPublished();
    const pending = published
      .map((row) => {
        const text = buildExperienceDocument(
          {
            id: row.id,
            slug: row.slug,
            title: row.title,
            summary: row.summary,
            city: row.city,
            region: row.region,
            country: "IN",
            categoryKey: null,
            categoryName: row.categoryName,
            durationMinutes: null,
            minGuests: 1,
            maxGuests: null,
            basePriceMinor: null,
            currency: "INR",
            pricingUnit: "PER_PERSON",
            coverUrl: null,
            coverAlt: null,
            hostName: "",
            publishedAt: null,
            distanceMetres: null,
          },
          {
            description: row.description,
            inclusions: [...row.inclusions],
            guestNotes: null,
          },
        );
        const contentHash = hashDocument(text);
        return { row, text, contentHash };
      })
      .filter((item) => item.row.existingHash !== item.contentHash);

    if (pending.length === 0) {
      context.logger.info("all published experience embeddings are already up to date");
      return;
    }

    const vectors = await adapter.embed(
      pending.map((item) => item.text),
      { taskType: "RETRIEVAL_DOCUMENT" },
    );

    for (let i = 0; i < pending.length; i++) {
      const item = pending[i]!;
      const vector = vectors[i];
      if (!vector) continue;
      await repo.upsertExperienceEmbedding({
        experienceId: item.row.id,
        model: vector.model,
        contentHash: item.contentHash,
        values: vector.values,
      });
    }

    context.logger.info({ synced: pending.length }, "synced pgvector experience embeddings");
  },
  options: { expireInSeconds: 300 },
};

const calibrateWeightsJob: JobDefinition<Record<string, unknown>> = {
  name: JOB_NAMES.AI_CALIBRATE_WEIGHTS,
  parse: (raw) => emptyPayloadSchema.parse(raw ?? {}),
  handler: async (_payload, context) => {
    const repo = getAiRepository();
    const result = await repo.runWeightCalibrationSweep();
    context.logger.info(
      {
        sampleCount: result.sampleCount,
        ndcgEstimate: result.ndcgEstimate,
        weights: result.weights,
      },
      "calibrated AI hybrid ranking weights",
    );
  },
  options: { expireInSeconds: 180 },
};

export const JOB_DEFINITIONS: readonly JobDefinition<unknown>[] = [
  syncEmbeddingsJob as JobDefinition<unknown>,
  calibrateWeightsJob as JobDefinition<unknown>,
  conciergeSlaWatchJob as JobDefinition<unknown>,
];
