-- ==============================================================================
-- LA-12 Phase 2 Sprint 4: C13-C Host Cooldown and Failure Tracking Migration
-- Target: PostgreSQL 16 (vrl schema)
-- ==============================================================================

-- 1. Add explicit durable failure count and cooldown timestamp to vrl_host_states
ALTER TABLE "vrl"."vrl_host_states" 
ADD COLUMN IF NOT EXISTS "consecutive_failures" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN IF NOT EXISTS "cooldown_until" TIMESTAMPTZ;

-- 2. Update publish_host_vrl_snapshot to atomically reset failures and cooldown on success
CREATE OR REPLACE PROCEDURE vrl.publish_host_vrl_snapshot(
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
    FROM vrl.vrl_host_states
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
    FROM vrl.vrl_reservations
    WHERE id = p_reservation_id
    FOR UPDATE;

    IF v_reservation.status != 'RESERVED' OR v_reservation.is_frozen IS NOT TRUE THEN
        RAISE EXCEPTION 'Reservation % is in invalid state % (is_frozen=%)', 
            p_reservation_id, v_reservation.status, v_reservation.is_frozen USING ERRCODE = 'LV004';
    END IF;

    -- 4. Verify Membership Count & Digest Integrity
    SELECT COUNT(*) INTO v_actual_member_count
    FROM vrl.vrl_snapshot_memberships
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
    UPDATE vrl.vrl_outbox_items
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
    UPDATE vrl.vrl_reservations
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

    -- 7. Monotonically Advance Publication Pointer & Reset Failure Gate
    UPDATE vrl.vrl_host_states
    SET current_published_version = v_reservation.allocated_version,
        last_published_at = clock_timestamp(),
        active_reservation_id = NULL,
        active_reservation_expires_at = NULL,
        consecutive_failures = 0,
        cooldown_until = NULL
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

-- 3. Update takeover_expired_vrl_reservation to increment consecutive_failures
CREATE OR REPLACE PROCEDURE vrl.takeover_expired_vrl_reservation(
    p_host_id UUID,
    p_expired_reservation_id UUID,
    p_observed_fencing_token INTEGER,
    p_new_worker_id TEXT,
    p_lease_duration_seconds INTEGER,
    INOUT p_new_reservation_id UUID DEFAULT NULL,
    INOUT p_new_fencing_token INTEGER DEFAULT NULL
)
LANGUAGE plpgsql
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
    FROM vrl.vrl_host_states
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
    FROM vrl.vrl_reservations
    WHERE id = p_expired_reservation_id
    FOR UPDATE;

    IF v_old_res.status != 'RESERVED' THEN
        RAISE EXCEPTION 'Cannot abandon reservation in status %', v_old_res.status USING ERRCODE = 'LV014';
    END IF;

    UPDATE vrl.vrl_reservations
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
    FROM vrl.vrl_outbox_items
    WHERE reservation_id = p_expired_reservation_id
      AND status = 'CLAIMED';

    UPDATE vrl.vrl_outbox_items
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

    INSERT INTO vrl.vrl_reservations (
        id, host_id, allocated_version, fencing_token, status, 
        worker_id, is_frozen, created_at
    ) VALUES (
        p_new_reservation_id, p_host_id, v_host_state.current_published_version + 1,
        p_new_fencing_token, 'RESERVED', p_new_worker_id, FALSE, clock_timestamp()
    );

    -- 6. Update HostVrlState Gate (advance failures counter)
    UPDATE vrl.vrl_host_states
    SET active_reservation_id = p_new_reservation_id,
        active_reservation_expires_at = clock_timestamp() + (p_lease_duration_seconds || ' seconds')::INTERVAL,
        fencing_token = p_new_fencing_token,
        consecutive_failures = v_host_state.consecutive_failures + 1,
        cooldown_until = NULL
    WHERE host_id = p_host_id
      AND active_reservation_id = p_expired_reservation_id
      AND fencing_token = p_observed_fencing_token;

    GET DIAGNOSTICS v_rows_affected = ROW_COUNT;
    IF v_rows_affected != 1 THEN
        RAISE EXCEPTION 'Failed to update HostVrlState gate during takeover for host %', p_host_id USING ERRCODE = 'LV017';
    END IF;
END;
$$;
