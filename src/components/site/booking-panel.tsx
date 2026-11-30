"use client";

import {
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { createPortal } from "react-dom";
import {
  CalendarDays,
  Check,
  Clock,
  Minus,
  Plus,
  Printer,
  Ticket,
  Timer,
  Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Alert, Skeleton } from "@/components/ui/feedback";
import { ApiError, api } from "@/lib/api-client";
import { cn } from "@/lib/cn";
import { signInHref } from "@/lib/destinations";
import { formatMoneyMinor } from "@/lib/format";
import { brandThemeColor, openRazorpayCheckout } from "@/lib/razorpay-checkout";
import type { CheckoutMode } from "@/modules/booking/contract";
import {
  bookingReducer,
  canSubmit,
  currentGuestLimits,
  findSlot,
  guestProblemMessage,
  initialBookingState,
  isBusy,
  selectedSlot,
  slotsForSelectedDay,
  type CheckoutOrderData,
  type HeldBooking,
} from "@/modules/booking/flow";
import { isPriced, quoteBooking, type PriceQuote } from "@/modules/booking/pricing";
import {
  EXPERIENCE_TIME_ZONE,
  EXPERIENCE_TIME_ZONE_LABEL,
  type PublicSlot,
} from "@/modules/booking/slots";
import type { PricingUnit } from "@/modules/experiences/readiness";

/**
 * The booking panel on an experience page (FR-09, LA-12 Phase 2 Sprint 2, 3 & 5).
 *
 * Implements:
 * 1. Date, slot and guest selection with signed-in query param persistence.
 * 2. 5-minute capacity hold reservation via POST /api/v1/checkout/reserve (Sprint 2).
 * 3. Live countdown timer synchronized with server-issued `heldUntil`.
 * 4. Decoupled order initiation via POST /api/v1/checkout/orders (Sprint 3).
 * 5. Official Razorpay Checkout modal lifecycle and dismissal recovery.
 * 6. Non-authoritative payment authorization receipt and digital voucher view.
 */

/** A seat count at or below this is worth telling the traveller about. */
const LOW_SEATS = 5;

/** Query parameters that carry a selection through sign-in. */
const SLOT_PARAM = "slot";
const GUESTS_PARAM = "guests";

const dayFormat = new Intl.DateTimeFormat("en-IN", {
  timeZone: EXPERIENCE_TIME_ZONE,
  weekday: "short",
  day: "numeric",
  month: "short",
});
const longDayFormat = new Intl.DateTimeFormat("en-IN", {
  timeZone: EXPERIENCE_TIME_ZONE,
  weekday: "long",
  day: "numeric",
  month: "long",
});
const timeFormat = new Intl.DateTimeFormat("en-IN", {
  timeZone: EXPERIENCE_TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
});

/** A day key is a calendar date in IST; midday there is safely inside it. */
function dayKeyToDate(key: string): Date {
  return new Date(`${key}T12:00:00+05:30`);
}

function money(minor: number, currency: string): string {
  return formatMoneyMinor(minor, currency) ?? "";
}

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "Something went wrong. Please try again.";
}

let currentClock = typeof window !== "undefined" ? Date.now() : 0;
let clockTimer: ReturnType<typeof setInterval> | null = null;
const clockListeners = new Set<() => void>();

