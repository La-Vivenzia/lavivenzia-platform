-- ==============================================================================
-- LA-12 Phase 2 Sprint 4: VRL Option C Dedicated Schema & Voucher Replacement Migration
-- Target: PostgreSQL 16 (Forward-only, versioned migration)
-- ==============================================================================

-- 1. Create Dedicated VRL Schema
CREATE SCHEMA IF NOT EXISTS "vrl";

-- 2. Drop old public VRL tables if previously created in public
DROP TABLE IF EXISTS "public"."vrl_snapshot_memberships" CASCADE;
DROP TABLE IF EXISTS "public"."vrl_outbox_items" CASCADE;
DROP TABLE IF EXISTS "public"."vrl_reservations" CASCADE;
DROP TABLE IF EXISTS "public"."vrl_host_states" CASCADE;

-- 3. Voucher Model Modernization (Predecessor / Successor & Active Partial Unique Index)
-- Drop existing single-voucher-per-booking unique index
DROP INDEX IF EXISTS "public"."vouchers_booking_id_key";

-- Add predecessor/successor columns and constraints to public.vouchers
ALTER TABLE "public"."vouchers"
    ADD COLUMN IF NOT EXISTS "replaces_voucher_id" UUID,
    ADD COLUMN IF NOT EXISTS "replaced_by_voucher_id" UUID;

-- Ensure replacement pointers are strictly unique (no converging or diverging replacement branches)
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_vouchers_replaces_voucher_id') THEN
        ALTER TABLE "public"."vouchers"
            ADD CONSTRAINT "uq_vouchers_replaces_voucher_id" UNIQUE ("replaces_voucher_id");
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_vouchers_replaced_by_voucher_id') THEN
        ALTER TABLE "public"."vouchers"
            ADD CONSTRAINT "uq_vouchers_replaced_by_voucher_id" UNIQUE ("replaced_by_voucher_id");
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_vouchers_no_self_replace') THEN
        ALTER TABLE "public"."vouchers"
            ADD CONSTRAINT "chk_vouchers_no_self_replace"
            CHECK (replaces_voucher_id IS NULL OR replaces_voucher_id != id);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_vouchers_no_self_replaced_by') THEN
        ALTER TABLE "public"."vouchers"
            ADD CONSTRAINT "chk_vouchers_no_self_replaced_by"
            CHECK (replaced_by_voucher_id IS NULL OR replaced_by_voucher_id != id);
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vouchers_replaces_voucher') THEN
        ALTER TABLE "public"."vouchers"
            ADD CONSTRAINT "fk_vouchers_replaces_voucher"
            FOREIGN KEY ("replaces_voucher_id") REFERENCES "public"."vouchers"("id") ON DELETE RESTRICT;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vouchers_replaced_by_voucher') THEN
        ALTER TABLE "public"."vouchers"
            ADD CONSTRAINT "fk_vouchers_replaced_by_voucher"
            FOREIGN KEY ("replaced_by_voucher_id") REFERENCES "public"."vouchers"("id") ON DELETE RESTRICT;
    END IF;
END $$;

-- Create partial unique index: Exactly ONE active (ISSUED) voucher per booking
CREATE UNIQUE INDEX IF NOT EXISTS "uq_active_voucher_per_booking"
ON "public"."vouchers" ("booking_id")
WHERE status = 'ISSUED';

-- Standard non-unique index on booking_id for fast history lookups
CREATE INDEX IF NOT EXISTS "idx_vouchers_booking_id"
ON "public"."vouchers" ("booking_id");

-- Same-Booking Replacement Enforcement Trigger
CREATE OR REPLACE FUNCTION "public"."trg_enforce_voucher_same_booking_replacement"()
RETURNS TRIGGER AS $$
DECLARE
    v_predecessor_booking_id UUID;
    v_successor_booking_id UUID;
