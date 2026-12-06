import { z } from "zod";

import { getPrincipal } from "@/lib/auth-context";
import { getTasteGenomeService, getUserProfileService, getVivenIQService } from "@/lib/container";
import { jsonResponse, parseJsonBody, withRoute } from "@/lib/http";
import { getLogger } from "@/lib/logger";
import { enforceIpRateLimit } from "@/lib/rate-limit";
import type { TasteGenome } from "@/modules/taste-genome/types";
import type { TravelPreferences } from "@/modules/user-profile/profile";
import { VIVENIQ_LIMITS } from "@/modules/viveniq/options";
import { resolvePatron, withGuestCookie } from "../taste-genome/_identity";

export const dynamic = "force-dynamic";

const turn = z.string().trim().min(1).max(VIVENIQ_LIMITS.message.max);

const vivenIQRequestSchema = z.object({
  message: turn,
  /** Earlier traveller turns, oldest first. Context for a refinement. */
  history: z.array(turn).max(VIVENIQ_LIMITS.history.max).default([]),
  /** Slugs already shown, so "something different" can mean it. */
  seen: z.array(z.string().trim().min(1).max(120)).max(VIVENIQ_LIMITS.seen.max).default([]),
});

async function savedPreferences(): Promise<TravelPreferences | null> {
  try {
    const principal = await getPrincipal();
    if (!principal) return null;
    return (await getUserProfileService().getProfile(principal)).preferences;
  } catch (error) {
    getLogger().warn(
      { reason: error instanceof Error ? error.message : "unknown error" },
      "viveniq could not read taste profile; replying without it",
    );
    return null;
  }
}

async function resolveLivingGenome(patronId: string): Promise<TasteGenome | null> {
  try {
    return await getTasteGenomeService().getGenome(patronId);
  } catch {
    return null;
  }
}

/**
 * POST /api/v1/viveniq — hybrid semantic & personalized conversational turn.
 *
 * Reads both the signed-in patron's preferences and the living Taste Genome
 * (across signed-in and guest sessions via `lv_guest`) so recommendations
 * adapt continuously while preserving PostgreSQL truth for availability & prices.
 */
export const POST = withRoute(async (request) => {
  await enforceIpRateLimit("viveniqPerIp");

  const input = await parseJsonBody(request, vivenIQRequestSchema);
  const identity = await resolvePatron(request);

  const [preferences, genome] = await Promise.all([
    savedPreferences(),
    resolveLivingGenome(identity.patronId),
  ]);

  const result = await getVivenIQService().respond({
    ...input,
    preferences,
    genome,
    patronId: identity.patronId,
  });

  // Fold conversational query signal non-blockingly into Taste Genome telemetry.
  void getTasteGenomeService()
    .processTelemetry(identity.patronId, [
      {
        type: "search_query",
        query: input.message.slice(0, 120),
        timestamp: new Date().toISOString(),
      },
    ])
    .catch(() => undefined);

  return withGuestCookie(jsonResponse(result), identity);
});
