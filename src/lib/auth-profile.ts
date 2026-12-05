/**
 * Pure name helpers for onboarding profile capture.
 *
 * Kept free of React / client directives so both Client onboarding screens
 * and unit tests share the exact concatenation and completion rules sent to
 * `PATCH /api/v1/user/profile`.
 */

export function combineProfileName(firstName: string, lastName: string): string | null {
  const parts = [firstName.trim(), lastName.trim()].filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join(" ") : null;
}

export function hasCompletedProfileName(fullName: string | null | undefined): boolean {
  return (fullName?.trim().length ?? 0) > 0;
}

export function splitProfileName(fullName: string | null | undefined): {
  readonly firstName: string;
  readonly lastName: string;
} {
  const normalized = fullName?.trim().replace(/\s+/g, " ") ?? "";
  if (!normalized) return { firstName: "", lastName: "" };
  const spaceIndex = normalized.indexOf(" ");
  if (spaceIndex === -1) return { firstName: normalized, lastName: "" };
  return {
    firstName: normalized.slice(0, spaceIndex),
    lastName: normalized.slice(spaceIndex + 1),
  };
}
