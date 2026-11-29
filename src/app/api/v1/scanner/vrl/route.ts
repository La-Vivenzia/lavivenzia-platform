import { z } from "zod";
import { getDoorValidationService, getHostVrlManager } from "@/lib/container";
import { ForbiddenError, NotFoundError, UnauthenticatedError } from "@/lib/errors";
import { jsonResponse, parseQuery, withRoute } from "@/lib/http";
import { getLogger } from "@/lib/logger";

export const dynamic = "force-dynamic";

const vrlQuerySchema = z
  .object({
    hostId: z.string().uuid("hostId must be a valid UUID").optional(),
    deviceId: z
      .string()
      .refine((val) => val.trim().length > 0, "deviceId cannot be empty")
      .optional(),
  })
  .strict();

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
 * Core handler for scanner VRL retrieval.
 * Validates shift-token, enforces host and device tenant boundaries,
 * and retrieves the latest published VRL snapshot through HostVrlManager.
 */
const handler = async (request: Request): Promise<Response> => {
  // 1. Authenticate scanner device shift token
  const shiftToken = extractShiftToken(request);
  const session = await getDoorValidationService().validateShiftToken(shiftToken);

  // 2. Validate query parameters
  const query = parseQuery(request, vrlQuerySchema);

  // 3. Enforce tenant boundary (cross-host isolation)
  if (query.hostId && query.hostId !== session.hostId) {
    throw new ForbiddenError("Cross-host VRL access is forbidden.", {
      requestedHostId: query.hostId,
      authenticatedHostId: session.hostId,
    });
  }

  // 4. Enforce device identity binding if supplied
  if (query.deviceId && query.deviceId !== session.deviceId) {
    throw new ForbiddenError(
      `Device identity mismatch: request device "${query.deviceId}" does not match authenticated shift session "${session.deviceId}".`,
    );
  }

  // 5. Authoritatively retrieve latest published VRL for authenticated host
  const vrl = await getHostVrlManager().getLatestPublishedVrl(session.hostId);

  if (!vrl) {
    throw new NotFoundError("No published VRL found for host.", {
      code: "VRL_NOT_FOUND",
      hostId: session.hostId,
    });
  }

  const signatureBase64 = Buffer.from(vrl.signatureBytes).toString("base64");
  const publishedAtIso = vrl.publishedAt.toISOString();

  getLogger().info(
    {
      event: "SCANNER_VRL_RETRIEVED",
      hostId: session.hostId,
      deviceId: session.deviceId,
      version: vrl.version,
    },
    "Scanner downloaded latest VRL snapshot",
  );

  return jsonResponse(
    {
      success: true,
      hostId: session.hostId,
      version: vrl.version,
      payloadJson: vrl.payloadJson,
      signature: signatureBase64,
      publishedAt: publishedAtIso,
      vrl: {
        version: vrl.version,
        hostId: session.hostId,
        payloadJson: vrl.payloadJson,
        signature: signatureBase64,
        publishedAt: publishedAtIso,
      },
    },
    200,
  );
};

const wrappedHandler = withRoute(handler);

/**
 * GET /api/v1/scanner/vrl — Scanner-Facing VRL Download Route (LA-12 Sprint 5 Step 3).
 *
 * Implements:
 * 1. Scanner shift-token authorization verification via Authorization Bearer or x-shift-token.
 * 2. Strict rejection of unauthenticated requests with HTTP 401.
 * 3. Authoritative host tenant boundary isolation (rejects cross-host tampering with HTTP 403).
 * 4. Authoritative device identity binding (rejects device spoofing with HTTP 403).
 * 5. Query validation via strict Zod schema (rejects malformed query with HTTP 400).
 * 6. Scoped retrieval of latest published VRL snapshot via HostVrlManager.getLatestPublishedVrl().
 * 7. Non-disclosing 404 when no published VRL exists for host.
 * 8. Data minimization: returns canonical payload JSON, base64 Ed25519 signature, version, and published timestamp.
 * 9. Fail-closed Cache-Control & Pragma headers across all response paths (HTTP 200, 400, 401, 403, 404, 500).
 */
export const GET = async (request: Request, context: unknown): Promise<Response> => {
  const response = await wrappedHandler(request, context);
  response.headers.set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate");
  response.headers.set("Pragma", "no-cache");
  return response;
};
