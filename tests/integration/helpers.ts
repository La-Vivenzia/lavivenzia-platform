import * as fs from "node:fs";
import * as path from "node:path";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@/generated/prisma/client";
import { assertSafeIntegrationDatabaseUrl, assertSchemaResetPermitted } from "./safety-guard";

/**
 * Shared Prisma client for integration tests.
 *
 * Built directly rather than imported from `@/lib/db` because that module
 * memoises a client against the development URL at import time; the suite needs
 * one bound to TEST_DATABASE_URL, which `setup.ts` has already put in place.
 */
export const testDb = new PrismaClient({
  adapter: new PrismaPg({
    connectionString: process.env.DATABASE_URL,
    max: 20,
  }),
});

/** Domain used by every fixture email, so cleanup can find them all. */
export const TEST_EMAIL_DOMAIN = "@integration.test";

/**
 * Remove test-created rows.
 *
 * Only touches `users` — every fixture in this suite hangs off a user, and the
 * cascades do the rest. Roles and permissions are deliberately left alone: they
 * are seeded reference data, and tests assert against them rather than owning
 * them.
 *
 * `mode: "insensitive"` is required, not cosmetic. Although `users.email` is a
 * citext column, Prisma casts the operand to text for `endsWith`/`contains`,
 * which defeats citext and makes pattern matching case-sensitive. Equality via
 * `findUnique` is unaffected. Without this, a fixture created with an uppercase
 * address survives cleanup.
 */
export async function cleanupUsers(): Promise<void> {
  await testDb.refundTask
    .deleteMany({
      where: {
        payment: {
          booking: { user: { email: { endsWith: TEST_EMAIL_DOMAIN, mode: "insensitive" } } },
        },
      },
    })
    .catch(() => {});
  await testDb.redemptionLog
    .deleteMany({
      where: {
        voucher: {
          booking: { user: { email: { endsWith: TEST_EMAIL_DOMAIN, mode: "insensitive" } } },
        },
      },
    })
    .catch(() => {});
  await testDb.voucher
    .deleteMany({
      where: { booking: { user: { email: { endsWith: TEST_EMAIL_DOMAIN, mode: "insensitive" } } } },
    })
    .catch(() => {});
  await testDb.attendance
    .deleteMany({
      where: { booking: { user: { email: { endsWith: TEST_EMAIL_DOMAIN, mode: "insensitive" } } } },
    })
    .catch(() => {});
  await testDb.bookingItem.deleteMany({
    where: { booking: { user: { email: { endsWith: TEST_EMAIL_DOMAIN, mode: "insensitive" } } } },
  });
  await testDb.payment.deleteMany({
    where: { booking: { user: { email: { endsWith: TEST_EMAIL_DOMAIN, mode: "insensitive" } } } },
  });
  await testDb.booking.deleteMany({
    where: { user: { email: { endsWith: TEST_EMAIL_DOMAIN, mode: "insensitive" } } },
  });
  await testDb.user.deleteMany({
    where: { email: { endsWith: TEST_EMAIL_DOMAIN, mode: "insensitive" } },
  });
}

let counter = 0;

/** Unique address per call, in a domain the cleanup helper recognises. */
export function testEmail(prefix = "user"): string {
  counter += 1;
  return `${prefix}-${Date.now()}-${counter}@integration.test`;
}

export async function createTestUser(email = testEmail()): Promise<{ id: string; email: string }> {
  const user = await testDb.user.create({
    data: { email },
    select: { id: true, email: true },
  });
  return user;
}

/**
 * Reset VRL schema and its tables, triggers, and stored procedures.
 * Guarantees a clean ledger state without needing unsafe session bypasses or disabling immutability triggers.
 */
export async function resetVrlSchema(): Promise<void> {
  // Fail-closed isolation enforcement: verify that setup has validated the endpoint
  // and that the endpoint strictly matches the isolated test database policy.
  assertSchemaResetPermitted();
  assertSafeIntegrationDatabaseUrl(process.env.TEST_DATABASE_URL);

  const migrationPath = path.resolve(
    process.cwd(),
    "prisma/migrations/20261115140000_vrl_option_c_and_voucher_replacement/migration.sql",
  );
  const migrationSql = fs.readFileSync(migrationPath, "utf8");
  const vrlDdlIndex = migrationSql.indexOf('-- 4. Create Tables in Dedicated Schema "vrl"');
  const vrlDdl = migrationSql.slice(vrlDdlIndex);

  await testDb.$executeRawUnsafe('DROP SCHEMA IF EXISTS "vrl" CASCADE;');
  await testDb.$executeRawUnsafe('CREATE SCHEMA "vrl";');
  await testDb.$executeRawUnsafe(vrlDdl);

  const uniqueMigrationPath = path.resolve(
    process.cwd(),
    "prisma/migrations/20261118020000_vrl_outbox_voucher_id_unique/migration.sql",
  );
  if (fs.existsSync(uniqueMigrationPath)) {
    const uniqueDdl = fs.readFileSync(uniqueMigrationPath, "utf8");
    await testDb.$executeRawUnsafe(uniqueDdl);
  }

  const cooldownMigrationPath = path.resolve(
    process.cwd(),
    "prisma/migrations/20261126230000_vrl_host_cooldown_and_failures/migration.sql",
  );
  if (fs.existsSync(cooldownMigrationPath)) {
    const cooldownDdl = fs.readFileSync(cooldownMigrationPath, "utf8");
    await testDb.$executeRawUnsafe(cooldownDdl);
  }
}
