-- CreateTable: door_host_auth_failures
CREATE TABLE "public"."door_host_auth_failures" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "host_id" UUID NOT NULL,
    "device_id" VARCHAR(128) NOT NULL,
    "attempted_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "door_host_auth_failures_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "door_host_auth_failures_host_id_attempted_at_idx" ON "public"."door_host_auth_failures"("host_id", "attempted_at" DESC);

-- AddForeignKey
ALTER TABLE "public"."door_host_auth_failures" ADD CONSTRAINT "door_host_auth_failures_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
