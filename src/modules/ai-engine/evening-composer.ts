import { formatClock, formatDuration, formatMoneyMinor } from "@/lib/format";
import {
  CONCIERGE_CURRENCY,
  distanceMetres,
  partyCost,
  walkMinutes,
} from "@/modules/concierge/service";
import { formatDistance } from "@/modules/discovery/geo";
import { CURATION_TRACK_LABELS, timeSavedLabel } from "@/modules/discovery/curation";
import type { ExperienceSummary } from "@/modules/discovery/ports";
import { ITINERARY_RULES, SLOT_FIT, type SlotWindow } from "@/modules/itinerary/generator";
import {
  CLUSTER_OPTIONS,
  type ClusterKey,
  type TravelPreferences,
} from "@/modules/user-profile/profile";
import type {
  VivenIQEveningPlan,
  VivenIQEveningStop,
  VivenIQFilteredNote,
  VivenIQPickIntelligence,
} from "@/modules/viveniq/options";
import type { ParsedIntent } from "@/modules/ai-engine/intent-parser";
import {
  corridorDistanceMetres,
  describeVenueSensory,
  resolveVenueGeo,
  type RankedResult,
} from "@/modules/ai-engine/hybrid-ranker";

/**
 * Phase 2 Evening Choreographer: turns verified venues, geodesic coordinates,
 * sensory room profiles, and booking pricing into two-act corridor flows,
 * concise concierge telemetry, and "blocked for you" transparency receipts.
 */

const EVENING_CORRIDOR_MAX_METRES = 3_000;

function clusterLabel(key: ClusterKey): string {
  return CLUSTER_OPTIONS.find((opt) => opt.value === key)?.label ?? key;
}

function shortVenueName(title: string): string {
  const head = title.split(/[:—]/)[0]?.trim();
  return head && head.length > 0 ? head : title;
}

function roundUpQuarterHour(minutesAfterMidnight: number): number {
  const g = ITINERARY_RULES.startGranularityMinutes;
  return Math.ceil(minutesAfterMidnight / g) * g;
}

function formatPriceForContext(
  experience: Pick<ExperienceSummary, "basePriceMinor" | "currency" | "pricingUnit">,
  partySize: number | null,
): string | null {
  if (experience.basePriceMinor === null) return null;
  if (partySize !== null) {
    const cost = partyCost(
      { basePriceMinor: experience.basePriceMinor, pricingUnit: experience.pricingUnit },
      partySize,
    );
    const amount = formatMoneyMinor(cost.totalMinor, CONCIERGE_CURRENCY);
    if (!amount) return null;
    return partySize === 1 ? `${amount} for 1` : `${amount} for ${partySize}`;
  }
  const amount = formatMoneyMinor(experience.basePriceMinor, experience.currency);
  if (!amount) return null;
  return `${amount} / ${experience.pricingUnit === "PER_GROUP" ? "group" : "person"}`;
}

function inferZoneFromAddress(addressLine: string | null): string | null {
  if (!addressLine) return null;
  if (/kalyani/i.test(addressLine) && /viman/i.test(addressLine)) return "Kalyani–Viman corridor";
  if (/viman|phoenix/i.test(addressLine)) return "Viman Nagar";
  if (/kalyani/i.test(addressLine)) return "Kalyani Nagar";
  if (/amanora/i.test(addressLine)) return "Amanora Town Centre";
  if (/seasons/i.test(addressLine)) return "Seasons · Magarpatta";
  if (/magarpatta/i.test(addressLine)) return "Magarpatta City";
  if (/hadapsar/i.test(addressLine)) return "Hadapsar";
  return null;
}

function describeTransfer(metres: number): { readonly minutes: number; readonly label: string } {
  const distText = formatDistance(metres) ?? "Nearby";
  if (metres <= ITINERARY_RULES.walkableMetres) {
    const walk = walkMinutes(metres);
    return {
      minutes: walk + ITINERARY_RULES.walkSettleMinutes,
      label: `${distText} · ~${walk} min walk`,
    };
  }
  const driveMinutes = Math.max(4, Math.ceil(metres / ITINERARY_RULES.rideMetresPerMinute));
  return {
    minutes: ITINERARY_RULES.ridePickupMinutes + driveMinutes,
    label: `${distText} · ~${driveMinutes} min cab`,
  };
}

