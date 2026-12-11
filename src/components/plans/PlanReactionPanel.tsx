"use client";

import { useState, type FormEvent } from "react";
import { Check, RefreshCw } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Alert } from "@/components/ui/feedback";
import { TextAreaField, TextField } from "@/components/ui/field";
import { ApiError, api } from "@/lib/api-client";
import { cn } from "@/lib/cn";
import type {
  PlanReactionRecord,
  PlanReactionTally,
  PlanReactionValue,
  ReactPlanResponse,
} from "@/modules/plans/types";

interface DisplayReaction extends PlanReactionRecord {
  readonly pending?: boolean;
}

export function PlanReactionPanel({
  shareCode,
  initialTally,
  initialReactions,
}: {
  readonly shareCode: string;
  readonly initialTally: PlanReactionTally;
  readonly initialReactions: readonly PlanReactionRecord[];
}) {
  const [tally, setTally] = useState<PlanReactionTally>(initialTally);
  const [reactions, setReactions] = useState<readonly DisplayReaction[]>(initialReactions);
  const [voterName, setVoterName] = useState("");
  const [choice, setChoice] = useState<PlanReactionValue>("approved");
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [nameError, setNameError] = useState<string | undefined>(undefined);
  const [noteError, setNoteError] = useState<string | undefined>(undefined);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [confirmedMessage, setConfirmedMessage] = useState<string | null>(null);

  const atLimit = tally.total >= 100;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || atLimit) return;

    const trimmedName = voterName.trim();
    const trimmedNote = note.trim();

    if (!trimmedName) {
      setNameError("Please enter your name.");
      return;
    }
    if (trimmedName.length > 80) {
      setNameError("Name must be 80 characters or fewer.");
      return;
    }
    if (trimmedNote.length > 200) {
      setNoteError("Note must be 200 characters or fewer.");
      return;
    }

    setNameError(undefined);
    setNoteError(undefined);
    setSubmitError(null);
    setConfirmedMessage(null);
    setSubmitting(true);

    const prevTally = tally;
    const prevReactions = reactions;
    const tempId = `optimistic-${Date.now()}`;
    const optimisticReaction: DisplayReaction = {
      id: tempId,
      voterName: trimmedName,
      reaction: choice,
      note: trimmedNote || null,
      createdAt: new Date().toISOString(),
      pending: true,
    };

    setReactions([...prevReactions, optimisticReaction]);
    setTally({
      approved: prevTally.approved + (choice === "approved" ? 1 : 0),
      swapSuggested: prevTally.swapSuggested + (choice === "swap_suggested" ? 1 : 0),
      total: prevTally.total + 1,
    });

    try {
      const response = await api.post<ReactPlanResponse>(
        `/api/v1/plans/${encodeURIComponent(shareCode)}/react`,
        {
          voterName: trimmedName,
          reaction: choice,
          ...(trimmedNote ? { note: trimmedNote } : {}),
        },
      );

      setReactions((current) =>
        current.map((item) => (item.id === tempId ? response.reaction : item)),
      );
      setTally(response.reactionTally);
      setVoterName("");
      setNote("");
      setConfirmedMessage("Your response has been recorded.");
    } catch (error) {
      setReactions(prevReactions);
      setTally(prevTally);
      setSubmitError(
        error instanceof ApiError
          ? error.message
          : "We couldn’t save your response right now. Please try again.",
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <aside
      aria-label="Co-planner reactions"
      className="flex flex-col gap-6 rounded-card border border-line bg-surface p-5 shadow-card sm:p-6 lg:sticky lg:top-24"
    >
      <div>
        <p className="eyebrow text-[10px] text-accent-ink dark:text-accent">Co-Planning</p>
        <h2 className="mt-2 font-display text-[24px] leading-tight text-heading">
          Weigh in on the evening
        </h2>
        <p className="mt-1.5 text-[12.5px] text-fg-muted">
          Let the group know if this flow works or if you&rsquo;d prefer a swap.
        </p>
      </div>

      <dl className="grid grid-cols-3 gap-2 rounded-card border border-line bg-surface-2 p-3 text-center">
        <div>
          <dt className="eyebrow text-[9.5px] text-fg-muted">Looks great</dt>
          <dd className="mt-1 font-display text-[20px] text-heading tabular-nums">
            {tally.approved}
          </dd>
        </div>
        <div className="border-x border-line">
          <dt className="eyebrow text-[9.5px] text-fg-muted">Suggest swap</dt>
          <dd className="mt-1 font-display text-[20px] text-heading tabular-nums">
            {tally.swapSuggested}
          </dd>
        </div>
        <div>
          <dt className="eyebrow text-[9.5px] text-fg-muted">Total</dt>
          <dd className="mt-1 font-display text-[20px] text-heading tabular-nums">{tally.total}</dd>
        </div>
      </dl>

      {atLimit ? (
        <Alert tone="warning" title="Reaction limit reached">
          This shared plan has reached the maximum of 100 responses.
        </Alert>
      ) : (
        <form
          onSubmit={(event) => void handleSubmit(event)}
          className="flex flex-col gap-5"
          noValidate
        >
          <TextField
            label="Your name"
            required
            placeholder="e.g. Aarav"
            maxLength={80}
            value={voterName}
            error={nameError}
            disabled={submitting}
            onChange={(event) => {
              setVoterName(event.target.value);
              if (nameError) setNameError(undefined);
            }}
          />

          <div className="flex flex-col gap-2">
            <span className="eyebrow text-[10.5px] text-fg-muted">Your vote</span>
            <div className="grid grid-cols-2 gap-2" role="group" aria-label="Reaction choice">
              <button
                type="button"
                aria-pressed={choice === "approved"}
                disabled={submitting}
                onClick={() => setChoice("approved")}
                className={cn(
                  "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-pill border px-3 text-[12.5px] font-medium transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-45",
                  choice === "approved"
                    ? "border-primary bg-primary text-text-inverse"
                    : "border-line-strong bg-surface text-fg hover:bg-surface-2",
                )}
              >
                <Check className="h-3.5 w-3.5" strokeWidth={2} aria-hidden="true" />
                Looks great
              </button>
              <button
                type="button"
                aria-pressed={choice === "swap_suggested"}
                disabled={submitting}
                onClick={() => setChoice("swap_suggested")}
                className={cn(
                  "inline-flex min-h-11 items-center justify-center gap-1.5 rounded-pill border px-3 text-[12.5px] font-medium transition-colors duration-200 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary disabled:opacity-45",
                  choice === "swap_suggested"
                    ? "border-primary bg-primary text-text-inverse"
                    : "border-line-strong bg-surface text-fg hover:bg-surface-2",
                )}
              >
                <RefreshCw className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
                Suggest swap
              </button>
            </div>
          </div>

          <TextAreaField
            label="Note (optional)"
            rows={2}
            maxLength={200}
            placeholder="Any timing or venue thoughts..."
            hint={`${note.length}/200`}
            value={note}
            error={noteError}
            disabled={submitting}
            onChange={(event) => {
              setNote(event.target.value);
              if (noteError) setNoteError(undefined);
            }}
          />

          {submitError ? <Alert tone="danger">{submitError}</Alert> : null}
          {confirmedMessage ? <Alert tone="success">{confirmedMessage}</Alert> : null}

          <Button type="submit" variant="primary" size="lg" className="w-full" loading={submitting}>
            Send Response
          </Button>
        </form>
      )}

      {reactions.length > 0 ? (
        <div className="border-t border-line pt-4">
          <p className="eyebrow text-[10px] text-fg-muted">Responses ({reactions.length})</p>
          <ul className="mt-3 flex max-h-72 flex-col gap-3 overflow-y-auto pr-1">
            {[...reactions].reverse().map((item) => (
              <li
                key={item.id}
                className={cn(
                  "rounded-card border border-line bg-surface-2 p-3",
                  item.pending && "opacity-70",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[13px] font-medium text-heading">{item.voterName}</span>
                  <span
                    className={cn(
                      "rounded-pill px-2.5 py-0.5 text-[11px] font-medium",
                      item.reaction === "approved"
                        ? "bg-primary/15 text-heading dark:text-accent"
                        : "border border-line-strong bg-surface text-fg-muted",
                    )}
                  >
                    {item.reaction === "approved" ? "Looks great" : "Suggest swap"}
                  </span>
                </div>
                {item.note ? (
                  <p className="mt-1.5 text-[12.5px] leading-relaxed font-light text-fg-muted">
                    {item.note}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="border-t border-line pt-4 text-[12.5px] font-light text-fg-muted">
          No responses yet — be the first to weigh in.
        </p>
      )}
    </aside>
  );
}
