-- =============================================================================
-- Operational Maintenance Procedure: Prune Stale Door Host Authentication Failures
-- =============================================================================
-- Purpose:
--   Deletes scanner door PIN authentication failure events older than 48 hours
--   from `public.door_host_auth_failures` in bounded, independently committed batches.
--
-- Safety Guarantees:
--   1. Fully decoupled from active scanner authentication traffic.
--   2. Bounded batch size (5,000 rows per chunk) prevents transaction lock
--      contention and write-ahead log (WAL) bloat.
--   3. Explicit `COMMIT` after each batch releases row-level locks and WAL buffers
--      incrementally, allowing concurrent transactions to proceed unhindered.
--   4. Can be executed either:
--      a) Via psql: `CALL public.prune_door_host_auth_failures(5000, INTERVAL '48 hours');`
--      b) Via the Node.js maintenance runner: `npx tsx scripts/maintenance/prune-door-host-failures.ts`
--   5. Idempotent and safe to execute online during active business hours.
--
-- Invariant:
--   The rolling lockout window requires only trailing 15 minutes of history.
--   Pruning records older than 48 hours preserves 2 days of security audit trail
--   while maintaining optimal B-Tree index scan performance.
-- =============================================================================

CREATE OR REPLACE PROCEDURE public.prune_door_host_auth_failures(
    p_batch_size INT DEFAULT 5000,
    p_retention_interval INTERVAL DEFAULT INTERVAL '48 hours'
)
LANGUAGE plpgsql
AS $$
DECLARE
    v_deleted_count INT := 0;
    v_total_deleted INT := 0;
    v_cutoff TIMESTAMPTZ := clock_timestamp() - p_retention_interval;
BEGIN
    RAISE NOTICE 'Starting operational pruning for events older than: %', v_cutoff;

    LOOP
        DELETE FROM public.door_host_auth_failures
        WHERE id IN (
            SELECT id
            FROM public.door_host_auth_failures
            WHERE attempted_at < v_cutoff
            ORDER BY attempted_at ASC
            LIMIT p_batch_size
        );

        GET DIAGNOSTICS v_deleted_count = ROW_COUNT;
        v_total_deleted := v_total_deleted + v_deleted_count;

        -- Explicit commit releases tuple write locks and flushes WAL for this batch
        COMMIT;

        -- Exit loop when fewer rows than batch_size remain
        EXIT WHEN v_deleted_count < p_batch_size;

        -- Pause between independent transactions to yield CPU and connection pool slots
        PERFORM pg_sleep(0.05);
    END LOOP;

    RAISE NOTICE 'Pruning completed successfully. Total records removed: %', v_total_deleted;
END;
$$;
