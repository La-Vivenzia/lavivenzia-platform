import { createHash } from "node:crypto";
import type { VrlClaimsPayload } from "./ports";

export const VRL_DOMAIN_SEPARATION_PREFIX = "LV_VRL_V1:";

/**
 * Deterministic JSON Canonicalization Scheme (RFC 8785) serializer.
 *
 * Ensures byte-for-byte reproducibility across server and offline door scanners.
 * Object keys are sorted lexicographically by UTF-16 code units.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }

  if (Array.isArray(value)) {
    const items = value.map((item) => canonicalizeJson(item));
    return `[${items.join(",")}]`;
  }

  const obj = value as Record<string, unknown>;
  const sortedKeys = Object.keys(obj).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const entries: string[] = [];

  for (const key of sortedKeys) {
    const val = obj[key];
    if (val !== undefined) {
      entries.push(`${JSON.stringify(key)}:${canonicalizeJson(val)}`);
    }
  }

  return `{${entries.join(",")}}`;
}

/**
 * Computes canonical bytes and 32-byte SHA-256 digest for VRL Claims.
 */
export function computeVrlCanonicalPayloadAndDigest(payload: VrlClaimsPayload): {
  readonly canonicalJson: string;
  readonly canonicalMessageBytes: Buffer;
  readonly digestBytes: Buffer;
  readonly digestHex: string;
} {
  const canonicalJson = canonicalizeJson(payload);
  const canonicalMessageBytes = Buffer.from(
    `${VRL_DOMAIN_SEPARATION_PREFIX}${canonicalJson}`,
    "utf8",
  );
  const digestBytes = createHash("sha256").update(canonicalMessageBytes).digest();
  const digestHex = digestBytes.toString("hex");

  return {
    canonicalJson,
    canonicalMessageBytes,
    digestBytes,
    digestHex,
  };
}
