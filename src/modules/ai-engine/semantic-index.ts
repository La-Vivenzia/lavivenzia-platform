import { createHash } from "node:crypto";

import type { ExperienceDetail, ExperienceSummary } from "@/modules/discovery/ports";
import { CURATION_TRACK_LABELS } from "@/modules/discovery/curation";
import type { EmbeddingsPort, EmbeddingVector } from "@/ports/embeddings";

/**
 * Semantic embedding & offline concept index for La Vivenzia experiences.
 *
 * When a `GeminiEmbeddingsAdapter` (or compatible `EmbeddingsPort`) is wired,
 * experience documents are embedded once and cached by content hash — avoiding
 * duplicate API calls across turns — and matched against asymmetric `RETRIEVAL_QUERY`
 * vectors via unit-length cosine similarity.
 *
 * When running offline or without keys, curated concept-synonym clusters capture
 * English + Hinglish vibe similarity deterministically rather than falling back to
 * blind exact-word checks.
 */

export function buildExperienceDocument(
  experience: ExperienceSummary,
  detail?: Pick<ExperienceDetail, "description" | "inclusions" | "guestNotes"> | null,
): string {
  const parts = [
    experience.title,
    experience.categoryName ? `Category: ${experience.categoryName}` : null,
    `Location: ${[experience.city, experience.region].filter(Boolean).join(", ")}`,
    experience.summary,
    detail?.description ?? null,
    experience.curation
      ? `Mood track: ${CURATION_TRACK_LABELS[experience.curation.curationTrack]}`
      : null,
    experience.curation?.curatorSecret
      ? `Insider atmosphere: ${experience.curation.curatorSecret}`
      : null,
    experience.curation?.curatedPairing
      ? `Signature pairing: ${experience.curation.curatedPairing}`
      : null,
    experience.curation?.vipPerks.length
      ? `Privileges: ${experience.curation.vipPerks.join("; ")}`
      : null,
    detail?.inclusions.length ? `Includes: ${detail.inclusions.join("; ")}` : null,
  ];
  return parts.filter(Boolean).join("\n");
}

export function hashDocument(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Cosine similarity bounded cleanly to [-1, 1]. Returns 0 for mismatched or empty vectors. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 0) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

/**
 * Curated multilingual/Hinglish semantic concept clusters for fast offline fallback
 * and hybrid lexical augmentation.
 */
const CONCEPT_CLUSTERS: readonly (readonly string[])[] = [
  [
    "quiet",
    "calm",
    "calming",
    "peaceful",
    "tranquil",
    "sukoon",
    "shant",
    "whisper",
    "serene",
    "talk",
    "conversation",
    "intimate",
  ],
  [
    "romantic",
    "date",
    "anniversary",
    "candlelit",
    "couple",
    "intimate",
    "sunset",
    "lake",
    "twilight",
  ],
  [
    "beer",
    "craft beer",
    "craft brew",
    "microbrew",
    "brewery",
    "brewhouse",
    "brewpub",
    "pint",
    "draught",
    "taproom",
    "pale ale",
    "lager",
    "pini",
    "daaru",
  ],
  ["coffee", "espresso", "cafe", "roastery", "pour-over", "latte", "barista", "slow", "reading"],
  [
    "rooftop",
    "terrace",
    "alfresco",
    "open-air",
    "skyline",
    "cocktails",
    "sundowner",
    "garden",
    "courtyard",
  ],
  [
    "spa",
    "massage",
    "deep tissue",
    "aromatherapy",
    "reflexology",
    "sound healing",
    "stress",
    "exhausted",
    "bodywork",
  ],
  ["wellness", "relax", "relaxing", "unwind", "healing", "restorative", "mindful"],
  ["brunch", "breakfast", "sourdough", "bakery", "garden", "daytime", "morning"],
  [
    "dinner",
    "dining",
    "fine dining",
    "tasting",
    "chef",
    "gourmet",
    "sushi",
    "dimsum",
    "ramen",
    "barbecue",
    "grill",
  ],
  [
    "gaming",
    "arcade",
    "bowling",
    "vr",
    "virtual reality",
    "escape",
    "laser",
    "friends",
    "group",
    "fun",
    "celebration",
  ],
  [
    "pottery",
    "clay",
    "wheel",
    "ceramics",
    "workshop",
    "craft",
    "tactile",
    "artisan",
    "studio",
    "creative",
    "hands-on",
  ],
  ["luxury", "vip", "private", "exclusive", "curated", "connoisseur"],
];

