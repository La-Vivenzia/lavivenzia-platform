import { describe, expect, it, vi } from "vitest";

import {
  GEMINI_EMBEDDING_DIMENSIONS,
  GEMINI_EMBEDDING_MODEL,
  GeminiEmbeddingsAdapter,
  createEmbeddingsAdapter,
  l2Normalize,
} from "@/adapters/embeddings";
import { ProviderTimeoutError, ProviderUnavailableError } from "@/lib/errors";
import type { UsageRecorder } from "@/modules/metering/service";
import type { RecordUsageInput } from "@/modules/metering/types";

function mockMeter(): UsageRecorder & { events: RecordUsageInput[] } {
  const events: RecordUsageInput[] = [];
  return {
    events,
    record: (input) => {
      events.push(input);
      return null;
    },
  };
}

function unnormalizedVector(scale = 3): number[] {
  return Array.from({ length: GEMINI_EMBEDDING_DIMENSIONS }, (_, idx) =>
    idx === 0 ? scale : idx === 1 ? 4 : 0,
  );
}

describe("GeminiEmbeddingsAdapter", () => {
  it("resolves cleanly from environment keys", () => {
    expect(createEmbeddingsAdapter({})).toBeNull();
    expect(createEmbeddingsAdapter({ GEMINI_API_KEY: "gem-test" })).toBeInstanceOf(
      GeminiEmbeddingsAdapter,
    );
    expect(
      createEmbeddingsAdapter({ EMBEDDINGS_PROVIDER: "openai", GEMINI_API_KEY: "gem-test" }),
    ).toBeNull();
  });

  it("embeds batches with taskType, outputDimensionality 768, x-goog-api-key, and L2 normalization", async () => {
    const raw = unnormalizedVector(3);
    const fetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(JSON.stringify({ embeddings: [{ values: raw }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    );
    const metering = mockMeter();
    const adapter = new GeminiEmbeddingsAdapter({ apiKey: "gem-secret" }, { fetch, metering });

    const vectors = await adapter.embed(["quiet rooftop jazz"], { taskType: "RETRIEVAL_QUERY" });
    expect(vectors).toHaveLength(1);
    expect(vectors[0]!.model).toBe(`${GEMINI_EMBEDDING_MODEL}@${GEMINI_EMBEDDING_DIMENSIONS}`);

    // Norm of 3-4-0 vector is 5 -> first two normalized entries are 0.6 and 0.8.
    expect(vectors[0]!.values[0]).toBeCloseTo(0.6, 5);
    expect(vectors[0]!.values[1]).toBeCloseTo(0.8, 5);
    const norm = Math.sqrt(vectors[0]!.values.reduce((s, v) => s + v * v, 0));
    expect(norm).toBeCloseTo(1, 5);

    const [url, init] = fetch.mock.calls[0]!;
    expect(String(url)).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_EMBEDDING_MODEL}:batchEmbedContents`,
    );
    expect(String(url)).not.toContain("gem-secret");
    expect((init!.headers as Record<string, string>)["x-goog-api-key"]).toBe("gem-secret");
    expect(JSON.parse(init!.body as string)).toEqual({
      requests: [
        {
          model: `models/${GEMINI_EMBEDDING_MODEL}`,
          content: { parts: [{ text: "quiet rooftop jazz" }] },
          taskType: "RETRIEVAL_QUERY",
          outputDimensionality: GEMINI_EMBEDDING_DIMENSIONS,
        },
      ],
    });

    expect(metering.events).toHaveLength(1);
    expect(metering.events[0]).toMatchObject({
      provider: "GOOGLE_GEMINI",
      operation: "gemini.embedding",
      status: "SUCCESS",
    });
  });

  it("handles zero vectors safely in l2Normalize", () => {
    expect(l2Normalize([0, 0, 0])).toEqual([0, 0, 0]);
  });

  it("throws typed timeout/unavailable errors and meters failures", async () => {
    const abortErr = Object.assign(new Error("aborted"), { name: "TimeoutError" });
    const failingFetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw abortErr;
    });
    const metering = mockMeter();
    const adapter = new GeminiEmbeddingsAdapter(
      { apiKey: "gem-secret" },
      { fetch: failingFetch, metering },
    );

    await expect(adapter.embed(["hello"])).rejects.toBeInstanceOf(ProviderTimeoutError);
    expect(metering.events[0]!.status).toBe("ERROR");

    const badStatusFetch = vi.fn<typeof globalThis.fetch>(
      async () => new Response("nope", { status: 503 }),
    );
    const adapter2 = new GeminiEmbeddingsAdapter(
      { apiKey: "gem-secret" },
      { fetch: badStatusFetch, metering },
    );
    await expect(adapter2.embed(["hello"])).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});
