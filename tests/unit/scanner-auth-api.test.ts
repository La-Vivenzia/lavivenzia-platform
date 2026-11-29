/* eslint-disable @typescript-eslint/no-explicit-any */
// Set test environment secrets before importing modules that touch @/lib/env
process.env.SESSION_SECRET =
  process.env.SESSION_SECRET ?? "0123456789012345678901234567890123456789012345678901234567890123";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
process.env.APP_URL = process.env.APP_URL ?? "http://localhost:3000";

import { describe, expect, it, vi, beforeEach } from "vitest";
import { ForbiddenError, NotFoundError, UnauthenticatedError } from "@/lib/errors";
import { DoorValidationService, hashDoorPin } from "@/modules/scanner/service";
import { LocalEd25519KmsAdapter } from "@/modules/voucher/kms-adapter";

// ── Mock Container ──────────────────────────────────────────────────────────
let mockDoorService: any;
vi.mock("@/lib/container", () => ({
  getDoorValidationService: () => mockDoorService,
}));

describe("Scanner Authentication API (POST /api/v1/scanner/auth - Sprint 5 Step 2)", () => {
  let POST: (request: Request, context?: any) => Promise<Response>;

  const validDeviceId = "turnstile-gate-01";
  const validPin = "4829";
  const validHostId = "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d";

  const validResult = {
    token: "shift_0123456789abcdef0123456789abcdef0123456789abcdef",
    deviceId: validDeviceId,
    hostId: validHostId,
    issuedAt: new Date("2026-11-27T10:00:00.000Z"),
    expiresAt: new Date("2026-11-27T18:00:00.000Z"),
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    const routeMod = await import("@/app/api/v1/scanner/auth/route");
    POST = routeMod.POST;

    mockDoorService = {
      authenticateDoorDevice: vi.fn(async () => validResult),
    };
  });

  // ── 1. Successful Authentication ───────────────────────────────────────────
  describe("Successful Authentication", () => {
    it("1. valid request returns HTTP 200", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(200);
    });

    it("2. response contains success: true", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const body = await response.json();
      expect(body.success).toBe(true);
    });

    it("3. response contains the service-provided token", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const body = await response.json();
      expect(body.token).toBe(validResult.token);
    });

    it("4. response contains the service-provided expiry as ISO 8601 string", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const body = await response.json();
      expect(body.expiresAt).toBe("2026-11-27T18:00:00.000Z");
    });

    it("5. response contains the expected deviceId", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const body = await response.json();
      expect(body.deviceId).toBe(validDeviceId);
    });

    it("6. response contains the expected hostId", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const body = await response.json();
      expect(body.hostId).toBe(validHostId);
    });

    it("7. service is called exactly once", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      await POST(request, {});
      expect(mockDoorService.authenticateDoorDevice).toHaveBeenCalledTimes(1);
    });

    it("8. service receives the expected validated arguments unmodified", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      await POST(request, {});
      expect(mockDoorService.authenticateDoorDevice).toHaveBeenCalledWith({
        deviceId: validDeviceId,
        pin: validPin,
        hostId: validHostId,
      });
    });

    it("9. successful response includes no-cache and pragma headers", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("pragma")).toBe("no-cache");
    });
  });

  // ── 2. Input Validation ────────────────────────────────────────────────────
  describe("Input Validation", () => {
    it("10. missing deviceId returns HTTP 400", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    it("11. missing pin returns HTTP 400", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    it("12. missing hostId returns HTTP 400", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    it("13. invalid hostId UUID format returns HTTP 400", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: "not-a-valid-uuid",
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    it("14. empty deviceId returns HTTP 400", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "   ",
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    it("15. empty pin returns HTTP 400", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: "   ",
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    it("16. wrong field types return HTTP 400", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: 12345, // Number instead of string
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
    });

    it("17. malformed JSON body returns HTTP 400", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{malformed: json",
      });

      const response = await POST(request, {});
      expect(response.status).toBe(400);
      const body = await response.json();
      expect(body.error.code).toBe("VALIDATION_FAILED");
      expect(body.error.message).toMatch(/not valid JSON/i);
    });

    it("18. invalid requests do not invoke the authentication service", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: "",
          pin: validPin,
          hostId: "invalid-uuid",
        }),
      });

      await POST(request, {});
      expect(mockDoorService.authenticateDoorDevice).not.toHaveBeenCalled();
    });
  });

  // ── 3. Authentication Failures ─────────────────────────────────────────────
  describe("Authentication Failures", () => {
    it("19. invalid PIN returns HTTP 401", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new UnauthenticatedError(
          "Invalid door PIN. 4 attempts remaining before 30-minute lockout.",
        ),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: "0000",
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error.code).toBe("UNAUTHENTICATED");
      expect(body.error.message).toMatch(/4 attempts remaining/);
    });

    it("20. device lockout returns HTTP 401", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new UnauthenticatedError(
          `Device ${validDeviceId} is locked out due to 5 failed PIN attempts. Lockout expires at 2026-11-27T18:30:00.000Z`,
        ),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error.code).toBe("UNAUTHENTICATED");
      expect(body.error.message).toMatch(/locked out/);
    });

    it("21. suspended or inactive partner returns HTTP 403", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new ForbiddenError(
          `Partner account for host ${validHostId} is suspended. Authentication rejected.`,
        ),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(403);
      const body = await response.json();
      expect(body.error.code).toBe("FORBIDDEN");
      expect(body.error.message).toMatch(/suspended/);
    });

    it("22. host not found returns HTTP 404", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new NotFoundError(`Host ${validHostId} not found.`),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(404);
      const body = await response.json();
      expect(body.error.code).toBe("NOT_FOUND");
    });

    it("23. missing or unconfigured PIN maps to HTTP 401 UnauthenticatedError", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new UnauthenticatedError(
          `Door PIN authentication is not configured for host ${validHostId}.`,
        ),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      const body = await response.json();
      expect(body.error.code).toBe("UNAUTHENTICATED");
      expect(body.error.message).toMatch(/not configured/);
    });

    it("24. authentication failure responses include no-cache and pragma headers", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new UnauthenticatedError("Invalid door PIN."),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: "wrong",
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("pragma")).toBe("no-cache");
    });
  });

  // ── 4. Unexpected Failures ─────────────────────────────────────────────────
  describe("Unexpected Failures", () => {
    it("25. unexpected service error returns HTTP 500", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new Error("PostgreSQL connection terminated unexpectedly"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(500);
      const body = await response.json();
      expect(body.error.code).toBe("INTERNAL");
    });

    it("26. HTTP 500 response does not expose internal error messages", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new Error("SELECT * FROM secret_table WHERE error = 'fatal'"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const body = await response.json();
      expect(body.error.message).toBe("An unexpected error occurred.");
      expect(body.error.message).not.toContain("secret_table");
    });

    it("27. HTTP 500 response does not expose stack traces", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new Error("Crash in database connection pool"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const body = await response.json();
      expect(body.error.stack).toBeUndefined();
      expect(JSON.stringify(body)).not.toContain("at ");
    });

    it("28. HTTP 500 response does not expose PIN or token values", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new Error("Database write failure"),
      );

      const secretPin = "987654";
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: secretPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const rawText = await response.text();
      expect(rawText).not.toContain(secretPin);
      expect(rawText).not.toContain("shift_");
    });

    it("29. unexpected failures include no-cache and pragma headers", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new Error("Internal service failure"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.status).toBe(500);
      expect(response.headers.get("cache-control")).toBe(
        "private, no-cache, no-store, max-age=0, must-revalidate",
      );
      expect(response.headers.get("pragma")).toBe("no-cache");
    });
  });

  // ── 5. Security-Specific Invariants ────────────────────────────────────────
  describe("Security-Specific Invariants", () => {
    it("30. PIN is never echoed in any response", async () => {
      const secretPin = "7412";
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: secretPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const bodyText = await response.text();
      expect(bodyText).not.toContain(secretPin);
    });

    it("31. token is never returned in error responses", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new UnauthenticatedError("Wrong PIN"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: "wrong",
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const bodyText = await response.text();
      expect(bodyText).not.toContain("shift_");
      expect(bodyText).not.toContain("token");
    });

    it("32. no sensitive data or credentials appear in error JSON", async () => {
      mockDoorService.authenticateDoorDevice.mockRejectedValueOnce(
        new UnauthenticatedError("Authentication rejected"),
      );

      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      const body = await response.json();
      expect(body.error).toBeDefined();
      expect(body.error.code).toBe("UNAUTHENTICATED");
      expect(body.error.correlationId).toBeDefined();
      expect(body.token).toBeUndefined();
      expect(body.pin).toBeUndefined();
    });

    it("33. does not set cookies on scanner auth responses", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      const response = await POST(request, {});
      expect(response.headers.get("set-cookie")).toBeNull();
    });

    it("34. no request validation failure accidentally calls the service", async () => {
      const testCases = [
        {},
        { deviceId: validDeviceId },
        { pin: validPin },
        { hostId: validHostId },
        { deviceId: "", pin: validPin, hostId: validHostId },
        { deviceId: validDeviceId, pin: "", hostId: validHostId },
        { deviceId: validDeviceId, pin: validPin, hostId: "" },
      ];

      for (const payload of testCases) {
        const req = new Request("http://localhost:3000/api/v1/scanner/auth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const res = await POST(req, {});
        expect(res.status).toBe(400);
      }

      expect(mockDoorService.authenticateDoorDevice).not.toHaveBeenCalled();
    });

    it("35. no second authentication call occurs for a single valid request", async () => {
      const request = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: validPin,
          hostId: validHostId,
        }),
      });

      await POST(request, {});
      expect(mockDoorService.authenticateDoorDevice).toHaveBeenCalledTimes(1);
    });

    it("36. end-to-end integration: real DoorValidationService validates Argon2id PIN and returns shift token", async () => {
      const kms = new LocalEd25519KmsAdapter("e2e-scanner-kid-1");
      const pinHash = await hashDoorPin("7391");
      const realService = new DoorValidationService({
        db: {} as any,
        kms,
        inMemoryPartnerAccounts: new Map([
          [validHostId, { status: "ACTIVE", doorPinHash: pinHash }],
        ]),
      });
      mockDoorService = realService;

      // 1. Wrong PIN returns HTTP 401
      const wrongReq = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: "0000",
          hostId: validHostId,
        }),
      });
      const wrongRes = await POST(wrongReq, {});
      expect(wrongRes.status).toBe(401);
      const wrongBody = await wrongRes.json();
      expect(wrongBody.error.message).toMatch(/Invalid door PIN/);

      // 2. Correct PIN returns HTTP 200 with valid 8-hour shift token
      const correctReq = new Request("http://localhost:3000/api/v1/scanner/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          deviceId: validDeviceId,
          pin: "7391",
          hostId: validHostId,
        }),
      });
      const correctRes = await POST(correctReq, {});
      expect(correctRes.status).toBe(200);
      const correctBody = await correctRes.json();
      expect(correctBody.success).toBe(true);
      expect(correctBody.token.startsWith("shift_")).toBe(true);
      expect(correctBody.deviceId).toBe(validDeviceId);
      expect(correctBody.hostId).toBe(validHostId);

      // Verify token is usable on real validateShiftToken
      const validated = await realService.validateShiftToken(correctBody.token);
      expect(validated.deviceId).toBe(validDeviceId);
      expect(validated.hostId).toBe(validHostId);
    });
  });
});