BEGIN
    IF NEW.replaces_voucher_id IS NOT NULL THEN
        SELECT booking_id INTO v_predecessor_booking_id
        FROM "public"."vouchers"
        WHERE id = NEW.replaces_voucher_id;

        IF v_predecessor_booking_id IS NULL THEN
            RAISE EXCEPTION 'Predecessor voucher % does not exist.', NEW.replaces_voucher_id
                USING ERRCODE = '23503';
        END IF;

        IF v_predecessor_booking_id != NEW.booking_id THEN
            RAISE EXCEPTION 'Voucher replacement must belong to the same booking. Current booking: %, Predecessor booking: %',
                NEW.booking_id, v_predecessor_booking_id
                USING ERRCODE = '23514';
        END IF;
    END IF;

    IF NEW.replaced_by_voucher_id IS NOT NULL THEN
        SELECT booking_id INTO v_successor_booking_id
        FROM "public"."vouchers"
        WHERE id = NEW.replaced_by_voucher_id;

        IF v_successor_booking_id IS NOT NULL AND v_successor_booking_id != NEW.booking_id THEN
            RAISE EXCEPTION 'Successor voucher must belong to the same booking. Current booking: %, Successor booking: %',
                NEW.booking_id, v_successor_booking_id
                USING ERRCODE = '23514';
        END IF;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS "trg_voucher_same_booking_check" ON "public"."vouchers";
CREATE TRIGGER "trg_voucher_same_booking_check"
BEFORE INSERT OR UPDATE OF replaces_voucher_id, replaced_by_voucher_id, booking_id ON "public"."vouchers"
FOR EACH ROW
EXECUTE FUNCTION "public"."trg_enforce_voucher_same_booking_replacement"();

-- 4. Create Tables in Dedicated Schema "vrl"

-- 4.1 Host VRL State (Rank 2 Lock Gate)
CREATE TABLE IF NOT EXISTS "vrl"."vrl_host_states" (
    host_id UUID PRIMARY KEY REFERENCES "public"."hosts"("id") ON DELETE RESTRICT,
    current_published_version INTEGER NOT NULL DEFAULT 0,
    last_published_at TIMESTAMPTZ,
    active_reservation_id UUID,
    active_reservation_expires_at TIMESTAMPTZ,
    fencing_token INTEGER NOT NULL DEFAULT 1
);