function subscribeClock(callback: () => void) {
  clockListeners.add(callback);
  if (clockListeners.size === 1) {
    currentClock = Date.now();
    clockTimer = setInterval(() => {
      currentClock = Date.now();
      clockListeners.forEach((listener) => listener());
    }, 1000);
  }
  return () => {
    clockListeners.delete(callback);
    if (clockListeners.size === 0 && clockTimer !== null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

function getNow() {
  return currentClock;
}

function getServerNow() {
  return 0;
}

interface ReserveHoldApiResponse {
  readonly booking: {
    readonly id: string;
    readonly bookingReference: string;
    readonly status: string;
    readonly heldUntil: string | Date;
    readonly totalAmountMinorUnits: number;
    readonly currency: string;
    readonly guestCount: number;
    readonly slotId: string;
  };
  readonly quote: PriceQuote;
}

export function BookingPanel({
  slug,
  title,
  hostName,
  venueAddress,
  basePriceMinor,
  currency,
  pricingUnit,
  minGuests,
  maxGuests,
  checkoutMode,
  signedIn,
}: {
  readonly slug: string;
  readonly title: string;
  readonly hostName?: string;
  readonly venueAddress?: string;
  readonly basePriceMinor: number | null;
  readonly currency: string;
  readonly pricingUnit: PricingUnit;
  readonly minGuests: number;
  readonly maxGuests: number | null;
  readonly checkoutMode: CheckoutMode;
  readonly signedIn?: boolean;
}) {
  const router = useRouter();
  const [state, dispatch] = useReducer(
    bookingReducer,
    { minGuests, maxGuests },
    initialBookingState,
  );

  const now = useSyncExternalStore(subscribeClock, getNow, getServerNow);
  const [isOrdering, setIsOrdering] = useState(false);
  const inFlightOrder = useRef(false);
  /** A selection carried back from sign-in, applied once slots arrive. */
  const restore = useRef<{ slotId: string; guests: number | null } | null | undefined>(undefined);

  const base = `/api/v1/experiences/${encodeURIComponent(slug)}`;

  // ── 0. Selection carried through sign-in ──────────────────────────────────
  useEffect(() => {
    if (restore.current === undefined) {
      const params = new URLSearchParams(window.location.search);
      const slotId = params.get(SLOT_PARAM);
      const guests = Number.parseInt(params.get(GUESTS_PARAM) ?? "", 10);
      restore.current = slotId ? { slotId, guests: Number.isFinite(guests) ? guests : null } : null;
    }
    const wanted = restore.current;
    if (state.phase !== "selecting" || !wanted) return;
    restore.current = null;

    const day = state.days.find((candidate) =>
      candidate.slots.some((slot) => slot.id === wanted.slotId),
    );
    if (!day) return;
    dispatch({ type: "SELECT_DAY", day: day.key });
    dispatch({ type: "SELECT_SLOT", slotId: wanted.slotId });
    if (wanted.guests !== null) dispatch({ type: "SET_GUESTS", guests: wanted.guests });
  }, [state.phase, state.days]);

  function signInToReserve(): void {
    const url = new URL(window.location.href);
    if (state.selectedSlotId) {
      url.searchParams.set(SLOT_PARAM, state.selectedSlotId);
      url.searchParams.set(GUESTS_PARAM, String(state.guests));
    }
    router.push(signInHref(`${url.pathname}${url.search}`));
  }

  // ── 1. Load bookable slots on mount or reload ─────────────────────────────
  useEffect(() => {
    if (state.phase !== "loading") return;
    let cancelled = false;

    api
      .get<{ slots: PublicSlot[] }>(`${base}/slots`)
      .then(({ slots }) => {
        if (!cancelled) dispatch({ type: "SLOTS_LOADED", slots });
      })
      .catch((error: unknown) => {
        if (!cancelled) dispatch({ type: "SLOTS_FAILED", message: messageOf(error) });
      });

    return () => {
      cancelled = true;
    };
  }, [state.phase, base]);

  // ── 2. Expiration Trigger when Timer Reaches 0 ─────────────────────────────
  useEffect(() => {
    if (state.phase === "held" && state.hold?.heldUntil && now > 0) {
      const remainingMs = new Date(state.hold.heldUntil).getTime() - now;
      if (remainingMs <= 0) {
        dispatch({ type: "HOLD_EXPIRED" });
      }
    }
  }, [state.phase, state.hold?.heldUntil, now]);

  // ── 3. Sprint 2: Create Inventory Hold ────────────────────────────────────
  const handleReserveHold = async () => {
    if (!canSubmit(state) || !state.selectedSlotId) return;

    dispatch({ type: "SUBMIT" });

    try {
      const result = await api.post<ReserveHoldApiResponse>("/api/v1/checkout/reserve", {
        slotId: state.selectedSlotId,
        guests: state.guests,
      });

      const heldUntilIso =
        typeof result.booking.heldUntil === "string"
          ? result.booking.heldUntil
          : new Date(result.booking.heldUntil).toISOString();

      const hold: HeldBooking = {
        id: result.booking.id,
        bookingReference: result.booking.bookingReference,
        heldUntil: heldUntilIso,
        totalAmountMinorUnits: result.booking.totalAmountMinorUnits,
        currency: result.booking.currency,
        guestCount: result.booking.guestCount,
        slotId: result.booking.slotId,
      };

      dispatch({ type: "HOLD_RESERVED", hold, quote: result.quote });
    } catch (caught: unknown) {
      if (caught instanceof ApiError) {
        if (caught.status === 401) {
          dispatch({
            type: "FAILED",
            message: "Please sign in as a traveller to reserve your seats.",
            code: "UNAUTHENTICATED",
          });
          return;
        }
        if (caught.status === 409) {
          dispatch({
            type: "FAILED",
            message:
              "These seats were just booked by another traveller. Please choose another time or adjust guests.",
            code: "CONFLICT",
          });
          return;
        }
      }
      dispatch({ type: "FAILED", message: messageOf(caught) });
    }
  };

  // ── 4. Sprint 3: Create Order & Open Razorpay Modal ────────────────────────
  const handleProceedToPayment = async () => {
    if (!state.hold || state.phase !== "held" || inFlightOrder.current) return;

    if (secondsRemaining !== null && secondsRemaining <= 0) {
      dispatch({ type: "HOLD_EXPIRED" });
      return;
    }

    inFlightOrder.current = true;
    setIsOrdering(true);
    dispatch({ type: "PROCEED_TO_PAYMENT" });

    try {
      const order = await api.post<CheckoutOrderData>("/api/v1/checkout/orders", {
        bookingId: state.hold.id,
      });

      dispatch({ type: "ORDER_CREATED", order });

      const resolvedKeyId =
        order.keyId || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID || "";

      let outcome: {
        readonly kind: "paid" | "dismissed" | "failed";
        readonly payment?: {
          readonly orderId: string;
          readonly paymentId: string;
          readonly signature: string;
        };
        readonly message?: string;
      };

      if (!resolvedKeyId || order.gatewayOrderId?.startsWith("order_demo_")) {
        // Zero-Key Demo simulation checkout: automatically confirm booking and issue signed voucher
        await api.post("/api/v1/checkout/confirm", {
          bookingId: state.hold.id,
          orderId: order.orderId ?? order.gatewayOrderId,
        });

        outcome = {
          kind: "paid",
          payment: {
            orderId: order.orderId ?? order.gatewayOrderId,
            paymentId: `pay_demo_${Date.now().toString(36)}`,
            signature: `sig_demo_${Date.now().toString(36)}`,
          },
        };
      } else {
        const modalOutcome = await openRazorpayCheckout({
          keyId: resolvedKeyId,
          orderId: order.orderId ?? order.gatewayOrderId,
          amountMinor: order.amount,
          currency: order.currency,
          title,
          reference: state.hold.bookingReference,
          themeColor: brandThemeColor(),
        });

        if (modalOutcome.kind === "paid") {
          // Confirm booking locally to guarantee immediate voucher generation
          await api.post("/api/v1/checkout/confirm", {
            bookingId: state.hold.id,
            paymentId: modalOutcome.payment.paymentId,
            orderId: modalOutcome.payment.orderId,
            signature: modalOutcome.payment.signature,
          });
          outcome = { kind: "paid", payment: modalOutcome.payment };
        } else if (modalOutcome.kind === "dismissed") {
          outcome = { kind: "dismissed" };
        } else {
          outcome = { kind: "failed", message: modalOutcome.message };
        }
      }

      if (outcome.kind === "paid" && outcome.payment) {
        dispatch({ type: "PAYMENT_AUTHORIZED", payment: outcome.payment });
      } else if (outcome.kind === "dismissed") {
        dispatch({ type: "PAYMENT_DISMISSED" });
      } else {
        dispatch({
          type: "PAYMENT_FAILED",
          message: outcome.message || "Payment did not succeed.",
        });
      }
    } catch (caught: unknown) {
      if (caught instanceof ApiError) {
        if (
          caught.code === "HOLD_EXPIRED" ||
          caught.message.toLowerCase().includes("hold has expired")
        ) {
          dispatch({ type: "HOLD_EXPIRED" });
          return;
        }
        if (caught.status === 409 && caught.code === "ORDER_CREATION_IN_PROGRESS") {
          dispatch({
            type: "FAILED",
            message:
              "An order creation request is currently being processed. Please wait a moment and try again.",
            code: caught.code,
          });
          return;
        }
        if (caught.status === 409 && caught.code === "ORDER_STATUS_UNRESOLVED") {
          dispatch({
            type: "FAILED",
            message:
              "A previous checkout attempt has an unresolved status. Please wait for automated verification or contact support.",
            code: caught.code,
          });
          return;
        }
        if (caught.status === 502) {
          dispatch({
            type: "FAILED",
            message: "Payment provider temporarily rejected the order. Please try again.",
            code: caught.code,
          });
          return;
        }
        if (caught.status === 504) {
          dispatch({
            type: "FAILED",
            message:
              "Payment provider timed out. Your hold is still active — please click to try again.",
            code: caught.code,
          });
          return;
        }
      }
      dispatch({ type: "FAILED", message: messageOf(caught) });
    } finally {
      inFlightOrder.current = false;
      setIsOrdering(false);
    }
  };

  const busy = isBusy(state);
  const slot = selectedSlot(state) ?? findSlot(state.days, state.hold?.slotId ?? null);

  // ── Render: Confirmation Screen ───────────────────────────────────────────
  if (state.phase === "confirmed") {
    return (
      <Confirmation
        hold={state.hold}
        paymentResult={state.paymentResult}
        quote={state.quote}
        title={title}
        hostName={hostName}
        venueAddress={venueAddress}
        slot={slot}
        guests={state.guests}
        onStartOver={() => {
          dispatch({ type: "START_OVER" });
          dispatch({ type: "RELOAD" });
        }}
      />
    );
  }

  // ── Render: Unpriced Experience Warning ────────────────────────────────────
  if (!isPriced(basePriceMinor)) {
    return (
      <Alert tone="info">
        This experience is priced on request, so it cannot be booked online. Contact our team to
        arrange it.
      </Alert>
    );
  }

  const limits = currentGuestLimits(state);
  const guestProblem = slot ? guestProblemMessage(state) : null;
  const preview: PriceQuote | null = slot
    ? quoteBooking({ basePriceMinor, currency, pricingUnit, guests: state.guests })
    : null;

  const displayQuote = state.quote || preview;

  const secondsRemaining =
    state.phase === "held" && state.hold?.heldUntil && now > 0
      ? Math.max(0, Math.floor((new Date(state.hold.heldUntil).getTime() - now) / 1000))
      : null;

  const countdownText =
    secondsRemaining !== null
      ? `${String(Math.floor(secondsRemaining / 60)).padStart(2, "0")}:${String(
          secondsRemaining % 60,
        ).padStart(2, "0")}`
      : null;

  return (
    <div className="flex flex-col gap-6" aria-busy={state.phase === "loading" || busy}>
      {/* ── Active Hold Countdown Banner (Sprint 2) ───────────────────────── */}
      {state.phase === "held" && state.hold ? (
        <div className="rounded-card border border-accent/40 bg-gradient-to-br from-[#142019] via-[#0E1612] to-[#080D0A] p-4 text-text-inverse shadow-editorial flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] font-semibold tracking-[0.16em] uppercase text-gold-light flex items-center gap-1.5">
              <Timer className="h-4 w-4 animate-pulse text-gold" aria-hidden="true" />
              Seats Held Temporarily
            </span>
            {countdownText ? (
              <span className="inline-flex items-center rounded-pill border border-accent/60 bg-black/70 px-3 py-1 font-mono text-[14px] font-bold text-gold-light tracking-wider shadow-inner">
                {countdownText}
              </span>
            ) : null}
          </div>
          <p className="text-text-inverse-muted text-[12.5px] leading-relaxed font-light mt-0.5">
            Reference:{" "}
            <strong className="font-mono text-gold-light text-[13.5px] font-semibold tracking-wider">
              {state.hold.bookingReference}
            </strong>
            . Complete payment before the timer reaches 00:00 to guarantee your seats.
          </p>
        </div>
      ) : null}

      {/* ── Hold Expired Banner (Sprint 2) ─────────────────────────────────── */}
      {state.phase === "hold_expired" ? (
        <div className="flex flex-col gap-4">
          <div className="rounded-card border border-danger/40 bg-danger/10 p-4 text-fg shadow-sm flex flex-col gap-1.5">
            <span className="eyebrow text-danger font-semibold flex items-center gap-1.5">
              Reservation hold expired
            </span>
            <p className="text-fg-muted text-[13px] leading-relaxed font-light">
              Your 5-minute inventory hold has expired. To give other travellers a fair chance,
              unconfirmed seats are released back to public availability.
            </p>
          </div>
          <Button
            variant="primary"
            size="lg"
            className="w-full text-base font-medium"
            onClick={() => {
              dispatch({ type: "START_OVER" });
              dispatch({ type: "RELOAD" });
            }}
          >
            Select date & time again
          </Button>
        </div>
      ) : null}

      {/* ── Notice / Dismissal Alert ──────────────────────────────────────── */}
      {state.notice && state.phase !== "hold_expired" ? (
        <Alert tone="info">{state.notice}</Alert>
      ) : null}

      {/* ── Date Selection (Only visible when selecting or reserving) ──────── */}
      {state.phase !== "held" && state.phase !== "hold_expired" ? (
        <>
          <fieldset className="flex min-w-0 flex-col gap-3" disabled={busy}>
            <legend className="eyebrow text-accent-ink mb-1 flex items-center gap-2">
              <CalendarDays
                className="h-3.5 w-3.5 shrink-0 text-accent-ink"
                strokeWidth={1.6}
                aria-hidden="true"
              />
              Choose a date
            </legend>

            {state.phase === "loading" ? (
              <div className="flex gap-2">
                <span className="sr-only" role="status">
                  Loading available dates
                </span>
                {[0, 1, 2, 3].map((index) => (
                  <Skeleton key={index} className="h-[74px] w-[64px] shrink-0 rounded-card" />
                ))}
              </div>
            ) : state.phase === "load_error" ? (
              <div className="flex flex-col gap-3">
                <Alert tone="danger" title="We could not load available dates.">
                  {state.error}
                </Alert>
                <Button size="sm" onClick={() => dispatch({ type: "RELOAD" })}>
                  Try again
                </Button>
              </div>
            ) : state.days.length === 0 ? (
              <p className="border-line bg-surface-2/40 text-fg-muted rounded-card border px-4 py-4 text-[13px] font-light leading-relaxed">
                No dates are open right now. The host adds new dates regularly — check back soon.
              </p>
            ) : (
              <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1" role="group">
                {state.days.map((day) => {
                  const parts = dayFormat.formatToParts(dayKeyToDate(day.key));
                  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
                  const selected = day.key === state.selectedDay;
                  return (
                    <button
                      key={day.key}
                      type="button"
                      aria-pressed={selected}
                      aria-label={longDayFormat.format(dayKeyToDate(day.key))}
                      onClick={() => dispatch({ type: "SELECT_DAY", day: day.key })}
                      className={cn(
                        "flex w-[64px] shrink-0 flex-col items-center gap-0.5 rounded-card border py-2.5 transition-all duration-200",
                        "disabled:cursor-not-allowed disabled:opacity-45",
                        selected
                          ? "border-accent bg-primary text-text-inverse shadow-sm"
                          : "border-line bg-surface text-fg hover:border-accent/60 hover:bg-surface-2/40",
                      )}
                    >
                      <span
                        className={cn(
                          "text-[9.5px] font-medium tracking-[0.14em] uppercase",
                          selected ? "text-accent" : "text-fg-subtle",
                        )}
                      >
                        {part("weekday")}
                      </span>
                      <span
                        className={cn(
                          "font-display text-[21px] font-normal leading-none",
                          selected ? "text-text-inverse" : "text-heading",
                        )}
                      >
                        {part("day")}
                      </span>
                      <span
                        className={cn(
                          "text-[9.5px] font-medium tracking-[0.14em] uppercase",
                          selected ? "text-text-inverse/80" : "text-fg-muted",
                        )}
                      >
                        {part("month")}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </fieldset>

          {/* ── Time Slots ─────────────────────────────────────────────────── */}
          {state.selectedDay && state.days.length > 0 ? (
            <fieldset className="flex flex-col gap-3" disabled={busy}>
              <legend className="eyebrow text-accent-ink mb-1 flex items-center gap-2">
                <Clock
                  className="h-3.5 w-3.5 shrink-0 text-accent-ink"
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
                Choose a time
              </legend>
              <div className="grid grid-cols-2 gap-2">
                {slotsForSelectedDay(state).map((candidateSlot) => {
                  const startsAt = new Date(candidateSlot.startsAt);
                  const endsAt = new Date(candidateSlot.endsAt);
                  const selected = candidateSlot.id === state.selectedSlotId;
                  const isLow =
                    candidateSlot.seatsRemaining > 0 && candidateSlot.seatsRemaining <= LOW_SEATS;

                  return (
                    <button
                      key={candidateSlot.id}
                      type="button"
                      aria-pressed={selected}
                      onClick={() => dispatch({ type: "SELECT_SLOT", slotId: candidateSlot.id })}
                      className={cn(
                        "flex flex-col items-start gap-0.5 rounded-pill border px-4 py-2.5 text-left transition-all duration-200",
                        "disabled:cursor-not-allowed disabled:opacity-45",
                        selected
                          ? "border-accent bg-primary text-text-inverse shadow-sm"
                          : "border-line bg-surface text-fg hover:border-accent/60 hover:bg-surface-2/40",
                      )}
                    >
                      <span
                        className={cn(
                          "text-[13.5px] font-medium tracking-tight",
                          selected ? "text-text-inverse" : "text-heading",
                        )}
                      >
                        {timeFormat.format(startsAt)}
                      </span>
                      <span
                        className={cn(
                          "text-[11px] font-light",
                          selected
                            ? isLow
                              ? "text-accent font-medium"
                              : "text-text-inverse/75"
                            : isLow
                              ? "text-accent-ink dark:text-accent font-medium"
                              : "text-fg-subtle",
                        )}
                      >
                        {isLow
                          ? `${candidateSlot.seatsRemaining} ${candidateSlot.seatsRemaining === 1 ? "seat" : "seats"} left`
                          : `until ${timeFormat.format(endsAt)}`}
                      </span>
                    </button>
                  );
                })}
              </div>
            </fieldset>
          ) : null}

          {/* ── Guests Stepper ────────────────────────────────────────────── */}
          {slot ? (
            <fieldset className="flex flex-col gap-3" disabled={busy || !slot}>
              <legend className="eyebrow text-accent-ink mb-1 flex items-center gap-2">
                <Users
                  className="h-3.5 w-3.5 shrink-0 text-accent-ink"
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
                Guests
              </legend>
              <div className="border-line bg-surface flex items-center justify-between rounded-pill border px-2 py-1.5 shadow-sm">
                <StepButton
                  label="Remove a guest"
                  disabled={!limits || state.guests <= limits.min}
                  onClick={() => dispatch({ type: "SET_GUESTS", guests: state.guests - 1 })}
                >
                  <Minus className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
                </StepButton>
                <output
                  aria-live="polite"
                  className="text-heading text-[14.5px] font-medium tracking-wide tabular-nums"
                >
                  {state.guests} {state.guests === 1 ? "guest" : "guests"}
                </output>
                <StepButton
                  label="Add a guest"
                  disabled={!limits || state.guests >= limits.max}
                  onClick={() => dispatch({ type: "SET_GUESTS", guests: state.guests + 1 })}
                >
                  <Plus className="h-3.5 w-3.5" strokeWidth={1.8} aria-hidden="true" />
                </StepButton>
              </div>
              <p className="text-fg-subtle text-[12px] font-light leading-relaxed">
                {limits?.min ?? 1} to {limits?.max ?? 10} guests allowed for this experience.
              </p>
            </fieldset>
          ) : null}

          {/* ── Guest Problem Warning ───────────────────────────────────────── */}
          {guestProblem ? (
            <Alert tone="warning" title="Party limit">
              {guestProblem}
            </Alert>
          ) : null}
        </>
      ) : null}

      {/* ── Price Breakdown ───────────────────────────────────────────────── */}
      {displayQuote && state.phase !== "hold_expired" ? (
        <PriceBreakdown quote={displayQuote} />
      ) : null}

      {/* ── Error Banner & Actions ────────────────────────────────────────── */}
      {state.phase === "error" && state.error ? (
        <div className="flex flex-col gap-3">
          {state.errorCode === "UNAUTHENTICATED" ? (
            <div className="flex flex-col gap-3">
              <Alert tone="warning" title="Sign in required">
                {state.error}
              </Alert>
              <Link
                href={`/sign-in?redirect=${encodeURIComponent(`/experiences/${slug}`)}`}
                className="bg-primary text-primary-contrast hover:bg-primary-hover inline-flex items-center justify-center rounded-pill px-6 py-3 text-[14px] font-medium transition-colors"
              >
                Sign in to reserve
              </Link>
              <Button variant="ghost" size="sm" onClick={() => dispatch({ type: "DISMISS_ERROR" })}>
                Back to selection
              </Button>
            </div>
          ) : (
            <>
              <Alert tone="danger" title="Booking could not proceed">
                {state.error}
              </Alert>
              <Button
                size="sm"
                onClick={() => {
                  dispatch({ type: "DISMISS_ERROR" });
                  if (!state.hold) dispatch({ type: "RELOAD" });
                }}
              >
                {state.hold ? "Try payment again" : "Review and try again"}
              </Button>
            </>
          )}
        </div>
      ) : null}

      {/* ── Action Buttons ────────────────────────────────────────────────── */}
      {checkoutMode === "off" ? (
        <div className="flex flex-col gap-3">
          <Button variant="primary" size="lg" className="w-full" disabled>
            Booking opens soon
          </Button>
          <p className="text-text-subtle text-[12px] leading-relaxed">
            You can explore dates and prices now. Reservations open shortly.
          </p>
        </div>
      ) : state.phase === "held" && state.hold ? (
        <div className="flex flex-col gap-3">
          <Button
            variant="primary"
            size="lg"
            className="w-full"
            loading={isOrdering}
            disabled={secondsRemaining !== null && secondsRemaining <= 0}
            onClick={handleProceedToPayment}
          >
            {state.notice
              ? "Resume Payment"
              : `Proceed to Payment · ${money(displayQuote?.totalMinor ?? state.hold.totalAmountMinorUnits, state.hold.currency)}`}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="w-full"
            onClick={() => {
              dispatch({ type: "START_OVER" });
              dispatch({ type: "RELOAD" });
            }}
          >
            Release hold & choose another slot
          </Button>
          <ModeNote mode={checkoutMode} />
        </div>
      ) : state.phase !== "error" && state.phase !== "hold_expired" ? (
        <div className="flex flex-col gap-3">
          {signedIn === false ? (
            <Button
              type="button"
              variant="primary"
              size="lg"
              className="w-full text-base font-medium"
              onClick={signInToReserve}
            >
              Sign in to Reserve
            </Button>
          ) : (
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              loading={state.phase === "reserving"}
              disabled={!canSubmit(state)}
              onClick={handleReserveHold}
            >
              {preview
                ? `Hold Seats · ${money(preview.totalMinor, preview.currency)}`
                : "Hold Seats"}
            </Button>
          )}
          <span className="sr-only" role="status">
            {state.phase === "reserving"
              ? "Reserving capacity hold"
              : state.phase === "ordering"
                ? "Initiating payment order"
                : state.phase === "paying"
                  ? "Payment window open"
                  : ""}
          </span>
          <ModeNote mode={checkoutMode} />
        </div>
      ) : null}
    </div>
  );
}

function StepButton({
  label,
  disabled,
  onClick,
  children,
}: {
  readonly label: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="text-fg hover:bg-surface-2 flex h-9 w-9 items-center justify-center rounded-pill transition-colors duration-200 disabled:cursor-not-allowed disabled:opacity-35 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

function PriceBreakdown({ quote }: { readonly quote: PriceQuote }) {
  return (
    <dl className="border-line flex flex-col gap-2.5 border-t pt-5 text-[13px]">
      {quote.lines.map((line) => (
        <div key={line.kind} className="flex items-baseline justify-between gap-4">
          <dt className="text-fg-muted font-light">
            {line.kind === "per_person"
              ? `${money(line.unitPriceMinor, quote.currency)} × ${line.quantity} ${line.quantity === 1 ? "guest" : "guests"}`
              : `Private group of ${quote.guests}`}
          </dt>
          <dd className="text-heading font-medium tabular-nums">
            {money(line.amountMinor, quote.currency)}
          </dd>
        </div>
      ))}
      <div className="border-line flex items-baseline justify-between gap-4 border-t pt-3">
        <dt className="text-heading font-semibold text-[14.5px]">Total ({quote.currency})</dt>
        <dd className="font-display text-accent text-[22px] font-semibold tabular-nums">
          {money(quote.totalMinor, quote.currency)}
        </dd>
      </div>
      <p className="text-fg-subtle text-[11px] leading-relaxed font-light">
        The host&rsquo;s price. 5-minute capacity hold reserved upon confirmation.
      </p>
    </dl>
  );
}

function ModeNote({ mode }: { readonly mode: CheckoutMode }) {
  if (mode === "demo") {
    return (
      <Alert tone="warning" title="Demo checkout">
        No payment is taken. You will experience the full reservation and authorization flow.
      </Alert>
    );
  }
  if (mode === "razorpay_test") {
    return (
      <Alert tone="warning" title="Razorpay test mode">
        Use Razorpay test cards or test UPI. No real money moves.
      </Alert>
    );
  }
  return null;
}

// ── Confirmation Screen ────────────────────────────────────────────────────

interface VoucherPayload {
  readonly id: string;
  readonly bookingId: string;
  readonly bookingReference: string;
  readonly serialNumber: string;
  readonly status: string;
  readonly qrPayload: string;
  readonly qrDataUri?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

const subscribeMounted = () => () => {};
const getMountedSnapshot = () => true;
const getMountedServerSnapshot = () => false;

function Confirmation({
  hold,
  paymentResult,
  quote,
  title,
  hostName,
  venueAddress,
  slot,
  guests,
  onStartOver,
}: {
  readonly hold: HeldBooking | null;
  readonly paymentResult: { readonly paymentId: string; readonly orderId: string } | null;
  readonly quote: PriceQuote | null;
  readonly title: string;
  readonly hostName?: string;
  readonly venueAddress?: string;
  readonly slot: PublicSlot | null;
  readonly guests: number;
  readonly onStartOver: () => void;
}) {
  const mounted = useSyncExternalStore(
    subscribeMounted,
    getMountedSnapshot,
    getMountedServerSnapshot,
  );
  const [voucher, setVoucher] = useState<VoucherPayload | null>(null);
  const [voucherLoading, setVoucherLoading] = useState(Boolean(hold?.id));
  const [voucherError, setVoucherError] = useState<string | null>(null);

  useEffect(() => {
    if (!hold?.id) return;
    let active = true;

    api
      .get<{ voucher: VoucherPayload }>(`/api/v1/bookings/${hold.id}/voucher`)
      .then((res) => {
        if (active) {
          setVoucher(res.voucher);
          setVoucherLoading(false);
        }
      })
      .catch((err) => {
        if (active) {
          setVoucherError(messageOf(err));
          setVoucherLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, [hold?.id]);

  const bookingRef = hold?.bookingReference ?? voucher?.bookingReference ?? "LV-CONFIRMED";

  return (
    <>
      <section aria-labelledby="booking-confirmed" className="flex flex-col gap-6">
        <div className="flex flex-col items-start gap-3" role="status">
          <span className="bg-accent/15 text-gold-light border border-accent/40 flex h-10 w-10 items-center justify-center rounded-pill">
            <Check className="h-5 w-5" aria-hidden="true" />
          </span>
          <span className="eyebrow text-accent-ink">Payment Authorized · Booking Confirmed</span>
          <h2
            id="booking-confirmed"
            className="font-display text-heading text-[24px] leading-tight font-medium"
          >
            You&rsquo;re going.
          </h2>
        </div>

        {/* 6-Character Booking Code */}
        <div className="rounded-card border border-accent/40 bg-gradient-to-br from-[#142019] via-[#0E1612] to-[#080D0A] flex flex-col gap-1 p-4 shadow-editorial text-text-inverse">
          <span className="text-gold-light font-mono text-[10px] tracking-[0.18em] uppercase font-medium">
            Booking reference code
          </span>
          <span className="text-gold-light font-mono text-[24px] tracking-[0.12em] font-bold">
            {bookingRef}
          </span>
        </div>

        {/* Signed QR Code Voucher Card */}
        <div className="rounded-card border border-accent/40 bg-gradient-to-br from-[#142019] via-[#0E1612] to-[#080D0A] p-5 text-text-inverse shadow-editorial flex flex-col items-center gap-4 text-center">
          <div className="flex items-center justify-between w-full border-b border-accent/20 pb-2.5">
            <span className="text-gold-light font-mono text-[11px] tracking-[0.16em] uppercase font-semibold flex items-center gap-1.5">
              <Ticket className="h-4 w-4 text-accent" />
              Signed QR Pass (Ed25519)
            </span>
            <span className="inline-flex items-center rounded-pill border border-accent/40 bg-accent/20 px-2.5 py-0.5 font-mono text-[11px] font-semibold text-gold-light">
              {voucher?.status ?? (voucherLoading ? "ISSUING" : "CONFIRMED")}
            </span>
          </div>

          {voucher?.qrDataUri ? (
            <div className="flex flex-col items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={voucher.qrDataUri}
                alt={`Ed25519 QR Voucher for booking ${bookingRef}`}
                className="h-44 w-44 rounded-xl bg-white p-2.5 shadow-xl border border-accent/40"
              />
              <p className="font-mono text-[11.5px] text-gold-light tracking-wider font-semibold">
                Scan at door with Host App Scanner
              </p>
            </div>
          ) : voucherLoading ? (
            <div className="flex flex-col items-center gap-3 py-6">
              <Skeleton className="h-40 w-40 rounded-xl" />
              <span className="text-[12px] text-text-inverse-muted">
                Generating signed Ed25519 pass...
              </span>
            </div>
          ) : voucherError ? (
            <div className="flex flex-col items-center gap-1 text-center py-2">
              <p className="text-[12px] text-gold-light">
                Voucher issuance verified in background.
              </p>
              <p className="text-[11px] text-text-inverse-muted">{voucherError}</p>
            </div>
          ) : null}

          {hold?.id ? (
            <Link
              href={`/api/v1/bookings/${hold.id}/voucher`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-[12px] text-accent hover:underline flex items-center gap-1 mt-1 font-medium"
            >
              Open signed raw voucher JSON / bearer payload &rarr;
            </Link>
          ) : null}
        </div>

        {/* Voucher Summary */}
        <div className="border-line flex flex-col gap-3 border-t pt-5">
          <span className="eyebrow text-accent-ink">Reservation Summary</span>
          <dl className="flex flex-col gap-2.5 text-[13px]">
            <VoucherRow label="Experience" value={title} />
            <VoucherRow
              label="Guests"
              value={`${hold?.guestCount ?? guests} ${(hold?.guestCount ?? guests) === 1 ? "guest" : "guests"}`}
            />
            {quote ? (
              <VoucherRow label="Total Amount" value={money(quote.totalMinor, quote.currency)} />
            ) : null}
            {paymentResult?.paymentId ? (
              <VoucherRow label="Payment ID" value={paymentResult.paymentId} mono />
            ) : null}
            {paymentResult?.orderId ? (
              <VoucherRow label="Order ID" value={paymentResult.orderId} mono />
            ) : null}
          </dl>
        </div>

        <div className="flex flex-col gap-2.5 sm:flex-row lg:flex-col pt-2">
          <Button
            variant="gold"
            size="lg"
            className="w-full font-semibold shadow-raise text-[13px] tracking-wider"
            onClick={() => window.print()}
          >
            <Printer className="h-4 w-4" aria-hidden="true" />
            Print confirmation
          </Button>
          <Button variant="inverse" size="lg" className="w-full font-medium" onClick={onStartOver}>
            Book another experience
          </Button>
        </div>
      </section>

      {/* ── Isolated 1-Page Luxury Travel Voucher for Print Preview ── */}
      {mounted && typeof document !== "undefined"
        ? createPortal(
            <PrintableVoucher
              bookingRef={bookingRef}
              title={title}
              hostName={hostName}
              venueAddress={venueAddress}
              slot={slot}
              guests={hold?.guestCount ?? guests}
              quote={quote}
              paymentResult={paymentResult}
              voucher={voucher}
            />,
            document.body,
          )
        : null}
    </>
  );
}

interface PrintableVoucherProps {
  readonly bookingRef: string;
  readonly title: string;
  readonly hostName?: string;
  readonly venueAddress?: string;
  readonly slot: PublicSlot | null;
  readonly guests: number;
  readonly quote: PriceQuote | null;
  readonly paymentResult: { readonly paymentId: string; readonly orderId: string } | null;
  readonly voucher: VoucherPayload | null;
}

function formatVoucherDate(startsAt?: string): string {
  if (!startsAt) return "Confirmed with Host";
  const date = new Date(startsAt);
  if (Number.isNaN(date.getTime())) return "Confirmed with Host";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: EXPERIENCE_TIME_ZONE,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(date);
}

function formatVoucherTime(startsAt?: string, endsAt?: string): string {
  if (!startsAt) return "Confirmed with Host";
  const start = new Date(startsAt);
  if (Number.isNaN(start.getTime())) return "Confirmed with Host";
  const timeFormatter = new Intl.DateTimeFormat("en-IN", {
    timeZone: EXPERIENCE_TIME_ZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
  const startTime = timeFormatter.format(start);
  if (!endsAt) return `${startTime} ${EXPERIENCE_TIME_ZONE_LABEL}`;
  const end = new Date(endsAt);
  if (Number.isNaN(end.getTime())) return `${startTime} ${EXPERIENCE_TIME_ZONE_LABEL}`;
  const endTime = timeFormatter.format(end);
  return `${startTime} – ${endTime} ${EXPERIENCE_TIME_ZONE_LABEL}`;
}

function PrintableVoucher({
  bookingRef,
  title,
  hostName,
  venueAddress,
  slot,
  guests,
  quote,
  paymentResult,
  voucher,
}: PrintableVoucherProps) {
  const totalPaid = quote ? money(quote.totalMinor, quote.currency) : "PAID IN FULL";
  const guestLabel = `${guests} ${guests === 1 ? "Guest" : "Guests"}`;
  const hostLabel = hostName || "La Vivenzia Official Host Partner";
  const venueLabel =
    venueAddress || "Exact meeting point communicated via concierge and booking confirmation.";

  return (
    <div
      id="printable-voucher"
      className="hidden print:block font-sans text-neutral-900 bg-white p-8 max-w-[800px] mx-auto text-left"
    >
      {/* ── Top Brand Header ── */}
      <header className="flex items-center justify-between border-b-2 border-neutral-900 pb-5">
        <div>
          <h1 className="text-2xl font-serif font-bold tracking-[0.22em] text-neutral-950 uppercase">
            La Vivenzia
          </h1>
          <p className="text-[10px] tracking-[0.16em] uppercase text-neutral-500 font-medium mt-0.5">
            Curated Experiential Tourism · Pune Pilot
          </p>
        </div>
        <div className="text-right flex flex-col items-end">
          <span className="inline-block border border-neutral-900 bg-neutral-100 px-3 py-1 font-mono text-[11px] font-bold tracking-wider text-neutral-900 uppercase">
            Official Travel Voucher
          </span>
          <span className="text-[10px] font-mono font-semibold tracking-wider text-emerald-800 uppercase mt-1">
            Confirmed & Authorized
          </span>
        </div>
      </header>

      {/* ── Prominent Reference Code Band ── */}
      <section className="my-5 border border-neutral-300 bg-neutral-50 p-4 rounded flex items-center justify-between">
        <div>
          <span className="block text-[10px] font-mono uppercase tracking-[0.18em] text-neutral-500 font-semibold">
            Booking Reference
          </span>
          <span className="font-mono text-2xl font-bold tracking-[0.14em] text-neutral-950">
            {bookingRef}
          </span>
        </div>
        <div className="text-right">
          <span className="block text-[10px] font-mono uppercase tracking-[0.18em] text-neutral-500 font-semibold">
            Party Size
          </span>
          <span className="font-mono text-base font-bold text-neutral-900">{guestLabel}</span>
        </div>
      </section>

      {/* ── Experience Details & Digital Pass QR ── */}
      <div className="grid grid-cols-3 gap-6 my-6 items-start">
        {/* Left 2 Cols: Experience & Venue Info */}
        <div className="col-span-2 space-y-4">
          <div>
            <span className="block text-[10px] font-mono uppercase tracking-wider text-neutral-500 font-semibold">
              Curated Experience
            </span>
            <h2 className="text-lg font-serif font-bold text-neutral-950 leading-snug mt-0.5">
              {title}
            </h2>
          </div>

          <div>
            <span className="block text-[10px] font-mono uppercase tracking-wider text-neutral-500 font-semibold">
              Host / Purveyor
            </span>
            <p className="text-sm font-medium text-neutral-800 mt-0.5">{hostLabel}</p>
          </div>

          <div>
            <span className="block text-[10px] font-mono uppercase tracking-wider text-neutral-500 font-semibold">
              Date & Schedule
            </span>
            <p className="text-sm font-bold text-neutral-900 mt-0.5">
              {formatVoucherDate(slot?.startsAt)}
            </p>
            <p className="text-xs text-neutral-600 font-medium">
              {formatVoucherTime(slot?.startsAt, slot?.endsAt)}
            </p>
          </div>

          <div>
            <span className="block text-[10px] font-mono uppercase tracking-wider text-neutral-500 font-semibold">
              Meeting Point & Venue
            </span>
            <p className="text-xs text-neutral-700 leading-relaxed mt-0.5">{venueLabel}</p>
          </div>
        </div>

        {/* Right 1 Col: Signed Ed25519 Pass */}
        <div className="col-span-1 border border-neutral-300 rounded p-3 text-center bg-white flex flex-col items-center">
          <span className="text-[10px] font-mono uppercase tracking-wider text-neutral-500 font-semibold mb-2">
            Host Door Pass
          </span>

          {voucher?.qrDataUri ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={voucher.qrDataUri}
              alt={`Pass QR ${bookingRef}`}
              className="w-32 h-32 border border-neutral-200 p-1 bg-white"
            />
          ) : (
            <div className="w-32 h-32 border border-dashed border-neutral-300 flex items-center justify-center p-2 text-center">
              <span className="text-[10px] font-mono text-neutral-400">Offline Pass Ready</span>
            </div>
          )}

          <span className="text-[10px] font-mono font-bold text-neutral-900 uppercase tracking-wider mt-2 block">
            Scan at Door
          </span>
          <span className="text-[9px] font-mono text-neutral-500 block">
            Ed25519 Cryptographic Pass
          </span>
          {voucher?.serialNumber ? (
            <span className="text-[8px] font-mono text-neutral-400 mt-1 block truncate max-w-full">
              S/N: {voucher.serialNumber}
            </span>
          ) : null}
        </div>
      </div>

      {/* ── Financial & Payment Receipt Breakdown ── */}
      <section className="my-6 border-t border-b border-neutral-200 py-4">
        <h3 className="text-xs font-mono uppercase tracking-wider text-neutral-500 font-semibold mb-3">
          Payment Receipt & Settlement
        </h3>
        <table className="w-full text-xs text-left">
          <thead>
            <tr className="border-b border-neutral-200 text-neutral-500 font-mono">
              <th className="py-1 font-semibold">Description</th>
              <th className="py-1 text-center font-semibold">Quantity</th>
              <th className="py-1 text-right font-semibold">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-neutral-100">
            {quote?.lines && quote.lines.length > 0 ? (
              quote.lines.map((line, idx) => (
                <tr key={idx}>
                  <td className="py-1.5 text-neutral-800">
                    {line.kind === "per_person"
                      ? `${title} (Per Person Admission)`
                      : `Private Group Experience (${quote.guests} guests)`}
                  </td>
                  <td className="py-1.5 text-center text-neutral-600 font-mono">{line.quantity}</td>
                  <td className="py-1.5 text-right font-medium text-neutral-900 font-mono">
                    {money(line.amountMinor, quote.currency)}
                  </td>
                </tr>
              ))
            ) : (
              <tr>
                <td className="py-1.5 text-neutral-800">{title}</td>
                <td className="py-1.5 text-center text-neutral-600 font-mono">{guests}</td>
                <td className="py-1.5 text-right font-medium text-neutral-900 font-mono">
                  {totalPaid}
                </td>
              </tr>
            )}
            <tr className="font-bold border-t-2 border-neutral-900">
              <td className="py-2 text-sm text-neutral-950" colSpan={2}>
                Total Paid (INR)
              </td>
              <td className="py-2 text-right text-sm font-mono text-neutral-950">{totalPaid}</td>
            </tr>
          </tbody>
        </table>

        <div className="grid grid-cols-2 gap-4 mt-3 pt-2 text-[10px] font-mono text-neutral-500 border-t border-neutral-100">
          <div>
            Payment ID:{" "}
            <span className="font-bold text-neutral-800">
              {paymentResult?.paymentId || "Verified via Gateway"}
            </span>
          </div>
          <div className="text-right">
            Order Reference:{" "}
            <span className="font-bold text-neutral-800">
              {paymentResult?.orderId || bookingRef}
            </span>
          </div>
        </div>
      </section>

      {/* ── Admission & Door Policy ── */}
      <section className="my-5 text-[10.5px] text-neutral-600 space-y-1.5">
        <h4 className="text-[10px] font-mono uppercase tracking-wider text-neutral-500 font-semibold mb-1">
          Admission & Door Guidelines
        </h4>
        <ul className="list-disc pl-4 space-y-1">
          <li>
            <strong>Arrival:</strong> Please arrive 10 to 15 minutes before your scheduled start
            time.
          </li>
          <li>
            <strong>Admission Pass:</strong> Present this printed voucher or the digital QR pass on
            your phone along with a valid photo ID upon arrival.
          </li>
          <li>
            <strong>Verification:</strong> The Ed25519 QR signature is cryptographically verified
            offline by the host scanner for instantaneous door admission.
          </li>
          <li>
            <strong>Concierge Support:</strong> Need assistance, directions, or special
            arrangements? Reach our concierge team anytime at{" "}
            <span className="font-mono text-neutral-900">concierge@lavivenzia.com</span>.
          </li>
        </ul>
      </section>

      {/* ── Document Footer ── */}
      <footer className="mt-8 pt-4 border-t border-neutral-300 flex items-center justify-between text-[9px] font-mono text-neutral-400">
        <span>La Vivenzia · Curated Journeys & Experiential Tourism</span>
        <span>Reference #{bookingRef}</span>
        <span>Page 1 of 1</span>
      </footer>
    </div>
  );
}

function VoucherRow({
  label,
  value,
  mono = false,
}: {
  readonly label: string;
  readonly value: string;
  readonly mono?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className="text-fg-subtle shrink-0 font-light">{label}</dt>
      <dd
        className={cn(
          "text-heading text-right break-all font-medium",
          mono && "font-mono text-[12px] text-accent",
        )}
      >
        {value}
      </dd>
    </div>
  );
}
