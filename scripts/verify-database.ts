import "../src/lib/load-env";

import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { resolvePostgresConnection } from "../src/lib/db-ssl";

/**
 * Verify that a database is provisioned as the schema expects.
 *
 * Checks extensions, tables, foreign keys, indexes, constraints and Prisma
 * client connectivity. Written as a script rather than a one-off command
 * because it is equally useful against staging and production after a migration
 * deploy — "did the extensions actually get created, and are the foreign keys
 * really there?" is exactly the question that goes unasked until something
 * fails at runtime.
 *
 * Exits non-zero on any missing item, so it can gate a deploy.
 */

const REQUIRED_EXTENSIONS = ["pgcrypto", "citext", "pg_trgm", "postgis", "vector"] as const;

export const REQUIRED_TABLES = [
  "users",
  "sessions",
  "roles",
  "permissions",
  "role_permissions",
  "user_roles",
  "audit_logs",
  "otp_challenges",
  "rate_limit_counters",
  "hosts",
  "experiences",
  "experience_media",
  "categories",
  "experience_slots",
  "notifications",
  "experience_embeddings",
  "ai_recommendation_events",
  "ai_ranking_profiles",
  "evening_plans",
  "evening_plan_reactions",
  "concierge_requests",
  "concierge_request_stops",
] as const;

/**
 * Foreign keys that must exist, with the delete behaviour the domain depends
 * on. Getting `ON DELETE` wrong is silent until the day someone deletes a user
 * and either orphans their sessions or cascades away an audit trail.
 */
export const REQUIRED_FOREIGN_KEYS: readonly {
  table: string;
  column: string;
  references: string;
  onDelete: string;
}[] = [
  { table: "sessions", column: "user_id", references: "users", onDelete: "CASCADE" },
  { table: "user_roles", column: "user_id", references: "users", onDelete: "CASCADE" },
  { table: "user_roles", column: "role_id", references: "roles", onDelete: "CASCADE" },
  { table: "role_permissions", column: "role_id", references: "roles", onDelete: "CASCADE" },
  {
    table: "role_permissions",
    column: "permission_id",
    references: "permissions",
    onDelete: "CASCADE",
  },
  // Audit rows outlive their actor deliberately: SET NULL, never CASCADE.
  // An audit log that disappears with the user it indicts is not an audit log.
  { table: "audit_logs", column: "actor_id", references: "users", onDelete: "SET NULL" },

  // Deleting an account removes the business profile and everything hanging off
  // it. Audit rows are the deliberate exception above.
  { table: "hosts", column: "user_id", references: "users", onDelete: "CASCADE" },
  { table: "hosts", column: "reviewed_by", references: "users", onDelete: "SET NULL" },
  { table: "experiences", column: "host_id", references: "hosts", onDelete: "CASCADE" },
  { table: "experiences", column: "reviewed_by", references: "users", onDelete: "SET NULL" },
  {
    table: "experience_media",
    column: "experience_id",
    references: "experiences",
    onDelete: "CASCADE",
  },
  // A retired category must not take listings with it: the listing survives
  // with no category rather than vanishing from a host inventory.
  { table: "experiences", column: "category_id", references: "categories", onDelete: "SET NULL" },
  {
    table: "experience_slots",
    column: "experience_id",
    references: "experiences",
    onDelete: "CASCADE",
  },
  { table: "notifications", column: "user_id", references: "users", onDelete: "CASCADE" },
  {
    table: "experience_embeddings",
    column: "experience_id",
    references: "experiences",
    onDelete: "CASCADE",
  },
  { table: "evening_plans", column: "user_id", references: "users", onDelete: "SET NULL" },
  {
    table: "evening_plan_reactions",
    column: "plan_id",
    references: "evening_plans",
    onDelete: "CASCADE",
  },
  { table: "concierge_requests", column: "user_id", references: "users", onDelete: "CASCADE" },
  {
    table: "concierge_request_stops",
    column: "request_id",
    references: "concierge_requests",
    onDelete: "CASCADE",
  },
  {
    table: "concierge_request_stops",
    column: "experience_id",
    references: "experiences",
    onDelete: "RESTRICT",
  },
];

