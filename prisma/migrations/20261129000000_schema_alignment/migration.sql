-- ==============================================================================
-- LA-12 Phase 2 Sprint 5: Database Schema Alignment & Normalization
-- Harmonizes PostgreSQL DDL defaults and cascade actions with Prisma schema
-- ==============================================================================

-- DropForeignKey
ALTER TABLE "vouchers" DROP CONSTRAINT "fk_vouchers_replaced_by_voucher";
ALTER TABLE "vouchers" DROP CONSTRAINT "fk_vouchers_replaces_voucher";
ALTER TABLE "vrl"."vrl_host_states" DROP CONSTRAINT "fk_vrl_host_state_active_res";
ALTER TABLE "vrl"."vrl_host_states" DROP CONSTRAINT "vrl_host_states_host_id_fkey";
ALTER TABLE "vrl"."vrl_outbox_items" DROP CONSTRAINT "vrl_outbox_items_host_id_fkey";
ALTER TABLE "vrl"."vrl_outbox_items" DROP CONSTRAINT "vrl_outbox_items_reservation_id_fkey";
ALTER TABLE "vrl"."vrl_outbox_items" DROP CONSTRAINT "vrl_outbox_items_voucher_id_fkey";
ALTER TABLE "vrl"."vrl_reservations" DROP CONSTRAINT "vrl_reservations_host_id_fkey";
ALTER TABLE "vrl"."vrl_snapshot_memberships" DROP CONSTRAINT "vrl_snapshot_memberships_reservation_id_fkey";
ALTER TABLE "vrl"."vrl_snapshot_memberships" DROP CONSTRAINT "vrl_snapshot_memberships_voucher_id_fkey";

-- DropIndex
DROP INDEX "vrl"."idx_vrl_outbox_claimed";
DROP INDEX "vrl"."idx_vrl_outbox_pending";
DROP INDEX "vrl"."uq_vrl_res_host_version";

-- AlterTable
ALTER TABLE "door_device_lockouts" ALTER COLUMN "updated_at" DROP DEFAULT;
ALTER TABLE "door_host_auth_failures" ALTER COLUMN "id" DROP DEFAULT;
ALTER TABLE "door_shift_sessions" ALTER COLUMN "id" DROP DEFAULT,
ALTER COLUMN "updated_at" DROP DEFAULT;

-- AlterTable
ALTER TABLE "kms_key_records" ALTER COLUMN "id" DROP DEFAULT,
ALTER COLUMN "updated_at" DROP DEFAULT;

-- AlterTable
ALTER TABLE "vrl"."vrl_host_states" ALTER COLUMN "last_published_at" SET DATA TYPE TIMESTAMPTZ(3),
ALTER COLUMN "active_reservation_expires_at" SET DATA TYPE TIMESTAMPTZ(3),
ALTER COLUMN "cooldown_until" SET DATA TYPE TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "vrl"."vrl_outbox_items" ALTER COLUMN "id" DROP DEFAULT,
ALTER COLUMN "revoked_at" SET DATA TYPE TIMESTAMPTZ(3),
ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "created_at" SET DATA TYPE TIMESTAMPTZ(3),
ALTER COLUMN "published_at" SET DATA TYPE TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "vrl"."vrl_reservations" ALTER COLUMN "id" DROP DEFAULT,
ALTER COLUMN "frozen_at" SET DATA TYPE TIMESTAMPTZ(3),
ALTER COLUMN "published_at" SET DATA TYPE TIMESTAMPTZ(3),
ALTER COLUMN "abandoned_at" SET DATA TYPE TIMESTAMPTZ(3),
ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "created_at" SET DATA TYPE TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "vrl"."vrl_snapshot_memberships" ALTER COLUMN "id" DROP DEFAULT,
ALTER COLUMN "revoked_at" SET DATA TYPE TIMESTAMPTZ(3),
ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP,
ALTER COLUMN "created_at" SET DATA TYPE TIMESTAMPTZ(3);

-- CreateIndex
CREATE INDEX "idx_vrl_outbox_pending" ON "vrl"."vrl_outbox_items"("host_id", "status");
CREATE INDEX "idx_vrl_outbox_claimed" ON "vrl"."vrl_outbox_items"("reservation_id", "status");
CREATE UNIQUE INDEX "uq_vrl_res_host_version" ON "vrl"."vrl_reservations"("host_id", "allocated_version") WHERE (status != 'ABANDONED');

-- AddForeignKey
ALTER TABLE "vouchers" ADD CONSTRAINT "fk_vouchers_replaces_voucher" FOREIGN KEY ("replaces_voucher_id") REFERENCES "vouchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vouchers" ADD CONSTRAINT "fk_vouchers_replaced_by_voucher" FOREIGN KEY ("replaced_by_voucher_id") REFERENCES "vouchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vrl"."vrl_host_states" ADD CONSTRAINT "vrl_host_states_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "hosts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vrl"."vrl_host_states" ADD CONSTRAINT "fk_vrl_host_state_active_res" FOREIGN KEY ("active_reservation_id") REFERENCES "vrl"."vrl_reservations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "vrl"."vrl_reservations" ADD CONSTRAINT "vrl_reservations_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "hosts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vrl"."vrl_outbox_items" ADD CONSTRAINT "vrl_outbox_items_host_id_fkey" FOREIGN KEY ("host_id") REFERENCES "hosts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vrl"."vrl_outbox_items" ADD CONSTRAINT "vrl_outbox_items_voucher_id_fkey" FOREIGN KEY ("voucher_id") REFERENCES "vouchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vrl"."vrl_outbox_items" ADD CONSTRAINT "vrl_outbox_items_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "vrl"."vrl_reservations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "vrl"."vrl_snapshot_memberships" ADD CONSTRAINT "vrl_snapshot_memberships_reservation_id_fkey" FOREIGN KEY ("reservation_id") REFERENCES "vrl"."vrl_reservations"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "vrl"."vrl_snapshot_memberships" ADD CONSTRAINT "vrl_snapshot_memberships_voucher_id_fkey" FOREIGN KEY ("voucher_id") REFERENCES "vouchers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- RenameIndex
ALTER INDEX "uq_vouchers_replaced_by_voucher_id" RENAME TO "vouchers_replaced_by_voucher_id_key";
ALTER INDEX "uq_vouchers_replaces_voucher_id" RENAME TO "vouchers_replaces_voucher_id_key";

