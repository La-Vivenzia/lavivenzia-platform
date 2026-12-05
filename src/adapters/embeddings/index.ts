import type { EmbeddingsPort, EmbeddingVector } from "@/ports/embeddings";
import { NotImplementedError } from "@/lib/errors";
import { GeminiEmbeddingsAdapter, resolveEmbeddingsApiKey } from "@/adapters/embeddings/gemini";

export {
  GEMINI_EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_MODEL,
  GeminiEmbeddingsAdapter,
  l2Normalize,
  resolveEmbeddingsApiKey,
} from "@/adapters/embeddings/gemini";

/**
 * Fallback placeholder used only when no embeddings API key is configured.
 */
export class UnconfiguredEmbeddingsAdapter implements EmbeddingsPort {
  get dimensions(): number {
    throw new NotImplementedError(
      "No embeddings API key is configured (set EMBEDDINGS_API_KEY or GEMINI_API_KEY).",
    );
  }

  embed(_texts: readonly string[]): Promise<readonly EmbeddingVector[]> {
    throw new NotImplementedError(
      "No embeddings API key is configured (set EMBEDDINGS_API_KEY or GEMINI_API_KEY).",
    );
  }
}

/** Resolve the active embeddings adapter when credentials exist, or null cleanly. */
export function createEmbeddingsAdapter(source: {
  readonly EMBEDDINGS_PROVIDER?: string | undefined;
  readonly EMBEDDINGS_API_KEY?: string | undefined;
  readonly GEMINI_API_KEY?: string | undefined;
  readonly GOOGLE_GEMINI_API_KEY?: string | undefined;
}): EmbeddingsPort | null {
  const apiKey = resolveEmbeddingsApiKey(source);
  if (!apiKey) return null;

  const provider = (source.EMBEDDINGS_PROVIDER ?? "gemini").trim().toLowerCase();
  if (provider !== "gemini") return null;

  return new GeminiEmbeddingsAdapter({ apiKey });
}