function inferRoleHeadline(
  experience: ExperienceSummary,
  actOrder: 1 | 2,
  acousticDb: number,
): string {
  const title = `${experience.title} ${experience.summary ?? ""}`.toLowerCase();
  if (actOrder === 1) {
    if (/\b(beer|brew|pint|taproom|lager|draught)\b/.test(title)) {
      return acousticDb <= 65
        ? "Golden-hour craft pour without club noise"
        : "Lively craft tasting start";
    }
    if (/\b(sunset|lake|stroll|walk)\b/.test(title)) return "Golden-hour promenade opener";
    if (/\b(spa|massage|aromatherapy|reflexology)\b/.test(title))
      return "Unwind & decompression reset";
    if (/\b(pottery|clay|workshop)\b/.test(title)) return "Hands-on studio immersion";
    return "Curated opening venue";
  }

  if (/\b(cinema|movie|recliner)\b/.test(title)) return "Private recliner cinema & in-seat lounge";
  if (/\b(coffee|roastery|espresso|brew)\b/.test(title)) return "Calm single-origin wind-down";
  if (/\b(brunch|garden|sourdough|bingsu|dessert)\b/.test(title))
    return "Unhurried garden dessert & linger";
  if (/\b(dim sum|sushi|ramen|dining|feast|grill)\b/.test(title)) {
    return acousticDb <= 65
      ? "Seated late dinner in the same corridor"
      : "Flavorful second act nearby";
  }
  if (/\b(spa|massage|walk|lake)\b/.test(title)) return "Whisper-quiet evening finish";
  return "Balanced second act nearby";
}

function buildCombinedHeadlineWhy(
  experience: ExperienceSummary,
  acousticLabel: string,
  corridorLabel: string | null,
  moodReason?: string,
): string {
  const summaryClause = experience.summary?.split(/[.!?]/)[0]?.trim();
  if (experience.curation?.curatedPairing && summaryClause) {
    return `${acousticLabel} featuring ${experience.curation.curatedPairing.replace(/\s+—\s+/g, " and ")}.`;
  }
  if (summaryClause) {
    return corridorLabel ? `${summaryClause} — ${corridorLabel}.` : `${summaryClause}.`;
  }
  if (moodReason) return moodReason;
  return `${acousticLabel}${corridorLabel ? ` · ${corridorLabel}` : ""}`;
}

/** Build structured intelligence telemetry for a single recommendation card. */
export function buildPickIntelligence(input: {
  readonly experience: ExperienceSummary;
  readonly intent: ParsedIntent;
  readonly preferences?: TravelPreferences | null;
  readonly matchedCluster?: ClusterKey | null;
  readonly moodReason?: string;
}): VivenIQPickIntelligence {
  const { sensory, acousticLabel, settingLabel } = describeVenueSensory(input.experience);
  const geo = resolveVenueGeo(input.experience);
  const targetClusters =
    input.intent.preferredClusters.length > 0
      ? input.intent.preferredClusters
      : (input.preferences?.clusters ?? []);

  let corridorLabel: string | null = null;
  const distMetres = corridorDistanceMetres(input.experience, targetClusters);
  if (distMetres !== null && targetClusters.length > 0) {
    let bestCluster = targetClusters[0]!;
    let bestDist = Infinity;
    for (const cluster of targetClusters) {
      const d = corridorDistanceMetres(input.experience, [cluster]) ?? Infinity;
      if (d < bestDist) {
        bestDist = d;
        bestCluster = cluster;
      }
    }
    const fmt = formatDistance(bestDist);
    const label = clusterLabel(bestCluster);
    if (fmt) {
      corridorLabel = bestDist <= 3_500 ? `${label} corridor · ${fmt}` : `${fmt} from ${label}`;
    }
  } else if (geo) {
    corridorLabel = inferZoneFromAddress(geo.addressLine);
  }

  let fitLabel: string | null = null;
  if (input.intent.desiredAcoustic === "WHISPER_CONVERSATION" && sensory.acousticDecibels <= 64) {
    fitLabel = "Noise-screened conversation fit";
  } else if (input.matchedCluster) {
    fitLabel = `Inside ${clusterLabel(input.matchedCluster)}`;
  } else if (input.experience.curation) {
    fitLabel = CURATION_TRACK_LABELS[input.experience.curation.curationTrack];
  }

  return {
    acousticLabel,
    settingLabel,
    corridorLabel,
    fitLabel,
    headlineWhy: buildCombinedHeadlineWhy(
      input.experience,
      acousticLabel,
      corridorLabel,
      input.moodReason,
    ),
  };
}

