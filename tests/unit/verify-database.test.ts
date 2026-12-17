import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  REQUIRED_CHECKS,
  REQUIRED_FOREIGN_KEYS,
  REQUIRED_INDEXES,
  REQUIRED_SPECIAL_INDEXES,
  REQUIRED_TABLES,
  REQUIRED_UNIQUE,
} from "../../scripts/verify-database";

const ROOT = resolve(process.cwd());
const MIGRATIONS_DIR = resolve(ROOT, "prisma/migrations");

function readAllMigrationSql(): string {
  const dirs = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  return dirs
    .map((dir) => readFileSync(resolve(MIGRATIONS_DIR, dir, "migration.sql"), "utf8"))
    .join("\n");
}

describe("verify-database inventory parity (LA-30)", () => {
  const allSql = readAllMigrationSql();
  const normalizedSql = allSql.replace(/\r?\n/g, " ");

  it("covers all 22 tables, 20 foreign keys, 46 non-PK indexes, and 17 CHECK constraints", () => {
    expect(REQUIRED_TABLES).toHaveLength(22);
    expect(REQUIRED_FOREIGN_KEYS).toHaveLength(20);
    expect(REQUIRED_UNIQUE).toHaveLength(12);
    expect(REQUIRED_INDEXES).toHaveLength(28);
    expect(REQUIRED_SPECIAL_INDEXES).toHaveLength(6);
    expect(REQUIRED_CHECKS).toHaveLength(17);
  });

  it("matches every CREATE TABLE, FK, index, and CHECK constraint in migration SQL", () => {
    const tables = [...normalizedSql.matchAll(/CREATE TABLE\s+"([^"]+)"/gi)].map((m) => m[1]!);
    expect(new Set(REQUIRED_TABLES)).toEqual(new Set(tables));

    const fks = [
      ...normalizedSql.matchAll(
        /ALTER TABLE\s+"([^"]+)"\s+ADD CONSTRAINT\s+"[^"]+"\s+FOREIGN KEY\s*\("([^"]+)"\)\s+REFERENCES\s+"([^"]+)"\("[^"]+"\)\s+ON DELETE\s+([A-Z ]+?)\s+ON UPDATE/gi,
      ),
    ].map((m) => ({
      table: m[1]!,
      column: m[2]!,
      references: m[3]!,
      onDelete: m[4]!.trim(),
    }));
    expect(REQUIRED_FOREIGN_KEYS).toHaveLength(fks.length);
    for (const fk of fks) {
      expect(REQUIRED_FOREIGN_KEYS).toContainEqual(fk);
    }

    const checks = [...normalizedSql.matchAll(/ADD CONSTRAINT\s+"([^"]+)"\s+CHECK\s*\(/gi)].map(
      (m) => m[1]!,
    );
    expect(new Set(REQUIRED_CHECKS)).toEqual(new Set(checks));

    const indexes = [
      ...normalizedSql.matchAll(
        /CREATE\s+(UNIQUE\s+)?INDEX\s+"([^"]+)"\s+ON\s+"([^"]+)"(?:\s+USING\s+(\w+))?\s*\(([^;]+?)\);/gi,
      ),
    ].map((m) => ({
      unique: Boolean(m[1]),
      name: m[2]!,
      table: m[3]!,
      method: (m[4] ?? "btree").toLowerCase(),
    }));

    const coveredNames = new Set([
      ...REQUIRED_UNIQUE.map((x) => x.name),
      ...REQUIRED_INDEXES.map((x) => x.name),
      ...REQUIRED_SPECIAL_INDEXES.map((x) => x.name),
    ]);
    expect(coveredNames).toEqual(new Set(indexes.map((x) => x.name)));
  });

  it("contains zero global or PostgreSQL TLS verification bypasses in runtime or CLI scripts", () => {
    const files = [
      "src/lib/db.ts",
      "src/lib/db-ssl.ts",
      "src/jobs/queue.ts",
      "prisma/seed.ts",
      "scripts/seed-pune-pilot.ts",
      "scripts/verify-database.ts",
      "scripts/grant-role.ts",
    ];

    for (const relPath of files) {
      const content = readFileSync(resolve(ROOT, relPath), "utf8");
      expect(content).not.toMatch(/NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']0["']/);
      expect(content).not.toMatch(/rejectUnauthorized\s*:\s*false/);
    }
  });
});
