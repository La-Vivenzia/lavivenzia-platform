/* eslint-disable @typescript-eslint/no-explicit-any */
// Set test environment secrets before importing modules that touch @/lib/env
process.env.SESSION_SECRET =
  process.env.SESSION_SECRET ?? "0123456789012345678901234567890123456789012345678901234567890123";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
process.env.APP_URL = process.env.APP_URL ?? "http://localhost:3000";

import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { LocalEd25519KmsAdapter } from "@/modules/voucher/kms-adapter";
import { DoorValidationService, hashDoorPin } from "@/modules/scanner/service";
import {
  packQrPayload,
  unpackQrPayload,
  computeVoucherCanonicalBytesAndDigest,
} from "@/modules/voucher/serializer";
import type { VoucherClaimsPayload } from "@/modules/voucher/ports";

// ── Mock Container ──────────────────────────────────────────────────────────
let mockDoorService: DoorValidationService;
vi.mock("@/lib/container", () => ({
  getDoorValidationService: () => mockDoorService,
}));

describe("Scanner Public-Key Discovery API (LA-12 Phase 2 Sprint 4 Step 3)", () => {
  let localKms: LocalEd25519KmsAdapter;
  let activeShiftToken: string;
  let GET: (request: Request, context?: any) => Promise<Response>;

  beforeEach(async () => {
    const routeMod = await import("@/app/api/v1/scanner/keys/route");
    GET = routeMod.GET;

    localKms = new LocalEd25519KmsAdapter("scanner-active-kid-1");
    const pinHash = await hashDoorPin("1234");
    mockDoorService = new DoorValidationService({
      db: {} as any,
      kms: localKms,
      inMemoryPartnerAccounts: new Map([
        ["host-tenant-01", { status: "ACTIVE", doorPinHash: pinHash }],
      ]),
    });

    // Authenticate a test door device to establish a valid 8-hour shift token
    const shift = await mockDoorService.authenticateDoorDevice({
      deviceId: "door-scanner-device-01",
      pin: "1234",
      hostId: "host-tenant-01",
    });
    activeShiftToken = shift.token;
  });

  it("1. authorized scanner with valid shift token retrieves public verification keys (HTTP 200)", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${activeShiftToken}`,
      },
    });

    const response = await GET(request, {});
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.version).toBe(1);
    expect(body.algorithm).toBe("Ed25519");
    expect(Array.isArray(body.keys)).toBe(true);
    expect(body.keys.length).toBeGreaterThanOrEqual(1);

    const activeKey = body.keys.find((k: any) => k.kid === "scanner-active-kid-1");
    expect(activeKey).toBeDefined();
    expect(activeKey.algorithm).toBe("Ed25519");
    expect(activeKey.status).toBe("ACTIVE");
    expect(typeof activeKey.publicKey).toBe("string");

    // Cache-Control headers check: strictly forbids stale caching of revoked keys
    expect(response.headers.get("cache-control")).toContain("private");
    expect(response.headers.get("cache-control")).toContain("no-cache");
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.get("cache-control")).toContain("must-revalidate");
    expect(response.headers.get("cache-control")).not.toContain("stale-while-revalidate");
  });

  it("2. supports x-shift-token header alternative to Authorization: Bearer", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        "x-shift-token": activeShiftToken,
      },
    });

    const response = await GET(request, {});
    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.keys.length).toBeGreaterThanOrEqual(1);
    expect(body.keys[0].kid).toBe("scanner-active-kid-1");
  });

  it("3. rejects unauthenticated request with missing shift token (HTTP 401)", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
    });

    const response = await GET(request, {});
    expect(response.status).toBe(401);

    const body = await response.json();
    expect(body.error).toBeDefined();
    expect(body.error.code).toBe("UNAUTHENTICATED");
  });

  it("4. rejects invalid or forged shift token with HTTP 401", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        Authorization: "Bearer shift_0123456789abcdef0123456789abcdef",
      },
    });

    const response = await GET(request, {});
    expect(response.status).toBe(401);

    const body = await response.json();
    expect(body.error.code).toBe("UNAUTHENTICATED");
    expect(body.error.message).toMatch(/Invalid or expired door shift session token/);
  });

  it("5. rejects customer session cookie (__Host-lv_session) without scanner shift token (HTTP 401)", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        Cookie: "__Host-lv_session=cust_valid_session_token_12345678",
      },
    });

    const response = await GET(request, {});
    // Scanner discovery endpoint strictly requires scanner shift tokens
    expect(response.status).toBe(401);
    const body = await response.json();
    expect(body.error.code).toBe("UNAUTHENTICATED");
  });

  it("6. rejects expired shift token (> 8 hours) with HTTP 401", async () => {
    vi.useFakeTimers();
    try {
      const shift = await mockDoorService.authenticateDoorDevice({
        deviceId: "device-expiry-test",
        pin: "1234",
        hostId: "host-tenant-01",
      });

      // Advance clock past 8-hour shift lifetime (8 hours + 1 minute)
      vi.advanceTimersByTime(8 * 3600 * 1000 + 60 * 1000);

      const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${shift.token}`,
        },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error.code).toBe("UNAUTHENTICATED");
      expect(body.error.message).toMatch(/Invalid or expired door shift session token/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("7. response schema and encoding: public key is valid 32-byte Base64 raw Ed25519 key", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${activeShiftToken}`,
      },
    });

    const response = await GET(request, {});
    const body = await response.json();

    for (const key of body.keys) {
      expect(key.kid).toBeDefined();
      expect(key.algorithm).toBe("Ed25519");
      expect(["ACTIVE", "ROTATED"]).toContain(key.status);

      // Verify Base64 encoding
      const rawPub = Buffer.from(key.publicKey, "base64");
      expect(rawPub.length).toBe(32); // PureEd25519 raw public key is 32 bytes
    }
  });

  it("8. private signing material, KMS ARNs, AWS credentials, and secrets are NEVER exposed", async () => {
    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${activeShiftToken}`,
      },
    });

    const response = await GET(request, {});
    const responseText = await response.text();
    const body = JSON.parse(responseText);

    // Verify sensitive keys do not exist in payload
    expect(responseText).not.toContain("privateKey");
    expect(responseText).not.toContain("kmsArn");
    expect(responseText).not.toContain("secretAccessKey");
    expect(responseText).not.toContain("accessKeyId");
    expect(responseText).not.toContain("sessionToken");
    expect(responseText).not.toContain("AWS_");
    expect(responseText).not.toContain("arn:aws:");

    for (const key of body.keys) {
      expect((key as any).privateKey).toBeUndefined();
      expect((key as any).arn).toBeUndefined();
      expect((key as any).kmsArn).toBeUndefined();
    }
  });

  it("9. key rotation: returns current active key and still-valid rotated previous keys", async () => {
    // Initial active key is "scanner-active-kid-1"
    // Rotate to generate a new active key
    const { newKeyId } = await localKms.rotateKey("scanner-active-kid-1");

    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${activeShiftToken}`,
      },
    });

    const response = await GET(request, {});
    const body = await response.json();

    // Verify both keys are returned
    expect(body.keys.length).toBe(2);

    const rotatedKey = body.keys.find((k: any) => k.kid === "scanner-active-kid-1");
    expect(rotatedKey).toBeDefined();
    expect(rotatedKey.status).toBe("ROTATED");

    const activeKey = body.keys.find((k: any) => k.kid === newKeyId);
    expect(activeKey).toBeDefined();
    expect(activeKey.status).toBe("ACTIVE");
  });

  it("10. retired key lifecycle: revoked keys are strictly excluded from verification keys", async () => {
    // Rotate and revoke the old key
    const { newKeyId } = await localKms.rotateKey("scanner-active-kid-1");
    await localKms.revokeKey("scanner-active-kid-1", "Simulated compromised key test");

    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${activeShiftToken}`,
      },
    });

    const response = await GET(request, {});
    const body = await response.json();

    // Only active uncompromised key should be present
    expect(body.keys.length).toBe(1);
    expect(body.keys[0].kid).toBe(newKeyId);
    expect(body.keys[0].status).toBe("ACTIVE");

    // Revoked key must NOT be returned for verification
    const revokedKey = body.keys.find((k: any) => k.kid === "scanner-active-kid-1");
    expect(revokedKey).toBeUndefined();
  });

  it("11. cryptographic compatibility: public key from endpoint successfully verifies real voucher signature", async () => {
    // Create and sign real voucher claims using localKms
    const claims: VoucherClaimsPayload = {
      voucherId: "550e8400-e29b-41d4-a716-446655440000",
      bookingId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      bookingReference: "LV-CRYPTO-TEST-01",
      experienceId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
      slotId: "123e4567-e89b-12d3-a456-426614174000",
      guestCount: 2,
      travellerEmail: "traveler@example.com",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };

    const { canonicalJson, canonicalMessageBytes } = computeVoucherCanonicalBytesAndDigest(claims);

    const signResult = await localKms.sign({
      keyId: "scanner-active-kid-1",
      message: canonicalMessageBytes,
    });

    const qrPayload = packQrPayload("scanner-active-kid-1", canonicalJson, signResult.signature);

    // Fetch public key from discovery endpoint
    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${activeShiftToken}`,
      },
    });

    const response = await GET(request, {});
    const body = await response.json();

    // Locate the matching public key
    const unpacked = unpackQrPayload(qrPayload);
    const matchingKey = body.keys.find((k: any) => k.kid === unpacked.keyId);
    expect(matchingKey).toBeDefined();
    if (!matchingKey) throw new Error("Matching key not found");

    // Construct Ed25519 KeyObject from raw 32-byte public key (using standard RFC 8410 SPKI DER prefix)
    const rawPub = Buffer.from(matchingKey.publicKey, "base64");
    const spkiDer = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), rawPub]);
    const keyObject = createPublicKey({ key: spkiDer, format: "der", type: "spki" });

    // Verify cryptographic signature directly using the retrieved public key
    const isValid = cryptoVerify(null, canonicalMessageBytes, keyObject, unpacked.signatureBytes);
    expect(isValid).toBe(true);

    // Verify tampering with signature fails
    const tamperedSig = new Uint8Array(unpacked.signatureBytes);
    tamperedSig[0] = (tamperedSig[0] ?? 0) ^ 0xff;
    const isTamperedValid = cryptoVerify(null, canonicalMessageBytes, keyObject, tamperedSig);
    expect(isTamperedValid).toBe(false);
  });

  it("12. read-only guarantee: zero voucher mutations, zero database writes, zero KMS signing", async () => {
    const signSpy = vi.spyOn(localKms, "sign");

    const request = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: {
        Authorization: `Bearer ${activeShiftToken}`,
      },
    });

    const response = await GET(request, {});
    expect(response.status).toBe(200);

    // Zero KMS sign calls
    expect(signSpy).not.toHaveBeenCalled();
  });

  it("13. key registry fallback: handles registry lookup gracefully and resolves active key", async () => {
    const mockRegistry = {
      listKeys: vi.fn().mockRejectedValue(new Error("Database connection timeout")),
      getKeyByKid: vi.fn(),
      getActiveKey: vi.fn(),
      registerKey: vi.fn(),
      activateKey: vi.fn(),
      rotateKey: vi.fn(),
      revokeKey: vi.fn(),
      updatePublicKey: vi.fn(),
      recoverOrCompleteRotation: vi.fn(),
    };

    const resilientService = new DoorValidationService({
      db: {} as any,
      kms: localKms,
      registry: mockRegistry,
      inMemoryPartnerAccounts: new Map([
        ["host-tenant-01", { status: "ACTIVE", doorPinHash: await hashDoorPin("1234") }],
      ]),
    });

    const shift = await resilientService.authenticateDoorDevice({
      deviceId: "resilient-device",
      pin: "1234",
      hostId: "host-tenant-01",
    });

    // Should gracefully fall through registry error to KMS adapter without throwing 500
    const keysResponse = await resilientService.getPublicVerificationKeys(shift.token);
    expect(keysResponse.version).toBe(1);
    expect(keysResponse.keys.length).toBeGreaterThanOrEqual(1);
    expect(keysResponse.keys[0]?.kid).toBe("scanner-active-kid-1");
  });

  it("14. revocation consistency: key revoked after scanner previously retrieved keys is excluded and rejected", async () => {
    // Phase 1: Scanner retrieves initial key list containing scanner-active-kid-1
    const initialRequest = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: { Authorization: `Bearer ${activeShiftToken}` },
    });
    const initialResponse = await GET(initialRequest, {});
    const initialBody = await initialResponse.json();
    expect(initialBody.keys.some((k: any) => k.kid === "scanner-active-kid-1")).toBe(true);

    // Phase 2: Sign a valid voucher under scanner-active-kid-1
    const claims: VoucherClaimsPayload = {
      voucherId: "660e8400-e29b-41d4-a716-446655440001",
      bookingId: "8c9e6679-7425-40de-944b-e07fc1f90ae8",
      bookingReference: "LV-REVOCATION-TEST-02",
      experienceId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
      slotId: "123e4567-e89b-12d3-a456-426614174000",
      guestCount: 2,
      travellerEmail: "traveler@example.com",
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    };
    const { canonicalJson, canonicalMessageBytes } = computeVoucherCanonicalBytesAndDigest(claims);
    const signResult = await localKms.sign({
      keyId: "scanner-active-kid-1",
      message: canonicalMessageBytes,
    });
    const qrPayload = packQrPayload("scanner-active-kid-1", canonicalJson, signResult.signature);

    // Phase 3: Emergency Key Revocation occurs
    const { newKeyId } = await localKms.rotateKey("scanner-active-kid-1");
    await localKms.revokeKey("scanner-active-kid-1", "Key compromise detected during active shift");

    // Phase 4: Scanner refreshes key discovery
    const refreshedRequest = new Request("http://localhost:3000/api/v1/scanner/keys", {
      method: "GET",
      headers: { Authorization: `Bearer ${activeShiftToken}` },
    });
    const refreshedResponse = await GET(refreshedRequest, {});
    expect(refreshedResponse.headers.get("cache-control")).toContain("no-store");
    expect(refreshedResponse.headers.get("cache-control")).not.toContain("stale-while-revalidate");

    const refreshedBody = await refreshedResponse.json();
    // Revoked key is excluded from refreshed list
    const revokedInList = refreshedBody.keys.find((k: any) => k.kid === "scanner-active-kid-1");
    expect(revokedInList).toBeUndefined();

    // New active key is present
    const newActiveInList = refreshedBody.keys.find((k: any) => k.kid === newKeyId);
    expect(newActiveInList).toBeDefined();

    // Phase 5: Verification of the voucher signed under the revoked key fails because kid is missing from trusted keys
    const unpacked = unpackQrPayload(qrPayload);
    const matchingKeyInScanner = refreshedBody.keys.find((k: any) => k.kid === unpacked.keyId);
    expect(matchingKeyInScanner).toBeUndefined();

    // Server-side validation also rejects immediately with ValidationError
    await expect(
      mockDoorService.validateAndRedeemVoucher({
        shiftToken: activeShiftToken,
        qrPayload,
      }),
    ).rejects.toThrow(/Voucher rejected: KMS signing key scanner-active-kid-1 has been revoked/);
  });
});