/** Collect up to 3 honest transparency notes explaining what was screened out. */
export function collectFilteredNotes(
  excluded: readonly RankedResult[],
  limit = 3,
): VivenIQFilteredNote[] {
  const notes: VivenIQFilteredNote[] = [];
  const seenSlugs = new Set<string>();

  for (const entry of excluded) {
    const exp = entry.candidate.experience;
    if (seenSlugs.has(exp.slug) || entry.excludeReasons.length === 0) continue;
    seenSlugs.add(exp.slug);
    notes.push({
      slug: exp.slug,
      title: shortVenueName(exp.title),
      reason: entry.excludeReasons[0]!,
    });
    if (notes.length >= limit) break;
  }

  return notes;
}

function pickStartCandidates(slug: string, windows: readonly SlotWindow[] | undefined): number[] {
  if (!windows || windows.length === 0) return [18 * 60 + 30, 18 * 60];
  const starts: number[] = [];
  for (const desired of [18 * 60 + 30, 18 * 60, 17 * 60 + 30, 19 * 60, 17 * 60]) {
    const fitting = windows.find((w) => desired >= w.earliest && desired <= w.latest);
    if (fitting && !starts.includes(desired)) starts.push(desired);
  }
  if (starts.length === 0) {
    // Fall back cleanly inside the latest evening-friendly slot.
    const last = windows.at(-1)!;
    starts.push(Math.min(last.latest, Math.max(last.earliest, 18 * 60)));
  }
  void slug;
  return starts;
}

function fitsSlotWindow(slug: string, candidateStart: number): boolean {
  const windows = SLOT_FIT[slug];
  if (!windows || windows.length === 0) return candidateStart <= 21 * 60 + 45;
  return windows.some((w) => candidateStart >= w.earliest && candidateStart <= w.latest);
}

/**
 * Dynamically choreograph a cohesive, single-corridor two-act evening from the
 * verified catalogue pool when a strong pairing fits timing, budget, and acoustics.
 */
