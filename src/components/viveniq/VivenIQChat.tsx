"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Crown,
  Map as MapIcon,
  MapPin,
  RotateCcw,
  ShieldCheck,
  Timer,
} from "lucide-react";

import { ApiError, api } from "@/lib/api-client";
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

/** Compact concierge reply stream with segmented evening/venues switch and zero wall-of-text clutter. */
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

  // Trim redundant bullet repetition in the editorial narrative when interactive cards sit directly beneath.
  const leadParagraph = hasEvening ? conciseLead(message.text) : message.text;

  return (
    <>
      <p className="max-w-[66ch] font-display text-[17px] leading-relaxed text-heading sm:text-[18.5px]">
        <span className="sr-only">VivenIQ: </span>
        {leadParagraph}
      </p>

      {hasEvening || message.filteredOut.length > 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {hasEvening && message.picks.length > 0 ? (
            <div
              role="tablist"
              aria-label="Response layout"
              className="inline-flex rounded-pill border border-line bg-surface-2 p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={tab === "evening"}
                onClick={() => setTab("evening")}
                className={cn(
                  "rounded-pill px-3.5 py-1.5 text-[12px] font-medium transition-all",
                  tab === "evening"
                    ? "bg-surface text-heading shadow-xs"
                    : "text-fg-muted hover:text-fg",
                )}
              >
                Choreographed evening · 2 stops
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === "venues"}
                onClick={() => setTab("venues")}
                className={cn(
                  "rounded-pill px-3.5 py-1.5 text-[12px] font-medium transition-all",
                  tab === "venues"
                    ? "bg-surface text-heading shadow-xs"
                    : "text-fg-muted hover:text-fg",
                )}
              >
                Single venues ({message.picks.length})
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
              className="inline-flex items-center gap-1.5 rounded-pill border border-line bg-surface px-3 py-1.5 text-[11.5px] text-fg-muted transition-colors hover:border-line-strong hover:text-fg"
            >
              <ShieldCheck
                className="h-3.5 w-3.5 text-accent-ink dark:text-accent"
                strokeWidth={1.8}
                aria-hidden="true"
              />
              <span>
                Screened out {message.filteredOut.length}{" "}
                {message.filteredOut.length === 1 ? "room" : "rooms"}
              </span>
              <ChevronDown
                className={cn("h-3 w-3 transition-transform", showScreenedOut && "rotate-180")}
                aria-hidden="true"
              />
            </button>
          ) : null}
        </div>
      ) : null}

      {showScreenedOut && message.filteredOut.length > 0 ? (
        <aside
          aria-label="Excluded for balance"
          className="rounded-xl border border-line bg-surface-2/60 px-4 py-2.5 text-[12px] text-fg-muted"
        >
          <ul className="flex flex-col gap-1">
            {message.filteredOut.map((item) => (
              <li key={item.slug}>
                <span className="font-medium text-fg">{item.title}</span> — {item.reason}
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
          <p className="eyebrow text-[10px] text-accent-ink dark:text-accent">
            Curated experiences · one booking each
          </p>
          <ul className="grid gap-4 md:grid-cols-2">
            {message.journeys.map((journey) => (
              <JourneyCard key={journey.id} journey={journey} />
            ))}
          </ul>
        </section>
      ) : null}

      {(!hasEvening || tab === "venues") && message.picks.length > 0 ? (
        <ul
          className={cn(
            "grid gap-4",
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

      {isLatest && !sending && (message.conciergePrompt || message.followUps.length > 0) ? (
        <div className="flex flex-col gap-2.5 pt-1">
          {message.conciergePrompt ? (
            <p className="text-[12.5px] font-light text-fg-muted italic">
              {message.conciergePrompt}
            </p>
          ) : null}
          {message.followUps.length > 0 ? (
            <div className="flex flex-wrap gap-2" aria-label="Refine">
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

/** Graceful cover media wrapper that avoids broken browser alt-text boxes when upstream images 404. */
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
    const monogram = title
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
        <span className="font-display text-[20px] tracking-widest text-fg-subtle/70">
          {monogram || "LV"}
        </span>
      </div>
    );
  }

  return (
    <Image
      src={src}
      alt={alt}
      fill
      sizes={sizes}
      onError={() => setBroken(true)}
      className={className}
    />
  );
}

/** Minimal editorial listing card — four clean essentials without walls of redundant text. */
function PickCard({
  pick,
  onSelect,
}: {
  readonly pick: VivenIQPick;
  readonly onSelect?: () => void;
}) {
  const curation = pick.curation ?? null;
  const dbMatch = pick.intelligence?.acousticLabel.match(/~\d+\s*dB/)?.[0] ?? null;
  const insight = curation?.vipPerks[0] ?? pick.intelligence?.headlineWhy ?? pick.reason;

  return (
    <li className="group flex flex-col overflow-hidden rounded-card border border-line bg-surface transition-shadow duration-300 hover:shadow-card">
      <Link
        href={`/experiences/${pick.slug}`}
        onClick={onSelect}
        className="flex h-full flex-col focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
      >
        <div className="relative aspect-[16/10] overflow-hidden bg-surface-2">
          <SafeCoverImage
            src={pick.coverUrl}
            alt={pick.coverAlt}
            title={pick.title}
            sizes="(min-width: 1024px) 280px, (min-width: 640px) 50vw, 100vw"
            className="object-cover transition-transform duration-700 group-hover:scale-[1.03]"
          />
        </div>

        <div className="flex flex-1 flex-col gap-2 p-4">
          <div className="flex items-center justify-between gap-2">
            {curation ? (
              <p className="eyebrow text-[10px] text-accent-ink dark:text-accent">
                {curation.trackLabel}
              </p>
            ) : pick.categoryName ? (
              <p className="eyebrow text-[10px] text-fg-subtle">{pick.categoryName}</p>
            ) : (
              <span />
            )}
            {dbMatch ? (
              <span className="shrink-0 rounded-pill bg-surface-2 px-2 py-0.5 text-[10.5px] font-medium text-fg-muted tabular-nums">
                {dbMatch}
              </span>
            ) : null}
          </div>

          <h2 className="line-clamp-2 font-display text-[17.5px] leading-snug text-heading">
            {pick.title}
          </h2>

          <p className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px] text-fg-muted">
            <span className="inline-flex items-center gap-1">
              <MapPin className="h-3 w-3" strokeWidth={1.8} aria-hidden="true" />
              {pick.intelligence?.corridorLabel ?? pick.place}
            </span>
            <span className="text-fg-subtle">·</span>
            <span className="inline-flex items-center gap-1">
              <Clock className="h-3 w-3" strokeWidth={1.8} aria-hidden="true" />
              {pick.durationLabel}
            </span>
          </p>

          {insight ? (
            <p className="line-clamp-2 text-[12.5px] leading-snug font-light text-fg-muted">
              {insight}
            </p>
          ) : null}

          <div className="mt-auto flex items-center justify-between gap-3 border-t border-line pt-3">
            <span className="text-[14px] font-medium text-heading tabular-nums">
              {pick.priceLabel ?? "Price on the listing"}
            </span>
            <span className="inline-flex items-center gap-1 text-[12px] text-fg-muted transition-colors group-hover:text-heading">
              View
              <ArrowRight className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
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
  const [copied, setCopied] = useState(false);

  async function copyPlanBrief() {
    const lines = [
      `La Vivenzia — ${plan.title}`,
      `${plan.corridorLabel} · ${plan.acousticArcLabel}`,
      "",
      ...plan.stops.map(
        (s) =>
          `Act ${s.order} (~${s.startTimeLabel} · ${s.durationLabel}): ${s.title}${s.priceLabel ? ` (${s.priceLabel})` : ""} — ${s.acousticLabel}`,
      ),
      plan.totalPriceLabel ? `\nEstimated combined total: ${plan.totalPriceLabel}` : "",
    ].filter(Boolean);
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopied(true);
      setTimeout(() => setCopied(false), 2400);
    } catch {
      // Clipboard unavailable outside secure origin.
    }
  }

  return (
    <section
      aria-label="Choreographed two-act evening"
      className="flex flex-col gap-3.5 rounded-card border border-accent/40 bg-surface p-4 shadow-card sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[11px] font-medium tracking-wider text-accent-ink uppercase dark:text-accent">
            {plan.corridorLabel} · {plan.acousticArcLabel}
          </p>
          <h2 className="mt-0.5 font-display text-[19px] leading-snug text-heading sm:text-[21px]">
            {plan.title}
          </h2>
        </div>

        <button
          type="button"
          onClick={copyPlanBrief}
          className="inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-pill border border-line bg-surface-2 px-3 text-[11.5px] font-medium text-fg transition-colors hover:border-line-strong"
        >
          {copied ? (
            <>
              <Check className="h-3.5 w-3.5 text-accent-ink dark:text-accent" strokeWidth={2} />
              Plan copied
            </>
          ) : (
            <>
              <Copy className="h-3.5 w-3.5" strokeWidth={1.8} />
              Share evening plan
            </>
          )}
        </button>
      </div>

      <ol className="grid grid-cols-1 gap-2.5 md:grid-cols-[1fr_auto_1fr] md:items-stretch">
        {plan.stops.map((stop, idx) => (
          <li key={`${stop.order}-${stop.slug}`} className="contents">
            {idx === 1 && stop.transferFromPrevLabel ? (
              <div className="flex items-center justify-center gap-1.5 py-0.5 text-[11px] font-medium text-fg-muted md:flex-col md:px-1.5 md:text-center">
                <ArrowDown className="h-3.5 w-3.5 text-accent-ink md:hidden dark:text-accent" />
                <ArrowRight className="hidden h-3.5 w-3.5 text-accent-ink md:block dark:text-accent" />
                <span className="max-w-[14ch] leading-tight">
                  {stop.transferFromPrevLabel.replace(" · ", "\n")}
                </span>
              </div>
            ) : null}

            <Link
              href={`/experiences/${stop.slug}`}
              onClick={() => onSelectStop(stop.slug)}
              className="group flex flex-col justify-between gap-2.5 rounded-xl border border-line bg-surface-2/40 p-3.5 transition-colors hover:border-line-strong"
            >
              <div className="flex items-start gap-3">
                <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-lg bg-surface-2 sm:h-20 sm:w-20">
                  <SafeCoverImage
                    src={stop.coverUrl}
                    alt={stop.coverAlt}
                    title={stop.title}
                    sizes="80px"
                    className="object-cover transition-transform duration-500 group-hover:scale-[1.04]"
                  />
                </div>

                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2 text-[11px] font-medium text-accent-ink dark:text-accent">
                    <span className="tabular-nums">
                      Act {stop.order} · {stop.startTimeLabel}
                    </span>
                    <span className="text-fg-muted tabular-nums">
                      {stop.acousticLabel.match(/~\d+\s*dB/)?.[0] ?? stop.durationLabel}
                    </span>
                  </div>
                  <h3 className="mt-0.5 line-clamp-2 font-display text-[15.5px] leading-snug text-heading group-hover:underline">
                    {stop.title}
                  </h3>
                  {stop.privilegeNote ? (
                    <p className="mt-1 line-clamp-1 text-[11.5px] font-light text-fg-muted">
                      {stop.privilegeNote}
                    </p>
                  ) : null}
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-line/70 pt-2 text-[12px]">
                <span className="font-medium text-heading tabular-nums">
                  {stop.priceLabel ?? "See listing"}
                </span>
                <span className="inline-flex items-center gap-1 text-fg-muted group-hover:text-heading">
                  {stop.durationLabel} · View
                  <ArrowRight className="h-3 w-3" strokeWidth={1.8} aria-hidden="true" />
                </span>
              </div>
            </Link>
          </li>
        ))}
      </ol>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line pt-2.5 text-[12px]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {plan.totalPriceLabel ? (
            <span className="font-medium text-heading tabular-nums">{plan.totalPriceLabel}</span>
          ) : null}
          <span className="text-fg-muted tabular-nums">{plan.totalDurationLabel} flow</span>
          {plan.timeSavedLabel ? (
            <span className="inline-flex items-center gap-1 text-fg-muted">
              <Timer className="h-3 w-3" strokeWidth={1.8} aria-hidden="true" />
              {plan.timeSavedLabel}
            </span>
          ) : null}
        </div>
        <span className="text-[11px] text-fg-subtle">{plan.partyLabel}</span>
      </div>
    </section>
  );
}
