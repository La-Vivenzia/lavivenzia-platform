import { z } from "zod";
import { getDoorValidationService } from "@/lib/container";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";

export const dynamic = "force-dynamic";

const authBodySchema = z.object({
  deviceId: z.string().refine((val) => val.trim().length > 0, "deviceId cannot be empty"),
  pin: z.string().refine((val) => val.trim().length > 0, "pin cannot be empty"),
  hostId: z.string().uuid("hostId must be a valid UUID"),
});

/**
 * Core handler for scanner device authentication.
 * Validates input, delegates to DoorValidationService.authenticateDoorDevice(),
 * and constructs the response payload with the plaintext shift token and session details.
 */
const handler = async (request: Request) => {
  const body = await parseJsonBody(request, authBodySchema);

  const result = await getDoorValidationService().authenticateDoorDevice({
    deviceId: body.deviceId,
    pin: body.pin,
    hostId: body.hostId,
  });

  return jsonResponse(
    {
      success: true,
      token: result.token,
      expiresAt: result.expiresAt.toISOString(),
      deviceId: result.deviceId,
      hostId: result.hostId,
    },
    200,
  );
};

const wrappedHandler = withRoute(handler);

/**
 * POST /api/v1/scanner/auth — Scanner Authentication API (LA-12 Sprint 5 Step 2).
 *
 * Implements:
 * 1. Zod schema validation (rejects malformed JSON, missing fields, empty strings, invalid UUID).
 * 2. Delegation to DoorValidationService (Argon2id verification, pre-hash DoS protection, device lockout).
 * 3. Successful authentication returns 8-hour shift token with device/host binding.
 * 4. Error mapping:
 *    - ValidationError -> 400
 *    - UnauthenticatedError -> 401
 *    - ForbiddenError -> 403
 *    - NotFoundError -> 404
 *    - Unexpected errors -> 500 (opaque error message)
 * 5. Strict fail-closed non-cacheable headers (Cache-Control & Pragma) on ALL responses.
 * 6. PIN confidentiality: PIN is never logged, echoed, or included in error messages.
 */
export const POST = async (request: Request, context: unknown): Promise<Response> => {
  const response = await wrappedHandler(request, context);
  response.headers.set("Cache-Control", "private, no-cache, no-store, max-age=0, must-revalidate");
  response.headers.set("Pragma", "no-cache");
  return response;
};
