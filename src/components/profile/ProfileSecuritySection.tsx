"use client";

import { useState, type FormEvent } from "react";
import { Laptop, Lock, LogOut, Smartphone } from "lucide-react";

import { Alert } from "@/components/ui/feedback";
import { api, ApiError } from "@/lib/api-client";
import { MIN_PASSWORD_LENGTH } from "@/modules/auth/password-policy";
import type { UserProfile, UserSessionItem } from "@/modules/user-profile/types";

interface ProfileSecuritySectionProps {
  readonly profile: UserProfile;
  readonly sessions: readonly UserSessionItem[];
  readonly onSessionsChanged: (next: readonly UserSessionItem[]) => void;
}

/**
 * Clean password & active-session controls matching the minimal hairline sheet
 * grammar: no native `confirm()` dialogs, no nested dark cards.
 */
export function ProfileSecuritySection({
  profile,
  sessions,
  onSessionsChanged,
}: ProfileSecuritySectionProps) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordSaving, setPasswordSaving] = useState(false);
  const [passwordAlert, setPasswordAlert] = useState<{
    readonly tone: "success" | "danger";
    readonly message: string;
  } | null>(null);

  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const [revokingSessions, setRevokingSessions] = useState(false);
  const [sessionAlert, setSessionAlert] = useState<{
    readonly tone: "success" | "danger";
    readonly message: string;
  } | null>(null);

  async function handleChangePassword(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setPasswordAlert(null);

    if (newPassword !== confirmPassword) {
      setPasswordAlert({ tone: "danger", message: "New passwords do not match." });
      return;
    }

    setPasswordSaving(true);
    try {
      const res = await api.post<{ ok: boolean; revokedSessions: number }>(
        "/api/v1/user/password",
        { currentPassword, newPassword },
      );
      setPasswordAlert({
        tone: "success",
        message: `Password updated cleanly. ${res.revokedSessions} other session(s) signed out.`,
      });
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");

      const sessionRes = await api.get<{ sessions: UserSessionItem[] }>("/api/v1/user/sessions");
      onSessionsChanged(sessionRes.sessions);
    } catch (caught) {
      setPasswordAlert({
        tone: "danger",
        message:
          caught instanceof ApiError
            ? caught.message
            : "Could not update password. Please verify your current password.",
      });
    } finally {
      setPasswordSaving(false);
    }
  }

  async function handleRevokeOtherSessions(): Promise<void> {
    setRevokingSessions(true);
    setSessionAlert(null);

    try {
      const res = await api.delete<{ revokedSessions: number }>("/api/v1/user/sessions");
      onSessionsChanged(sessions.filter((sess) => sess.isCurrent));
      setConfirmRevoke(false);
      setSessionAlert({
        tone: "success",
        message: `Signed out ${res.revokedSessions} other active device(s).`,
      });
    } catch (caught) {
      setSessionAlert({
        tone: "danger",
        message:
          caught instanceof ApiError
            ? caught.message
            : "Could not sign out other devices right now.",
      });
    } finally {
      setRevokingSessions(false);
    }
  }

  return (
    <div className="flex flex-col gap-10">
      {/* ── Sign-in & Password ───────────────────────────────────────────── */}
      <section className="border-line flex flex-col gap-5 border-b pb-9">
        <div>
          <h2 className="font-display text-heading text-[20px]">Sign-in method</h2>
          <p className="text-fg-muted mt-1 text-[13.5px]">
            Manage your authentication credentials and account access.
          </p>
        </div>

        {profile.hasPassword ? (
          <form onSubmit={handleChangePassword} className="flex max-w-[520px] flex-col gap-4">
            {passwordAlert ? (
              <Alert tone={passwordAlert.tone}>
                <p>{passwordAlert.message}</p>
              </Alert>
            ) : null}

            <div className="bg-surface focus-within:border-heading focus-within:ring-heading divide-y divide-[color:var(--lv-border-strong)] overflow-hidden rounded-2xl border border-[color:var(--lv-border-strong)] focus-within:ring-1">
              <label className="flex flex-col gap-0.5 px-4 py-2.5">
                <span className="text-fg-subtle text-[11px] font-medium">Current password</span>
                <input
                  type="password"
                  required
                  value={currentPassword}
                  onChange={(event) => setCurrentPassword(event.target.value)}
                  placeholder="Enter current password"
                  className="text-heading placeholder:text-fg-subtle/70 bg-transparent text-[14.5px] focus:outline-none focus-visible:outline-none"
                />
              </label>

              <label className="flex flex-col gap-0.5 px-4 py-2.5">
                <span className="text-fg-subtle text-[11px] font-medium">
                  New password (min {MIN_PASSWORD_LENGTH} characters)
                </span>
                <input
                  type="password"
                  required
                  minLength={MIN_PASSWORD_LENGTH}
                  value={newPassword}
                  onChange={(event) => setNewPassword(event.target.value)}
                  placeholder="Choose a strong password"
                  className="text-heading placeholder:text-fg-subtle/70 bg-transparent text-[14.5px] focus:outline-none focus-visible:outline-none"
                />
              </label>

              <label className="flex flex-col gap-0.5 px-4 py-2.5">
                <span className="text-fg-subtle text-[11px] font-medium">Confirm new password</span>
                <input
                  type="password"
                  required
                  minLength={MIN_PASSWORD_LENGTH}
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                  placeholder="Repeat new password"
                  className="text-heading placeholder:text-fg-subtle/70 bg-transparent text-[14.5px] focus:outline-none focus-visible:outline-none"
                />
              </label>
            </div>

            <div>
              <button
                type="submit"
                disabled={passwordSaving}
                className="bg-cta text-cta-fg hover:bg-cta-hover cursor-pointer rounded-xl px-5 py-2.5 text-[14px] font-medium transition-colors disabled:opacity-50"
              >
                {passwordSaving ? "Updating…" : "Update password"}
              </button>
            </div>
          </form>
        ) : (
          <div className="border-line bg-surface-2/50 flex items-start gap-3.5 rounded-2xl border p-5">
            <span
              className="bg-surface text-heading grid h-10 w-10 shrink-0 place-items-center rounded-xl border border-[color:var(--lv-border-strong)]"
              aria-hidden="true"
            >
              <Lock className="h-4 w-4" strokeWidth={1.6} />
            </span>
            <div className="min-w-0">
              <p className="text-heading text-[14.5px] font-semibold">
                Passwordless verification codes
              </p>
              <p className="text-fg-muted mt-1 text-[13.5px] leading-relaxed">
                Your account signs in exclusively via one-time 6-digit codes delivered to{" "}
                <strong className="text-heading font-medium">{profile.email}</strong>. There is no
                static password to store or leak.
              </p>
            </div>
          </div>
        )}
      </section>

      {/* ── Active Devices ───────────────────────────────────────────────── */}
      <section className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <h2 className="font-display text-heading text-[20px]">Active devices</h2>
            <p className="text-fg-muted mt-1 text-[13.5px]">
              Browsers and sessions currently signed into your account.
            </p>
          </div>

          {sessions.length > 1 && !confirmRevoke ? (
            <button
              type="button"
              onClick={() => setConfirmRevoke(true)}
              className="text-heading hover:bg-surface-2/60 inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-[color:var(--lv-border-strong)] px-3.5 py-2 text-[13px] font-medium transition-colors"
            >
              <LogOut className="h-3.5 w-3.5" strokeWidth={1.6} aria-hidden="true" />
              Sign out other devices
            </button>
          ) : null}
        </div>

        {confirmRevoke ? (
          <div className="border-line bg-surface-2/60 flex flex-wrap items-center justify-between gap-3 rounded-2xl border p-4">
            <p className="text-heading text-[13.5px]">
              End access on all devices except this current browser?
            </p>
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => setConfirmRevoke(false)}
                className="text-fg-muted hover:text-heading cursor-pointer px-3 py-1.5 text-[13px] font-medium"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={revokingSessions}
                onClick={handleRevokeOtherSessions}
                className="bg-danger cursor-pointer rounded-xl px-4 py-2 text-[13px] font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {revokingSessions ? "Signing out…" : "Confirm sign out"}
              </button>
            </div>
          </div>
        ) : null}

        {sessionAlert ? (
          <Alert tone={sessionAlert.tone}>
            <p>{sessionAlert.message}</p>
          </Alert>
        ) : null}

        <div className="border-line divide-y divide-line border-t border-b">
          {sessions.map((sess) => {
            const isMobile = /iOS|Android/i.test(sess.device);
            const Icon = isMobile ? Smartphone : Laptop;
            return (
              <div key={sess.id} className="flex items-center justify-between gap-4 py-4">
                <div className="flex min-w-0 items-center gap-3.5">
                  <span
                    className="border-line bg-surface-2/70 text-heading grid h-10 w-10 shrink-0 place-items-center rounded-xl border"
                    aria-hidden="true"
                  >
                    <Icon className="h-[18px] w-[18px]" strokeWidth={1.5} />
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-heading text-[14px] font-medium">{sess.device}</span>
                      {sess.isCurrent ? (
                        <span className="bg-surface-2 text-heading rounded-full px-2 py-0.5 text-[11px] font-medium">
                          This device
                        </span>
                      ) : null}
                    </div>
                    <p className="text-fg-muted mt-0.5 text-[12.5px]">
                      {sess.ip ? `${sess.ip} · ` : ""}
                      Last active{" "}
                      {new Date(sess.lastSeenAt).toLocaleDateString("en-IN", {
                        day: "numeric",
                        month: "short",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </p>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
