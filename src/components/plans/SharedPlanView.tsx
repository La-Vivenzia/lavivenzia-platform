"use client";

import { useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { ArrowUpRight, Check, Clock, Footprints, Car, MapPin, Share2 } from "lucide-react";

import { PlanReactionPanel } from "@/components/plans/PlanReactionPanel";
import { Alert } from "@/components/ui/feedback";
import { formatClock, formatDuration, formatMoneyMinor } from "@/lib/format";
import type { EveningPlanView } from "@/modules/plans/types";

export interface SharedPlanStopMedia {
  readonly coverUrl: string | null;
  readonly coverAlt: string;
}

export function SharedPlanView({
  plan,
  media,
}: {
  readonly plan: EveningPlanView;
  readonly media: Readonly<Record<string, SharedPlanStopMedia>>;
}) {
  const [shareState, setShareState] = useState<"idle" | "copied" | "shared" | "error">("idle");

  async function handleShare() {
    const shareUrl = window.location.href;
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        await navigator.share({
          title: `${plan.title} — La Vivenzia`,
          url: shareUrl,
        });
        setShareState("shared");
        setTimeout(() => setShareState("idle"), 2400);
        return;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          return;
        }
        // Fall back to clipboard if Web Share fails on this browser.
      }
    }

    try {
      await navigator.clipboard.writeText(shareUrl);
      setShareState("copied");
      setTimeout(() => setShareState("idle"), 2400);
    } catch {
      setShareState("error");
      setTimeout(() => setShareState("idle"), 3000);
    }
  }

  const { itinerary } = plan;
  const numerals = ["I", "II", "III", "IV"] as const;

  const totalFormatted =
    itinerary.status === "unfulfillable"
      ? null
      : formatMoneyMinor(itinerary.itinerary.totalMinor, itinerary.itinerary.currency);
  const perPersonFormatted =
    itinerary.status === "unfulfillable"
      ? null
      : formatMoneyMinor(itinerary.itinerary.perPersonMinor, itinerary.itinerary.currency);
  const totalDurationMinutes =
    itinerary.status === "unfulfillable"
      ? null
      : itinerary.itinerary.endMinute - itinerary.itinerary.startMinute;

  return (
    <div className="flex flex-col gap-10 lg:gap-14">
      <header className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between lg:gap-12">
        <div className="max-w-[62ch]">
          <p className="eyebrow text-[10px] text-accent-ink lg:text-[11px] dark:text-accent">
            Shared Evening Plan · {plan.preferences.partySize}{" "}
            {plan.preferences.partySize === 1 ? "guest" : "guests"}
          </p>
          <h1 className="mt-3 font-display text-[30px] leading-[1.1] text-heading sm:text-[38px] lg:text-[46px]">
            {plan.title}
          </h1>
          {itinerary.status !== "unfulfillable" ? (
            <p className="mt-3 text-[14px] leading-relaxed font-light text-fg-muted lg:text-[16px]">
              {formatClock(itinerary.itinerary.startMinute)} –{" "}
              {formatClock(itinerary.itinerary.endMinute)} · {itinerary.itinerary.stops.length}{" "}
              {itinerary.itinerary.stops.length === 1 ? "stop" : "stops"}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-6 border-t border-line pt-4 lg:border-t-0 lg:border-l lg:pt-0 lg:pl-8">
          {totalDurationMinutes !== null ? (
            <div>
              <p className="eyebrow text-[10px] text-fg-muted">Evening</p>
              <p className="mt-1 text-[15px] text-fg">{formatDuration(totalDurationMinutes)}</p>
            </div>
          ) : null}
          {perPersonFormatted ? (
            <div>
              <p className="eyebrow text-[10px] text-fg-muted">Per guest</p>
              <p className="mt-1 text-[15px] text-fg tabular-nums">{perPersonFormatted}</p>
            </div>
          ) : null}
          {totalFormatted ? (
            <div>
              <p className="eyebrow text-[10px] text-fg-muted">Party total</p>
              <p className="mt-1 text-[15px] text-fg tabular-nums">{totalFormatted}</p>
            </div>
          ) : null}

          <button
            type="button"
            onClick={() => void handleShare()}
            className="inline-flex min-h-11 items-center gap-2 rounded-pill border border-line-strong bg-surface px-4 text-[13px] font-medium text-fg transition-colors duration-200 hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            {shareState === "copied" || shareState === "shared" ? (
              <>
                <Check className="h-4 w-4 text-accent-ink dark:text-accent" aria-hidden="true" />
                <span>{shareState === "shared" ? "Shared" : "Link copied"}</span>
              </>
            ) : (
              <>
                <Share2 className="h-4 w-4" strokeWidth={1.7} aria-hidden="true" />
                <span>{shareState === "error" ? "Copy failed" : "Share plan"}</span>
              </>
            )}
          </button>
        </div>
      </header>

      <div className="grid gap-8 lg:grid-cols-12 lg:gap-10">
        <div className="flex flex-col gap-5 lg:col-span-7 xl:col-span-8">
          {itinerary.status === "partial" ? (
            <Alert tone="warning" title="Partial evening schedule">
              {itinerary.reason}
            </Alert>
          ) : null}

          {itinerary.status === "unfulfillable" ? (
            <div className="flex flex-col gap-4">
              <Alert tone="warning" title="Schedule could not be recomputed">
                {itinerary.reason}
              </Alert>
              <ul className="flex flex-col gap-3">
                {plan.stopSlugs.map((slug, index) => (
                  <li
                    key={slug}
                    className="flex items-center justify-between gap-4 rounded-card border border-line bg-surface p-5 shadow-card"
                  >
                    <div>
                      <p className="eyebrow text-[10px] text-fg-muted">
                        Stop {numerals[index] ?? index + 1}
                      </p>
                      <p className="mt-1 font-display text-[17px] text-heading">{slug}</p>
                    </div>
                    <Link
                      href={`/experiences/${slug}`}
                      className="inline-flex min-h-10 items-center gap-1 rounded-pill border border-line-strong px-4 text-[13px] font-medium text-fg hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                    >
                      View venue
                      <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                    </Link>
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <ol className="flex flex-col gap-5" aria-label="Evening itinerary">
              {itinerary.itinerary.stops.map((stop, index) => {
                const stopMedia = media[stop.slug];
                const partyCost = formatMoneyMinor(
                  stop.partyTotalMinor,
                  itinerary.itinerary.currency,
                );
                const transferLabel = stop.transfer
                  ? `${stop.transfer.mode === "walk" ? "Walk" : "Short ride"} · ${
                      stop.transfer.distanceMetres >= 1000
                        ? `${(stop.transfer.distanceMetres / 1000).toFixed(1)} km`
                        : `${stop.transfer.distanceMetres} m`
                    } · ~${stop.transfer.minutes} min`
                  : null;

                return (
                  <li key={stop.slug} className="flex flex-col gap-3">
                    {transferLabel ? (
                      <div className="flex items-center gap-2 pl-5 text-[12.5px] text-fg-muted">
                        {stop.transfer?.mode === "walk" ? (
                          <Footprints className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        ) : (
                          <Car className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        )}
                        <span>{transferLabel}</span>
                      </div>
                    ) : null}

                    <article className="overflow-hidden rounded-card border border-line bg-surface shadow-card sm:grid sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                      <div className="relative aspect-[16/9] bg-surface-2 sm:aspect-auto sm:min-h-full">
                        {stopMedia?.coverUrl ? (
                          <Image
                            src={stopMedia.coverUrl}
                            alt={stopMedia.coverAlt || stop.title}
                            fill
                            priority={index === 0}
                            sizes="(min-width: 1024px) 280px, (min-width: 640px) 40vw, 100vw"
                            className="object-cover"
                          />
                        ) : null}
                        <span className="absolute top-3 left-3 inline-flex h-7 items-center rounded-pill bg-panel px-3 text-[11px] font-medium text-panel-fg">
                          Act {numerals[index] ?? index + 1}
                        </span>
                      </div>

                      <div className="flex flex-col p-5">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[13px] text-fg tabular-nums">
                          <span className="inline-flex items-center gap-1.5">
                            <Clock className="h-[14px] w-[14px] text-fg-muted" aria-hidden="true" />
                            {formatClock(stop.startMinute)} – {formatClock(stop.endMinute)} (
                            {formatDuration(stop.durationMinutes)})
                          </span>
                          {partyCost ? (
                            <span className="font-medium text-heading">{partyCost}</span>
                          ) : null}
                        </div>

                        <h2 className="mt-2 font-display text-[17px] leading-snug text-heading">
                          <Link
                            href={`/experiences/${stop.slug}`}
                            className="group inline-flex items-start gap-1 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary dark:hover:text-accent"
                          >
                            {stop.title}
                            <ArrowUpRight
                              className="mt-0.5 h-4 w-4 shrink-0 transition-transform duration-300 group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                              aria-hidden="true"
                            />
                          </Link>
                        </h2>

                        <p className="mt-1 flex items-start gap-1 text-[12px] leading-snug font-light text-fg-muted">
                          <MapPin className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                          {stop.addressLine}
                        </p>

                        <p className="mt-3 text-[13px] leading-relaxed font-light text-fg-muted">
                          {stop.summary}
                        </p>

                        {stop.why ? (
                          <p className="mt-3 border-t border-line pt-3 text-[12.5px] leading-relaxed text-fg">
                            {stop.why}
                          </p>
                        ) : null}
                      </div>
                    </article>
                  </li>
                );
              })}
            </ol>
          )}

          <p className="text-[12px] leading-relaxed font-light text-fg-muted">{itinerary.notice}</p>
        </div>

        <div className="lg:col-span-5 xl:col-span-4">
          <PlanReactionPanel
            shareCode={plan.shareCode}
            initialTally={plan.reactionTally}
            initialReactions={plan.reactions}
          />
        </div>
      </div>
    </div>
  );
}
