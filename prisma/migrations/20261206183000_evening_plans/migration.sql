-- CreateTable
CREATE TABLE "evening_plans" (
    "id" UUID NOT NULL,
    "share_code" TEXT NOT NULL,
    "user_id" UUID,
    "title" TEXT NOT NULL,
    "preferences" JSONB NOT NULL,
    "stop_slugs" TEXT[],
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "evening_plans_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "evening_plan_reactions" (
    "id" UUID NOT NULL,
    "plan_id" UUID NOT NULL,
    "voter_name" TEXT NOT NULL,
    "reaction" TEXT NOT NULL,
    "note" TEXT,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "evening_plan_reactions_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "evening_plans_share_code_key" ON "evening_plans"("share_code");

-- CreateIndex
CREATE INDEX "evening_plans_user_id_idx" ON "evening_plans"("user_id");

-- CreateIndex
CREATE INDEX "evening_plan_reactions_plan_id_idx" ON "evening_plan_reactions"("plan_id");

-- AddForeignKey
ALTER TABLE "evening_plans" ADD CONSTRAINT "evening_plans_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "evening_plan_reactions" ADD CONSTRAINT "evening_plan_reactions_plan_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "evening_plans"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddCheckConstraint
ALTER TABLE "evening_plan_reactions" ADD CONSTRAINT "evening_plan_reactions_reaction_check" CHECK ("reaction" IN ('approved', 'swap_suggested'));
