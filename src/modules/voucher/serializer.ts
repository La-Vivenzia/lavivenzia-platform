import { createHash } from "node:crypto";
import { ValidationError } from "@/lib/errors";
import { canonicalizeJson } from "@/modules/vrl/serializer";
import { VOUCHER_DOMAIN_SEPARATION_PREFIX, type VoucherClaimsPayload } from "./ports";

export function computeVoucherCanonicalBytesAndDigest(claims: VoucherClaimsPayload): {
  readonly canonicalJson: string;
  readonly canonicalMessageBytes: Buffer;
  readonly digestBytes: Buffer;
  readonly digestHex: string;
} {
  const canonicalJson = canonicalizeJson(claims);
  const canonicalMessageBytes = Buffer.from(
    `${VOUCHER_DOMAIN_SEPARATION_PREFIX}${canonicalJson}`,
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

/**
 * Encodes a buffer to unpadded Base64URL string.
 */
export function toBase64Url(buffer: Uint8Array): string {
  return Buffer.from(buffer)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Decodes an unpadded Base64URL string to Buffer.
 */
export function fromBase64Url(base64Url: string): Buffer {
  let base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
  while (base64.length % 4 !== 0) {
    base64 += "=";
  }
  return Buffer.from(base64, "base64");
}

/**
 * Packs a signed voucher into the compact mobile QR payload string.
 * Format: LV1.<kid>.<base64url(JCS_JSON)>.<base64url(64B_Signature)>
 */
export function packQrPayload(
  keyId: string,
  canonicalJson: string,
  signatureBytes: Uint8Array,
): string {
  if (!keyId || !canonicalJson || !signatureBytes) {
    throw new ValidationError("Missing keyId, canonicalJson, or signatureBytes for QR pack");
  }

  const payloadBase64Url = toBase64Url(Buffer.from(canonicalJson, "utf8"));
  const sigBase64Url = toBase64Url(signatureBytes);

  return `LV1.${keyId}.${payloadBase64Url}.${sigBase64Url}`;
}

/**
 * Unpacks and validates the components of a mobile QR payload string.
 */
export function unpackQrPayload(qrString: string): {
  readonly version: string;
  readonly keyId: string;
  readonly canonicalJson: string;
  readonly signatureBytes: Uint8Array;
  readonly claims: VoucherClaimsPayload;
} {
  if (!qrString || typeof qrString !== "string" || !qrString.startsWith("LV1.")) {
    throw new ValidationError("Invalid QR payload format: missing 'LV1.' protocol prefix");
  }

  const parts = qrString.split(".");
  if (parts.length !== 4) {
    throw new ValidationError("Invalid QR payload structure: expected 4 dot-separated tokens");
  }

  const [version, keyId, payloadBase64Url, sigBase64Url] = parts as [
    string,
    string,
    string,
    string,
  ];

  if (!keyId.trim()) {
    throw new ValidationError("Invalid QR payload: keyId is empty");
  }

  let canonicalJson: string;
  let claims: VoucherClaimsPayload;
  try {
    const rawBuffer = fromBase64Url(payloadBase64Url);
    canonicalJson = rawBuffer.toString("utf8");
    claims = JSON.parse(canonicalJson) as VoucherClaimsPayload;
  } catch (cause) {
    throw new ValidationError("Malformed claims in QR payload", {}, { cause });
  }

  const signatureBytes = new Uint8Array(fromBase64Url(sigBase64Url));
  if (signatureBytes.length !== 64) {
    throw new ValidationError(
      `Invalid signature length: expected 64 bytes, received ${signatureBytes.length}`,
    );
  }

  return {
    version,
    keyId,
    canonicalJson,
    signatureBytes,
    claims,
  };
}
