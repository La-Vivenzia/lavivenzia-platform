"use client";

import { useState, type FormEvent } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Camera, Compass, LogOut, Sparkles } from "lucide-react";

import { ProfileOverviewSection } from "@/components/profile/ProfileOverviewSection";
import { ProfileSecuritySection } from "@/components/profile/ProfileSecuritySection";
import { SavedCurations } from "@/components/profile/SavedCurations";
import { Alert } from "@/components/ui/feedback";
import { api, ApiError } from "@/lib/api-client";
import { cn } from "@/lib/cn";
import { PROFILE_LIMITS } from "@/modules/user-profile/profile";
import type { UserProfile, UserSessionItem } from "@/modules/user-profile/types";

type ProfileSection = "overview" | "curations" | "security";

const PROFILE_TABS: readonly { readonly id: ProfileSection; readonly label: string }[] = [
  { id: "overview", label: "Profile & taste" },
  { id: "curations", label: "Saved curations" },
  { id: "security", label: "Security" },
];

interface ProfileViewProps {
  readonly initialProfile: UserProfile;
  readonly initialSessions: readonly UserSessionItem[];
}

/**
 * Patron account screen with an asymmetric Airbnb-inspired two-column rhythm:
 * sticky portrait monogram rail on the left, clean hairline-divided sections
 * and concise segmented views on the right.
 */