export function composeBespokeEvening(input: {
  readonly anchor: ExperienceSummary;
  readonly pool: readonly ExperienceSummary[];
  readonly excludedIds?: ReadonlySet<string>;
  readonly intent: ParsedIntent;
  readonly partySize: number | null;
}): VivenIQEveningPlan | null {
  const { anchor } = input;
  const geo1 = resolveVenueGeo(anchor);
  if (!geo1 || anchor.basePriceMinor === null || anchor.durationMinutes === null) {
    return null;
  }

  const sens1 = describeVenueSensory(anchor);
  const startCandidates = pickStartCandidates(anchor.slug, SLOT_FIT[anchor.slug]);

  let bestPairing: {
    readonly partner: ExperienceSummary;
    readonly start1: number;
    readonly start2: number;
    readonly transfer: { readonly minutes: number; readonly label: string };
    readonly distMetres: number;
    readonly score: number;
  } | null = null;

  for (const candidate of input.pool) {
    if (candidate.id === anchor.id || candidate.slug === anchor.slug) continue;
    if (input.excludedIds?.has(candidate.id)) continue;
    if (candidate.basePriceMinor === null || candidate.durationMinutes === null) continue;

    if (input.partySize !== null) {
      const fitsParty =
        input.partySize >= candidate.minGuests &&
        (candidate.maxGuests === null || input.partySize <= candidate.maxGuests);
      if (!fitsParty) continue;
    }

    if (input.intent.maxPriceMinor !== null) {
      if (anchor.basePriceMinor + candidate.basePriceMinor > input.intent.maxPriceMinor) {
        continue;
      }
    }

    const geo2 = resolveVenueGeo(candidate);
    if (!geo2) continue;

    const dist = distanceMetres(geo1, geo2);
    if (dist > EVENING_CORRIDOR_MAX_METRES) continue;

    const sens2 = describeVenueSensory(candidate);
    // Do not escalate into a loud/club second stop when patron asked for quiet or no clubs.
    if (
      (input.intent.desiredAcoustic === "WHISPER_CONVERSATION" ||
        input.intent.avoidConcepts.some((c) => c === "loud" || c === "club" || c === "dj")) &&
      sens2.sensory.acousticDecibels >= 75
    ) {
      continue;
    }

    const anchorText = `${anchor.title} ${anchor.summary ?? ""}`.toLowerCase();
    const candText = `${candidate.title} ${candidate.summary ?? ""}`.toLowerCase();
    const drinksOrPubRe = /\b(beer|brew\w*|pub|bar|taproom|lounge|cocktail|draught)\b/;
    const anchorIsBar = drinksOrPubRe.test(anchorText);
    if (anchorIsBar) {
      // Never stack two drinking pubs back-to-back or pair beer straight into a massage/arcade.
      if (drinksOrPubRe.test(candText)) continue;
      if (
        input.intent.mood !== "unwind" &&
        /\b(spa|massage|aromatherapy|reflexology|sound healing|pottery|clay|workshop|bowling|arcade|laser|vr)\b/.test(
          candText,
        )
      ) {
        continue;
      }
    }

    const transfer = describeTransfer(dist);

    // Find a valid timing schedule connecting Act 1 -> transfer -> Act 2.
    let matchedSchedule: { readonly start1: number; readonly start2: number } | null = null;
    for (const s1 of startCandidates) {
      const s2 = roundUpQuarterHour(s1 + anchor.durationMinutes + transfer.minutes);
      if (fitsSlotWindow(candidate.slug, s2)) {
        matchedSchedule = { start1: s1, start2: s2 };
        break;
      }
    }
    if (!matchedSchedule) continue;

    let pairScore = 0;
    if (candidate.categoryKey !== anchor.categoryKey) pairScore += 3;
    if (candidate.curation?.curationTrack !== anchor.curation?.curationTrack) pairScore += 2;
    if (/\b(coffee|roastery|sourdough|garden|bingsu|sushi|dim sum|ramen|dining)\b/.test(candText)) {
      pairScore += 2.5;
    }
    if (sens2.sensory.acousticDecibels <= sens1.sensory.acousticDecibels) pairScore += 2.2;
    pairScore += Math.max(0, 2 * (1 - dist / EVENING_CORRIDOR_MAX_METRES));

    if (!bestPairing || pairScore > bestPairing.score) {
      bestPairing = {
        partner: candidate,
        start1: matchedSchedule.start1,
        start2: matchedSchedule.start2,
        transfer,
        distMetres: dist,
        score: pairScore,
      };
    }
  }

  if (!bestPairing) return null;

  const { partner, start1, start2, transfer } = bestPairing;
  const sens2 = describeVenueSensory(partner);
  const geo2 = resolveVenueGeo(partner)!;

  const zone1 = inferZoneFromAddress(geo1.addressLine) ?? "East Pune";
  const zone2 = inferZoneFromAddress(geo2.addressLine) ?? zone1;
  const corridorLabel = zone1 === zone2 ? zone1 : `${zone1} -> ${zone2}`;

  const price1Minor =
    input.partySize !== null
      ? partyCost(
          { basePriceMinor: anchor.basePriceMinor, pricingUnit: anchor.pricingUnit },
          input.partySize,
        ).totalMinor
      : anchor.basePriceMinor;
  const price2Minor =
    input.partySize !== null
      ? partyCost(
          { basePriceMinor: partner.basePriceMinor!, pricingUnit: partner.pricingUnit },
          input.partySize,
        ).totalMinor
      : partner.basePriceMinor!;

  const totalAmount = formatMoneyMinor(price1Minor + price2Minor, CONCIERGE_CURRENCY);
  const partyLabel =
    input.partySize === null
      ? "per person across both stops"
      : input.partySize === 1
        ? "for 1 across both stops"
        : `for ${input.partySize} across both stops`;
  const totalPriceLabel = totalAmount ? `${totalAmount} ${partyLabel}` : null;

  const totalMinutes = anchor.durationMinutes + transfer.minutes + (partner.durationMinutes ?? 90);
  const totalSaved =
    (anchor.curation?.timeSavedMinutes ?? 0) + (partner.curation?.timeSavedMinutes ?? 0);

  const acousticArcLabel = `${Math.round(sens1.sensory.acousticDecibels)} dB -> ${Math.round(
    sens2.sensory.acousticDecibels,
  )} dB sound curve`;

  const stop1: VivenIQEveningStop = {
    order: 1,
    roleLabel: inferRoleHeadline(anchor, 1, sens1.sensory.acousticDecibels),
    slug: anchor.slug,
    title: anchor.title,
    place: [anchor.city, anchor.region].filter(Boolean).join(", ") || anchor.country,
    startTimeLabel: formatClock(start1),
    durationLabel: formatDuration(anchor.durationMinutes) ?? "",
    acousticLabel: sens1.acousticLabel,
    priceLabel: formatPriceForContext(anchor, input.partySize),
    privilegeNote: anchor.curation?.vipPerks[0] ?? anchor.curation?.curatorSecret ?? null,
    transferFromPrevLabel: null,
    coverUrl: anchor.coverUrl,
    coverAlt: anchor.coverAlt ?? "",
  };

  const stop2: VivenIQEveningStop = {
    order: 2,
    roleLabel: inferRoleHeadline(partner, 2, sens2.sensory.acousticDecibels),
    slug: partner.slug,
    title: partner.title,
    place: [partner.city, partner.region].filter(Boolean).join(", ") || partner.country,
    startTimeLabel: formatClock(start2),
    durationLabel: formatDuration(partner.durationMinutes) ?? "",
    acousticLabel: sens2.acousticLabel,
    priceLabel: formatPriceForContext(partner, input.partySize),
    privilegeNote: partner.curation?.vipPerks[0] ?? partner.curation?.curatorSecret ?? null,
    transferFromPrevLabel: transfer.label,
    coverUrl: partner.coverUrl,
    coverAlt: partner.coverAlt ?? "",
  };

  return {
    title: `${shortVenueName(anchor.title)} -> ${shortVenueName(partner.title)}`,
    subtitle: `Instead of picking one bar and figuring the rest out yourself: start in ${zone1}, then step down cleanly into a complementary second act ${transfer.label.toLowerCase()} with zero Pune cross-city traffic.`,
    corridorLabel,
    acousticArcLabel,
    totalPriceLabel,
    totalDurationLabel: formatDuration(totalMinutes) ?? "",
    timeSavedLabel: timeSavedLabel(totalSaved),
    partyLabel:
      input.partySize === null
        ? "Per-person combined estimate"
        : `Total for ${input.partySize} guests`,
    stops: [stop1, stop2],
  };
}

/** Proactive concierge co-planning question when key context is still open. */
export function buildConciergePrompt(input: {
  readonly intent: ParsedIntent;
  readonly hasEveningPlan: boolean;
}): string | null {
  if (input.intent.partySize === null && input.hasEveningPlan) {
    return "Heading solo, on a date for two, or with a group? Tell me the party size and I’ll lock exact table economics across both stops.";
  }
  if (input.intent.preferredClusters.length === 0 && input.hasEveningPlan) {
    return "Want me to anchor this strictly around Viman–Kalyani Nagar or Hadapsar–Amanora?";
  }
  if (input.intent.maxPriceMinor === null && input.hasEveningPlan) {
    return "Give me a ceiling (like 'under 2.5k') if you’d like both acts tuned inside one budget.";
  }
  return null;
}
