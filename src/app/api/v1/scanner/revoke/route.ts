import { getDoorValidationService } from "@/lib/container";
import { UnauthenticatedError } from "@/lib/errors";
import { jsonResponse, withRoute } from "@/lib/http";
import { getLogger } from "@/lib/logger";

export const dynamic = "force-dynamic";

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
 * Core handler for scanner shift session revocation.
 * Validates the active shift session, revokes it across database and in-memory caches,
 * and confirms session termination.
 */
const handler = async (request: Request): Promise<Response> => {
  // 1. Extract shift token from Authorization or x-shift-token header
  const shiftToken = extractShiftToken(request);

  // 2. Validate that the shift session is currently active (rejects invalid, expired, or already-revoked sessions)
  const session = await getDoorValidationService().validateShiftToken(shiftToken);

  // 3. Delegate durable revocation and in-memory cache eviction to DoorValidationService
  await getDoorValidationService().revokeShiftSession(shiftToken);

  getLogger().info(
    {
      event: "SCANNER_SHIFT_REVOKED",
      hostId: session.hostId,
      deviceId: session.deviceId,
    },
    "Scanner shift session successfully revoked",
  );

  return jsonResponse(
    {
      success: true,
      message: "Door shift session revoked successfully.",
      deviceId: session.deviceId,
      hostId: session.hostId,
    },
    200,
  );
};

const wrappedHandler = withRoute(handler);

/**
 * POST /api/v1/scanner/revoke — Scanner Shift Revocation API (LA-12 Sprint 5 Step 4).
 *
 * Implements:
 * 1. Scanner shift-token authorization verification via Authorization Bearer or x-shift-token.
 * 2. Strict rejection of unauthenticated, expired, or already-revoked requests with HTTP 401.
 * 3. Authoritative session lookup and binding to validated hostId and deviceId.
 * 4. Durable revocation in PostgreSQL (is_revoked = true, revoked_at = now) and eviction from memory cache.
 * 5. Immediate fail-closed invalidation: revoked token cannot be reused across any scanner endpoints.
 * 6. Fail-closed Cache-Control & Pragma headers across all response paths (HTTP 200, 401, 500).
 * 7. Token and credential confidentiality: raw shift token is never echoed, serialized, or logged.
 */
export const POST = async (request: Request, context: unknown): Promise<Response> => {
  const response = await wrappedHandler(request, context);
  response.headers.set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate");
  response.headers.set("Pragma", "no-cache");
  return response;
};
