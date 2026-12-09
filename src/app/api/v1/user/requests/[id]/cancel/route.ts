import { assertSameOrigin, requirePrincipal } from "@/lib/auth-context";
import { env, getConciergeRequestService } from "@/lib/container";
import { jsonResponse, withRoute } from "@/lib/http";
import { enforceIpRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly id: string }>;
}

/**
 * POST /api/v1/user/requests/[id]/cancel
 *
 * Cancel the authenticated patron's concierge request if it is still in
 * `REQUESTED` or `CONFIRMING`. Returns 404 for missing/other-user requests and
 * 409 for finalized requests.
 */
export const POST = withRoute<RouteContext>(async (_request, { params }) => {
  await enforceIpRateLimit("checkoutPerIp");
  const principal = await requirePrincipal();
  await assertSameOrigin(env.APP_URL);

  const { id } = await params;
  const result = await getConciergeRequestService().cancelUserRequest(principal.userId, id);
  return jsonResponse(result);
});