export function ProfileView({ initialProfile, initialSessions }: ProfileViewProps) {
  const router = useRouter();
  const [profile, setProfile] = useState<UserProfile>(initialProfile);
  const [sessions, setSessions] = useState<readonly UserSessionItem[]>(initialSessions);
  const [activeTab, setActiveTab] = useState<ProfileSection>("overview");

  function handleProfileUpdated(next: UserProfile): void {
    setProfile(next);
    router.refresh();
  }

  const [photoEditorOpen, setPhotoEditorOpen] = useState(false);
  const [avatarUrlInput, setAvatarUrlInput] = useState(initialProfile.avatarUrl ?? "");
  const [avatarImageFailed, setAvatarImageFailed] = useState(false);
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [avatarError, setAvatarError] = useState<string | null>(null);

  const initials = (profile.fullName || profile.email || "L")
    .trim()
    .split(/\s+/)
    .map((part) => part[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("")
    .toUpperCase();

  const memberSince = new Date(profile.createdAt).toLocaleDateString("en-IN", {
    month: "long",
    year: "numeric",
  });

  const elevatedRoles = profile.roles.filter((role) => role !== "traveller");

  async function saveAvatarUrl(nextUrl: string | null): Promise<void> {
    setAvatarError(null);
    setAvatarSaving(true);
    try {
      const res = await api.patch<{ profile: UserProfile }>("/api/v1/user/profile", {
        avatarUrl: nextUrl,
      });
      setProfile(res.profile);
      setAvatarUrlInput(res.profile.avatarUrl ?? "");
      setAvatarImageFailed(false);
      setPhotoEditorOpen(false);
      router.refresh();
    } catch (caught) {
      setAvatarError(
        caught instanceof ApiError
          ? caught.message
          : "Enter a valid https:// portrait URL or leave blank.",
      );
    } finally {
      setAvatarSaving(false);
    }
  }

  function handleAvatarSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void saveAvatarUrl(avatarUrlInput.trim() || null);
  }

  return (
    <div className="mx-auto grid w-full max-w-[1040px] grid-cols-1 items-start gap-12 md:grid-cols-[240px_minmax(0,1fr)] lg:gap-16 xl:gap-20">
      {/* ── Left Sticky Portrait & Identity Column ─────────────────────────── */}
      <aside className="flex flex-col items-center text-center md:sticky md:top-28 md:items-start md:text-left">
        <div className="flex flex-col items-center">
          <div className="border-line bg-surface-2 shadow-card relative flex h-40 w-40 shrink-0 items-center justify-center overflow-hidden rounded-full border sm:h-44 sm:w-44">
            {profile.avatarUrl && !avatarImageFailed ? (
              <Image
                src={profile.avatarUrl}
                alt={profile.fullName ?? "Profile portrait"}
                fill
                sizes="176px"
                className="object-cover"
                onError={() => setAvatarImageFailed(true)}
                unoptimized
              />
            ) : (
              <span className="font-display text-heading text-5xl tracking-wide sm:text-6xl">
                {initials}
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={() => {
              setAvatarError(null);
              setAvatarUrlInput(profile.avatarUrl ?? "");
              setPhotoEditorOpen((open) => !open);
            }}
            className="border-line bg-surface text-heading shadow-raised relative z-10 -mt-4 inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-4 py-1.5 text-[12.5px] font-medium transition-transform hover:scale-[1.02] active:scale-[0.98]"
          >
            <Camera className="h-3.5 w-3.5" strokeWidth={1.75} aria-hidden="true" />
            <span>{profile.avatarUrl ? "Edit" : "Add"}</span>
          </button>
        </div>

        {photoEditorOpen ? (
          <form
            onSubmit={handleAvatarSubmit}
            className="border-line bg-surface shadow-card mt-4 flex w-full flex-col gap-3 rounded-2xl border p-4 text-left"
          >
            {avatarError ? (
              <Alert tone="danger">
                <p>{avatarError}</p>
              </Alert>
            ) : null}

            <label className="bg-bg/40 focus-within:border-heading focus-within:ring-heading flex flex-col gap-0.5 rounded-xl border border-[color:var(--lv-border-strong)] px-3 py-2 focus-within:ring-1">
              <span className="text-fg-subtle text-[10.5px] font-medium">HTTPS portrait URL</span>
              <input
                type="url"
                maxLength={PROFILE_LIMITS.avatarUrl}
                value={avatarUrlInput}
                onChange={(event) => setAvatarUrlInput(event.target.value)}
                placeholder="https://images.unsplash.com/..."
                className="text-heading placeholder:text-fg-subtle/70 w-full bg-transparent text-[13px] focus:outline-none focus-visible:outline-none"
                autoFocus
              />
            </label>

            <div className="flex flex-wrap items-center justify-between gap-2">
              {profile.avatarUrl ? (
                <button
                  type="button"
                  disabled={avatarSaving}
                  onClick={() => void saveAvatarUrl(null)}
                  className="text-danger cursor-pointer text-[12px] font-medium underline underline-offset-4 hover:opacity-80"
                >
                  Remove
                </button>
              ) : (
                <span />
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setPhotoEditorOpen(false)}
                  className="text-fg-muted hover:text-heading cursor-pointer px-2 py-1 text-[12px] font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={avatarSaving}
                  className="bg-cta text-cta-fg hover:bg-cta-hover cursor-pointer rounded-lg px-3 py-1.5 text-[12px] font-medium disabled:opacity-50"
                >
                  {avatarSaving ? "Saving…" : "Save"}
                </button>
              </div>
            </div>
          </form>
        ) : null}

        <div className="mt-6 w-full">
          <p className="font-display text-heading text-[22px] leading-snug">
            {profile.fullName || "La Vivenzia Member"}
          </p>
          <p className="text-fg-muted mt-0.5 text-[13px] break-all">{profile.email}</p>
          <p className="text-fg-subtle mt-1 text-[12px]">Member since {memberSince}</p>

          {elevatedRoles.length > 0 ? (
            <div className="mt-3 flex flex-wrap justify-center gap-1.5 md:justify-start">
              {elevatedRoles.map((role) => (
                <span
                  key={role}
                  className="border-line bg-surface-2 text-fg-muted rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize"
                >
                  {role.replace("_", " ")}
                </span>
              ))}
            </div>
          ) : null}
        </div>

        <div className="border-line mt-6 flex w-full flex-col gap-2 border-t pt-5">
          <Link
            href="/journeys"
            className="text-fg-muted hover:bg-surface-2/60 hover:text-heading flex items-center justify-center gap-2 rounded-xl px-3 py-2 text-[13px] font-medium transition-colors md:justify-start"
          >
            <Compass className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
            Explore curations
          </Link>

          <Link
            href="/viveniq"
            className="text-fg-muted hover:bg-surface-2/60 hover:text-heading flex items-center justify-center gap-2 rounded-xl px-3 py-2 text-[13px] font-medium transition-colors md:justify-start"
          >
            <Sparkles className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
            Evening planner
          </Link>

          <form action="/sign-out" method="post" className="w-full pt-1">
            <button
              type="submit"
              className="border-line bg-surface text-fg-muted hover:border-danger/40 hover:bg-danger/10 hover:text-danger flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl border px-3.5 py-2 text-[13px] font-medium transition-colors md:justify-start"
            >
              <LogOut className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
              Sign out
            </button>
          </form>
        </div>
      </aside>

      {/* ── Right Open Editorial Content Column ────────────────────────────── */}
      <div className="flex min-w-0 flex-col">
        <header>
          <h1 className="font-display text-heading text-[32px] leading-[1.1] tracking-tight sm:text-[38px]">
            My profile
          </h1>
          <p className="text-fg-muted mt-2 max-w-[54ch] text-[14.5px] leading-relaxed">
            Hosts and concierges use your profile notes, dietary preferences, and neighborhood focus
            to tailor each evening reservation.
          </p>
        </header>

        <nav
          aria-label="Profile sections"
          className="border-line rail mt-6 mb-8 flex gap-4 border-b sm:gap-8"
        >
          {PROFILE_TABS.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                aria-current={selected ? "page" : undefined}
                className={cn(
                  "-mb-px cursor-pointer border-b-2 px-0.5 py-3 text-[13.5px] whitespace-nowrap transition-colors sm:text-[14px]",
                  selected
                    ? "border-heading text-heading font-semibold"
                    : "text-fg-muted hover:text-heading border-transparent font-medium",
                )}
              >
                {tab.label}
              </button>
            );
          })}
        </nav>

        {activeTab === "overview" ? (
          <ProfileOverviewSection
            profile={profile}
            sessionCount={sessions.length}
            onProfileUpdated={handleProfileUpdated}
          />
        ) : null}

        {activeTab === "curations" ? <SavedCurations /> : null}

        {activeTab === "security" ? (
          <ProfileSecuritySection
            profile={profile}
            sessions={sessions}
            onSessionsChanged={setSessions}
          />
        ) : null}
      </div>
    </div>
  );
}
