-- CreateTable: door_device_lockouts
CREATE TABLE "public"."door_device_lockouts" (
    "device_id" VARCHAR(128) NOT NULL,
    "failed_attempts" INTEGER NOT NULL DEFAULT 0,
    "locked_until" TIMESTAMPTZ(3),
    "last_attempt_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "door_device_lockouts_pkey" PRIMARY KEY ("device_id")
);

-- CreateTable: door_shift_sessions
CREATE TABLE "public"."door_shift_sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "token_hash" VARCHAR(64) NOT NULL,
    "device_id" VARCHAR(128) NOT NULL,
    "host_id" UUID NOT NULL,
    "issued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,
    "is_revoked" BOOLEAN NOT NULL DEFAULT false,
    "revoked_at" TIMESTAMPTZ(3),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "door_shift_sessions_pkey" PRIMARY KEY ("id")
);

-- Indexes
CREATE UNIQUE INDEX "door_shift_sessions_token_hash_key" ON "public"."door_shift_sessions"("token_hash");
CREATE INDEX "door_shift_sessions_device_id_is_revoked_idx" ON "public"."door_shift_sessions"("device_id", "is_revoked");
CREATE INDEX "door_shift_sessions_expires_at_idx" ON "public"."door_shift_sessions"("expires_at");

-- AddForeignKey
ALTER TABLE "public"."door_shift_sessions" ADD CONSTRAINT "door_shift_sessions_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "public"."hosts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
