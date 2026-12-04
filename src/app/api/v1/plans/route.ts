import { assertSameOrigin, getPrincipal } from "@/lib/auth-context";
import { env, getPlanService } from "@/lib/container";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";
import { enforceIpRateLimit } from "@/lib/rate-limit";
import { CreatePlanRequest } from "@/modules/plans/types";

export const dynamic = "force-dynamic";

/**
 * POST /api/v1/plans
 *
 * Persist a shareable evening plan, either synthesized from preferences or
 * deterministically recomputed from supplied stop slugs. Never trusts client
 * times or prices.
 */
export const POST = withRoute(async (request) => {
  await enforceIpRateLimit("itineraryPerIp");
  const principal = await getPrincipal();
  if (principal) {
    await assertSameOrigin(env.APP_URL);
  }

  const body = await parseJsonBody(request, CreatePlanRequest);
  const result = await getPlanService().createPlan(body, principal?.userId ?? null);
  return jsonResponse(result, 201);
});