/** Unique constraints the application relies on for correctness, not just tidiness. */
export const REQUIRED_UNIQUE: readonly { name: string; table: string; columns: string[] }[] = [
  { name: "users_email_key", table: "users", columns: ["email"] },
  { name: "sessions_token_hash_key", table: "sessions", columns: ["token_hash"] },
  { name: "roles_key_key", table: "roles", columns: ["key"] },
  { name: "permissions_key_key", table: "permissions", columns: ["key"] },
  // One host profile per account.
  { name: "hosts_user_id_key", table: "hosts", columns: ["user_id"] },
  // The public URL of a listing. Two listings cannot share one.
  { name: "experiences_slug_key", table: "experiences", columns: ["slug"] },
  { name: "experience_media_storage_key_key", table: "experience_media", columns: ["storage_key"] },
  { name: "categories_key_key", table: "categories", columns: ["key"] },
  {
    name: "experience_slots_experience_id_starts_at_key",
    table: "experience_slots",
    columns: ["experience_id", "starts_at"],
  },
  { name: "evening_plans_share_code_key", table: "evening_plans", columns: ["share_code"] },
  { name: "concierge_requests_reference_key", table: "concierge_requests", columns: ["reference"] },
  {
    name: "concierge_request_stops_request_id_step_order_key",
    table: "concierge_request_stops",
    columns: ["request_id", "step_order"],
  },
];

/** Ordinary B-tree indexes that exist for query performance rather than constraint enforcement. */
export const REQUIRED_INDEXES: readonly { name: string; table: string; columns: string[] }[] = [
  { name: "sessions_user_id_idx", table: "sessions", columns: ["user_id"] },
  { name: "sessions_expires_at_idx", table: "sessions", columns: ["expires_at"] },
  { name: "users_status_idx", table: "users", columns: ["status"] },
  { name: "user_roles_role_id_idx", table: "user_roles", columns: ["role_id"] },
  {
    name: "role_permissions_permission_id_idx",
    table: "role_permissions",
    columns: ["permission_id"],
  },
  { name: "audit_logs_occurred_at_idx", table: "audit_logs", columns: ["occurred_at"] },
  {
    name: "audit_logs_actor_id_occurred_at_idx",
    table: "audit_logs",
    columns: ["actor_id", "occurred_at"],
  },
  {
    name: "audit_logs_subject_type_subject_id_idx",
    table: "audit_logs",
    columns: ["subject_type", "subject_id"],
  },
  {
    name: "otp_challenges_email_purpose_created_at_idx",
    table: "otp_challenges",
    columns: ["email", "purpose", "created_at"],
  },
  { name: "otp_challenges_expires_at_idx", table: "otp_challenges", columns: ["expires_at"] },
  {
    name: "rate_limit_counters_window_start_idx",
    table: "rate_limit_counters",
    columns: ["window_start"],
  },

  // The host dashboard listing, and the operations review queue.
  {
    name: "experiences_host_id_status_updated_at_idx",
    table: "experiences",
    columns: ["host_id", "status", "updated_at"],
  },
  {
    name: "experiences_status_submitted_at_idx",
    table: "experiences",
    columns: ["status", "submitted_at"],
  },
  { name: "experiences_category_id_idx", table: "experiences", columns: ["category_id"] },
  {
    name: "experience_media_experience_id_position_idx",
    table: "experience_media",
    columns: ["experience_id", "position"],
  },
  { name: "hosts_verification_status_idx", table: "hosts", columns: ["verification_status"] },
  {
    name: "categories_is_active_position_idx",
    table: "categories",
    columns: ["is_active", "position"],
  },
  {
    name: "experience_slots_experience_id_starts_at_idx",
    table: "experience_slots",
    columns: ["experience_id", "starts_at"],
  },
  { name: "experience_slots_starts_at_idx", table: "experience_slots", columns: ["starts_at"] },
  {
    name: "notifications_user_id_created_at_idx",
    table: "notifications",
    columns: ["user_id", "created_at"],
  },
  {
    name: "notifications_user_id_read_at_idx",
    table: "notifications",
    columns: ["user_id", "read_at"],
  },
  {
    name: "ai_recommendation_events_surface_outcome_created_at_idx",
    table: "ai_recommendation_events",
    columns: ["surface", "outcome", "created_at"],
  },
  {
    name: "ai_recommendation_events_patron_id_created_at_idx",
    table: "ai_recommendation_events",
    columns: ["patron_id", "created_at"],
  },
  { name: "evening_plans_user_id_idx", table: "evening_plans", columns: ["user_id"] },
  {
    name: "evening_plan_reactions_plan_id_idx",
    table: "evening_plan_reactions",
    columns: ["plan_id"],
  },
  {
    name: "concierge_requests_user_id_created_at_idx",
    table: "concierge_requests",
    columns: ["user_id", "created_at"],
  },
  {
    name: "concierge_requests_status_created_at_idx",
    table: "concierge_requests",
    columns: ["status", "created_at"],
  },
  {
    name: "concierge_request_stops_experience_id_idx",
    table: "concierge_request_stops",
    columns: ["experience_id"],
  },
];

