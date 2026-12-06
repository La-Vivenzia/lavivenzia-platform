-- CreateTable
CREATE TABLE "experience_embeddings" (
    "experience_id" UUID NOT NULL,
    "model" TEXT NOT NULL,
    "content_hash" TEXT NOT NULL,
    "embedding" vector(768) NOT NULL,
    "sensory_tags" JSONB,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "experience_embeddings_pkey" PRIMARY KEY ("experience_id")
);

-- CreateTable
CREATE TABLE "ai_recommendation_events" (
    "id" UUID NOT NULL,
    "surface" TEXT NOT NULL,
    "patron_id" TEXT NOT NULL,
    "query_text" TEXT NOT NULL,
    "intent_json" JSONB,
    "candidate_slugs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "chosen_slugs" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "outcome" TEXT NOT NULL,
    "acted_slug" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_recommendation_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ai_ranking_profiles" (
    "id" TEXT NOT NULL,
    "weights" JSONB NOT NULL,
    "sample_count" INTEGER NOT NULL DEFAULT 0,
    "ndcg_estimate" DOUBLE PRECISION,
    "calibrated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_ranking_profiles_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "experience_embeddings_hnsw_idx" ON "experience_embeddings" USING hnsw ("embedding" vector_cosine_ops);

-- CreateIndex
CREATE INDEX "ai_recommendation_events_surface_outcome_created_at_idx" ON "ai_recommendation_events"("surface", "outcome", "created_at");

-- CreateIndex
CREATE INDEX "ai_recommendation_events_patron_id_created_at_idx" ON "ai_recommendation_events"("patron_id", "created_at");

-- AddForeignKey
ALTER TABLE "experience_embeddings" ADD CONSTRAINT "experience_embeddings_experience_id_fkey" FOREIGN KEY ("experience_id") REFERENCES "experiences"("id") ON DELETE CASCADE ON UPDATE CASCADE;
