-- Migration: 20261118020000_vrl_outbox_voucher_id_unique
-- Description: Enforce full-table unique constraint on vrl.vrl_outbox_items(voucher_id) for C13-B idempotency
-- Author: Engineering (LA-12 Phase 2 Sprint 4 C13-B)
-- Execution Status: REVIEWED & PRODUCTION-READY (Two-Stage DBA Rollout / Idempotent DDL)

-- ============================================================================
-- OPERATIONAL ROLLOUT PLAYBOOK: HIGH-VOLUME PRODUCTION DEPLOYMENT
-- ============================================================================
-- In high-traffic production PostgreSQL environments, executing ALTER TABLE ADD CONSTRAINT UNIQUE
-- directly acquires an ACCESS EXCLUSIVE lock on vrl.vrl_outbox_items, blocking concurrent reads
-- and writes for the duration of the index build.
--
-- Furthermore, PostgreSQL strictly prohibits CREATE INDEX CONCURRENTLY within an active
-- transaction block (and Prisma CLI wraps migrations in transactions).
--
-- Therefore, production deployment follows this safe two-stage DBA operational procedure:
--
-- ----------------------------------------------------------------------------
-- STAGE 0: PREFLIGHT DUPLICATE AUDIT (DBA READ QUERY)
-- ----------------------------------------------------------------------------
-- Run before creating the index to verify zero existing duplicate voucher IDs:
--
--   SELECT voucher_id, COUNT(*)
--   FROM "vrl"."vrl_outbox_items"
--   GROUP BY voucher_id
--   HAVING COUNT(*) > 1;
--
-- If any rows are returned, investigate application logs and deduplicate before proceeding.
--
-- ----------------------------------------------------------------------------
-- STAGE 1: NON-BLOCKING CONCURRENT INDEX CREATION (OUTSIDE TRANSACTION BLOCK)
-- ----------------------------------------------------------------------------
-- Connect to the target production database via psql (autocommit mode, no active transaction):
--
--   CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "uq_vrl_outbox_voucher_id"
--   ON "vrl"."vrl_outbox_items"("voucher_id");
--
-- Verification & Failure Recovery:
-- Inspect index validity in pg_index:
--
--   SELECT i.relname AS index_name, idx.indisvalid, idx.indisready
--   FROM pg_index idx
--   JOIN pg_class i ON i.oid = idx.indexrelid
--   JOIN pg_namespace n ON n.oid = i.relnamespace
--   WHERE n.nspname = 'vrl' AND i.relname = 'uq_vrl_outbox_voucher_id';
--
-- If indisvalid is FALSE (failed concurrent index build due to deadlock, lock timeout, or conflict):
--   DROP INDEX CONCURRENTLY IF EXISTS "vrl"."uq_vrl_outbox_voucher_id";
--   -- Investigate concurrent blocking transactions and re-run Stage 1.
--
-- ----------------------------------------------------------------------------
-- STAGE 2: ATTACH UNIQUE CONSTRAINT USING EXISTING INDEX (SUB-MILLISECOND DDL)
-- ----------------------------------------------------------------------------
-- Once the index is valid (indisvalid = true), attach it as an official table constraint:
--
--   ALTER TABLE "vrl"."vrl_outbox_items"
--   ADD CONSTRAINT "uq_vrl_outbox_voucher_id"
--   UNIQUE USING INDEX "uq_vrl_outbox_voucher_id";
--
-- This operation does not rebuild the index; it takes only a brief catalog lock.
--
-- ----------------------------------------------------------------------------
-- STAGE 3: PRISMA MIGRATION HISTORY RECONCILIATION
-- ----------------------------------------------------------------------------
-- To register this migration in the _prisma_migrations ledger without re-running DDL:
--
--   npx prisma migrate resolve --applied 20261118020000_vrl_outbox_voucher_id_unique
--
-- ============================================================================
-- AUTOMATED CI / DEV / TEST FALLBACK (IDEMPOTENT EXECUTABLE DDL)
-- ============================================================================
-- When applied in environments without manual DBA intervention (such as local development,
-- CI pipelines, or test databases where volume is small and ACCESS EXCLUSIVE is acceptable),
-- or if `prisma migrate deploy` is accidentally invoked after Stage 2, the block below
-- checks pg_constraint first to guarantee idempotency and avoid duplicate constraint errors.

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'uq_vrl_outbox_voucher_id'
      AND connamespace = 'vrl'::regnamespace
  ) THEN
    ALTER TABLE "vrl"."vrl_outbox_items"
    ADD CONSTRAINT "uq_vrl_outbox_voucher_id"
    UNIQUE ("voucher_id");
  END IF;
END $$;
