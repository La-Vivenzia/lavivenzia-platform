import { assertSameOrigin, getRequestContext, requirePrincipal } from "@/lib/auth-context";
import { env, getConciergeRequestService } from "@/lib/container";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";
import { OpsConciergeDecisionInput } from "@/modules/concierge-requests/types";

export const dynamic = "force-dynamic";

interface RouteContext {
  readonly params: Promise<{ readonly id: string }>;
}

/**
 * POST /api/v1/ops/requests/[id]/decision
 *
 * Transition a concierge reservation request (`mark_confirming`, `confirm`,
 * `decline`) atomically with its `AuditLog` record.
 */
export const POST = withRoute<RouteContext>(async (request, { params }) => {
  await assertSameOrigin(env.APP_URL);

  const { id } = await params;
  const principal = await requirePrincipal();
  const body = await parseJsonBody(request, OpsConciergeDecisionInput);
  const context = await getRequestContext();

  const result = await getConciergeRequestService().decideOnOpsRequest(principal, id, body, {
    ipAddress: context.ipAddress,
    correlationId: context.correlationId,
  });

  return jsonResponse(result);
});
