import "../../src/lib/load-env";
import { assertSafeIntegrationDatabaseUrl } from "./safety-guard";

/**
 * Integration test setup.
 *
 * Points the suite at an isolated test database (port 5435) and fails loudly
 * if it is not configured, rather than silently falling back to the development
 * database (port 5432) or a remote endpoint — these tests truncate tables and reset
 * schemas, and an unsafe fallback would delete developer or production data.
 */

const testUrl = process.env.TEST_DATABASE_URL;

// Fail-closed safety guard verifying isolated host, port, database, and credential invariants
const validatedUrl = assertSafeIntegrationDatabaseUrl(testUrl);

// Everything downstream (Prisma client, pg pools) reads DATABASE_URL, so redirect
// it for the duration of the suite.
process.env.DATABASE_URL = validatedUrl.toString();
process.env.DIRECT_DATABASE_URL = validatedUrl.toString();

// Vitest already sets NODE_ENV=test, but assert it rather than assume: the
// deployment invariants in src/lib/env.ts behave differently under production,
// and a stray NODE_ENV in the shell would otherwise change what is under test.
// The cast is needed because Next.js types NODE_ENV as read-only.
(process.env as Record<string, string>).NODE_ENV = "test";
