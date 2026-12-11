import { assertSameOrigin, requirePrincipal } from "@/lib/auth-context";
import { env, getConciergeRequestService } from "@/lib/container";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";
import { enforceIpRateLimit } from "@/lib/rate-limit";
import { CreateConciergeRequestInput } from "@/modules/concierge-requests/types";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/requests
 *
 * Submit a hostless concierge reservation request for a single experience or
 * 1–2 curated experiences. Authenticated patrons only; all totals are
 * calculated server-side from published listings.
 */
export const POST = withRoute(async (request) => {
  await enforceIpRateLimit("checkoutPerIp");
  const principal = await requirePrincipal();
  await assertSameOrigin(env.APP_URL);

  const body = await parseJsonBody(request, CreateConciergeRequestInput);
  const result = await getConciergeRequestService().createRequest(principal.userId, body);
  return jsonResponse(result, 201);
});