/** Specialized spatial (GiST), trigram (GIN), and vector (HNSW) indexes. */
export const REQUIRED_SPECIAL_INDEXES: readonly {
  name: string;
  table: string;
  method: "gist" | "gin" | "hnsw";
  columns: string[];
  opclass?: string;
}[] = [
  { name: "experiences_geo_idx", table: "experiences", method: "gist", columns: ["geo"] },
  {
    name: "experiences_title_idx",
    table: "experiences",
    method: "gin",
    columns: ["title"],
    opclass: "gin_trgm_ops",
  },
  {
    name: "experiences_summary_idx",
    table: "experiences",
    method: "gin",
    columns: ["summary"],
    opclass: "gin_trgm_ops",
  },
  {
    name: "experiences_city_idx",
    table: "experiences",
    method: "gin",
    columns: ["city"],
    opclass: "gin_trgm_ops",
  },
  {
    name: "hosts_display_name_idx",
    table: "hosts",
    method: "gin",
    columns: ["display_name"],
    opclass: "gin_trgm_ops",
  },
  {
    name: "experience_embeddings_hnsw_idx",
    table: "experience_embeddings",
    method: "hnsw",
    columns: ["embedding"],
    opclass: "vector_cosine_ops",
  },
];

/**
 * Check constraints that make an invariant true regardless of which code path
 * wrote the row. The service validates the same rules for the sake of a decent
 * error message; these are what make them guarantees.
 */
export const REQUIRED_CHECKS: readonly string[] = [
  "experiences_min_guests_check",
  "experiences_guest_range_check",
  "experiences_duration_check",
  "experiences_base_price_check",
  "experiences_coordinates_check",
  "experience_media_byte_size_check",
  "experience_media_position_check",
  "experience_slots_capacity_positive",
  "experience_slots_reserved_within_capacity",
  "experience_slots_ends_after_starts",
  "experience_slots_cutoff_not_negative",
  "evening_plan_reactions_reaction_check",
  "concierge_requests_source_type_check",
  "concierge_requests_guest_count_check",
  "concierge_requests_estimated_total_check",
  "concierge_request_stops_step_order_check",
  "concierge_request_stops_unit_price_check",
];

let failed = false;

function report(ok: boolean, label: string, detail = ""): void {
  if (ok) {
    console.log(`  ok       ${label}${detail ? `  ${detail}` : ""}`);
  } else {
    console.log(`  MISSING  ${label}${detail ? `  ${detail}` : ""}`);
    failed = true;
  }
}

function section(title: string): void {
  console.log(`\n${title}`);
}

