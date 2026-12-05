"use client";

import { useState, type FormEvent } from "react";
import {
  Check,
  Lock,
  Mail,
  MapPin,
  Pencil,
  Phone,
  Plus,
  Shield,
  User,
  Utensils,
} from "lucide-react";

import { Alert } from "@/components/ui/feedback";
import { api, ApiError } from "@/lib/api-client";
import { combineProfileName, splitProfileName } from "@/lib/auth-profile";
import { cn } from "@/lib/cn";
import {
  CLUSTER_OPTIONS,
  DIETARY_OPTIONS,
  PROFILE_LIMITS,
  VIBE_OPTIONS,
  type ClusterKey,
  type DietaryKey,
  type VibeKey,
} from "@/modules/user-profile/profile";
import type { UserProfile } from "@/modules/user-profile/types";

interface ProfileOverviewSectionProps {
  readonly profile: UserProfile;
  readonly sessionCount: number;
  readonly onProfileUpdated: (next: UserProfile) => void;
}

type InlineEditor = "none" | "bio" | "name" | "phone";

const NEIGHBORHOOD_NOTES: Record<ClusterKey, string> = {
  kalyani_nagar: "Leafy lanes & private courtyards",
  viman_nagar: "Late kitchens & espresso bars",
  hadapsar: "Estate clubs & tasting rooms",
  amanora: "Lakefront boardwalk & twilight decks",
};

/**
 * Airbnb-inspired editorial profile overview built around La Vivenzia's live
 * schema: a soft dashed intro prompt, a two-column hairline details grid with
 * inline editing, architectural Pune neighborhood stamps, and tactile taste tags.
 */