-- 4.2 VRL Reservations (Rank 3 Lock)
CREATE TABLE IF NOT EXISTS "vrl"."vrl_reservations" (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    host_id UUID NOT NULL REFERENCES "public"."hosts"("id") ON DELETE RESTRICT,
    allocated_version INTEGER NOT NULL,
    fencing_token INTEGER NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'RESERVED',
    worker_id TEXT NOT NULL,
    is_frozen BOOLEAN NOT NULL DEFAULT FALSE,
    frozen_at TIMESTAMPTZ,
    frozen_membership_digest TEXT,
    payload_json TEXT,
    signature_bytes BYTEA,
    kms_key_arn TEXT,
    published_at TIMESTAMPTZ,
    abandoned_at TIMESTAMPTZ,
    abandoned_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT chk_vrl_res_status CHECK (status IN ('RESERVED', 'COMMITTED', 'ABANDONED'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_vrl_res_host_version
ON "vrl"."vrl_reservations" (host_id, allocated_version)
WHERE status != 'ABANDONED';

-- Cross-table FK from vrl_host_states to vrl_reservations
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_vrl_host_state_active_res') THEN
        ALTER TABLE "vrl"."vrl_host_states"
        ADD CONSTRAINT fk_vrl_host_state_active_res
        FOREIGN KEY (active_reservation_id) REFERENCES "vrl"."vrl_reservations"(id) ON DELETE SET NULL;
    END IF;
END $$;

-- 4.3 VRL Revocation Outbox (Rank 4 Lock)
CREATE TABLE IF NOT EXISTS "vrl"."vrl_outbox_items" (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    host_id UUID NOT NULL REFERENCES "public"."hosts"("id") ON DELETE RESTRICT,
    voucher_id UUID NOT NULL REFERENCES "public"."vouchers"("id") ON DELETE RESTRICT,
    reservation_id UUID REFERENCES "vrl"."vrl_reservations"("id") ON DELETE SET NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    revoked_at TIMESTAMPTZ NOT NULL,
    reason TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    published_at TIMESTAMPTZ,
    CONSTRAINT chk_vrl_outbox_status CHECK (status IN ('PENDING', 'CLAIMED', 'PUBLISHED'))
);

CREATE INDEX IF NOT EXISTS idx_vrl_outbox_pending
ON "vrl"."vrl_outbox_items" (host_id, status) WHERE status = 'PENDING';

CREATE INDEX IF NOT EXISTS idx_vrl_outbox_claimed
ON "vrl"."vrl_outbox_items" (reservation_id, status) WHERE status = 'CLAIMED';

-- 4.4 VRL Snapshot Memberships (Append-Only Ledger)
CREATE TABLE IF NOT EXISTS "vrl"."vrl_snapshot_memberships" (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    reservation_id UUID NOT NULL REFERENCES "vrl"."vrl_reservations"("id") ON DELETE RESTRICT,
    voucher_id UUID NOT NULL REFERENCES "public"."vouchers"("id") ON DELETE RESTRICT,
    revoked_at TIMESTAMPTZ NOT NULL,
    reason TEXT NOT NULL,
    item_digest TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT uq_vrl_membership UNIQUE (reservation_id, voucher_id)
);

CREATE INDEX IF NOT EXISTS idx_vrl_membership_res
ON "vrl"."vrl_snapshot_memberships" (reservation_id);

-- 5. Immutability & Freeze Triggers in Schema "vrl"

-- Trigger 1: Freeze Guard on INSERT
CREATE OR REPLACE FUNCTION "vrl"."trg_vrl_snapshot_membership_freeze_guard"()
RETURNS TRIGGER
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    v_is_frozen BOOLEAN;
BEGIN
    SELECT is_frozen INTO v_is_frozen
    FROM "vrl"."vrl_reservations"
    WHERE id = NEW.reservation_id
    FOR SHARE;

    IF v_is_frozen IS TRUE THEN
        RAISE EXCEPTION 'VRL Reservation % is already frozen. Insertion is strictly prohibited.',
            NEW.reservation_id USING ERRCODE = '55000';
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_vrl_snapshot_membership_insert_guard ON "vrl"."vrl_snapshot_memberships";
CREATE TRIGGER trg_vrl_snapshot_membership_insert_guard
BEFORE INSERT ON "vrl"."vrl_snapshot_memberships"
FOR EACH ROW
EXECUTE FUNCTION "vrl"."trg_vrl_snapshot_membership_freeze_guard"();

-- Trigger 2: Unconditional Mutation Rejection on UPDATE and DELETE (NO application bypass)
CREATE OR REPLACE FUNCTION "vrl"."trg_vrl_snapshot_membership_immutability"()
RETURNS TRIGGER
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
    RAISE EXCEPTION 'vrl.vrl_snapshot_memberships is an append-only ledger. UPDATE and DELETE are strictly prohibited.'
        USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_vrl_snapshot_membership_no_mutation ON "vrl"."vrl_snapshot_memberships";
CREATE TRIGGER trg_vrl_snapshot_membership_no_mutation
BEFORE UPDATE OR DELETE ON "vrl"."vrl_snapshot_memberships"
FOR EACH ROW
EXECUTE FUNCTION "vrl"."trg_vrl_snapshot_membership_immutability"();

-- Trigger 3: Statement-Level TRUNCATE Protection
CREATE OR REPLACE FUNCTION "vrl"."trg_vrl_snapshot_membership_truncate_guard"()
RETURNS TRIGGER
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
    RAISE EXCEPTION 'vrl.vrl_snapshot_memberships is an append-only ledger. TRUNCATE is strictly prohibited.'
        USING ERRCODE = '55000';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_vrl_snapshot_membership_no_truncate ON "vrl"."vrl_snapshot_memberships";
CREATE TRIGGER trg_vrl_snapshot_membership_no_truncate
BEFORE TRUNCATE ON "vrl"."vrl_snapshot_memberships"
FOR EACH STATEMENT
EXECUTE FUNCTION "vrl"."trg_vrl_snapshot_membership_truncate_guard"();

-- 6. Hardened Stored Procedures in Schema "vrl"

-- Procedure 1: publish_host_vrl_snapshot
CREATE OR REPLACE PROCEDURE "vrl"."publish_host_vrl_snapshot"(
    p_host_id UUID,
    p_reservation_id UUID,
    p_fencing_token INTEGER,
    p_expected_record_count INTEGER,
    p_canonical_payload_json TEXT,
    p_canonical_digest TEXT,
    p_signature_bytes BYTEA,
    p_kms_key_arn TEXT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    v_host_state RECORD;
    v_reservation RECORD;
    v_computed_digest TEXT;
    v_actual_member_count INTEGER;
    v_outbox_updated_count INTEGER;
    v_rows_affected INTEGER;
BEGIN
    -- 1. Lock HostVrlState exclusively (Rank 2 Lock)
    SELECT * INTO v_host_state
    FROM "vrl"."vrl_host_states"
    WHERE host_id = p_host_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'HostVrlState not found for host %', p_host_id USING ERRCODE = 'P0002';
    END IF;

    -- 2. Verify Active Gate, Reservation ID, Fencing Token, and DB Expiry
    IF v_host_state.active_reservation_id IS DISTINCT FROM p_reservation_id THEN
        RAISE EXCEPTION 'Active reservation mismatch. Expected %, found %', 
            p_reservation_id, v_host_state.active_reservation_id USING ERRCODE = 'LV001';
    END IF;

    IF v_host_state.fencing_token IS DISTINCT FROM p_fencing_token THEN
        RAISE EXCEPTION 'Stale fencing token. Expected %, found %', 
            p_fencing_token, v_host_state.fencing_token USING ERRCODE = 'LV002';
    END IF;

    IF v_host_state.active_reservation_expires_at <= clock_timestamp() THEN
        RAISE EXCEPTION 'Reservation % expired at % (current db time %)', 
            p_reservation_id, v_host_state.active_reservation_expires_at, clock_timestamp() 
            USING ERRCODE = 'LV003';
    END IF;

    -- 3. Lock and Verify Reservation State (Rank 3 Lock)
    SELECT * INTO v_reservation
    FROM "vrl"."vrl_reservations"
    WHERE id = p_reservation_id
    FOR UPDATE;

    IF v_reservation.status != 'RESERVED' OR v_reservation.is_frozen IS NOT TRUE THEN
        RAISE EXCEPTION 'Reservation % is in invalid state % (is_frozen=%)', 
            p_reservation_id, v_reservation.status, v_reservation.is_frozen USING ERRCODE = 'LV004';
    END IF;

    -- 4. Verify Membership Count & Digest Integrity
    SELECT COUNT(*) INTO v_actual_member_count
    FROM "vrl"."vrl_snapshot_memberships"
    WHERE reservation_id = p_reservation_id;

    IF v_actual_member_count != p_expected_record_count THEN
        RAISE EXCEPTION 'Snapshot membership count mismatch. Expected %, found %', 
            p_expected_record_count, v_actual_member_count USING ERRCODE = 'LV005';
    END IF;

    -- Verify recomputed digest matches expected canonical digest
    v_computed_digest := encode(sha256(('LV_VRL_V1:' || p_canonical_payload_json)::bytea), 'hex');
    IF v_computed_digest != p_canonical_digest THEN
        RAISE EXCEPTION 'Digest mismatch. Payload digest % != Provided %', 
            v_computed_digest, p_canonical_digest USING ERRCODE = 'LV006';
    END IF;

    IF v_reservation.frozen_membership_digest != p_canonical_digest THEN
        RAISE EXCEPTION 'Frozen reservation digest % != Payload digest %', 
            v_reservation.frozen_membership_digest, p_canonical_digest USING ERRCODE = 'LV007';
    END IF;

    -- 5. Mark Claimed Outbox Items as PUBLISHED (Rank 4 Lock)
    UPDATE "vrl"."vrl_outbox_items"
    SET status = 'PUBLISHED',
        published_at = clock_timestamp()
    WHERE reservation_id = p_reservation_id
      AND status = 'CLAIMED';

    GET DIAGNOSTICS v_outbox_updated_count = ROW_COUNT;
    IF v_outbox_updated_count != p_expected_record_count THEN
        RAISE EXCEPTION 'Outbox update count mismatch. Expected %, updated %', 
            p_expected_record_count, v_outbox_updated_count USING ERRCODE = 'LV008';
    END IF;

    -- 6. Transition Reservation to COMMITTED
    UPDATE "vrl"."vrl_reservations"
    SET status = 'COMMITTED',
        published_at = clock_timestamp(),
        payload_json = p_canonical_payload_json,
        signature_bytes = p_signature_bytes,
        kms_key_arn = p_kms_key_arn
    WHERE id = p_reservation_id
      AND status = 'RESERVED';

    GET DIAGNOSTICS v_rows_affected = ROW_COUNT;
    IF v_rows_affected != 1 THEN
        RAISE EXCEPTION 'Failed to transition reservation % to COMMITTED', p_reservation_id USING ERRCODE = 'LV009';
    END IF;

    -- 7. Monotonically Advance Publication Pointer & Clear Gate (STRICTLY GUARDED)
    UPDATE "vrl"."vrl_host_states"
    SET current_published_version = v_reservation.allocated_version,
        last_published_at = clock_timestamp(),
        active_reservation_id = NULL,
        active_reservation_expires_at = NULL
    WHERE host_id = p_host_id
      AND active_reservation_id = p_reservation_id
      AND fencing_token = p_fencing_token
      AND current_published_version = (v_reservation.allocated_version - 1);

    GET DIAGNOSTICS v_rows_affected = ROW_COUNT;
    IF v_rows_affected != 1 THEN
        RAISE EXCEPTION 'Guarded host gate clearing failed. Pointer conflict or stolen lease for host %', 
            p_host_id USING ERRCODE = 'LV010';
    END IF;
END;
$$;

-- Procedure 2: takeover_expired_vrl_reservation
CREATE OR REPLACE PROCEDURE "vrl"."takeover_expired_vrl_reservation"(
    p_host_id UUID,
    p_expired_reservation_id UUID,
    p_observed_fencing_token INTEGER,
    p_new_worker_id TEXT,
    p_lease_duration_seconds INTEGER,
    INOUT p_new_reservation_id UUID DEFAULT NULL,
    INOUT p_new_fencing_token INTEGER DEFAULT NULL
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
DECLARE
    v_host_state RECORD;
    v_old_res RECORD;
    v_reclaimed_outbox_count INTEGER;
    v_expected_outbox_count INTEGER;
    v_rows_affected INTEGER;
BEGIN
    -- 1. Lock HostVrlState exclusively
    SELECT * INTO v_host_state
    FROM "vrl"."vrl_host_states"
    WHERE host_id = p_host_id
    FOR UPDATE;

    -- 2. Verify Lease Has Truly Expired
    IF v_host_state.active_reservation_id IS DISTINCT FROM p_expired_reservation_id THEN
        RAISE EXCEPTION 'Reservation % is no longer the active gate holder', p_expired_reservation_id 
            USING ERRCODE = 'LV011';
    END IF;

    IF v_host_state.fencing_token IS DISTINCT FROM p_observed_fencing_token THEN
        RAISE EXCEPTION 'Fencing token mismatch. Observed %, current %', 
            p_observed_fencing_token, v_host_state.fencing_token USING ERRCODE = 'LV012';
    END IF;

    IF v_host_state.active_reservation_expires_at > clock_timestamp() THEN
        RAISE EXCEPTION 'Lease for reservation % has not expired yet. Expiry: %', 
            p_expired_reservation_id, v_host_state.active_reservation_expires_at USING ERRCODE = 'LV013';
    END IF;

    -- 3. Lock and Mark Old Reservation ABANDONED
    SELECT * INTO v_old_res
    FROM "vrl"."vrl_reservations"
    WHERE id = p_expired_reservation_id
    FOR UPDATE;

    IF v_old_res.status != 'RESERVED' THEN
        RAISE EXCEPTION 'Cannot abandon reservation in status %', v_old_res.status USING ERRCODE = 'LV014';
    END IF;

    UPDATE "vrl"."vrl_reservations"
    SET status = 'ABANDONED',
        abandoned_at = clock_timestamp(),
        abandoned_reason = 'LEASE_EXPIRED_TAKEOVER_BY_' || p_new_worker_id
    WHERE id = p_expired_reservation_id;

    GET DIAGNOSTICS v_rows_affected = ROW_COUNT;
    IF v_rows_affected != 1 THEN
        RAISE EXCEPTION 'Failed to mark reservation % ABANDONED', p_expired_reservation_id USING ERRCODE = 'LV015';
    END IF;

    -- 4. Reclaim Claimed Outbox Records (Reset to PENDING)
    SELECT COUNT(*) INTO v_expected_outbox_count
    FROM "vrl"."vrl_outbox_items"
    WHERE reservation_id = p_expired_reservation_id
      AND status = 'CLAIMED';

    UPDATE "vrl"."vrl_outbox_items"
    SET status = 'PENDING',
        reservation_id = NULL
    WHERE reservation_id = p_expired_reservation_id
      AND status = 'CLAIMED';

    GET DIAGNOSTICS v_reclaimed_outbox_count = ROW_COUNT;
    IF v_reclaimed_outbox_count != v_expected_outbox_count THEN
        RAISE EXCEPTION 'Reclaimed outbox count % != expected %', 
            v_reclaimed_outbox_count, v_expected_outbox_count USING ERRCODE = 'LV016';
    END IF;

    -- 5. Advance Fencing Token & Create New Active Reservation
    p_new_fencing_token := v_host_state.fencing_token + 1;
    p_new_reservation_id := gen_random_uuid();

    INSERT INTO "vrl"."vrl_reservations" (
        id, host_id, allocated_version, fencing_token, status, 
        worker_id, is_frozen, created_at
    ) VALUES (
        p_new_reservation_id, p_host_id, v_host_state.current_published_version + 1,
        p_new_fencing_token, 'RESERVED', p_new_worker_id, FALSE, clock_timestamp()
    );

    -- 6. Update HostVrlState Gate
    UPDATE "vrl"."vrl_host_states"
    SET active_reservation_id = p_new_reservation_id,
        active_reservation_expires_at = clock_timestamp() + (p_lease_duration_seconds || ' seconds')::INTERVAL,
        fencing_token = p_new_fencing_token
    WHERE host_id = p_host_id
      AND active_reservation_id = p_expired_reservation_id
      AND fencing_token = p_observed_fencing_token;

    GET DIAGNOSTICS v_rows_affected = ROW_COUNT;
    IF v_rows_affected != 1 THEN
        RAISE EXCEPTION 'Failed to update HostVrlState gate during takeover for host %', p_host_id USING ERRCODE = 'LV017';
    END IF;
END;
$$;

-- 7. Permissions and Grants
GRANT USAGE ON SCHEMA "vrl" TO PUBLIC;
GRANT ALL ON ALL TABLES IN SCHEMA "vrl" TO PUBLIC;
GRANT EXECUTE ON ALL PROCEDURES IN SCHEMA "vrl" TO PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA "vrl" TO PUBLIC;
