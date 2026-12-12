"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Crown,
  Map as MapIcon,
  MapPin,
  RotateCcw,
  Share2,
  SlidersHorizontal,
  Timer,
  Volume1,
} from "lucide-react";

import { ApiError, api } from "@/lib/api-client";
import type { CreatePlanResponse } from "@/modules/plans/types";
import { cn } from "@/lib/cn";
import {
  VIVENIQ_LIMITS,
  VIVENIQ_STARTERS,
  seenJourneyKey,
  type VivenIQEveningPlan,
  type VivenIQFilteredNote,
  type VivenIQJourney,
  type VivenIQPick,
  type VivenIQReply,
} from "@/modules/viveniq/options";

/**
 * The VivenIQ conversation: the traveller describes a moment, VivenIQ answers
 * with a short reply and at most three listings, each carrying its reason.
 *
 * This component computes nothing about a listing. Every title, price and
 * duration on a card arrives from `/api/v1/viveniq`, which reads the published
 * catalogue (CLAUDE.md §7). It keeps the transcript, sends earlier turns as
 * context, and remembers which slugs were shown so "something different" works.
 *
 * Restrained on purpose (DESIGN.md §B.4): no avatar, no sparkle, no typing
 * theatre — a quiet status line while a turn is in flight. VivenIQ speaks in
 * the display serif; the traveller's turns are pills, as in the concierge.
 */

type Message =
  | { readonly id: number; readonly from: "you"; readonly text: string }
  | {
      readonly id: number;
      readonly from: "viveniq";
      readonly text: string;
      readonly picks: readonly VivenIQPick[];
      readonly journeys: readonly VivenIQJourney[];
      readonly eveningPlan: VivenIQEveningPlan | null;
      readonly filteredOut: readonly VivenIQFilteredNote[];
      readonly conciergePrompt: string | null;
      readonly followUps: readonly string[];
    };

type Status = "idle" | "sending" | "error";

const chip =
  "inline-flex min-h-10 items-center rounded-pill border border-line bg-surface px-4 text-[13px] text-fg " +
  "transition-colors duration-200 hover:border-line-strong focus-visible:outline-2 focus-visible:outline-offset-2 " +
  "focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-45";

