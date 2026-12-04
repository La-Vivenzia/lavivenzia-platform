import { getPlanService } from "@/lib/container";
import { jsonResponse, withRoute } from "@/lib/http";
import { enforceIpRateLimit } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly code: string }>;
}

/**
 * GET /api/v1/plans/[code]
 *
 * Load a shared evening plan by shareCode, recomputing itinerary timings and
 * prices deterministically and returning the live co-planner reaction tally.
 */
export const GET = withRoute<RouteContext>(async (_request, { params }) => {
  await enforceIpRateLimit("itineraryPerIp");
  const { code } = await params;

  const plan = await getPlanService().getPlan(code);
  return jsonResponse(plan);
});
