-- ==============================================================================
-- LA-12 Phase 2 Sprint 4: Durable KMS Key Registry Migration
-- Target: PostgreSQL 16 (Forward-only, versioned migration)
-- ==============================================================================

-- 1. Create Enum for KMS Key Status
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'kms_key_status') THEN
        CREATE TYPE "public"."kms_key_status" AS ENUM ('PROVISIONING', 'ACTIVE', 'ROTATED', 'REVOKED');
    END IF;
END $$;

-- 2. Create Table for KMS Key Registry
CREATE TABLE IF NOT EXISTS "public"."kms_key_records" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "kid" VARCHAR(255) NOT NULL,
    "kms_arn" VARCHAR(512) NOT NULL,
    "key_spec" VARCHAR(64) NOT NULL DEFAULT 'ECC_NIST_EDWARDS25519',
    "signing_algorithm" VARCHAR(64) NOT NULL DEFAULT 'ED25519_SHA_512',
    "public_key_spki" TEXT,
    "public_key_raw" TEXT,
    "public_key_fingerprint" VARCHAR(128),
    "status" "public"."kms_key_status" NOT NULL DEFAULT 'ACTIVE',
    "is_active" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activated_at" TIMESTAMPTZ(3),
    "rotated_at" TIMESTAMPTZ(3),
    "revoked_at" TIMESTAMPTZ(3),
    "revocation_reason" TEXT,
    "updated_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "kms_key_records_pkey" PRIMARY KEY ("id")
);

-- 3. Unique Index on kid (Prevents duplicate kid assignment)
CREATE UNIQUE INDEX IF NOT EXISTS "kms_key_records_kid_key" ON "public"."kms_key_records"("kid");

-- 4. Partial Unique Index on is_active: Strictly guarantees at most ONE active signing key across the database
CREATE UNIQUE INDEX IF NOT EXISTS "idx_kms_key_records_single_active" ON "public"."kms_key_records"("is_active") WHERE "is_active" = true;

-- 5. Performance Indexes
CREATE INDEX IF NOT EXISTS "kms_key_records_status_idx" ON "public"."kms_key_records"("status");
CREATE INDEX IF NOT EXISTS "kms_key_records_is_active_idx" ON "public"."kms_key_records"("is_active");