export function VivenIQChat({ initialQuery }: { readonly initialQuery?: string }) {
  const [messages, setMessages] = useState<readonly Message[]>([]);
  const [status, setStatus] = useState<Status>("idle");
  const [failed, setFailed] = useState<string | null>(null);
  const [errorText, setErrorText] = useState("");
  const [draft, setDraft] = useState("");

  const nextId = useRef(0);
  const started = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const endRef = useRef<HTMLDivElement>(null);

  const sending = status === "sending";

  const ask = useCallback(
    async (text: string, transcript: readonly Message[], appendUser = true) => {
      const message = text.trim().slice(0, VIVENIQ_LIMITS.message.max);
      if (!message) return;

      const history = transcript
        .filter((entry) => entry.from === "you")
        .map((entry) => entry.text)
        .slice(-VIVENIQ_LIMITS.history.max);
      const seen = transcript
        .flatMap((entry) =>
          entry.from === "viveniq"
            ? [
                ...entry.journeys.map((journey) => seenJourneyKey(journey.id)),
                ...entry.picks.map((pick) => pick.slug),
              ]
            : [],
        )
        .slice(-VIVENIQ_LIMITS.seen.max);

      if (appendUser) {
        setMessages((current) => [
          ...current,
          { id: nextId.current++, from: "you", text: message },
        ]);
      }
      setStatus("sending");
      setFailed(null);

      try {
        const result = await api.post<VivenIQReply>("/api/v1/viveniq", { message, history, seen });
        setMessages((current) => [
          ...current,
          {
            id: nextId.current++,
            from: "viveniq",
            text: result.reply,
            picks: result.picks,
            journeys: result.journeys ?? [],
            eveningPlan: result.eveningPlan ?? null,
            filteredOut: result.filteredOut ?? [],
            conciergePrompt: result.conciergePrompt ?? null,
            followUps: result.followUps,
          },
        ]);
        setStatus("idle");
      } catch (error) {
        setErrorText(
          error instanceof ApiError && error.status === 429
            ? "That’s a lot of questions in a short while. Give it a moment, then try again."
            : "I couldn’t reach the collection just now. Your message is safe — try again.",
        );
        setFailed(message);
        setStatus("error");
      }
    },
    [],
  );

  useEffect(() => {
    if (started.current || !initialQuery) return;
    started.current = true;
    void ask(initialQuery, []);
  }, [ask, initialQuery]);

  useEffect(() => {
    if (messages.length === 0 && status !== "sending") return;
    endRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [messages.length, status]);

  const sendTelemetry = useCallback(
    (
      events: readonly {
        readonly type: "card_click" | "recommendation_rejected";
        readonly experienceId?: string;
        readonly track?: string;
      }[],
    ) => {
      if (events.length === 0 || typeof window === "undefined") return;
      const body = JSON.stringify({
        events: events.map((event) => ({
          ...event,
          timestamp: new Date().toISOString(),
        })),
      });
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/v1/taste-genome/telemetry", body);
        return;
      }
      void fetch("/api/v1/taste-genome/telemetry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: true,
      }).catch(() => undefined);
    },
    [],
  );

  function send(text: string) {
    if (sending) return;
    if (/different|alternative|other/i.test(text) && latestReply && latestReply.picks.length > 0) {
      sendTelemetry(
        latestReply.picks.map((pick) => ({
          type: "recommendation_rejected",
          experienceId: pick.slug,
          ...(pick.curation ? { track: pick.curation.track } : {}),
        })),
      );
    }
    void ask(text, messages);
    setDraft("");
    inputRef.current?.focus();
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    send(draft);
  }

  function retry() {
    if (failed === null) return;
    // The traveller's turn is already in the transcript; resend without
    // appending it twice. Context is everything before that turn.
    const transcript = messages.slice(0, -1);
    void ask(failed, transcript, false);
  }

  const empty = messages.length === 0 && !sending;
  const latestReply = [...messages].reverse().find((entry) => entry.from === "viveniq");

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col">
      <header className="flex flex-col items-center gap-3 text-center">
        <p className="eyebrow text-[10px] text-accent-ink dark:text-accent">
          VivenIQ · Bespoke Intelligence
        </p>
        <h1 className="max-w-[18ch] font-display text-[32px] leading-[1.08] text-heading sm:text-[42px] lg:text-[48px]">
          Describe the moment. We’ll curate the rest.
        </h1>
        {empty ? (
          <p className="max-w-[48ch] text-[14px] leading-relaxed font-light text-fg-muted">
            Tell us the mood, the company and the hour. Every suggestion is a real, reviewed listing
            — with the host’s own price.
          </p>
        ) : null}
      </header>

      {empty ? (
        <section aria-label="Ways to begin" className="mt-8 flex flex-wrap justify-center gap-2">
          {VIVENIQ_STARTERS.map((starter) => (
            <button key={starter} type="button" onClick={() => send(starter)} className={chip}>
              {starter}
            </button>
          ))}
        </section>
      ) : null}

      {/* ── Transcript ─────────────────────────────────────────────── */}
      {messages.length > 0 || sending ? (
        <ol
          role="log"
          aria-live="polite"
          aria-label="Conversation with VivenIQ"
          className="mt-7 flex flex-col gap-6"
        >
          {messages.map((message) =>
            message.from === "you" ? (
              <li key={message.id} className="flex justify-end">
                <p className="max-w-[85%] rounded-pill bg-primary px-4 py-2 text-[13.5px] text-text-inverse sm:max-w-[75%]">
                  <span className="sr-only">You: </span>
                  {message.text}
                </p>
              </li>
            ) : (
              <li key={message.id} className="flex flex-col gap-4">
                <ReplyStreamItem
                  message={message}
                  isLatest={message === latestReply}
                  sending={sending}
                  onSelectPick={(slug, track) =>
                    sendTelemetry([
                      {
                        type: "card_click",
                        experienceId: slug,
                        ...(track ? { track } : {}),
                      },
                    ])
                  }
                  onFollowUp={send}
                />
              </li>
            ),
          )}

          {sending ? (
            <li role="status" className="text-[13px] text-fg-muted">
              Looking through the collection…
            </li>
          ) : null}

          {status === "error" ? (
            <li role="alert" className="flex flex-wrap items-center gap-3">
              <p className="text-[13px] text-danger">{errorText}</p>
              <button type="button" onClick={retry} className={cn(chip, "gap-1.5")}>
                <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
                Try again
              </button>
            </li>
          ) : null}
        </ol>
      ) : null}

      <div ref={endRef} aria-hidden="true" className="h-6" />

      {/* ── Composer ───────────────────────────────────────────────── */}
      <form
        onSubmit={submit}
        className="sticky bottom-24 z-10 mt-4 lg:bottom-6"
        aria-label="Message VivenIQ"
      >
        <label htmlFor="viveniq-input" className="sr-only">
          Describe the moment or refine your picks
        </label>
        <div className="flex h-14 items-center gap-2 rounded-pill border border-line bg-surface pr-2 pl-5 shadow-raised transition-colors focus-within:border-line-strong">
          <input
            id="viveniq-input"
            ref={inputRef}
            type="text"
            autoComplete="off"
            maxLength={VIVENIQ_LIMITS.message.max}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            placeholder={
              messages.length === 0
                ? "Describe the moment (e.g. poolside brunch, sunset craft brews)..."
                : "Ask a follow-up or refine (e.g. 'Table for 2 around 7 PM?')..."
            }
            className="min-w-0 flex-1 bg-transparent text-[15px] font-light text-fg placeholder:text-fg-subtle focus:outline-none"
          />
          <button
            type="submit"
            aria-label="Send"
            disabled={sending || draft.trim() === ""}
            className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-cta text-cta-fg transition-colors hover:bg-cta-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:cursor-not-allowed disabled:opacity-45"
          >
            <ArrowUp className="h-[18px] w-[18px]" strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
      </form>
    </div>
  );
}

