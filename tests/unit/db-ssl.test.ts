import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertNoGlobalTlsBypass, resolvePostgresConnection } from "@/lib/db-ssl";

const SAMPLE_CA =
  "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtestCA1\n-----END CERTIFICATE-----";
const SAMPLE_CA_2 =
  "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtestCA2\n-----END CERTIFICATE-----";
const SAMPLE_CERT =
  "-----BEGIN CERTIFICATE-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAclientCert\n-----END CERTIFICATE-----";
const SAMPLE_KEY =
  "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtestKey\n-----END PRIVATE KEY-----";

const tempDirs: string[] = [];

function makeTempFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lavivenzia-db-ssl-"));
  tempDirs.push(dir);
  const filePath = join(dir, name);
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("resolvePostgresConnection (LA-30 strict PostgreSQL TLS)", () => {
  it("allows local non-production loopback connections without TLS when unset", () => {
    const before = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    const result = resolvePostgresConnection(
      "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia",
      { NODE_ENV: "development" },
    );

    expect(result.ssl).toBeUndefined();
    expect(result.connectionString).toBe(
      "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia",
    );
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBe(before);
  });

  it("enforces CA precedence: DATABASE_SSL_CA > DATABASE_SSL_CA_PATH > PGSSLROOTCERT > sslrootcert", () => {
    const caPath = makeTempFile("ca-path.pem", SAMPLE_CA_2);
    const pgRootPath = makeTempFile("pg-root.pem", SAMPLE_CA_2);
    const urlRootPath = makeTempFile("url-root.pem", SAMPLE_CA_2);

    const fromInline = resolvePostgresConnection(
      `postgresql://user:pass@db.example.com:5432/app?sslmode=verify-full&sslrootcert=${encodeURIComponent(urlRootPath)}`,
      {
        NODE_ENV: "production",
        DATABASE_SSL_CA: SAMPLE_CA.replace(/\n/g, "\\n"),
        DATABASE_SSL_CA_PATH: caPath,
        PGSSLROOTCERT: pgRootPath,
      },
    );
    expect(fromInline.ssl).toEqual({ rejectUnauthorized: true, ca: SAMPLE_CA });
    expect(fromInline.connectionString).toBe("postgresql://user:pass@db.example.com:5432/app");

    const fromCaPath = resolvePostgresConnection(
      `postgresql://user:pass@db.example.com:5432/app?sslrootcert=${encodeURIComponent(urlRootPath)}`,
      {
        NODE_ENV: "production",
        DATABASE_SSL_CA_PATH: caPath,
        PGSSLROOTCERT: pgRootPath,
      },
    );
    expect(fromCaPath.ssl).toEqual({ rejectUnauthorized: true, ca: SAMPLE_CA_2 });
  });

  it("supports PGSSLROOTCERT and URL sslrootcert when higher-precedence vars are unset", () => {
    const pgRootPath = makeTempFile("pgroot.pem", SAMPLE_CA);
    const urlRootPath = makeTempFile("urlroot.pem", SAMPLE_CA_2);

    const fromPgRoot = resolvePostgresConnection("postgresql://user:pass@db.example.com:5432/app", {
      NODE_ENV: "production",
      PGSSLROOTCERT: pgRootPath,
    });
    expect(fromPgRoot.ssl).toEqual({ rejectUnauthorized: true, ca: SAMPLE_CA });

    const fromUrl = resolvePostgresConnection(
      `postgresql://user:pass@db.example.com:5432/app?sslrootcert=${encodeURIComponent(urlRootPath)}`,
      { NODE_ENV: "production" },
    );
    expect(fromUrl.ssl).toEqual({ rejectUnauthorized: true, ca: SAMPLE_CA_2 });
    expect(fromUrl.connectionString).toBe("postgresql://user:pass@db.example.com:5432/app");
  });

  it("rejects invalid CA PEM and unreadable CA paths", () => {
    expect(() =>
      resolvePostgresConnection("postgresql://user:pass@db.example.com:5432/app", {
        NODE_ENV: "production",
        DATABASE_SSL_CA: "not-a-certificate",
      }),
    ).toThrow(/valid PEM certificate/i);

    expect(() =>
      resolvePostgresConnection("postgresql://user:pass@db.example.com:5432/app", {
        NODE_ENV: "production",
        DATABASE_SSL_CA_PATH: "/nonexistent/ca-bundle.pem",
      }),
    ).toThrow(/Failed to read DATABASE_SSL_CA_PATH/);
  });

  it("fails closed in production when no CA or explicit system CA opt-in is configured", () => {
    expect(() =>
      resolvePostgresConnection("postgresql://user:pass@db.example.com:5432/app", {
        NODE_ENV: "production",
      }),
    ).toThrow(/requires a CA certificate/i);
  });

  it("allows explicit system CA opt-in with strict rejectUnauthorized=true", () => {
    const fromEnv = resolvePostgresConnection("postgresql://user:pass@db.example.com:5432/app", {
      NODE_ENV: "production",
      DATABASE_SSL_ALLOW_SYSTEM_CA: "true",
    });
    expect(fromEnv.ssl).toEqual({ rejectUnauthorized: true });

    const fromUrl = resolvePostgresConnection(
      "postgresql://user:pass@db.example.com:5432/app?sslrootcert=system",
      { NODE_ENV: "production" },
    );
    expect(fromUrl.ssl).toEqual({ rejectUnauthorized: true });
    expect(fromUrl.connectionString).toBe("postgresql://user:pass@db.example.com:5432/app");
  });

  it("rejects insecure SSL modes and production sslmode=disable", () => {
    for (const mode of ["no-verify", "allow", "prefer"]) {
      expect(() =>
        resolvePostgresConnection(
          `postgresql://user:pass@db.example.com:5432/app?sslmode=${mode}`,
          {
            NODE_ENV: "production",
            DATABASE_SSL_CA: SAMPLE_CA,
          },
        ),
      ).toThrow(/Insecure PostgreSQL sslmode/);
    }

    expect(() =>
      resolvePostgresConnection("postgresql://user:pass@localhost:5432/app?sslmode=disable", {
        NODE_ENV: "production",
        DATABASE_SSL_CA: SAMPLE_CA,
      }),
    ).toThrow(/sslmode=disable is only permitted/);

    expect(() =>
      resolvePostgresConnection("postgresql://user:pass@db.example.com:5432/app?sslmode=disable", {
        NODE_ENV: "development",
      }),
    ).toThrow(/sslmode=disable is only permitted/);
  });

  it("strips sslmode=require/verify-full and ssl=true/1 from connectionString while enforcing rejectUnauthorized=true", () => {
    const resolved = resolvePostgresConnection(
      "postgresql://user:pass@db.example.com:5432/app?sslmode=require&ssl=true&application_name=web",
      { NODE_ENV: "production", DATABASE_SSL_CA: SAMPLE_CA },
    );
    expect(resolved.ssl).toEqual({ rejectUnauthorized: true, ca: SAMPLE_CA });
    expect(resolved.connectionString).toBe(
      "postgresql://user:pass@db.example.com:5432/app?application_name=web",
    );

    const localSslOne = resolvePostgresConnection(
      "postgresql://user:pass@localhost:5432/app?ssl=1",
      { NODE_ENV: "development", DATABASE_SSL_CA: SAMPLE_CA },
    );
    expect(localSslOne.ssl).toEqual({ rejectUnauthorized: true, ca: SAMPLE_CA });
    expect(localSslOne.connectionString).toBe("postgresql://user:pass@localhost:5432/app");
  });

  it("rejects ssl=false, ssl=0, and ssl=no-verify in production and non-loopback connections", () => {
    expect(() =>
      resolvePostgresConnection("postgresql://user:pass@db.example.com:5432/app?ssl=no-verify", {
        NODE_ENV: "production",
        DATABASE_SSL_CA: SAMPLE_CA,
      }),
    ).toThrow(/Insecure PostgreSQL ssl=no-verify/);

    expect(() =>
      resolvePostgresConnection("postgresql://user:pass@localhost:5432/app?ssl=no-verify", {
        NODE_ENV: "development",
      }),
    ).toThrow(/Insecure PostgreSQL ssl=no-verify/);

    for (const val of ["false", "0"]) {
      expect(() =>
        resolvePostgresConnection(`postgresql://user:pass@localhost:5432/app?ssl=${val}`, {
          NODE_ENV: "production",
          DATABASE_SSL_CA: SAMPLE_CA,
        }),
      ).toThrow(/only permitted for local non-production loopback/);

      expect(() =>
        resolvePostgresConnection(`postgresql://user:pass@db.example.com:5432/app?ssl=${val}`, {
          NODE_ENV: "development",
        }),
      ).toThrow(/only permitted for local non-production loopback/);
    }
  });

  it("preserves mTLS client cert and key from URL parameters and rejects incomplete mTLS", () => {
    const certPath = makeTempFile("client.crt", SAMPLE_CERT);
    const keyPath = makeTempFile("client.key", SAMPLE_KEY);

    const resolved = resolvePostgresConnection(
      `postgresql://user:pass@db.example.com:5432/app?sslcert=${encodeURIComponent(certPath)}&sslkey=${encodeURIComponent(keyPath)}`,
      { NODE_ENV: "production", DATABASE_SSL_CA: SAMPLE_CA },
    );
    expect(resolved.ssl).toEqual({
      rejectUnauthorized: true,
      ca: SAMPLE_CA,
      cert: SAMPLE_CERT,
      key: SAMPLE_KEY,
    });
    expect(resolved.connectionString).toBe("postgresql://user:pass@db.example.com:5432/app");

    expect(() =>
      resolvePostgresConnection(
        `postgresql://user:pass@db.example.com:5432/app?sslcert=${encodeURIComponent(certPath)}`,
        { NODE_ENV: "production", DATABASE_SSL_CA: SAMPLE_CA },
      ),
    ).toThrow(/Both sslcert and sslkey/);
  });

  it("rejects global NODE_TLS_REJECT_UNAUTHORIZED=0 in production without mutating process.env", () => {
    const original = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    expect(() => assertNoGlobalTlsBypass("production", "0")).toThrow(
      /NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden in production/,
    );
    expect(() =>
      resolvePostgresConnection("postgresql://user:pass@db.example.com:5432/app", {
        NODE_ENV: "production",
        DATABASE_SSL_CA: SAMPLE_CA,
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
      }),
    ).toThrow(/NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden in production/);
    expect(process.env.NODE_TLS_REJECT_UNAUTHORIZED).toBe(original);
  });
});
