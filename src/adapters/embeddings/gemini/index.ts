import type {
  EmbedOptions,
  EmbeddingTaskType,
  EmbeddingVector,
  EmbeddingsPort,
} from "@/ports/embeddings";
import { InternalError, ProviderTimeoutError, ProviderUnavailableError } from "@/lib/errors";
import {
  getMeteringService,
  recordUsageSafely,
  type UsageRecorder,
} from "@/modules/metering/service";

/**
 * Google Gemini Embeddings adapter (`gemini-embedding-001` via `batchEmbedContents`).
 *
 * Uses Matryoshka Representation Learning (MRL) truncated to 768 dimensions and
 * L2-normalized to unit length so pgvector cosine (`<=>`) and inner-product search
 * preserve direction geometry accurately while keeping storage & index memory lean.
 */

const API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
export const GEMINI_EMBEDDING_MODEL = "gemini-embedding-001";
export const GEMINI_EMBEDDING_DIMENSIONS = 768;
const DEFAULT_TIMEOUT_MS = 6_000;
const MAX_BATCH_SIZE = 100;

export interface GeminiEmbeddingsConfig {
  readonly apiKey: string;
  readonly model?: string;
  readonly dimensions?: number;
}

export interface GeminiEmbeddingsDeps {
  readonly fetch?: typeof globalThis.fetch;
  readonly metering?: UsageRecorder;
}

interface BatchEmbedResponse {
  readonly embeddings?: readonly {
    readonly values?: readonly unknown[];
  }[];
}

/** Unit-length L2 normalization required when truncating Matryoshka vectors. */
export function l2Normalize(values: readonly number[]): number[] {
  let sumSq = 0;
  for (const v of values) sumSq += v * v;
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 0) {
    return values.map(() => 0);
  }
  return values.map((v) => v / norm);
}

/** Rough token estimator (~4 chars/token) for metered embedding budget tracking. */
function estimateEmbeddingTokens(texts: readonly string[]): number {
  const chars = texts.reduce((sum, text) => sum + text.length, 0);
  return Math.max(1, Math.ceil(chars / 4));
}

export function resolveEmbeddingsApiKey(source: {
  readonly EMBEDDINGS_API_KEY?: string | undefined;
  readonly GEMINI_API_KEY?: string | undefined;
  readonly GOOGLE_GEMINI_API_KEY?: string | undefined;
}): string | undefined {
  return (
    source.EMBEDDINGS_API_KEY || source.GEMINI_API_KEY || source.GOOGLE_GEMINI_API_KEY || undefined
  );
}

export class GeminiEmbeddingsAdapter implements EmbeddingsPort {
  readonly dimensions: number;
  readonly #apiKey: string;
  readonly #model: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #metering: UsageRecorder;

  constructor(config: GeminiEmbeddingsConfig, deps: GeminiEmbeddingsDeps = {}) {
    if (!config.apiKey) {
      throw new InternalError(
        "GeminiEmbeddingsAdapter requires an API key (EMBEDDINGS_API_KEY or GEMINI_API_KEY).",
      );
    }

    this.#apiKey = config.apiKey;
    this.#model = config.model ?? GEMINI_EMBEDDING_MODEL;
    this.dimensions = config.dimensions ?? GEMINI_EMBEDDING_DIMENSIONS;
    this.#fetch = deps.fetch ?? globalThis.fetch;
    this.#metering = deps.metering ?? getMeteringService();
  }

  async embed(
    texts: readonly string[],
    options: EmbedOptions = {},
  ): Promise<readonly EmbeddingVector[]> {
    if (texts.length === 0) return [];

    const taskType: EmbeddingTaskType = options.taskType ?? "RETRIEVAL_DOCUMENT";
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const results: EmbeddingVector[] = [];

    for (let offset = 0; offset < texts.length; offset += MAX_BATCH_SIZE) {
      const slice = texts.slice(offset, offset + MAX_BATCH_SIZE);
      const batchVectors = await this.#embedBatch(slice, taskType, timeoutMs);
      results.push(...batchVectors);
    }

    return results;
  }

  async #embedBatch(
    texts: readonly string[],
    taskType: EmbeddingTaskType,
    timeoutMs: number,
  ): Promise<EmbeddingVector[]> {
    const modelResource = `models/${this.#model}`;
    const body = JSON.stringify({
      requests: texts.map((text) => ({
        model: modelResource,
        content: { parts: [{ text }] },
        taskType,
        outputDimensionality: this.dimensions,
      })),
    });

    const signal = AbortSignal.timeout(timeoutMs);
    const startedAt = Date.now();
    const estimatedTokens = estimateEmbeddingTokens(texts);

    let response: Response;
    try {
      response = await this.#fetch(
        `${API_BASE}/${encodeURIComponent(this.#model)}:batchEmbedContents`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": this.#apiKey,
          },
          body,
          signal,
        },
      );
    } catch (caught) {
      const isTimeout =
        caught instanceof Error && (caught.name === "TimeoutError" || caught.name === "AbortError");
      this.#meter({ units: 0, startedAt, status: "ERROR" });
      throw isTimeout
        ? new ProviderTimeoutError("The embeddings model did not respond in time.", {
            model: this.#model,
            durationMs: Date.now() - startedAt,
          })
        : new ProviderUnavailableError("The embeddings service is unavailable.", {
            model: this.#model,
          });
    }

    if (!response.ok) {
      this.#meter({ units: 0, startedAt, status: "ERROR" });
      throw new ProviderUnavailableError("The embeddings service rejected the request.", {
        model: this.#model,
        status: response.status,
      });
    }

    let payload: BatchEmbedResponse;
    try {
      payload = (await response.json()) as BatchEmbedResponse;
    } catch {
      this.#meter({ units: 0, startedAt, status: "ERROR" });
      throw new ProviderUnavailableError("The embeddings response was malformed JSON.", {
        model: this.#model,
      });
    }

    const rawEmbeddings = payload.embeddings;
    if (!Array.isArray(rawEmbeddings) || rawEmbeddings.length !== texts.length) {
      this.#meter({ units: 0, startedAt, status: "ERROR" });
      throw new ProviderUnavailableError("The embeddings count did not match input texts.", {
        model: this.#model,
      });
    }

    const vectors: EmbeddingVector[] = [];
    for (const entry of rawEmbeddings) {
      const nums = entry.values;
      if (
        !Array.isArray(nums) ||
        nums.length !== this.dimensions ||
        nums.some((n) => typeof n !== "number" || !Number.isFinite(n))
      ) {
        this.#meter({ units: 0, startedAt, status: "ERROR" });
        throw new ProviderUnavailableError("Embedding vector dimensionality mismatch.", {
          model: this.#model,
          expected: this.dimensions,
          received: Array.isArray(nums) ? nums.length : -1,
        });
      }

      vectors.push({
        values: l2Normalize(nums as number[]),
        model: `${this.#model}@${this.dimensions}`,
      });
    }

    this.#meter({ units: estimatedTokens, startedAt, status: "SUCCESS" });
    return vectors;
  }

  #meter(input: {
    readonly units: number;
    readonly startedAt: number;
    readonly status: "SUCCESS" | "ERROR";
  }): void {
    recordUsageSafely(this.#metering, {
      provider: "GOOGLE_GEMINI",
      operation: "gemini.embedding",
      units: input.units,
      latencyMs: Date.now() - input.startedAt,
      status: input.status,
      metadata: { model: this.#model, dimensions: this.dimensions },
    });
  }
}
