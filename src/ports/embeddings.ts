/**
 * Embeddings port.
 *
 * Uses 768-dimensional Matryoshka-normalized embeddings (`gemini-embedding-001`
 * per ADR-0007) for hybrid pgvector similarity search and patron taste learning.
 */

export type EmbeddingTaskType = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY" | "SEMANTIC_SIMILARITY";

export interface EmbedOptions {
  readonly taskType?: EmbeddingTaskType;
  readonly timeoutMs?: number;
}

export interface EmbeddingVector {
  readonly values: readonly number[];
  /** Model identifier, persisted alongside the vector so re-embedding on a
   *  provider change can be done incrementally rather than as a full rebuild. */
  readonly model: string;
}

export interface EmbeddingsPort {
  /** Dimension of the vectors this provider emits (768 for pgvector HNSW). */
  readonly dimensions: number;

  embed(texts: readonly string[], options?: EmbedOptions): Promise<readonly EmbeddingVector[]>;
}