export function ProfileOverviewSection({
  profile,
  sessionCount,
  onProfileUpdated,
}: ProfileOverviewSectionProps) {
  const [activeEditor, setActiveEditor] = useState<InlineEditor>("none");

  const split = splitProfileName(profile.fullName);
  const [firstName, setFirstName] = useState(split.firstName);
  const [lastName, setLastName] = useState(split.lastName);
  const [phoneInput, setPhoneInput] = useState(profile.phone ?? "");
  const [bioInput, setBioInput] = useState(profile.bio ?? "");

  const [dietary, setDietary] = useState<readonly DietaryKey[]>(profile.preferences.dietary);
  const [vibes, setVibes] = useState<readonly VibeKey[]>(profile.preferences.vibes);
  const [clusters, setClusters] = useState<readonly ClusterKey[]>(profile.preferences.clusters);

  const [savingField, setSavingField] = useState<InlineEditor | "preferences" | null>(null);
  const [feedback, setFeedback] = useState<{
    readonly tone: "success" | "danger";
    readonly message: string;
  } | null>(null);

  function openEditor(target: InlineEditor): void {
    setFeedback(null);
    if (target === "name") {
      const latest = splitProfileName(profile.fullName);
      setFirstName(latest.firstName);
      setLastName(latest.lastName);
    } else if (target === "phone") {
      setPhoneInput(profile.phone ?? "");
    } else if (target === "bio") {
      setBioInput(profile.bio ?? "");
    }
    setActiveEditor((current) => (current === target ? "none" : target));
  }

  async function saveBio(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFeedback(null);
    setSavingField("bio");
    try {
      const res = await api.patch<{ profile: UserProfile }>("/api/v1/user/profile", {
        bio: bioInput.trim() || null,
      });
      onProfileUpdated(res.profile);
      setActiveEditor("none");
      setFeedback({ tone: "success", message: "Your intro has been updated." });
    } catch (caught) {
      setFeedback({
        tone: "danger",
        message: caught instanceof ApiError ? caught.message : "Could not save your intro.",
      });
    } finally {
      setSavingField(null);
    }
  }

  async function saveName(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFeedback(null);
    setSavingField("name");
    try {
      const res = await api.patch<{ profile: UserProfile }>("/api/v1/user/profile", {
        fullName: combineProfileName(firstName, lastName),
      });
      onProfileUpdated(res.profile);
      setActiveEditor("none");
      setFeedback({ tone: "success", message: "Your name has been updated." });
    } catch (caught) {
      setFeedback({
        tone: "danger",
        message: caught instanceof ApiError ? caught.message : "Could not save your name.",
      });
    } finally {
      setSavingField(null);
    }
  }

  async function savePhone(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setFeedback(null);
    setSavingField("phone");
    try {
      const res = await api.patch<{ profile: UserProfile }>("/api/v1/user/profile", {
        phone: phoneInput.trim() || null,
      });
      onProfileUpdated(res.profile);
      setActiveEditor("none");
      setFeedback({ tone: "success", message: "Contact number updated." });
    } catch (caught) {
      setFeedback({
        tone: "danger",
        message:
          caught instanceof ApiError ? caught.message : "Enter a valid 7 to 15 digit number.",
      });
    } finally {
      setSavingField(null);
    }
  }

  function toggleDietary(value: DietaryKey): void {
    if (value === "none") {
      setDietary(dietary.includes("none") ? [] : ["none"]);
      return;
    }
    const withoutNone = dietary.filter((item) => item !== "none");
    setDietary(
      withoutNone.includes(value)
        ? withoutNone.filter((item) => item !== value)
        : [...withoutNone, value],
    );
  }

  function toggleVibe(value: VibeKey): void {
    setVibes(vibes.includes(value) ? vibes.filter((item) => item !== value) : [...vibes, value]);
  }

  function toggleCluster(value: ClusterKey): void {
    setClusters(
      clusters.includes(value) ? clusters.filter((item) => item !== value) : [...clusters, value],
    );
  }

  const preferencesDirty =
    dietary.join(",") !== profile.preferences.dietary.join(",") ||
    vibes.join(",") !== profile.preferences.vibes.join(",") ||
    clusters.join(",") !== profile.preferences.clusters.join(",");

  async function savePreferences(): Promise<void> {
    setFeedback(null);
    setSavingField("preferences");
    try {
      const res = await api.patch<{ profile: UserProfile }>("/api/v1/user/profile", {
        preferences: { dietary, vibes, clusters },
      });
      onProfileUpdated(res.profile);
      setFeedback({
        tone: "success",
        message: "Culinary & neighborhood preferences saved.",
      });
    } catch (caught) {
      setFeedback({
        tone: "danger",
        message: caught instanceof ApiError ? caught.message : "Could not save preferences.",
      });
    } finally {
      setSavingField(null);
    }
  }

  const dietarySummary =
    dietary.length > 0
      ? dietary
          .map((key) => DIETARY_OPTIONS.find((item) => item.value === key)?.label ?? key)
          .join(" · ")
      : "No restrictions noted";

  const clusterSummary =
    clusters.length > 0
      ? clusters
          .map((key) => CLUSTER_OPTIONS.find((item) => item.value === key)?.label ?? key)
          .join(" · ")
      : "All Pune neighborhoods";

  return (
    <div className="flex flex-col gap-10">
      {feedback ? (
        <Alert tone={feedback.tone}>
          <p>{feedback.message}</p>
        </Alert>
      ) : null}

      {/* ── About Me ──────────────────────────────────────────────────────── */}
      <section className="border-line border-b pb-9">
        <div className="mb-3 flex items-baseline justify-between gap-4">
          <h2 className="font-display text-heading text-[20px]">About me</h2>
          {profile.bio && activeEditor !== "bio" ? (
            <button
              type="button"
              onClick={() => openEditor("bio")}
              className="text-heading inline-flex cursor-pointer items-center gap-1.5 text-[13px] font-medium underline underline-offset-4 hover:opacity-75"
            >
              <Pencil className="h-3.5 w-3.5" strokeWidth={1.6} aria-hidden="true" />
              Edit intro
            </button>
          ) : null}
        </div>

        {activeEditor === "bio" ? (
          <form onSubmit={saveBio} className="flex flex-col gap-3">
            <div className="bg-surface focus-within:border-heading focus-within:ring-heading rounded-2xl border border-[color:var(--lv-border-strong)] p-4 transition-colors focus-within:ring-1">
              <label
                htmlFor="lv-profile-bio"
                className="text-fg-subtle block text-[11px] font-medium"
              >
                Short host intro
              </label>
              <textarea
                id="lv-profile-bio"
                rows={3}
                maxLength={PROFILE_LIMITS.bio}
                value={bioInput}
                onChange={(event) => setBioInput(event.target.value)}
                placeholder="Tell hosts about your preferred dining pace, celebratory occasions, or evening rituals..."
                className="text-heading placeholder:text-fg-subtle/75 mt-1 w-full resize-y bg-transparent text-[14.5px] leading-relaxed focus:outline-none focus-visible:outline-none"
                autoFocus
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-fg-subtle text-[12px] tabular-nums">
                {bioInput.length}/{PROFILE_LIMITS.bio} characters
              </span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setActiveEditor("none")}
                  className="text-fg-muted hover:text-heading cursor-pointer px-3 py-1.5 text-[13px] font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingField === "bio"}
                  className="bg-cta text-cta-fg hover:bg-cta-hover cursor-pointer rounded-xl px-4 py-2 text-[13px] font-medium transition-colors disabled:opacity-50"
                >
                  {savingField === "bio" ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
          </form>
        ) : profile.bio ? (
          <p className="text-fg max-w-[60ch] text-[15px] leading-[1.7]">{profile.bio}</p>
        ) : (
          <div className="flex flex-col items-start gap-2 rounded-2xl border border-dashed border-[color:var(--lv-border-strong)] px-5 py-5">
            <p className="text-fg-muted text-[14px] leading-relaxed">
              Write a short note about how you enjoy evenings in Pune — preferred pace, table vibe,
              or hospitality notes.
            </p>
            <button
              type="button"
              onClick={() => openEditor("bio")}
              className="text-heading cursor-pointer text-[13.5px] font-semibold underline underline-offset-4 hover:opacity-75"
            >
              Add intro
            </button>
          </div>
        )}
      </section>

      {/* ── Hospitality & Account Details (2-col Airbnb Hairline List) ─────── */}
      <section className="border-line border-b pb-9">
        <div className="mb-5">
          <h2 className="font-display text-heading text-[20px]">Hospitality details</h2>
          <p className="text-fg-muted mt-1 text-[13.5px]">
            Shared privately only with hosts and concierges when you book.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-x-10 sm:grid-cols-2">
          <DetailRow
            icon={<User className="h-[18px] w-[18px]" strokeWidth={1.5} />}
            label="Name on reservations"
            value={profile.fullName}
            placeholder="Add your full name"
            actionLabel={profile.fullName ? "Edit" : "Add"}
            onAction={() => openEditor("name")}
          />

          <DetailRow
            icon={<Phone className="h-[18px] w-[18px]" strokeWidth={1.5} />}
            label="Day-of contact phone"
            value={profile.phone}
            placeholder="Add phone number"
            actionLabel={profile.phone ? "Edit" : "Add"}
            onAction={() => openEditor("phone")}
          />

          <DetailRow
            icon={<Mail className="h-[18px] w-[18px]" strokeWidth={1.5} />}
            label="Verified inbox"
            value={profile.email}
            badge={profile.emailVerifiedAt ? "Verified" : "Unverified"}
          />

          <DetailRow
            icon={<Utensils className="h-[18px] w-[18px]" strokeWidth={1.5} />}
            label="Dietary profile"
            value={dietarySummary}
          />

          <DetailRow
            icon={<MapPin className="h-[18px] w-[18px]" strokeWidth={1.5} />}
            label="Neighborhood focus"
            value={clusterSummary}
          />

          <DetailRow
            icon={
              profile.hasPassword ? (
                <Shield className="h-[18px] w-[18px]" strokeWidth={1.5} />
              ) : (
                <Lock className="h-[18px] w-[18px]" strokeWidth={1.5} />
              )
            }
            label="Sign-in & devices"
            value={`${profile.hasPassword ? "Password" : "Email code"} · ${sessionCount} active`}
            badge={profile.mfaEnabled ? "MFA on" : undefined}
          />
        </div>

        {/* Inline Editors for Name or Phone */}
        {activeEditor === "name" ? (
          <form
            onSubmit={saveName}
            className="border-line bg-surface-2/40 mt-5 flex flex-col gap-4 rounded-2xl border p-5"
          >
            <div className="bg-surface focus-within:border-heading focus-within:ring-heading grid grid-cols-1 divide-y divide-[color:var(--lv-border-strong)] overflow-hidden rounded-xl border border-[color:var(--lv-border-strong)] focus-within:ring-1 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
              <label className="flex flex-col gap-0.5 px-4 py-2.5">
                <span className="text-fg-subtle text-[11px] font-medium">First name</span>
                <input
                  type="text"
                  autoComplete="given-name"
                  maxLength={60}
                  value={firstName}
                  onChange={(event) => setFirstName(event.target.value)}
                  placeholder="First name"
                  className="text-heading placeholder:text-fg-subtle/70 bg-transparent text-[14.5px] focus:outline-none focus-visible:outline-none"
                  autoFocus
                />
              </label>
              <label className="flex flex-col gap-0.5 px-4 py-2.5">
                <span className="text-fg-subtle text-[11px] font-medium">Last name</span>
                <input
                  type="text"
                  autoComplete="family-name"
                  maxLength={60}
                  value={lastName}
                  onChange={(event) => setLastName(event.target.value)}
                  placeholder="Last name (optional)"
                  className="text-heading placeholder:text-fg-subtle/70 bg-transparent text-[14.5px] focus:outline-none focus-visible:outline-none"
                />
              </label>
            </div>
            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setActiveEditor("none")}
                className="text-fg-muted hover:text-heading cursor-pointer px-3 py-1.5 text-[13px] font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingField === "name"}
                className="bg-cta text-cta-fg hover:bg-cta-hover cursor-pointer rounded-xl px-4 py-2 text-[13px] font-medium transition-colors disabled:opacity-50"
              >
                {savingField === "name" ? "Saving…" : "Save name"}
              </button>
            </div>
          </form>
        ) : null}

        {activeEditor === "phone" ? (
          <form
            onSubmit={savePhone}
            className="border-line bg-surface-2/40 mt-5 flex flex-col gap-4 rounded-2xl border p-5"
          >
            <label className="bg-surface focus-within:border-heading focus-within:ring-heading flex flex-col gap-0.5 rounded-xl border border-[color:var(--lv-border-strong)] px-4 py-2.5 focus-within:ring-1">
              <span className="text-fg-subtle text-[11px] font-medium">
                Phone number (7–15 digits, optional)
              </span>
              <input
                type="tel"
                autoComplete="tel"
                maxLength={PROFILE_LIMITS.phone}
                value={phoneInput}
                onChange={(event) => setPhoneInput(event.target.value)}
                placeholder="+91 98200 00000"
                className="text-heading placeholder:text-fg-subtle/70 bg-transparent text-[14.5px] focus:outline-none focus-visible:outline-none"
                autoFocus
              />
            </label>
            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setActiveEditor("none")}
                className="text-fg-muted hover:text-heading cursor-pointer px-3 py-1.5 text-[13px] font-medium"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingField === "phone"}
                className="bg-cta text-cta-fg hover:bg-cta-hover cursor-pointer rounded-xl px-4 py-2 text-[13px] font-medium transition-colors disabled:opacity-50"
              >
                {savingField === "phone" ? "Saving…" : "Save number"}
              </button>
            </div>
          </form>
        ) : null}
      </section>

      {/* ── Neighborhoods (Inspired by Airbnb Travel Stamps -> Real Pune Clusters) ── */}
      <section className="border-line border-b pb-9">
        <div className="mb-5">
          <h2 className="font-display text-heading text-[20px]">Preferred Pune enclaves</h2>
          <p className="text-fg-muted mt-1 text-[13.5px]">
            Select neighborhoods where you prefer private dinners, stays, and late pours.
          </p>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {CLUSTER_OPTIONS.map((cluster) => {
            const selected = clusters.includes(cluster.value);
            return (
              <button
                key={cluster.value}
                type="button"
                onClick={() => toggleCluster(cluster.value)}
                aria-pressed={selected}
                className={cn(
                  "flex cursor-pointer flex-col items-start justify-between gap-4 rounded-2xl border p-4 text-left transition-all active:scale-[0.98]",
                  selected
                    ? "bg-surface-2/85 border-[color:var(--lv-border-strong)] ring-1 ring-[color:var(--lv-border-strong)]"
                    : "border-line bg-surface hover:bg-surface-2/40",
                )}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span
                    className={cn(
                      "grid h-9 w-9 place-items-center rounded-xl border",
                      selected
                        ? "border-heading/20 bg-cta text-cta-fg"
                        : "border-line bg-surface-2/60 text-fg-subtle",
                    )}
                    aria-hidden="true"
                  >
                    <MapPin className="h-4 w-4" strokeWidth={1.6} />
                  </span>
                  {selected ? (
                    <Check className="text-heading h-4 w-4" strokeWidth={2} aria-hidden="true" />
                  ) : null}
                </div>
                <div>
                  <p className="text-heading text-[13.5px] leading-snug font-semibold">
                    {cluster.label}
                  </p>
                  <p className="text-fg-muted mt-0.5 text-[11.5px] leading-snug">
                    {NEIGHBORHOOD_NOTES[cluster.value]}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </section>

      {/* ── Culinary & Evening Preferences (Inspired by Airbnb Interests) ── */}
      <section className="flex flex-col gap-6">
        <div>
          <h2 className="font-display text-heading text-[20px]">Dining &amp; evening taste</h2>
          <p className="text-fg-muted mt-1 text-[13.5px]">
            Used by VivenIQ and kitchen teams to tailor pairings and atmosphere.
          </p>
        </div>

        <div className="flex flex-col gap-5">
          <div>
            <h3 className="text-heading mb-2.5 text-[13.5px] font-semibold">Dietary discipline</h3>
            <div className="flex flex-wrap gap-2.5">
              {DIETARY_OPTIONS.map((option) => {
                const selected = dietary.includes(option.value);
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => toggleDietary(option.value)}
                    aria-pressed={selected}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-4 py-2 text-[13px] font-medium transition-all active:scale-[0.97]",
                      selected
                        ? "border-heading bg-cta text-cta-fg"
                        : "bg-surface text-fg-muted hover:text-heading border-dashed border-[color:var(--lv-border-strong)] hover:border-solid",
                    )}
                  >
                    {selected ? (
                      <Check className="h-3.5 w-3.5" strokeWidth={2.2} aria-hidden="true" />
                    ) : (
                      <Plus
                        className="h-3.5 w-3.5 opacity-70"
                        strokeWidth={1.8}
                        aria-hidden="true"
                      />
                    )}
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>

          <div>
            <h3 className="text-heading mb-2.5 text-[13.5px] font-semibold">Signature vibes</h3>
            <div className="flex flex-wrap gap-2.5">
              {VIBE_OPTIONS.map((option) => {
                const selected = vibes.includes(option.value);
                return (
                  <button
                    key={option.value}
                    type="button"
                    onClick={() => toggleVibe(option.value)}
                    aria-pressed={selected}
                    className={cn(
                      "inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-4 py-2 text-[13px] font-medium transition-all active:scale-[0.97]",
                      selected
                        ? "border-heading bg-cta text-cta-fg"
                        : "bg-surface text-fg-muted hover:text-heading border-dashed border-[color:var(--lv-border-strong)] hover:border-solid",
                    )}
                  >
                    {selected ? (
                      <Check className="h-3.5 w-3.5" strokeWidth={2.2} aria-hidden="true" />
                    ) : (
                      <Plus
                        className="h-3.5 w-3.5 opacity-70"
                        strokeWidth={1.8}
                        aria-hidden="true"
                      />
                    )}
                    {option.label}
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        <div className="border-line flex items-center justify-between gap-4 border-t pt-6">
          <span className="text-fg-muted text-[13px]">
            {preferencesDirty
              ? "You have unsaved neighborhood or taste updates."
              : "Preferences synced with your patron profile."}
          </span>
          <button
            type="button"
            disabled={savingField === "preferences"}
            onClick={savePreferences}
            className="bg-cta text-cta-fg hover:bg-cta-hover cursor-pointer rounded-xl px-5 py-2.5 text-[14px] font-medium transition-all active:scale-[0.98] disabled:opacity-50"
          >
            {savingField === "preferences" ? "Saving…" : preferencesDirty ? "Save changes" : "Done"}
          </button>
        </div>
      </section>
    </div>
  );
}

function DetailRow({
  icon,
  label,
  value,
  placeholder,
  badge,
  actionLabel,
  onAction,
}: {
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly value: string | null | undefined;
  readonly placeholder?: string;
  readonly badge?: string | undefined;
  readonly actionLabel?: string | undefined;
  readonly onAction?: (() => void) | undefined;
}) {
  const displayValue = value?.trim() || placeholder || "Not set";
  const isEmpty = !value?.trim();

  return (
    <div className="border-line flex items-center justify-between gap-3 border-b py-3.5">
      <div className="flex min-w-0 items-center gap-3">
        <span className="text-fg-muted shrink-0" aria-hidden="true">
          {icon}
        </span>
        <div className="min-w-0">
          <p className="text-fg-subtle text-[11.5px] leading-tight">{label}</p>
          <div className="mt-0.5 flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "truncate text-[14px] leading-snug",
                isEmpty ? "text-fg-subtle" : "text-heading font-medium",
              )}
            >
              {displayValue}
            </span>
            {badge ? (
              <span className="bg-surface-2 text-fg-muted rounded-full px-2 py-0.5 text-[10.5px] font-medium">
                {badge}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      {onAction && actionLabel ? (
        <button
          type="button"
          onClick={onAction}
          className="text-heading shrink-0 cursor-pointer text-[13px] font-medium underline underline-offset-4 hover:opacity-75"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}