async function main(): Promise<void> {
  const connectionString = process.env.DIRECT_DATABASE_URL ?? process.env.DATABASE_URL;

  if (!connectionString) {
    console.error("DATABASE_URL (or DIRECT_DATABASE_URL) must be set.");
    process.exit(1);
  }

  const pgConfig = resolvePostgresConnection(connectionString, process.env);
  const pool = new Pool({
    connectionString: pgConfig.connectionString,
    ...(pgConfig.ssl ? { ssl: pgConfig.ssl } : {}),
    max: 1,
  });

  try {
    const version = await pool.query<{ version: string }>("SELECT version()");
    console.log(version.rows[0]?.version ?? "unknown server version");

    // ── Extensions ──
    section("Extensions:");
    const extensions = await pool.query<{ extname: string; extversion: string }>(
      "SELECT extname, extversion FROM pg_extension",
    );
    const installed = new Map(extensions.rows.map((row) => [row.extname, row.extversion]));

    for (const name of REQUIRED_EXTENSIONS) {
      report(installed.has(name), name.padEnd(10), installed.get(name) ?? "");
    }

    // ── Tables ──
    section("Tables:");
    const tables = await pool.query<{ tablename: string }>(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    );
    const present = new Set(tables.rows.map((row) => row.tablename));

    for (const name of REQUIRED_TABLES) {
      report(present.has(name), name);
    }

    // ── Foreign keys ──
    section("Foreign keys:");
    const fks = await pool.query<{
      table_name: string;
      column_name: string;
      foreign_table: string;
      delete_rule: string;
    }>(`
      SELECT
        tc.table_name,
        kcu.column_name,
        ccu.table_name AS foreign_table,
        rc.delete_rule
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name
       AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage ccu
        ON ccu.constraint_name = tc.constraint_name
       AND ccu.table_schema = tc.table_schema
      JOIN information_schema.referential_constraints rc
        ON rc.constraint_name = tc.constraint_name
       AND rc.constraint_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
    `);

    for (const expected of REQUIRED_FOREIGN_KEYS) {
      const match = fks.rows.find(
        (row) =>
          row.table_name === expected.table &&
          row.column_name === expected.column &&
          row.foreign_table === expected.references,
      );

      const label = `${expected.table}.${expected.column} -> ${expected.references}`;

      if (!match) {
        report(false, label);
      } else if (match.delete_rule !== expected.onDelete) {
        report(false, label, `expected ON DELETE ${expected.onDelete}, found ${match.delete_rule}`);
      } else {
        report(true, label, `ON DELETE ${match.delete_rule}`);
      }
    }

    // ── Indexes and unique constraints ──
    // pg_index is the authority: it covers both explicit indexes and the ones
    // PostgreSQL creates to back a unique or primary key constraint.
    const indexes = await pool.query<{
      index_name: string;
      table_name: string;
      columns: string[];
      is_unique: boolean;
      is_primary: boolean;
      index_method: string;
      index_def: string;
    }>(`
      SELECT
        i.relname AS index_name,
        t.relname AS table_name,
        -- Cast to text: array_agg over the name type yields name[], which node-pg
        -- does not parse into a JS array, so the comparison below would see a
        -- raw string instead.
        array_agg(a.attname::text ORDER BY k.ord) AS columns,
        ix.indisunique AS is_unique,
        ix.indisprimary AS is_primary,
        am.amname AS index_method,
        pg_get_indexdef(ix.indexrelid) AS index_def
      FROM pg_index ix
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_am am ON am.oid = i.relam
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
      WHERE n.nspname = 'public'
      GROUP BY i.relname, t.relname, ix.indisunique, ix.indisprimary, am.amname, ix.indexrelid
    `);

    const hasIndex = (
      name: string,
      table: string,
      columns: string[],
      unique: boolean,
      method: string,
    ): boolean =>
      indexes.rows.some(
        (row) =>
          row.index_name === name &&
          row.table_name === table &&
          row.index_method === method &&
          row.is_unique === unique &&
          row.columns.length === columns.length &&
          row.columns.every((column, i) => column === columns[i]),
      );

    section("Unique constraints:");
    for (const expected of REQUIRED_UNIQUE) {
      report(
        hasIndex(expected.name, expected.table, expected.columns, true, "btree"),
        `${expected.table}(${expected.columns.join(", ")})`,
        expected.name,
      );
    }

    section("Indexes:");
    for (const expected of REQUIRED_INDEXES) {
      report(
        hasIndex(expected.name, expected.table, expected.columns, false, "btree"),
        `${expected.table}(${expected.columns.join(", ")})`,
        expected.name,
      );
    }

    section("Special indexes (GiST / GIN / HNSW):");
    for (const expected of REQUIRED_SPECIAL_INDEXES) {
      const match = indexes.rows.find(
        (row) =>
          row.index_name === expected.name &&
          row.table_name === expected.table &&
          row.index_method === expected.method &&
          !row.is_unique &&
          row.columns.length === expected.columns.length &&
          row.columns.every((column, i) => column === expected.columns[i]) &&
          (!expected.opclass || row.index_def.includes(expected.opclass)),
      );
      report(
        match !== undefined,
        expected.name,
        `${expected.table}(${expected.columns.join(", ")}) USING ${expected.method}${expected.opclass ? ` (${expected.opclass})` : ""}`,
      );
    }

    // ── Primary keys ──
    section("Primary keys:");
    for (const table of REQUIRED_TABLES) {
      report(
        indexes.rows.some((row) => row.table_name === table && row.is_primary),
        table,
      );
    }

    // ── Check constraints ──
    const checks = await pool.query<{ conname: string }>(`
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = 'public' AND c.contype = 'c'
    `);
    const checkNames = new Set(checks.rows.map((row) => row.conname));

    section("Check constraints:");
    for (const name of REQUIRED_CHECKS) {
      report(checkNames.has(name), name);
    }

    // ── Generated spatial column ──
    // ADR-0008. GENERATED rather than written by the application, so it cannot
    // drift from the latitude and longitude a host actually entered.
    const geo = await pool.query<{ is_generated: string; index_type: string | null }>(`
      SELECT
        a.attgenerated::text AS is_generated,
        (
          SELECT am.amname
          FROM pg_index ix
          JOIN pg_class i ON i.oid = ix.indexrelid
          JOIN pg_am am ON am.oid = i.relam
          WHERE ix.indrelid = a.attrelid AND a.attnum = ANY (ix.indkey)
          LIMIT 1
        ) AS index_type
      FROM pg_attribute a
      JOIN pg_class t ON t.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public' AND t.relname = 'experiences' AND a.attname = 'geo'
    `);

    section("Spatial column:");
    const geoRow = geo.rows[0];
    report(geoRow !== undefined, "experiences.geo exists");
    report(geoRow?.is_generated === "s", "experiences.geo is GENERATED ... STORED");
    // A B-tree on a geography column is inert; only GiST answers a distance or
    // viewport query.
    report(geoRow?.index_type === "gist", "experiences.geo has a GiST index");

    // ── Seeded vocabulary ──
    // Reported, not asserted: a freshly migrated database legitimately has none
    // until `npm run db:seed` runs.
    const counts = await pool.query<{
      roles: string;
      permissions: string;
      grants: string;
      categories: string;
    }>(`
      SELECT
        (SELECT count(*) FROM roles)::text                        AS roles,
        (SELECT count(*) FROM permissions)::text                  AS permissions,
        (SELECT count(*) FROM role_permissions)::text             AS grants,
        (SELECT count(*) FROM categories WHERE is_active)::text   AS categories
    `);
    const row = counts.rows[0];

    section("Seeded data:");
    console.log(`  roles            ${row?.roles ?? "0"}`);
    console.log(`  permissions      ${row?.permissions ?? "0"}`);
    console.log(`  role grants      ${row?.grants ?? "0"}`);
    console.log(`  categories       ${row?.categories ?? "0"}`);

    // ── Extension functionality ──
    // Confirms the extensions are not merely registered but working. Cheap
    // end-to-end proofs beat a row in pg_extension.
    section("Extension behaviour:");

    if (installed.has("postgis")) {
      const distance = await pool.query<{ metres: number }>(
        `SELECT ST_Distance(
           ST_MakePoint(73.8567, 18.5204)::geography,
           ST_MakePoint(72.8777, 19.0760)::geography
         ) AS metres`,
      );
      const km = Math.round((distance.rows[0]?.metres ?? 0) / 1000);
      report(km > 100 && km < 140, "postgis  ", `Pune to Mumbai = ${km} km (expected ~120)`);
    }

    if (installed.has("vector")) {
      const similarity = await pool.query<{ distance: number }>(
        `SELECT '[1,0,0]'::vector <-> '[0,1,0]'::vector AS distance`,
      );
      const d = Number(similarity.rows[0]?.distance ?? 0);
      report(Math.abs(d - Math.SQRT2) < 0.001, "vector   ", `L2 distance = ${d.toFixed(4)}`);
    }

    if (installed.has("citext")) {
      const ci = await pool.query<{ equal: boolean }>(
        `SELECT 'Test@Example.com'::citext = 'test@example.com'::citext AS equal`,
      );
      report(ci.rows[0]?.equal === true, "citext   ", "case-insensitive comparison");
    }

    if (installed.has("pg_trgm")) {
      const trgm = await pool.query<{ similarity: number }>(
        `SELECT similarity('Lonavala', 'Lonavla') AS similarity`,
      );
      const s = Number(trgm.rows[0]?.similarity ?? 0);
      report(s > 0.4, "pg_trgm  ", `fuzzy similarity = ${s.toFixed(3)}`);
    }

    if (installed.has("pgcrypto")) {
      const uuid = await pool.query<{ id: string }>(`SELECT gen_random_uuid()::text AS id`);
      report(typeof uuid.rows[0]?.id === "string", "pgcrypto ", "gen_random_uuid()");
    }
  } finally {
    await pool.end();
  }

  if (failed) {
    console.error("\nDatabase verification FAILED — see MISSING entries above.");
    process.exit(1);
  }

  console.log("\nDatabase verification passed.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error("Verification error:", error);
    process.exit(1);
  });
}
