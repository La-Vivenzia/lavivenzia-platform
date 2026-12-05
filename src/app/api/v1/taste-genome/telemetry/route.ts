import { env } from "@/lib/env";
import { assertSameOrigin } from "@/lib/auth-context";
import { getAiRepository, getTasteGenomeService } from "@/lib/container";
import type { RecommendationOutcomeType } from "@/modules/ai-engine/feedback-learner";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";
import { enforceIpRateLimit } from "@/lib/rate-limit";
import { resolvePatron, withGuestCookie } from "../_identity";
import { telemetryBatchSchema } from "../_schemas";

export const dynamic = "force-dynamic";

const TELEMETRY_TO_AI_OUTCOME: Readonly<Record<string, RecommendationOutcomeType>> = {
  card_click: "clicked",
  recommendation_saved: "saved",
  recommendation_booked: "booked",
  recommendation_rejected: "dismissed",
};

/**
 * POST /api/v1/taste-genome/telemetry — fold a batch of browsing and AI
 * recommendation feedback events into both the living Taste Genome and AI
 * outcome logs used for nightly weight calibration.
 */
export const POST = withRoute(async (request) => {
  await assertSameOrigin(env.APP_URL);
  await enforceIpRateLimit("tasteGenomePerIp");

  const { events } = await parseJsonBody(request, telemetryBatchSchema);
  const identity = await resolvePatron(request);
  const genome = await getTasteGenomeService().processTelemetry(identity.patronId, events);

  try {
    const aiRepo = typeof getAiRepository === "function" ? getAiRepository() : null;
    if (aiRepo) {
      for (const evt of events) {
        const outcome = TELEMETRY_TO_AI_OUTCOME[evt.type];
        if (!outcome) continue;
        void aiRepo.logRecommendationEvent({
          surface: "viveniq",
          patronId: identity.patronId,
          queryText: evt.query ?? evt.track ?? "interaction",
          candidateSlugs: evt.experienceId ? [evt.experienceId] : [],
          chosenSlugs: evt.experienceId ? [evt.experienceId] : [],
          outcome,
          ...(evt.experienceId ? { actedSlug: evt.experienceId } : {}),
        });
      }
    }
  } catch {
    // AI telemetry logging must never fail the taste-genome endpoint.
  }

  return withGuestCookie(
    jsonResponse({ accepted: events.length, interactionCount: genome.interactionCount }),
    identity,
  );
});
