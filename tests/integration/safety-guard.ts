/**
 * Fail-closed safety guard for integration test database connections.
 *
 * Prevents destructive test operations (such as table truncations and schema drops)
 * from executing against shared development databases (port 5432), production,
 * staging, Supabase, or remote database endpoints.
 */

export const ISOLATED_TEST_PORT = Number(process.env.TEST_DATABASE_PORT ?? 5435);
export const PERMITTED_TEST_DATABASE = "lavivenzia_test";
export const PERMITTED_LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
export const FORBIDDEN_PORTS = new Set([5432]);

const FORBIDDEN_HOST_PATTERNS = [
  "supabase",
  "pooler.supabase.com",
  "rds.amazonaws.com",
  "amazonaws.com",
  "lavivenzia.com",
  "production",
  "staging",
];

let isSafetyValidated = false;

export interface ValidatedTestDatabaseConnection {
  readonly url: URL;
  readonly database: string;
  readonly hostname: string;
  readonly port: number;
  readonly username: string;
}

/**
 * Validates the provided test database URL string against strict isolation rules.
 * Fails closed on missing, malformed, or unauthorized connection parameters.
 */
export function validateIntegrationDatabaseUrl(
  rawUrl?: string,
): ValidatedTestDatabaseConnection {
  if (!rawUrl || typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(
      "TEST_DATABASE_URL is not set.\n\n" +
        "Integration tests require an isolated local test database (e.g. port 5435).\n" +
        "Set TEST_DATABASE_URL=postgresql://lavivenzia:lavivenzia_local_dev@127.0.0.1:5435/lavivenzia_test",
    );
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch (err) {
    throw new Error(
      `Malformed TEST_DATABASE_URL: unable to parse connection string. Details: ${String(err)}`,
    );
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(
      `Invalid protocol '${url.protocol}' in TEST_DATABASE_URL. Expected 'postgresql:' or 'postgres:'.`,
    );
  }

  const hostname = url.hostname.toLowerCase();
  for (const pattern of FORBIDDEN_HOST_PATTERNS) {
    if (hostname.includes(pattern)) {
      throw new Error(
        `Refusing to run integration tests against forbidden host pattern '${pattern}' (hostname: '${hostname}'). Integration tests must run locally only.`,
      );
    }
  }

  if (!PERMITTED_LOCAL_HOSTS.has(hostname)) {
    throw new Error(
      `Refusing to run integration tests against non-local host '${hostname}'.\n` +
        `Only explicitly permitted local loopback hosts are allowed: ${Array.from(PERMITTED_LOCAL_HOSTS).join(", ")}.`,
    );
  }

  const port = url.port ? Number(url.port) : 5432;
  if (FORBIDDEN_PORTS.has(port)) {
    throw new Error(
      `Refusing to run integration tests against shared PostgreSQL port ${port}.\n` +
        `Port 5432 is reserved for local development. Isolated integration tests must target port ${ISOLATED_TEST_PORT}.`,
    );
  }

  if (port !== ISOLATED_TEST_PORT) {
    throw new Error(
      `Refusing to run integration tests against port ${port}.\n` +
        `Isolated integration tests must target port ${ISOLATED_TEST_PORT}.`,
    );
  }

  const database = url.pathname.replace(/^\//, "");
  if (database !== PERMITTED_TEST_DATABASE) {
    throw new Error(
      `Refusing to run integration tests against database '${database}'.\n` +
        `Database name must strictly match '${PERMITTED_TEST_DATABASE}'.`,
    );
  }

  const expectedUser = process.env.TEST_DATABASE_USER ?? "lavivenzia";
  const username = decodeURIComponent(url.username);
  if (username && username !== expectedUser) {
    throw new Error(
      `Refusing to run integration tests with user '${username}'. Expected test user '${expectedUser}'.`,
    );
  }

  return {
    url,
    database,
    hostname,
    port,
    username,
  };
}

/**
 * Asserts that the test database URL is safe, sets the global safety validation flag,
 * and returns the validated URL instance.
 */
export function assertSafeIntegrationDatabaseUrl(rawUrl?: string): URL {
  const result = validateIntegrationDatabaseUrl(rawUrl);
  isSafetyValidated = true;
  return result.url;
}

/**
 * Ensures that destructive schema operations (e.g. DROP SCHEMA, TRUNCATE) can only proceed
 * if the safety guard has been successfully validated.
 */
export function assertSchemaResetPermitted(): void {
  if (!isSafetyValidated) {
    throw new Error(
      "Destructive schema operation blocked: test database safety guard has not passed validation.\n" +
        "assertSafeIntegrationDatabaseUrl() must execute and pass before any schema reset or table purge.",
    );
  }
}

/**
 * Test helper to reset validation state in unit tests.
 */
export function resetSafetyValidationStateForTesting(): void {
  isSafetyValidated = false;
}
