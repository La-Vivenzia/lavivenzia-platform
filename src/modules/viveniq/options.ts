/**
 * VivenIQ's limits, starter prompts and wire shapes.
 *
 * Plain data with type-only imports, so the chat component can use it without
 * pulling discovery into the browser bundle and the server can use it without
 * crossing a `"use client"` boundary.
 */

import type { CurationTrack } from "@/modules/discovery/curation";
import type { ChapterRole } from "@/modules/journeys/data";

/* ----------------------------------------------------------------- limits */

export const VIVENIQ_LIMITS = {
  message: { max: 280 },
  /** Earlier traveller turns sent as context. */
  history: { max: 6 },
  /** Slugs already shown in this conversation. */
  seen: { max: 24 },
  /** Keyword queries run per turn. Each is a trigram scan, so this is a cost ceiling. */
  terms: { max: 4 },
  /** Restraint over volume (DESIGN.md §B.4). */
  picks: { max: 3 },
  /** Curated journeys offered alongside the picks for an occasion. */
  journeys: { max: 3 },
} as const;

/** The entry VivenIQ records in `seen` once a journey has been shown. */
export function seenJourneyKey(journeyId: string): string {
  return `journey:${journeyId}`;
}

/** Shown before the first message. Plain data, so it lives outside the client component. */
export const VIVENIQ_STARTERS: readonly string[] = [
  "Poolside Sunday brunch in Viman Nagar",
  "Sunset craft brews & wood-fired pizza",
  "Intimate Pan-Asian dim sum masterclass",
  "Thrilling 60-minute escape challenge",
  "Mujhe craft beer pini hai",
];

/**
 * La Vivenzia's editorial layer on a pick, as the chat renders it. Copied from
 * the listing's curation record — perks and secrets are written by our
 * curators, never by a model.
 */
export interface VivenIQPickCuration {
  readonly track: CurationTrack;
  /** e.g. "The Alfresco Sundowner". */
  readonly trackLabel: string;
  readonly vipPerks: readonly string[];
  readonly curatorSecret: string;
  readonly timeSavedMinutes: number;
  /** e.g. "Saves ~45 min of research and queueing". Null when nothing is claimed. */
  readonly timeSavedLabel: string | null;
  readonly curatedPairing: string | null;
}

/**
 * Structured concierge telemetry rendered cleanly on a pick card so VivenIQ reads
 * like a private cultural director rather than a keyword search index.
 */
export interface VivenIQPickIntelligence {
  /** Acoustic profile, e.g. "Conversation-safe · ~58 dB". */
  readonly acousticLabel: string;
  /** Room privacy/setting label, e.g. "Semi-private mezzanine" or "Open-air oasis". */
  readonly settingLabel: string;
  /** Corridor distance label computed from verified coordinates when available. */
  readonly corridorLabel: string | null;
  /** Personalized alignment note when a strong fit applies. */
  readonly fitLabel: string | null;
  /** Editorial concierge explanation replacing raw keyword-match phrasing visually. */
  readonly headlineWhy: string;
}

/** One verified stop in an AI-composed multi-act evening route. */
export interface VivenIQEveningStop {
  readonly order: number;
  readonly roleLabel: string;
  readonly slug: string;
  readonly title: string;
  readonly place: string;
  /** Suggested flow clock time from catalogue timing bands (not a reserved live slot). */
  readonly startTimeLabel: string;
  readonly durationLabel: string;
  readonly acousticLabel: string;
  /** Listing's own verified price for the party. Null when unlisted. */
  readonly priceLabel: string | null;
  readonly privilegeNote: string | null;
  /** Real corridor travel estimate from the previous act (null on Act 1). */
  readonly transferFromPrevLabel: string | null;
  readonly coverUrl: string | null;
  readonly coverAlt: string;
}

/**
 * Dynamic, corridor-coherent two-act evening choreographed on the fly from real
 * catalogue venues, verified pricing, sensory decibels, and geodesic distances.
 */
export interface VivenIQEveningPlan {
  readonly title: string;
  readonly subtitle: string;
  readonly corridorLabel: string;
  readonly acousticArcLabel: string;
  readonly totalPriceLabel: string | null;
  readonly totalDurationLabel: string;
  readonly timeSavedLabel: string | null;
  readonly partyLabel: string;
  readonly stops: readonly VivenIQEveningStop[];
}

/** Honest receipt explaining why an expected alternative was screened out for the patron. */
export interface VivenIQFilteredNote {
  readonly slug: string;
  readonly title: string;
  readonly reason: string;
}

/** One recommendation, as the chat renders it. Every field is read off the listing. */
export interface VivenIQPick {
  readonly slug: string;
  readonly title: string;
  readonly place: string;
  readonly categoryName: string | null;
  readonly durationLabel: string;
  /** e.g. "₹2,500 / person". Null when the host has not priced the listing. */
  readonly priceLabel: string | null;
  readonly coverUrl: string | null;
  readonly coverAlt: string;
  /** Why it was picked — DESIGN.md §B.4: an unexplained recommendation is a guess. */
  readonly reason: string;
  /** Present when the listing is curated; absent or null otherwise. */
  readonly curation?: VivenIQPickCuration | null;
  /** Editorial intelligence badges & room-feel summary derived from verified listing metadata. */
  readonly intelligence?: VivenIQPickIntelligence | null;
}

/** One act of a curated journey, as the chat renders it. */
export interface VivenIQJourneyAct {
  readonly role: ChapterRole;
  /** "Prelude", "Centerpiece", "Epilogue". */
  readonly label: string;
  readonly slug: string;
  readonly title: string;
  readonly place: string;
  /** Suggested start, e.g. "18:30". A running order, not a reserved slot. */
  readonly startLabel: string;
  readonly privilegeTitle: string;
  /** False until the venue has agreed; the card then says "requested". */
  readonly privilegeConfirmed: boolean;
  readonly coverUrl: string | null;
  readonly coverAlt: string;
}

/**
 * A whole curated journey — two or three acts sold as one experience. Every
 * figure is copied from the listings the acts name.
 */
export interface VivenIQJourney {
  readonly id: string;
  readonly title: string;
  readonly mood: string;
  readonly tagline: string;
  readonly durationLabel: string;
  /** e.g. "₹2,849 / person" — the sum of the acts' own prices. */
  readonly priceLabel: string | null;
  readonly timeSavedLabel: string | null;
  readonly acts: readonly VivenIQJourneyAct[];
}

export interface VivenIQReply {
  readonly reply: string;
  readonly picks: readonly VivenIQPick[];
  readonly followUps: readonly string[];
  /** Present when the traveller described an occasion a journey answers. */
  readonly journeys?: readonly VivenIQJourney[];
  /** Dynamic multi-stop evening stitched live within one corridor and budget. */
  readonly eveningPlan?: VivenIQEveningPlan | null;
  /** Verified alternatives screened out by noise, budget, capacity, or corridor constraints. */
  readonly filteredOut?: readonly VivenIQFilteredNote[];
  /** Concise proactive question inviting co-planning refinement when useful. */
  readonly conciergePrompt?: string | null;
}
