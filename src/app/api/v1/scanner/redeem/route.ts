import { z } from "zod";
import { getDoorValidationService } from "@/lib/container";
import { UnauthenticatedError } from "@/lib/errors";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";

export const dynamic = "force-dynamic";

const redeemBodySchema = z.object({
  qrPayload: z.string().min(1, "qrPayload cannot be empty"),
  deviceId: z.string().optional(),
  scannerUserId: z.string().uuid("scannerUserId must be a valid UUID").optional(),
  isOfflineSync: z.boolean().optional(),
  offlineScannedAt: z
    .string()
    .datetime("offlineScannedAt must be a valid ISO 8601 datetime string")
    .optional(),
});

/**
 * Extracts the 8-hour door scanner shift token from request headers.
 * Accepts either:
 * - Authorization: Bearer shift_<token>
 * - x-shift-token: shift_<token>
 */
function extractShiftToken(request: Request): string {
  const authHeader = request.headers.get("authorization");
  if (authHeader && authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }
  const xShiftToken = request.headers.get("x-shift-token");
  if (xShiftToken && xShiftToken.trim()) {
    return xShiftToken.trim();
  }
  throw new UnauthenticatedError(
    "Missing door scanner shift session token. Please provide Authorization: Bearer <shift_token> or x-shift-token header.",
  );
}

/**
 * Extracts client IP and User-Agent headers for redemption audit logging.
 */
function extractClientInfo(request: Request) {
  const forwardedFor = request.headers.get("x-forwarded-for");
  const ipAddress = forwardedFor
    ? forwardedFor.split(",")[0]?.trim() || undefined
    : request.headers.get("x-real-ip")?.trim() || undefined;
  const userAgent = request.headers.get("user-agent")?.trim() || undefined;
  return { ipAddress, userAgent };
}

/**
 * POST /api/v1/scanner/redeem — Scanner Redemption API (LA-12 Phase 2 Sprint 4 Step 4).
 *
 * Implements:
 * 1. Scanner shift-token authorization verification via Authorization Bearer or x-shift-token.
 * 2. Strict rejection of unauthenticated requests with HTTP 401.
 * 3. Authoritative device binding (rejects deviceId spoofing attempts with HTTP 403).
 * 4. PureEd25519 signature verification against active KMS verification keys.
 * 5. Rejection of revoked KMS keys, expired vouchers, and malformed QR payloads with HTTP 400.
 * 6. Concurrency-safe double-spend protection via SELECT ... FOR UPDATE OF v with HTTP 409 Conflict.
 * 7. Host tenant boundary isolation with HTTP 403 Forbidden.
 * 8. Stale offline synchronization lockout (> 8 hours) with HTTP 400.
 * 9. Privacy-preserving audit logging (raw_payload = null, zero PII) committed via Structured Outcome.
 */
export const POST = withRoute(async (request: Request) => {
  const shiftToken = extractShiftToken(request);
  const body = await parseJsonBody(request, redeemBodySchema);
  const { ipAddress, userAgent } = extractClientInfo(request);

  const result = await getDoorValidationService().validateAndRedeemVoucher({
    shiftToken,
    qrPayload: body.qrPayload,
    deviceId: body.deviceId,
    scannerUserId: body.scannerUserId,
    ipAddress,
    userAgent,
    isOfflineSync: body.isOfflineSync,
    offlineScannedAt: body.offlineScannedAt ? new Date(body.offlineScannedAt) : undefined,
  });

  const response = jsonResponse(result, 200);
  response.headers.set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate");
  response.headers.set("Pragma", "no-cache");
  return response;
});