const ROMAN_ACTS = ["Act I", "Act II", "Act III"] as const;

function editorialName(title: string): string {
  const clean = title.replace(/\s*\([^)]*\)\s*$/g, "").trim();
  const [head] = clean.split(/[:—]/);
  return head?.trim() || clean;
}

function editorialSubtitle(title: string): string | null {
  const clean = title.replace(/\s*\([^)]*\)\s*$/g, "").trim();
  const parts = clean.split(/[:—]/);
  if (parts.length < 2) return null;
  const sub = parts.slice(1).join(" · ").trim();
  return sub || null;
}

function calmAcousticTag(acousticLabel?: string | null): string {
  if (!acousticLabel) return "Curated setting";
  if (/whisper/i.test(acousticLabel)) return "Whisper-quiet";
  if (/conversation/i.test(acousticLabel)) return "Conversation-quiet";
  if (/warm/i.test(acousticLabel)) return "Warm ambience";
  return "Lively venue";
}

function formatCompactPrice(totalPriceLabel: string | null): string | null {
  if (!totalPriceLabel) return null;
  return totalPriceLabel.replace(/\s*across both stops/i, "").trim();
}

function formatCompactArrow(text: string): string {
  return text.replace(/\s*->\s*/g, " \u2192 ").trim();
}

