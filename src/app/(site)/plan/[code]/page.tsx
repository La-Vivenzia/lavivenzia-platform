import { cache } from "react";
import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { PageBody } from "@/components/PageHeader";
import { SharedPlanView, type SharedPlanStopMedia } from "@/components/plans/SharedPlanView";
import { getDiscoveryService, getPlanService } from "@/lib/container";
import { NotFoundError, ValidationError } from "@/lib/errors";
import { formatClock } from "@/lib/format";
import { getLogger } from "@/lib/logger";
import type { EveningPlanView } from "@/modules/plans/types";

export const dynamic = "force-dynamic";

const loadPlan = cache(async (code: string): Promise<EveningPlanView | null> => {
  try {
    return await getPlanService().getPlan(code);
  } catch (error) {
    if (error instanceof NotFoundError || error instanceof ValidationError) {
      return null;
    }
    throw error;
  }
});

async function loadStopMedia(
  slugs: readonly string[],
): Promise<Readonly<Record<string, SharedPlanStopMedia>>> {
  const entries = await Promise.all(
    slugs.map(async (slug): Promise<readonly [string, SharedPlanStopMedia]> => {
      try {
        const listing = await getDiscoveryService().getExperience(slug);
        return [
          slug,
          {
            coverUrl: listing.coverUrl,
            coverAlt: listing.coverAlt ?? listing.title,
          },
        ];
      } catch (error) {
        if (!(error instanceof NotFoundError)) {
          getLogger().warn({ err: error, slug }, "shared plan page could not load stop media");
        }
        return [slug, { coverUrl: null, coverAlt: "" }];
      }
    }),
  );
  return Object.fromEntries(entries);
}

export async function generateMetadata({
  params,
}: {
  readonly params: Promise<{ readonly code: string }>;
}): Promise<Metadata> {
  const { code } = await params;
  const plan = await loadPlan(code);
  if (!plan) notFound();

  const stopSummary =
    plan.itinerary.status === "unfulfillable"
      ? `${plan.stopSlugs.length} curated stops for ${plan.preferences.partySize} guests`
      : plan.itinerary.itinerary.stops
          .map((stop) => `${stop.title} (${formatClock(stop.startMinute)})`)
          .join(" → ");

  const description = `${stopSummary} · ${plan.preferences.partySize} guests on La Vivenzia.`;

  return {
    title: `${plan.title} — Shared Evening Plan`,
    description,
    alternates: { canonical: `/plan/${plan.shareCode}` },
    openGraph: {
      title: `${plan.title} — La Vivenzia`,
      description,
      url: `/plan/${plan.shareCode}`,
      type: "website",
    },
  };
}

export default async function SharedPlanPage({
  params,
}: {
  readonly params: Promise<{ readonly code: string }>;
}) {
  const { code } = await params;
  const plan = await loadPlan(code);
  if (!plan) notFound();

  const slugs =
    plan.itinerary.status === "unfulfillable"
      ? plan.stopSlugs
      : plan.itinerary.itinerary.stops.map((stop) => stop.slug);
  const media = await loadStopMedia(slugs);

  return (
    <PageBody>
      <SharedPlanView plan={plan} media={media} />
    </PageBody>
  );
}
