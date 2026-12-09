-- CreateEnum
CREATE TYPE "ConciergeRequestStatus" AS ENUM ('REQUESTED', 'CONFIRMING', 'CONFIRMED_AT_VENUE', 'DECLINED', 'CANCELLED', 'COMPLETED');

-- CreateTable
CREATE TABLE "concierge_requests" (
    "id" UUID NOT NULL,
    "reference" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "source_type" TEXT NOT NULL,
    "plan_share_code" TEXT,
    "patron_name" TEXT NOT NULL,
    "patron_phone" TEXT,
    "requested_date" TIMESTAMPTZ(3) NOT NULL,
    "preferred_window" TEXT NOT NULL,
    "guest_count" INTEGER NOT NULL,
    "estimated_total_minor" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'INR',
    "special_notes" TEXT,
    "status" "ConciergeRequestStatus" NOT NULL DEFAULT 'REQUESTED',
    "ops_confirmation_ref" TEXT,
    "ops_table_note" TEXT,
    "confirmed_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "concierge_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "concierge_request_stops" (
    "id" UUID NOT NULL,
    "request_id" UUID NOT NULL,
    "step_order" INTEGER NOT NULL,
    "experience_id" UUID NOT NULL,
    "experience_slug" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "unit_price_minor" INTEGER NOT NULL,
    "pricing_unit" "pricing_unit" NOT NULL,

    CONSTRAINT "concierge_request_stops_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "concierge_requests_reference_key" ON "concierge_requests"("reference");

-- CreateIndex
CREATE INDEX "concierge_requests_user_id_created_at_idx" ON "concierge_requests"("user_id", "created_at");

-- CreateIndex
CREATE INDEX "concierge_requests_status_created_at_idx" ON "concierge_requests"("status", "created_at");

-- CreateIndex
CREATE INDEX "concierge_request_stops_experience_id_idx" ON "concierge_request_stops"("experience_id");

-- CreateIndex
CREATE UNIQUE INDEX "concierge_request_stops_request_id_step_order_key" ON "concierge_request_stops"("request_id", "step_order");

-- AddForeignKey
ALTER TABLE "concierge_requests" ADD CONSTRAINT "concierge_requests_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "concierge_request_stops" ADD CONSTRAINT "concierge_request_stops_request_id_fkey" FOREIGN KEY ("request_id") REFERENCES "concierge_requests"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "concierge_request_stops" ADD CONSTRAINT "concierge_request_stops_experience_id_fkey" FOREIGN KEY ("experience_id") REFERENCES "experiences"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddCheckConstraint
ALTER TABLE "concierge_requests" ADD CONSTRAINT "concierge_requests_source_type_check" CHECK ("source_type" IN ('single_experience', 'evening_plan'));

-- AddCheckConstraint
ALTER TABLE "concierge_requests" ADD CONSTRAINT "concierge_requests_guest_count_check" CHECK ("guest_count" >= 1);

-- AddCheckConstraint
ALTER TABLE "concierge_requests" ADD CONSTRAINT "concierge_requests_estimated_total_check" CHECK ("estimated_total_minor" >= 0);

-- AddCheckConstraint
ALTER TABLE "concierge_request_stops" ADD CONSTRAINT "concierge_request_stops_step_order_check" CHECK ("step_order" IN (1, 2));

-- AddCheckConstraint
ALTER TABLE "concierge_request_stops" ADD CONSTRAINT "concierge_request_stops_unit_price_check" CHECK ("unit_price_minor" >= 0);
