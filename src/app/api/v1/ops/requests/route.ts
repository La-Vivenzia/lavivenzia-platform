import { assertSameOrigin, requirePrincipal } from "@/lib/auth-context";
import { env, getConciergeRequestService } from "@/lib/container";
import { jsonResponse, parseQuery, withRoute } from "@/lib/http";
import { OpsConciergeRequestQueryInput } from "@/modules/concierge-requests/types";

export const dynamic = "force-dynamic";

/**
 * GET /api/v1/ops/requests
 *
 * Operations fulfillment queue for hostless concierge reservation requests.
 * Requires an MFA-satisfied operator principal holding `experience:read:all`.
 * Results are returned oldest-first (`createdAt` ascending).
 */
export const GET = withRoute(async (request) => {
  await assertSameOrigin(env.APP_URL);
  const principal = await requirePrincipal();
  const query = parseQuery(request, OpsConciergeRequestQueryInput);

  const result = await getConciergeRequestService().listOpsRequests(principal, query);
  return jsonResponse(result);
});