function containsConceptTerm(haystack: string, needle: string): boolean {
  if (needle.length <= 4 && !needle.includes(" ")) {
    const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`, "i").test(haystack);
  }
  return haystack.includes(needle);
}

/** Concept-level soft overlap score in [0, 1] supporting synonyms and Hinglish terms. */
export function computeConceptOverlap(query: string, docText: string): number {
  const qLower = query.toLowerCase();
  const dLower = docText.toLowerCase();

  let matchedClusters = 0;
  let queryClusters = 0;

  for (const cluster of CONCEPT_CLUSTERS) {
    const qHits = cluster.some((word) => containsConceptTerm(qLower, word));
    if (!qHits) continue;
    queryClusters++;
    const dHits = cluster.filter((word) => containsConceptTerm(dLower, word)).length;
    if (dHits > 0) {
      matchedClusters += Math.min(1, 0.5 + dHits * 0.25);
    }
  }

  if (queryClusters === 0) return 0;
  return Math.min(1, matchedClusters / queryClusters);
}

interface CachedDoc {
  readonly contentHash: string;
  readonly vector: EmbeddingVector;
}

export interface SemanticExperienceStore {
  scoreExperiences(input: {
    readonly query: string;
    readonly experiences: readonly ExperienceSummary[];
    readonly precomputedVectors?: ReadonlyMap<string, readonly number[]>;
  }): Promise<ReadonlyMap<string, number>>;
}

const MAX_QUERY_CACHE = 250;

/**
 * Manages cached dense vectors (from PostgreSQL pgvector rows and incremental live
 * Gemini embeddings) with deterministic concept-cluster fallback when embeddings
 * are unavailable or time out.
 */
export class InMemorySemanticIndex implements SemanticExperienceStore {
  readonly #docs = new Map<string, CachedDoc>();
  readonly #queries = new Map<string, EmbeddingVector>();
  readonly #embeddings: EmbeddingsPort | null;

  constructor(embeddings: EmbeddingsPort | null = null) {
    this.#embeddings = embeddings;
  }

  seed(
    entries: ReadonlyMap<
      string,
      { readonly contentHash: string; readonly vector: EmbeddingVector }
    >,
  ): void {
    for (const [id, entry] of entries) {
      this.#docs.set(id, entry);
    }
  }

  async scoreExperiences(input: {
    readonly query: string;
    readonly experiences: readonly ExperienceSummary[];
    readonly precomputedVectors?: ReadonlyMap<string, readonly number[]>;
  }): Promise<ReadonlyMap<string, number>> {
    const scores = new Map<string, number>();
    const documents = new Map<string, string>();
    for (const exp of input.experiences) {
      documents.set(exp.id, buildExperienceDocument(exp));
    }

    // Seed any precomputed pgvector rows passed from PostgreSQL.
    if (input.precomputedVectors) {
      for (const [id, values] of input.precomputedVectors) {
        const doc = documents.get(id);
        if (!doc || values.length === 0) continue;
        this.#docs.set(id, {
          contentHash: hashDocument(doc),
          vector: { values, model: `pgvector@${values.length}` },
        });
      }
    }

    if (!this.#embeddings || !input.query.trim()) {
      for (const exp of input.experiences) {
        scores.set(exp.id, computeConceptOverlap(input.query, documents.get(exp.id)!));
      }
      return scores;
    }

    try {
      const queryVec = await this.#embedQuery(input.query);
      const missing: { readonly id: string; readonly hash: string; readonly text: string }[] = [];

      for (const exp of input.experiences) {
        const text = documents.get(exp.id)!;
        const hash = hashDocument(text);
        const cached = this.#docs.get(exp.id);
        if (!cached || cached.contentHash !== hash) {
          missing.push({ id: exp.id, hash, text });
        }
      }

      if (missing.length > 0) {
        const embedded = await this.#embeddings.embed(
          missing.map((m) => m.text),
          { taskType: "RETRIEVAL_DOCUMENT", timeoutMs: 2_500 },
        );
        missing.forEach((item, index) => {
          const vector = embedded[index];
          if (vector) {
            this.#docs.set(item.id, { contentHash: item.hash, vector });
          }
        });
      }

      for (const exp of input.experiences) {
        const docText = documents.get(exp.id)!;
        const docVec = this.#docs.get(exp.id)?.vector.values;
        const dense = docVec ? Math.max(0, cosineSimilarity(queryVec.values, docVec)) : 0;
        const concept = computeConceptOverlap(input.query, docText);
        scores.set(exp.id, Math.min(1, dense * 0.78 + concept * 0.22));
      }
      return scores;
    } catch {
      // Fallback cleanly to offline concept scoring so a transient API issue never degrades search to 500.
      for (const exp of input.experiences) {
        scores.set(exp.id, computeConceptOverlap(input.query, documents.get(exp.id)!));
      }
      return scores;
    }
  }

  async #embedQuery(query: string): Promise<EmbeddingVector> {
    const key = query.trim().toLowerCase();
    const hit = this.#queries.get(key);
    if (hit) {
      this.#queries.delete(key);
      this.#queries.set(key, hit);
      return hit;
    }

    const [vector] = await this.#embeddings!.embed([query], {
      taskType: "RETRIEVAL_QUERY",
      timeoutMs: 1_800,
    });
    if (!vector) throw new Error("Empty query embedding returned");

    this.#queries.set(key, vector);
    if (this.#queries.size > MAX_QUERY_CACHE) {
      const oldest = this.#queries.keys().next().value;
      if (oldest !== undefined) this.#queries.delete(oldest);
    }
    return vector;
  }
}
