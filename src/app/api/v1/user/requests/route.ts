import { requirePrincipal } from "@/lib/auth-context";
import { getConciergeRequestService } from "@/lib/container";
import { jsonResponse, withRoute } from "@/lib/http";
import { enforceIpRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/user/requests
 *
 * List the authenticated patron's concierge reservation requests newest-first,
 * including stop snapshots and operations confirmation metadata.
 */
export const GET = withRoute(async () => {
  await enforceIpRateLimit("checkoutPerIp");
  const principal = await requirePrincipal();

  const result = await getConciergeRequestService().listUserRequests(principal.userId);
  return jsonResponse(result);
});
