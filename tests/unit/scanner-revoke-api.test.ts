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

describe("Scanner Shift Revocation API (POST /api/v1/scanner/revoke - Sprint 5 Step 4)", () => {
  let POST: (request: Request, context?: any) => Promise<Response>;

  const testHostId = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";
  const testDeviceId = "turnstile-gate-01";
  const testShiftToken = "shift_0123456789abcdef0123456789abcdef0123456789abcdef";

  const validSession = {
    token: testShiftToken,
    deviceId: testDeviceId,
    hostId: testHostId,
    issuedAt: new Date("2026-11-27T08:00:00.000Z"),
    expiresAt: new Date("2026-11-27T16:00:00.000Z"),
  };

  let isRevokedState = false;

  beforeEach(async () => {
    vi.clearAllMocks();
    isRevokedState = false;

    mockDoorService = {
      validateShiftToken: vi.fn(async (token: string) => {
        if (token !== testShiftToken) {
          throw new UnauthenticatedError(
            "Invalid or expired door shift session token. Please re-authenticate.",
          );
        }
        if (isRevokedState) {
          throw new UnauthenticatedError(
            "Door shift session has been revoked. Please re-authenticate.",
          );
        }
        return validSession;
      }),
      revokeShiftSession: vi.fn(async (token: string) => {
        if (token === testShiftToken) {
          isRevokedState = true;
        }
      }),
    };

    mockHostVrlManager = {
      getLatestPublishedVrl: vi.fn(async () => null),
    };

    const routeMod = await import("@/app/api/v1/scanner/revoke/route");
    POST = routeMod.POST;
  });

  // ── 1. Successful Revocation ────────────────────────────────────────────────
  describe("Successful Revocation", () => {
    it("1. valid shift token via Authorization Bearer returns HTTP 200", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${testShiftToken}`,
        },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(200);
    });

    it("2. valid shift token via lowercase bearer returns HTTP 200", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: {
          Authorization: `bearer ${testShiftToken}`,
        },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(200);
    });

    it("3. valid shift token via x-shift-token header returns HTTP 200", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: {
          "x-shift-token": testShiftToken,
        },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(200);
    });

    it("4. response body matches the established contract with session metadata", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await POST(request, {});
      const body = await response.json();

      expect(body.success).toBe(true);
      expect(body.message).toBe("Door shift session revoked successfully.");
      expect(body.deviceId).toBe(testDeviceId);
      expect(body.hostId).toBe(testHostId);
    });

    it("5. delegates directly to DoorValidationService.revokeShiftSession with clean token", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      await POST(request, {});
      expect(mockDoorService.revokeShiftSession).toHaveBeenCalledTimes(1);
      expect(mockDoorService.revokeShiftSession).toHaveBeenCalledWith(testShiftToken);
    });

    it("6. validates shift session before executing revocation", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      await POST(request, {});
      expect(mockDoorService.validateShiftToken).toHaveBeenCalledTimes(1);
      expect(mockDoorService.validateShiftToken).toHaveBeenCalledWith(testShiftToken);
    });
  });

  // ── 2. Authentication Failures ──────────────────────────────────────────────
  describe("Authentication Failures", () => {
    it("7. missing Authorization header returns HTTP 401", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error.code).toBe("UNAUTHENTICATED");
      expect(mockDoorService.revokeShiftSession).not.toHaveBeenCalled();
    });

    it("8. empty Bearer token returns HTTP 401", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: "Bearer " },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      expect(mockDoorService.revokeShiftSession).not.toHaveBeenCalled();
    });

    it("9. empty x-shift-token returns HTTP 401", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { "x-shift-token": "   " },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      expect(mockDoorService.revokeShiftSession).not.toHaveBeenCalled();
    });

    it("10. unknown or invalid shift token returns HTTP 401", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: "Bearer shift_unknown1234567890abcdef" },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      expect(mockDoorService.revokeShiftSession).not.toHaveBeenCalled();
    });

    it("11. expired shift token returns HTTP 401", async () => {
      mockDoorService.validateShiftToken.mockRejectedValueOnce(
        new UnauthenticatedError(
          "Invalid or expired door shift session token. Please re-authenticate.",
        ),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      expect(mockDoorService.revokeShiftSession).not.toHaveBeenCalled();
    });

    it("12. already-revoked shift token returns HTTP 401", async () => {
      isRevokedState = true;

      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error.message).toContain("Door shift session has been revoked");
      expect(mockDoorService.revokeShiftSession).not.toHaveBeenCalled();
    });

    it("13. repeated revocation attempt fails closed with HTTP 401 on second attempt", async () => {
      const request1 = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });
      const request2 = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const res1 = await POST(request1, {});
      expect(res1.status).toBe(200);

      const res2 = await POST(request2, {});
      expect(res2.status).toBe(401);
    });
  });

  // ── 3. Response Security & Anti-Caching ──────────────────────────────────────
  describe("Response Security & Cache Prevention", () => {
    it("14. HTTP 200 success response includes non-cacheable headers", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });

    it("15. HTTP 401 error response includes non-cacheable headers", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });

    it("16. HTTP 500 error response includes non-cacheable headers", async () => {
      mockDoorService.revokeShiftSession.mockRejectedValueOnce(
        new Error("Fatal database pool disconnect"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(500);
      expect(response.headers.get("Cache-Control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("Pragma")).toBe("no-cache");
    });

    it("17. plaintext shift token is never echoed in response body", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await POST(request, {});
      const text = await response.text();
      expect(text).not.toContain(testShiftToken);
    });

    it("18. plaintext shift token is never included in error response payload", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: "Bearer shift_tampered12345" },
      });

      const response = await POST(request, {});
      const text = await response.text();
      expect(text).not.toContain("shift_tampered12345");
    });

    it("19. unexpected database failure is masked as generic HTTP 500", async () => {
      mockDoorService.revokeShiftSession.mockRejectedValueOnce(
        new Error("FATAL: PostgreSQL socket disconnect 127.0.0.1:5432"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${testShiftToken}` },
      });

      const response = await POST(request, {});
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.error.message).toBe("An unexpected error occurred.");
      expect(body.error.message).not.toContain("PostgreSQL socket disconnect");
    });
  });

  // ── 4. End-to-End In-Memory Integration & Cross-Endpoint Invalidation ────────
  describe("Cross-Endpoint Revocation Behavior", () => {
    it("20. real DoorValidationService revokes session and invalidates downstream endpoints", async () => {
      const pinHash = await hashDoorPin("7890");
      const realDoorService = new DoorValidationService({
        db: {} as any,
        kms: new LocalEd25519KmsAdapter("scanner-active-kid-1"),
        inMemoryPartnerAccounts: new Map([
          [testHostId, { status: "ACTIVE", doorPinHash: pinHash }],
        ]),
      });

      // 1. Authenticate door device to establish valid session
      const authResult = await realDoorService.authenticateDoorDevice({
        deviceId: testDeviceId,
        pin: "7890",
        hostId: testHostId,
      });

      // 2. Wire container mock to use real door service
      mockDoorService.validateShiftToken = vi.fn(async (t: string) => {
        return realDoorService.validateShiftToken(t);
      });
      mockDoorService.revokeShiftSession = vi.fn(async (t: string) => {
        return realDoorService.revokeShiftSession(t);
      });
      mockDoorService.getPublicVerificationKeys = vi.fn(async (t: string) => {
        return realDoorService.getPublicVerificationKeys(t);
      });
      mockDoorService.validateAndRedeemVoucher = vi.fn(async (inp: any) => {
        return realDoorService.validateAndRedeemVoucher(inp);
      });

      // 3. Before revocation: validateShiftToken succeeds
      const initialSession = await realDoorService.validateShiftToken(authResult.token);
      expect(initialSession.deviceId).toBe(testDeviceId);

      // 4. Invoke POST /api/v1/scanner/revoke
      const revokeReq = new Request("http://localhost:3000/api/v1/scanner/revoke", {
        method: "POST",
        headers: { Authorization: `Bearer ${authResult.token}` },
      });
      const revokeRes = await POST(revokeReq, {});
      expect(revokeRes.status).toBe(200);

      // 5. After revocation: validateShiftToken fails with UnauthenticatedError
      await expect(realDoorService.validateShiftToken(authResult.token)).rejects.toThrow(
        UnauthenticatedError,
      );

      // 6. Calling revoke again with the revoked token returns HTTP 401
      const repeatedRevokeRes = await POST(revokeReq, {});
      expect(repeatedRevokeRes.status).toBe(401);

      // 7. Verify downstream scanner endpoints reject the revoked token:
      const keysRoute = await import("@/app/api/v1/scanner/keys/route");
      const vrlRoute = await import("@/app/api/v1/scanner/vrl/route");
      const redeemRoute = await import("@/app/api/v1/scanner/redeem/route");

      const downstreamReq = new Request("http://localhost:3000/api/v1/scanner/keys", {
        method: "GET",
        headers: { Authorization: `Bearer ${authResult.token}` },
      });
      const keysRes = await keysRoute.GET(downstreamReq, {});
      expect(keysRes.status).toBe(401);

      const vrlReq = new Request("http://localhost:3000/api/v1/scanner/vrl", {
        method: "GET",
        headers: { Authorization: `Bearer ${authResult.token}` },
      });
      const vrlRes = await vrlRoute.GET(vrlReq, {});
      expect(vrlRes.status).toBe(401);

      const redeemReq = new Request("http://localhost:3000/api/v1/scanner/redeem", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authResult.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ qrPayload: "mock.qr.payload" }),
      });
      const redeemRes = await redeemRoute.POST(redeemReq, {});
      expect(redeemRes.status).toBe(401);
    });
  });
});
