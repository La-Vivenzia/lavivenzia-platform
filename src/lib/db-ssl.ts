import { readFileSync } from "node:fs";
import type { ConnectionOptions } from "node:tls";

/**
 * Environment subset read by {@link resolvePostgresConnection}.
 *
 * Kept independent of `@/lib/env` so CLI scripts (`prisma/seed.ts`,
 * `scripts/*.ts`) can import this helper via relative paths without triggering
 * full application env validation.
 */
export interface PostgresSslEnv {
  readonly NODE_ENV?: string | undefined;
  readonly DATABASE_SSL_CA?: string | undefined;
  readonly DATABASE_SSL_CA_PATH?: string | undefined;
  readonly PGSSLROOTCERT?: string | undefined;
  readonly DATABASE_SSL_ALLOW_SYSTEM_CA?: string | undefined;
  readonly NODE_TLS_REJECT_UNAUTHORIZED?: string | undefined;
}

export interface ResolvedPostgresConnection {
  readonly connectionString: string;
  readonly ssl: ConnectionOptions | undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
const SSL_URL_PARAMS = ["ssl", "sslmode", "sslrootcert", "sslcert", "sslkey"] as const;
const INSECURE_SSL_MODES = new Set(["no-verify", "allow", "prefer"]);
const DISABLED_SSL_VALUES = new Set(["false", "0"]);

function normalizePem(raw: string): string {
  return raw.replace(/\\n/g, "\n").trim();
}

function assertPemCertificate(pem: string, source: string): string {
  const normalized = normalizePem(pem);
  if (!normalized.includes("-----BEGIN CERTIFICATE-----")) {
    throw new Error(`${source} must contain a valid PEM certificate.`);
  }
  return normalized;
}

function readPemFile(filePath: string, source: string): string {
  let content: string;
  try {
    content = readFileSync(filePath, "utf8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read ${source} at "${filePath}": ${reason}`);
  }
  if (!content.trim()) {
    throw new Error(`${source} at "${filePath}" is empty.`);
  }
  return content;
}

/**
 * Reject global Node.js TLS bypasses in production.
 *
 * `NODE_TLS_REJECT_UNAUTHORIZED=0` disables certificate verification for every
 * outbound HTTPS/TLS connection in the process (payments, email, maps), not
 * just PostgreSQL.
 */
export function assertNoGlobalTlsBypass(
  nodeEnv: string | undefined,
  nodeTlsRejectUnauthorized: string | undefined,
): void {
  if (nodeEnv === "production" && nodeTlsRejectUnauthorized === "0") {
    throw new Error(
      "NODE_TLS_REJECT_UNAUTHORIZED=0 is forbidden in production; configure PostgreSQL CA via DATABASE_SSL_CA or DATABASE_SSL_CA_PATH.",
    );
  }
}

/**
 * Resolve strict PostgreSQL `pg` / `PrismaPg` / `PgBoss` TLS options and strip
 * URL SSL query parameters so `pg-connection-string` cannot weaken them.
 *
 * CA precedence:
 * 1. `DATABASE_SSL_CA` (inline PEM)
 * 2. `DATABASE_SSL_CA_PATH` (file path)
 * 3. `PGSSLROOTCERT` (file path or `"system"`)
 * 4. `sslrootcert` URL parameter (file path or `"system"`)
 * 5. `DATABASE_SSL_ALLOW_SYSTEM_CA=true` (explicit system trust store opt-in)
 */
export function resolvePostgresConnection(
  rawConnectionString: string,
  envSource: PostgresSslEnv = process.env,
): ResolvedPostgresConnection {
  assertNoGlobalTlsBypass(envSource.NODE_ENV, envSource.NODE_TLS_REJECT_UNAUTHORIZED);

  const parsed = new URL(rawConnectionString);
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  const isProduction = envSource.NODE_ENV === "production";

  const sslParam = parsed.searchParams.get("ssl")?.trim().toLowerCase();
  const sslmode = parsed.searchParams.get("sslmode")?.trim().toLowerCase();
  const sslrootcert = parsed.searchParams.get("sslrootcert")?.trim();
  const sslcert = parsed.searchParams.get("sslcert")?.trim();
  const sslkey = parsed.searchParams.get("sslkey")?.trim();

  if (sslParam === "no-verify") {
    throw new Error(
      `Insecure PostgreSQL ssl=${sslParam} is not permitted; use verify-full or require with a valid CA.`,
    );
  }

  if (sslParam && DISABLED_SSL_VALUES.has(sslParam) && (isProduction || !isLoopback)) {
    throw new Error(
      `PostgreSQL ssl=${sslParam} is only permitted for local non-production loopback connections.`,
    );
  }

  if (sslmode && INSECURE_SSL_MODES.has(sslmode)) {
    throw new Error(
      `Insecure PostgreSQL sslmode=${sslmode} is not permitted; use verify-full or require with a valid CA.`,
    );
  }

  if (sslmode === "disable" && (isProduction || !isLoopback)) {
    throw new Error(
      "PostgreSQL sslmode=disable is only permitted for local non-production loopback connections.",
    );
  }

  if ((sslcert && !sslkey) || (!sslcert && sslkey)) {
    throw new Error("Both sslcert and sslkey must be provided together for PostgreSQL mTLS.");
  }

  const cert = sslcert ? readPemFile(sslcert, "sslcert") : undefined;
  const key = sslkey ? readPemFile(sslkey, "sslkey") : undefined;

  let ca: string | undefined;
  let useSystemCa = false;

  const inlineCa = envSource.DATABASE_SSL_CA?.trim();
  const caPath = envSource.DATABASE_SSL_CA_PATH?.trim();
  const pgRootCert = envSource.PGSSLROOTCERT?.trim();

  if (inlineCa) {
    ca = assertPemCertificate(inlineCa, "DATABASE_SSL_CA");
  } else if (caPath) {
    ca = assertPemCertificate(readPemFile(caPath, "DATABASE_SSL_CA_PATH"), "DATABASE_SSL_CA_PATH");
  } else if (pgRootCert) {
    if (pgRootCert.toLowerCase() === "system") {
      useSystemCa = true;
    } else {
      ca = assertPemCertificate(readPemFile(pgRootCert, "PGSSLROOTCERT"), "PGSSLROOTCERT");
    }
  } else if (sslrootcert) {
    if (sslrootcert.toLowerCase() === "system") {
      useSystemCa = true;
    } else {
      ca = assertPemCertificate(
        readPemFile(sslrootcert, "sslrootcert"),
        "DATABASE_URL sslrootcert",
      );
    }
  } else if (envSource.DATABASE_SSL_ALLOW_SYSTEM_CA === "true") {
    useSystemCa = true;
  }

  for (const param of SSL_URL_PARAMS) {
    parsed.searchParams.delete(param);
  }
  const sanitizedConnectionString = parsed.toString();

  const sslDisabledByParam = sslParam !== undefined && DISABLED_SSL_VALUES.has(sslParam);
  if (sslmode === "disable" || sslDisabledByParam) {
    if (
      ca ||
      useSystemCa ||
      cert ||
      (sslmode && sslmode !== "disable") ||
      sslParam === "true" ||
      sslParam === "1"
    ) {
      throw new Error(
        "Cannot combine sslmode=disable or ssl=false/0 with explicit CA, mTLS, or TLS-enabling configuration.",
      );
    }
    return { connectionString: sanitizedConnectionString, ssl: undefined };
  }

  if (!isProduction && isLoopback && !ca && !useSystemCa && !cert && !sslmode && !sslParam) {
    return { connectionString: sanitizedConnectionString, ssl: undefined };
  }

  if (isProduction && !ca && !useSystemCa) {
    throw new Error(
      "PostgreSQL TLS in production requires a CA certificate (DATABASE_SSL_CA, DATABASE_SSL_CA_PATH, PGSSLROOTCERT, or sslrootcert) or explicit DATABASE_SSL_ALLOW_SYSTEM_CA=true.",
    );
  }

  const ssl: ConnectionOptions = {
    rejectUnauthorized: true,
    ...(ca ? { ca } : {}),
    ...(cert && key ? { cert, key } : {}),
  };

  return {
    connectionString: sanitizedConnectionString,
    ssl,
  };
}
