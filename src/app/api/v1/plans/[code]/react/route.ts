import { assertSameOrigin } from "@/lib/auth-context";
import { env, getPlanService } from "@/lib/container";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";
import { enforceIpRateLimit } from "@/lib/rate-limit";
import { ReactPlanRequest } from "@/modules/plans/types";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly code: string }>;
}

/**
 * POST /api/v1/plans/[code]/react
 *
 * Record a co-planner reaction (`approved` or `swap_suggested`) with an
 * optional note (<= 200 chars) and return the updated reaction tally.
 */
export const POST = withRoute<RouteContext>(async (request, { params }) => {
  await enforceIpRateLimit("itineraryPerIp");
  await assertSameOrigin(env.APP_URL);

  const { code } = await params;
  const body = await parseJsonBody(request, ReactPlanRequest);
  const result = await getPlanService().reactToPlan(code, body);
  return jsonResponse(result, 201);
});