/** Editorial concierge stream item: restrained monochrome typography, underline mode tabs, full-bleed cards. */
function ReplyStreamItem({
  message,
  isLatest,
  sending,
  onSelectPick,
  onFollowUp,
}: {
  readonly message: Extract<Message, { readonly from: "viveniq" }>;
  readonly isLatest: boolean;
  readonly sending: boolean;
  readonly onSelectPick: (slug: string, track?: string) => void;
  readonly onFollowUp: (text: string) => void;
}) {
  const hasEvening = Boolean(message.eveningPlan);
  const [tab, setTab] = useState<"evening" | "venues">(hasEvening ? "evening" : "venues");
  const [showScreenedOut, setShowScreenedOut] = useState(false);

  const leadParagraph = hasEvening ? conciseLead(message.text) : message.text;

  return (
    <>
      <p className="max-w-[58ch] font-display text-[19px] leading-[1.38] tracking-[-0.01em] text-heading sm:text-[21px]">
        <span className="sr-only">VivenIQ: </span>
        {leadParagraph}
      </p>

      {hasEvening || message.filteredOut.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-4 border-b border-line/70">
          {hasEvening && message.picks.length > 0 ? (
            <div role="tablist" aria-label="Response layout" className="flex items-center gap-6">
              <button
                type="button"
                role="tab"
                aria-selected={tab === "evening"}
                onClick={() => setTab("evening")}
                className={cn(
                  "-mb-px border-b-[1.5px] pb-2.5 text-[13px] tracking-[-0.01em] transition-colors",
                  tab === "evening"
                    ? "border-heading font-medium text-heading"
                    : "border-transparent font-normal text-fg-muted hover:text-heading",
                )}
              >
                Evening Flow
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "venues"}
                onClick={() => setTab("venues")}
                className={cn(
                  "-mb-px border-b-[1.5px] pb-2.5 text-[13px] tracking-[-0.01em] transition-colors",
                  tab === "venues"
                    ? "border-heading font-medium text-heading"
                    : "border-transparent font-normal text-fg-muted hover:text-heading",
                )}
              >
                Individual Places · {message.picks.length}
              </button>
            </div>
          ) : (
            <div />
          )}

          {message.filteredOut.length > 0 ? (
            <button
              type="button"
              onClick={() => setShowScreenedOut((open) => !open)}
              aria-expanded={showScreenedOut}
              className="mb-2 inline-flex items-center gap-1.5 text-[12px] text-fg-muted transition-colors hover:text-heading"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.4} aria-hidden="true" />
              <span>
                {message.filteredOut.length} {message.filteredOut.length === 1 ? "room" : "rooms"}{" "}
                filtered
              </span>
              <ChevronDown
                className={cn("h-3 w-3 transition-transform", showScreenedOut && "rotate-180")}
                strokeWidth={1.5}
                aria-hidden="true"
              />
            </button>
          ) : null}
        </div>
      ) : null}

      {showScreenedOut && message.filteredOut.length > 0 ? (
        <aside
          aria-label="Excluded for balance"
          className="border-l border-line-strong pl-3.5 text-[12px] text-fg-muted"
        >
          <ul className="flex flex-col gap-1">
            {message.filteredOut.map((item) => (
              <li key={item.slug}>
                <span className="font-medium text-heading">{item.title}</span> — {item.reason}
              </li>
            ))}
          </ul>
        </aside>
      ) : null}

      {hasEvening && tab === "evening" && message.eveningPlan ? (
        <BespokeEveningCard
          plan={message.eveningPlan}
          onSelectStop={(slug) => onSelectPick(slug)}
        />
      ) : null}

      {message.journeys.length > 0 ? (
        <section aria-label="Curated experiences" className="flex flex-col gap-3">
          <p className="text-[11px] font-medium tracking-[0.14em] text-fg-muted uppercase">
            Curated journeys · single pass
          </p>
          <ul className="grid gap-5 md:grid-cols-2">
            {message.journeys.map((journey) => (
              <JourneyCard key={journey.id} journey={journey} />
            ))}
          </ul>
        </section>
      ) : null}

      {(!hasEvening || tab === "venues") && message.picks.length > 0 ? (
        <ul
          className={cn(
            "grid gap-5",
            message.picks.length === 1
              ? "max-w-md grid-cols-1"
              : message.picks.length === 2
                ? "grid-cols-1 sm:grid-cols-2"
                : "grid-cols-1 sm:grid-cols-2 lg:grid-cols-3",
          )}
        >
          {message.picks.map((pick) => (
            <PickCard
              key={pick.slug}
              pick={pick}
              onSelect={() => onSelectPick(pick.slug, pick.curation?.track)}
            />
          ))}
        </ul>
      ) : null}

      {isLatest && !sending && message.followUps.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 pt-1" aria-label="Refine">
          {message.followUps.map((followUp) => (
            <button
              key={followUp}
              type="button"
              onClick={() => onFollowUp(followUp)}
              className={chip}
            >
              {followUp}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** Extract the first 2 concise sentences when structured cards sit right beneath the text. */
function conciseLead(text: string): string {
  const clean = text.trim();
  if (clean.length <= 200) return clean;
  const sentences = clean.match(/[^.!?]+[.!?]+/g);
  if (!sentences || sentences.length <= 2) return clean;
  return sentences.slice(0, 2).join(" ").trim();
}

/** Graceful full-bleed media wrapper that degrades to an understated architectural monogram on 404s. */
function SafeCoverImage({
  src,
  alt,
  title,
  sizes,
  className,
}: {
  readonly src: string | null;
  readonly alt: string;
  readonly title: string;
  readonly sizes: string;
  readonly className?: string;
}) {
  const [broken, setBroken] = useState(false);

  if (!src || broken) {
    const monogram = editorialName(title)
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() ?? "")
      .join("");
    return (
      <div
        aria-label={alt || title}
        className="flex h-full w-full items-center justify-center bg-gradient-to-br from-surface-2 via-surface to-surface-2"
      >
        <span className="font-display text-[26px] tracking-[0.22em] text-fg-subtle/60">
          {monogram || "LV"}
        </span>
      </div>
    );
  }

  return (
    <>
      <Image
        src={src}
        alt={alt}
        fill
        sizes={sizes}
        onError={() => setBroken(true)}
        className={className}
      />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1/3 bg-gradient-to-t from-black/35 to-transparent" />
    </>
  );
}

/** Minimal full-bleed listing card with refined monochrome typography. */
function PickCard({
  pick,
  onSelect,
}: {
  readonly pick: VivenIQPick;
  readonly onSelect?: () => void;
}) {
  const name = editorialName(pick.title);
  const subtitle = editorialSubtitle(pick.title);
  const acoustic = calmAcousticTag(pick.intelligence?.acousticLabel);

  return (
    <li className="group flex flex-col">
      <Link
        href={`/experiences/${pick.slug}`}
        onClick={onSelect}
        className="flex h-full flex-col gap-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        <div className="relative aspect-[16/10] overflow-hidden rounded-xl border border-line/60 bg-surface-2">
          <SafeCoverImage
            src={pick.coverUrl}
            alt={pick.coverAlt}
            title={pick.title}
            sizes="(min-width: 1024px) 300px, (min-width: 640px) 50vw, 100vw"
            className="object-cover transition-transform duration-700 ease-out group-hover:scale-[1.03]"
          />
          <span className="absolute bottom-2.5 left-3 inline-flex items-center gap-1 rounded-pill bg-black/55 px-2.5 py-0.5 text-[11px] font-normal text-white/95 backdrop-blur-md">
            <Volume1 className="h-3 w-3" strokeWidth={1.4} aria-hidden="true" />
            {acoustic}
          </span>
        </div>

        <div className="flex flex-1 flex-col gap-1 px-0.5">
          <div className="flex items-start justify-between gap-3">
            <h2 className="font-display text-[19px] leading-snug tracking-[-0.01em] text-heading">
              {name}
            </h2>
            <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-line text-fg-muted transition-all duration-300 group-hover:border-heading group-hover:bg-heading group-hover:text-text-inverse">
              <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.4} aria-hidden="true" />
            </span>
          </div>

          {subtitle ? (
            <p className="line-clamp-1 text-[13px] font-light text-fg-muted">{subtitle}</p>
          ) : null}

          <div className="mt-1 flex items-center justify-between gap-2 text-[12.5px] text-fg-muted">
            <span className="inline-flex items-center gap-1.5">
              <MapPin className="h-3.5 w-3.5 shrink-0" strokeWidth={1.35} aria-hidden="true" />
              <span>{pick.intelligence?.corridorLabel ?? pick.place}</span>
            </span>
            <span className="font-medium text-heading tabular-nums">
              {pick.priceLabel ?? pick.durationLabel}
            </span>
          </div>
        </div>
      </Link>
    </li>
  );
}

/**
 * A whole curated journey in the stream: the arc as a stepper, the venues as
 * backdrops, one privilege per act and one all-inclusive price. Every figure
 * is the server's, rendered as given.
 */
function JourneyCard({ journey }: { readonly journey: VivenIQJourney }) {
  const href = `/journeys/${journey.id}`;

  return (
    <li className="flex flex-col overflow-hidden rounded-card border border-accent/40 bg-surface shadow-card">
      <div className="grid auto-cols-fr grid-flow-col gap-px bg-line">
        {journey.acts.map((act) => (
          <div key={act.role} className="relative aspect-[4/3] bg-surface-2">
            {act.coverUrl ? (
              <Image
                src={act.coverUrl}
                alt={act.coverAlt}
                fill
                sizes="(min-width: 1024px) 160px, 33vw"
                className="object-cover"
              />
            ) : null}
            <span className="absolute bottom-2 left-2 rounded-pill bg-panel px-2 py-0.5 text-[10px] font-medium text-panel-fg">
              {act.label}
            </span>
          </div>
        ))}
      </div>

      <div className="flex flex-1 flex-col gap-3 p-4">
        <div>
          <p className="eyebrow text-[10px] text-accent-ink dark:text-accent">
            {journey.mood} · {journey.acts.length === 2 ? "Two acts" : "Three acts"}
          </p>
          <h2 className="mt-1 font-display text-[18px] leading-snug text-heading">
            {journey.title}
          </h2>
          <p className="mt-1 text-[12.5px] leading-snug font-light text-fg-muted">
            {journey.tagline}
          </p>
        </div>

        <ol aria-label="Running order" className="flex flex-wrap items-center gap-1 text-[12px]">
          {journey.acts.map((act, index) => (
            <li key={act.role} className="inline-flex items-center gap-1">
              <span className="text-fg">
                {act.label} <span className="text-fg-muted tabular-nums">({act.startLabel})</span>
              </span>
              {index < journey.acts.length - 1 ? (
                <ChevronRight className="h-3.5 w-3.5 text-fg-subtle" aria-hidden="true" />
              ) : null}
            </li>
          ))}
        </ol>

        <ul aria-label="VIP privileges" className="flex flex-col gap-1">
          {journey.acts.map((act) => (
            <li key={act.role} className="flex gap-1.5 text-[12.5px] leading-snug text-fg">
              <Crown
                className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent-ink dark:text-accent"
                strokeWidth={1.8}
                aria-hidden="true"
              />
              <span>
                {act.privilegeTitle}
                <span className="text-fg-muted">
                  {" "}
                  at {act.title.split(/[:—]/)[0]!.trim()}
                  {act.privilegeConfirmed ? "" : " · requested"}
                </span>
              </span>
            </li>
          ))}
        </ul>

        <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-fg-muted">
          {journey.durationLabel ? (
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
              {journey.durationLabel}
            </span>
          ) : null}
          {journey.timeSavedLabel ? (
            <span className="inline-flex items-center gap-1">
              <Timer className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
              {journey.timeSavedLabel}
            </span>
          ) : null}
        </p>

        <div className="mt-auto flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3">
          <span className="text-[14px] font-medium text-heading tabular-nums">
            {journey.priceLabel ?? "Price on each act"}
            <span className="block text-[11px] font-normal text-fg-muted">all-inclusive</span>
          </span>
          <span className="flex gap-2">
            <Link
              href={`${href}?map=1`}
              className="inline-flex min-h-10 items-center gap-1 rounded-pill border border-line-strong px-3 text-[12px] text-fg transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              <MapIcon className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
              Companion Map
            </Link>
            <Link
              href={href}
              className="inline-flex min-h-10 items-center gap-1 rounded-pill bg-cta px-3.5 text-[12px] font-medium text-cta-fg transition-colors hover:bg-cta-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              Reserve Experience
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
            </Link>
          </span>
        </div>
      </div>
    </li>
  );
}

/**
 * Dynamic, single-corridor two-act evening choreographed live by VivenIQ.
 */
function BespokeEveningCard({
  plan,
  onSelectStop,
}: {
  readonly plan: VivenIQEveningPlan;
  readonly onSelectStop: (slug: string) => void;
}) {
  const [shareCode, setShareCode] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [shareFeedback, setShareFeedback] = useState<"idle" | "copied" | "shared">("idle");
  const [shareError, setShareError] = useState<string | null>(null);

  async function shareOrCopyPlanUrl(code: string) {
    const shareUrl = `${window.location.origin}/plan/${code}`;
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      try {
        await navigator.share({ title: `${plan.title} — La Vivenzia`, url: shareUrl });
        setShareFeedback("shared");
        setTimeout(() => setShareFeedback("idle"), 2400);
        return;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") return;
      }
    }

    try {
      await navigator.clipboard.writeText(shareUrl);
      setShareFeedback("copied");
      setTimeout(() => setShareFeedback("idle"), 2400);
    } catch {
      // Clipboard unavailable outside secure origin; user still gets the "Open shared plan" link.
    }
  }

  async function handleSharePlan() {
    if (sharing) return;
    setShareError(null);

    if (shareCode) {
      await shareOrCopyPlanUrl(shareCode);
      return;
    }

    const partyMatch = /\b(\d+)\b/.exec(plan.partyLabel);
    const parsedParty = partyMatch ? Number(partyMatch[1]) : 2;
    const partySize =
      Number.isInteger(parsedParty) && parsedParty >= 1 && parsedParty <= 12 ? parsedParty : 2;

    setSharing(true);
    try {
      const created = await api.post<CreatePlanResponse>("/api/v1/plans", {
        title: plan.title.trim().slice(0, 120),
        preferences: {
          stops: plan.stops.length,
          partySize,
          startTime: "16:00",
          endTime: "23:30",
          moods: [],
          exclude: [],
        },
        stopSlugs: plan.stops.map((stop) => stop.slug),
      });
      setShareCode(created.shareCode);
      await shareOrCopyPlanUrl(created.shareCode);
    } catch (error) {
      setShareError(
        error instanceof ApiError
          ? error.message
          : "Could not create a shareable link right now. Please try again.",
      );
    } finally {
      setSharing(false);
    }
  }

  return (
    <section aria-label="Choreographed two-act evening" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-fg-muted">
            <span className="inline-flex items-center gap-1">
              <MapPin className="h-3.5 w-3.5" strokeWidth={1.35} aria-hidden="true" />
              {formatCompactArrow(plan.corridorLabel)}
            </span>
            <span className="text-fg-subtle">·</span>
            <span className="inline-flex items-center gap-1">
              <Volume1 className="h-3.5 w-3.5" strokeWidth={1.35} aria-hidden="true" />
              Conversation-quiet
            </span>
            <span className="text-fg-subtle">·</span>
            <span className="inline-flex items-center gap-1 tabular-nums">
              <Clock className="h-3.5 w-3.5" strokeWidth={1.35} aria-hidden="true" />
              {plan.totalDurationLabel}
            </span>
          </div>
          <h2 className="mt-1 font-display text-[20px] leading-snug tracking-[-0.015em] text-heading sm:text-[22px]">
            {formatCompactArrow(plan.title)}
          </h2>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {shareCode ? (
            <Link
              href={`/plan/${shareCode}`}
              className="inline-flex min-h-8 shrink-0 items-center gap-1 rounded-pill border border-line-strong bg-surface px-3 text-[12px] font-medium text-heading transition-colors hover:bg-surface-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              <span>Open shared plan</span>
              <ArrowUpRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          ) : null}

          <button
            type="button"
            disabled={sharing}
            onClick={() => void handleSharePlan()}
            className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-pill border border-line bg-surface px-3 text-[12px] text-fg-muted transition-colors hover:border-line-strong hover:text-heading focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45"
          >
            {shareFeedback === "copied" || shareFeedback === "shared" ? (
              <>
                <Check className="h-3.5 w-3.5 text-heading" strokeWidth={1.6} aria-hidden="true" />
                <span>{shareFeedback === "shared" ? "Shared" : "Copied"}</span>
              </>
            ) : (
              <>
                <Share2 className="h-3.5 w-3.5" strokeWidth={1.35} aria-hidden="true" />
                <span>{sharing ? "Sharing..." : "Share"}</span>
              </>
            )}
          </button>
        </div>
      </div>

      {shareError ? (
        <p role="alert" className="text-[12.5px] text-danger">
          {shareError}
        </p>
      ) : null}

      <ol className="grid grid-cols-1 gap-5 md:grid-cols-[1fr_auto_1fr] md:items-start">
        {plan.stops.map((stop, idx) => {
          const name = editorialName(stop.title);
          const subtitle = editorialSubtitle(stop.title);
          return (
            <li key={`${stop.order}-${stop.slug}`} className="contents">
              {idx === 1 && stop.transferFromPrevLabel ? (
                <div className="flex items-center justify-center gap-2 py-1 text-[11.5px] text-fg-muted md:flex-col md:px-1 md:pt-16 md:text-center">
                  <ArrowDown className="h-3.5 w-3.5 md:hidden" strokeWidth={1.35} />
                  <ArrowRight className="hidden h-3.5 w-3.5 md:block" strokeWidth={1.35} />
                  <span className="max-w-[12ch] leading-tight">{stop.transferFromPrevLabel}</span>
                </div>
              ) : null}

              <Link
                href={`/experiences/${stop.slug}`}
                onClick={() => onSelectStop(stop.slug)}
                className="group flex flex-col gap-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              >
                <div className="relative aspect-[16/10] w-full overflow-hidden rounded-xl border border-line/60 bg-surface-2">
                  <SafeCoverImage
                    src={stop.coverUrl}
                    alt={stop.coverAlt}
                    title={stop.title}
                    sizes="(min-width: 768px) 380px, 100vw"
                    className="object-cover transition-transform duration-700 ease-out group-hover:scale-[1.03]"
                  />
                  <span className="absolute top-3 left-3 rounded-pill bg-black/55 px-2.5 py-0.5 text-[11px] font-normal tracking-wide text-white/95 backdrop-blur-md tabular-nums">
                    {ROMAN_ACTS[idx] ?? `Act ${stop.order}`} · {stop.startTimeLabel}
                  </span>
                </div>

                <div className="flex flex-col gap-1 px-0.5">
                  <div className="flex items-start justify-between gap-3">
                    <h3 className="font-display text-[19px] leading-snug tracking-[-0.01em] text-heading">
                      {name}
                    </h3>
                    <span className="grid h-7 w-7 shrink-0 place-items-center rounded-full border border-line text-fg-muted transition-all duration-300 group-hover:border-heading group-hover:bg-heading group-hover:text-text-inverse">
                      <ArrowUpRight className="h-3.5 w-3.5" strokeWidth={1.4} aria-hidden="true" />
                    </span>
                  </div>

                  {subtitle ? (
                    <p className="line-clamp-1 text-[13px] font-light text-fg-muted">{subtitle}</p>
                  ) : null}

                  <div className="mt-1 flex items-center justify-between gap-2 text-[12.5px] text-fg-muted">
                    <span>{calmAcousticTag(stop.acousticLabel)}</span>
                    <span className="font-medium text-heading tabular-nums">
                      {stop.priceLabel ?? stop.durationLabel}
                    </span>
                  </div>
                </div>
              </Link>
            </li>
          );
        })}
      </ol>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line/60 pt-3 text-[12.5px] text-fg-muted">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {plan.totalPriceLabel ? (
            <span className="font-medium text-heading tabular-nums">
              {formatCompactPrice(plan.totalPriceLabel)}
            </span>
          ) : null}
          {plan.timeSavedLabel ? (
            <span className="inline-flex items-center gap-1">
              <Timer className="h-3.5 w-3.5" strokeWidth={1.35} aria-hidden="true" />
              {plan.timeSavedLabel}
            </span>
          ) : null}
        </div>
        <span className="text-[12px] text-fg-subtle">{plan.partyLabel}</span>
      </div>
    </section>
  );
}
