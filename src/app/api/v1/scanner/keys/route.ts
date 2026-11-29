import { getDoorValidationService } from "@/lib/container";
import { UnauthenticatedError } from "@/lib/errors";
import { jsonResponse, withRoute } from "@/lib/http";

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
 * GET /api/v1/scanner/keys — Scanner Public-Key Discovery Endpoint (LA-12 Phase 2 Sprint 4 Step 3).
 *
 * Implements:
 * 1. Scanner shift-token authorization verification via Authorization Bearer or x-shift-token.
 * 2. Strict rejection of unauthenticated requests or ordinary customer sessions with HTTP 401.
 * 3. Retrieval of trusted Ed25519 public verification keys supporting rotation.
 * 4. Safe exclusion of revoked keys, private keys, AWS KMS credentials, and internal configuration.
 * 5. Fail-closed Cache-Control headers preventing stale verification of revoked keys.
 */
export const GET = withRoute(async (request: Request) => {
  const shiftToken = extractShiftToken(request);
  const result = await getDoorValidationService().getPublicVerificationKeys(shiftToken);

  const response = jsonResponse(result);
  response.headers.set(
    "Cache-Control",
    "private, no-cache, no-store, max-age=0, must-revalidate",
  );
  response.headers.set("Pragma", "no-cache");
  return response;
});
