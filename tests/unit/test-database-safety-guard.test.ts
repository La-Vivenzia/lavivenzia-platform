import { beforeEach, describe, expect, it } from "vitest";
import {
  assertSafeIntegrationDatabaseUrl,
  assertSchemaResetPermitted,
  ISOLATED_TEST_PORT,
  PERMITTED_TEST_DATABASE,
  resetSafetyValidationStateForTesting,
  validateIntegrationDatabaseUrl,
} from "../integration/safety-guard";

describe("Integration Test Database Safety Guard Unit Tests", () => {
  beforeEach(() => {
    resetSafetyValidationStateForTesting();
  });

  it("1. Missing TEST_DATABASE_URL: fails closed when undefined, null, or empty string", () => {
    expect(() => validateIntegrationDatabaseUrl(undefined)).toThrow(
      /TEST_DATABASE_URL is not set/,
    );
    expect(() => validateIntegrationDatabaseUrl("")).toThrow(
      /TEST_DATABASE_URL is not set/,
    );
    expect(() => validateIntegrationDatabaseUrl("   ")).toThrow(
      /TEST_DATABASE_URL is not set/,
    );
  });

  it("2. Invalid URL: fails closed on malformed connection strings", () => {
    expect(() => validateIntegrationDatabaseUrl("not-a-valid-url")).toThrow(
      /Malformed TEST_DATABASE_URL/,
    );
    expect(() => validateIntegrationDatabaseUrl("http://localhost:5435/lavivenzia_test")).toThrow(
      /Invalid protocol 'http:' in TEST_DATABASE_URL/,
    );
  });

  it("3. Wrong database name: fails closed when database is not exactly lavivenzia_test", () => {
    expect(() =>
      validateIntegrationDatabaseUrl(
        "postgresql://lavivenzia:lavivenzia_local_dev@127.0.0.1:5435/lavivenzia",
      ),
    ).toThrow(/Refusing to run integration tests against database 'lavivenzia'/);

    expect(() =>
      validateIntegrationDatabaseUrl(
        "postgresql://lavivenzia:lavivenzia_local_dev@127.0.0.1:5435/production_test",
      ),
    ).toThrow(/Refusing to run integration tests against database 'production_test'/);
  });

  it("4. Remote hostname: fails closed against Supabase, AWS RDS, or non-local IP addresses", () => {
    expect(() =>
      validateIntegrationDatabaseUrl(
        "postgresql://postgres:pass@db.supabase.co:5435/lavivenzia_test",
      ),
    ).toThrow(/forbidden host pattern 'supabase'/);

    expect(() =>
      validateIntegrationDatabaseUrl(
        "postgresql://postgres:pass@aws.rds.amazonaws.com:5435/lavivenzia_test",
      ),
    ).toThrow(/forbidden host pattern 'rds.amazonaws.com'/);

    expect(() =>
      validateIntegrationDatabaseUrl(
        "postgresql://lavivenzia:pass@192.168.1.100:5435/lavivenzia_test",
      ),
    ).toThrow(/Refusing to run integration tests against non-local host '192.168.1.100'/);
  });

  it("5. Wrong port: fails closed against non-isolated ports", () => {
    expect(() =>
      validateIntegrationDatabaseUrl(
        "postgresql://lavivenzia:lavivenzia_local_dev@127.0.0.1:5433/lavivenzia_test",
      ),
    ).toThrow(/Refusing to run integration tests against port 5433/);

    expect(() =>
      validateIntegrationDatabaseUrl(
        "postgresql://lavivenzia:lavivenzia_local_dev@127.0.0.1:9999/lavivenzia_test",
      ),
    ).toThrow(/Refusing to run integration tests against port 9999/);
  });

  it("6. Shared PostgreSQL port 5432: strictly prohibited to protect local dev environment", () => {
    expect(() =>
      validateIntegrationDatabaseUrl(
        "postgresql://lavivenzia:lavivenzia_local_dev@127.0.0.1:5432/lavivenzia_test",
      ),
    ).toThrow(/Refusing to run integration tests against shared PostgreSQL port 5432/);

    expect(() =>
      validateIntegrationDatabaseUrl(
        "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia_test",
      ),
    ).toThrow(/Refusing to run integration tests against shared PostgreSQL port 5432/);
  });

  it("7. Valid isolated local test configuration: passes validation and returns structured connection", () => {
    const validUrl1 = "postgresql://lavivenzia:lavivenzia_local_dev@127.0.0.1:5435/lavivenzia_test";
    const res1 = validateIntegrationDatabaseUrl(validUrl1);
    expect(res1.hostname).toBe("127.0.0.1");
    expect(res1.port).toBe(ISOLATED_TEST_PORT);
    expect(res1.database).toBe(PERMITTED_TEST_DATABASE);
    expect(res1.username).toBe("lavivenzia");

    const validUrl2 = "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5435/lavivenzia_test";
    const res2 = validateIntegrationDatabaseUrl(validUrl2);
    expect(res2.hostname).toBe("localhost");
    expect(res2.port).toBe(ISOLATED_TEST_PORT);
  });

  it("8. Safety validation occurring before destructive schema operations: blocks schema reset if unvalidated", () => {
    // Before validation: schema reset must be blocked
    expect(() => assertSchemaResetPermitted()).toThrow(
      /Destructive schema operation blocked: test database safety guard has not passed validation/,
    );

    // After successful validation: schema reset is permitted
    assertSafeIntegrationDatabaseUrl(
      "postgresql://lavivenzia:lavivenzia_local_dev@127.0.0.1:5435/lavivenzia_test",
    );
    expect(() => assertSchemaResetPermitted()).not.toThrow();
  });
});
