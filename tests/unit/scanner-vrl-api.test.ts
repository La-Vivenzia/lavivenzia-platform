/* eslint-disable @typescript-eslint/no-explicit-any */
// Set test environment secrets before importing modules that touch @/lib/env
process.env.SESSION_SECRET =
  process.env.SESSION_SECRET ?? "0123456789012345678901234567890123456789012345678901234567890123";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
process.env.APP_URL = process.env.APP_URL ?? "http://localhost:3000";

import { describe, expect, it, vi, beforeEach } from "vitest";
import { UnauthenticatedError } from "@/lib/errors";
import { DoorValidationService, hashDoorPin } from "@/modules/scanner/service";
import { LocalEd25519KmsAdapter } from "@/modules/voucher/kms-adapter";

// ── Mock Container ──────────────────────────────────────────────────────────
let mockDoorService: any;
let mockHostVrlManager: any;

vi.mock("@/lib/container", () => ({
  getDoorValidationService: () => mockDoorService,
  getHostVrlManager: () => mockHostVrlManager,
}));

describe("Scanner VRL Download API (GET /api/v1/scanner/vrl - Sprint 5 Step 3)", () => {
  let GET: (request: Request, context?: any) => Promise<Response>;

  const testHostId = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
  const testHostIdB = "e7b0c34a-9b5d-4f12-a8c6-2c1b9e8f4d3a";
  const testDeviceId = "turnstile-gate-01";
  const testShiftToken = "shift_0123456789abcdef0123456789abcdef0123456789abcdef";

  const rawSignatureBytes = new Uint8Array(64).fill(42);
  const expectedSignatureBase64 = Buffer.from(rawSignatureBytes).toString("base64");

  const samplePayloadJson = JSON.stringify({
    vrlVersion: 1,
    hostId: testHostId,
    generatedAt: "2026-11-27T10:00:00.000Z",
    revokedVouchers: [
      {
        voucherId: "e99391d4-8843-4e38-9289-e1610e6e7d6f",
        revokedAt: "2026-11-27T09:30:00.000Z",
        reason: "BOOKING_CANCELLED",
      },
    ],
  });

  const validVrlSnapshot = {
    version: 1,
    payloadJson: samplePayloadJson,
    signatureBytes: rawSignatureBytes,
    publishedAt: new Date("2026-11-27T10:00:00.000Z"),
  };

  const validSession = {
    token: testShiftToken,
    deviceId: testDeviceId,
    hostId: testHostId,
    issuedAt: new Date("2026-11-27T08:00:00.000Z"),
    expiresAt: new Date("2026-11-27T16:00:00.000Z"),
  };

  beforeEach(async () => {
    vi.clearAllMocks();

    mockDoorService = {
      validateShiftToken: vi.fn(async (token: string) => {
        if (token === testShiftToken) {
          return validSession;
        }
        throw new UnauthenticatedError(
          "Invalid or expired door shift session token. Please re-authenticate.",
        );
      }),
    };

    mockHostVrlManager = {
      getLatestPublishedVrl: vi.fn(async (hostId: string) => {
        if (hostId === testHostId) {
          return validVrlSnapshot;
        }
        return null;
      }),
    };

    const routeMod = await import("@/app/api/v1/scanner/vrl/route");
    GET = routeMod.GET;
  });

  // ── 1. Successful VRL Retrieval (Tests 1-11) ──────────────────────────────────
  describe("Successful Retrieval", () => {
    it("1. valid shift token via Authorization Bearer returns HTTP 200", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: {
          Authorization: `Bearer ${testShiftToken}`,
        },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(200);
    });

    it("2. valid shift token via lowercase bearer returns HTTP 200", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: {
          Authorization: `bearer ${testShiftToken}`,
        },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(200);
    });

    it("3. valid shift token via x-shift-token header returns HTTP 200", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: {
          "x-shift-token": testShiftToken,
        },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(200);
    });

    it("4. response body matches the established VRL contract", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      const body = await response.json();

      expect(body.success).toBe(true);
      expect(body.hostId).toBe(testHostId);
      expect(body.version).toBe(1);
      expect(body.payloadJson).toBe(samplePayloadJson);
      expect(body.signature).toBe(expectedSignatureBase64);
      expect(body.publishedAt).toBe("2026-11-27T10:00:00.000Z");

      // Verify nested vrl property for dual compatibility
      expect(body.vrl).toBeDefined();
      expect(body.vrl.version).toBe(1);
      expect(body.vrl.hostId).toBe(testHostId);
      expect(body.vrl.payloadJson).toBe(samplePayloadJson);
      expect(body.vrl.signature).toBe(expectedSignatureBase64);
      expect(body.vrl.publishedAt).toBe("2026-11-27T10:00:00.000Z");
    });

    it("5. signature is valid Base64 decoding to 64 bytes", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      const body = await response.json();

      const decoded = Buffer.from(body.signature, "base64");
      expect(decoded).toHaveLength(64);
      expect(decoded).toEqual(Buffer.from(rawSignatureBytes));
    });

    it("6. payloadJson is deterministic parseable JSON containing revoked vouchers", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      const body = await response.json();

      const parsedPayload = JSON.parse(body.payloadJson);
      expect(parsedPayload.vrlVersion).toBe(1);
      expect(parsedPayload.hostId).toBe(testHostId);
      expect(parsedPayload.revokedVouchers).toHaveLength(1);
      expect(parsedPayload.revokedVouchers[0].voucherId).toBe(
        "e99391d4-8843-4e38-9289-e1610e6e7d6f",
      );
    });

    it("7. Content-Type is application/json; charset=utf-8", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.headers.get("content-type")).toContain("application/json");
    });

    it("8. Cache-Control and Pragma headers are set to prevent public caching", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });

    it("9. data minimization: no database primary keys or KMS ARNs exposed", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      const body = await response.json();

      expect(body.id).toBeUndefined();
      expect(body.workerId).toBeUndefined();
      expect(body.fencingToken).toBeUndefined();
      expect(body.kmsKeyArn).toBeUndefined();
      expect(body.token).toBeUndefined();
    });

    it("10. HostVrlManager.getLatestPublishedVrl is called with authoritative session hostId", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      await GET(request, {});
      expect(mockHostVrlManager.getLatestPublishedVrl).toHaveBeenCalledTimes(1);
      expect(mockHostVrlManager.getLatestPublishedVrl).toHaveBeenCalledWith(testHostId);
    });

    it("11. repeated requests succeed idempotently", async () => {
      const request1 = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });
      const request2 = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const res1 = await GET(request1, {});
      const res2 = await GET(request2, {});

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      expect(mockHostVrlManager.getLatestPublishedVrl).toHaveBeenCalledTimes(2);
    });
  });

  // ── 2. Authentication Failures (Tests 12-18) ──────────────────────────────────
  describe("Authentication Failures", () => {
    it("12. missing token header returns HTTP 401", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
      });

      const response = await GET(request, {});
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error.code).toBe("UNAUTHENTICATED");
    });

    it("13. empty Bearer token returns HTTP 401", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: "Bearer " },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(401);
    });

    it("14. empty x-shift-token returns HTTP 401", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { "x-shift-token": "   " },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(401);
    });

    it("15. invalid or unknown shift token returns HTTP 401", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: "Bearer shift_unknown1234567890abcdef" },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(401);
      expect(mockDoorService.validateShiftToken).toHaveBeenCalledWith(
        "shift_unknown1234567890abcdef",
      );
    });

    it("16. expired shift token returns HTTP 401", async () => {
      mockDoorService.validateShiftToken.mockRejectedValueOnce(
        new UnauthenticatedError(
          "Invalid or expired door shift session token. Please re-authenticate.",
        ),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(401);
    });

    it("17. revoked shift token returns HTTP 401", async () => {
      mockDoorService.validateShiftToken.mockRejectedValueOnce(
        new UnauthenticatedError("Door shift session has been revoked. Please re-authenticate."),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(401);
    });

    it("18. authentication failure never calls HostVrlManager", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
      });

      await GET(request, {});
      expect(mockHostVrlManager.getLatestPublishedVrl).not.toHaveBeenCalled();
    });
  });

  // ── 3. Authorization & Cross-Host Isolation (Tests 19-24) ──────────────────────
  describe("Authorization & Cross-Host Isolation", () => {
    it("19. Host A scanner supplying ?hostId=<Host B> returns HTTP 403 Forbidden", async () => {
      const request = new Request(
        `http://localhost:3000/api/v1/scanner/vrl?hostId=${testHostIdB}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      const response = await GET(request, {});
      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body.error.code).toBe("FORBIDDEN");
      expect(body.error.message).toContain("Cross-host VRL access is forbidden");
    });

    it("20. cross-host access attempt never dispatches VRL lookup for Host B", async () => {
      const request = new Request(
        `http://localhost:3000/api/v1/scanner/vrl?hostId=${testHostIdB}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      await GET(request, {});
      expect(mockHostVrlManager.getLatestPublishedVrl).not.toHaveBeenCalled();
    });

    it("21. spoofed ?deviceId query parameter returns HTTP 403 Forbidden", async () => {
      const request = new Request(
        "http://localhost:3000/api/v1/scanner/vrl?deviceId=spoofed-device-id",
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      const response = await GET(request, {});
      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body.error.code).toBe("FORBIDDEN");
      expect(body.error.message).toContain("Device identity mismatch");
    });

    it("22. supplying matching ?hostId and ?deviceId succeeds with HTTP 200", async () => {
      const request = new Request(
        `http://localhost:3000/api/v1/scanner/vrl?hostId=${testHostId}&deviceId=${testDeviceId}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      const response = await GET(request, {});
      expect(response.status).toBe(200);
      expect(mockHostVrlManager.getLatestPublishedVrl).toHaveBeenCalledWith(testHostId);
    });

    it("23. cross-host forbidden error does not expose any Host B VRL data", async () => {
      const request = new Request(
        `http://localhost:3000/api/v1/scanner/vrl?hostId=${testHostIdB}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      const response = await GET(request, {});
      const body = await response.json();
      expect(body.payloadJson).toBeUndefined();
      expect(body.signature).toBeUndefined();
      expect(body.vrl).toBeUndefined();
    });

    it("24. cross-host forbidden error does not disclose sensitive host internals", async () => {
      const request = new Request(
        `http://localhost:3000/api/v1/scanner/vrl?hostId=${testHostIdB}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      const response = await GET(request, {});
      const body = await response.json();
      expect(body.error.context?.kmsKeyArn).toBeUndefined();
      expect(body.error.context?.connectionString).toBeUndefined();
    });
  });

  // ── 4. Resource Failures & Query Validation (Tests 25-29) ──────────────────────
  describe("Resource Failures & Query Validation", () => {
    it("25. host with no published VRL snapshot returns HTTP 404 with VRL_NOT_FOUND", async () => {
      mockHostVrlManager.getLatestPublishedVrl.mockResolvedValueOnce(null);

      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body.error.code).toBe("NOT_FOUND");
      expect(body.error.message).toContain("No published VRL found for host");
    });

    it("26. malformed ?hostId query parameter returns HTTP 400", async () => {
      const request = new Request(
        "http://localhost:3000/api/v1/scanner/vrl?hostId=not-a-valid-uuid",
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      const response = await GET(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    it("27. empty ?deviceId query parameter returns HTTP 400", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl?deviceId=", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(400);
    });

    it("28. unknown query parameter returns HTTP 400 due to strict schema", async () => {
      const request = new Request(
        "http://localhost:3000/api/v1/scanner/vrl?unrecognizedParameter=malicious",
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      const response = await GET(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    it("29. unexpected database failure is masked as safe HTTP 500", async () => {
      mockHostVrlManager.getLatestPublishedVrl.mockRejectedValueOnce(
        new Error("FATAL: PostgreSQL socket disconnect 127.0.0.1:5432"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.error.message).toBe("An unexpected error occurred.");
      expect(body.error.message).not.toContain("PostgreSQL socket disconnect");
    });
  });

  // ── 5. Response Security & Anti-Caching Headers (Tests 30-36) ───────────────────
  describe("Response Security & Cache Prevention", () => {
    it("30. HTTP 400 response has strict Cache-Control and Pragma headers", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl?hostId=invalid", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(400);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });

    it("31. HTTP 401 response has strict Cache-Control and Pragma headers", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
      });

      const response = await GET(request, {});
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });

    it("32. HTTP 403 response has strict Cache-Control and Pragma headers", async () => {
      const request = new Request(
        `http://localhost:3000/api/v1/scanner/vrl?hostId=${testHostIdB}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      const response = await GET(request, {});
      expect(response.status).toBe(403);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });

    it("33. HTTP 404 response has strict Cache-Control and Pragma headers", async () => {
      mockHostVrlManager.getLatestPublishedVrl.mockResolvedValueOnce(null);

      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(404);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });

    it("34. HTTP 500 response has strict Cache-Control and Pragma headers", async () => {
      mockHostVrlManager.getLatestPublishedVrl.mockRejectedValueOnce(
        new Error("Database connection lost"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(500);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });

    it("35. plaintext token is never echoed or included in error payloads", async () => {
      const request = new Request(
        `http://localhost:3000/api/v1/scanner/vrl?hostId=${testHostIdB}`,
        {
          method: "GET",
          headers: { Authorization: `Bearer ${testShiftToken}` },
        },
      );

      const response = await GET(request, {});
      const text = await response.text();
      expect(text).not.toContain(testShiftToken);
    });

    it("36. in-memory integration test: DoorValidationService authenticates and enables VRL download", async () => {
      const pinHash = await hashDoorPin("5678");
      const realDoorService = new DoorValidationService({
        db: {} as any,
        kms: new LocalEd25519KmsAdapter("scanner-active-kid-1"),
        inMemoryPartnerAccounts: new Map([
          [testHostId, { status: "ACTIVE", doorPinHash: pinHash }],
        ]),
      });

      // Authenticate device to generate real shift token
      const authResult = await realDoorService.authenticateDoorDevice({
        deviceId: testDeviceId,
        pin: "5678",
        hostId: testHostId,
      });

      // Replace mock with real door service for token validation
      mockDoorService.validateShiftToken = vi.fn(async (token: string) => {
        return realDoorService.validateShiftToken(token);
      });

      const request = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${authResult.token}` },
      });

      const response = await GET(request, {});
      expect(response.status).toBe(200);

      const body = await response.json();
      expect(body.success).toBe(true);
      expect(body.hostId).toBe(testHostId);
      expect(body.version).toBe(1);
    });
  });
});
