import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { PageBody } from "@/components/PageHeader";
import { ProfileView } from "@/components/profile/ProfileView";
import { getPrincipal } from "@/lib/auth-context";
import { getUserProfileService } from "@/lib/container";

export const metadata: Metadata = {
  title: "My Profile & Preferences | La Vivenzia",
  description:
    "Manage your profile intro, contact details, dining and Pune neighborhood preferences, saved curations, and active devices.",
};

/**
 * Patron Profile & Settings (FR-04).
 *
 * Hosted inside the traveller site shell. Anonymous visitors are redirected to
 * sign in with a return-to parameter so they return straight here.
 */
export default async function ProfilePage() {
  const principal = await getPrincipal();
  if (!principal) {
    redirect("/sign-in?next=/profile");
  }

  const profileService = getUserProfileService();
  const [profile, sessions] = await Promise.all([
    profileService.getProfile(principal),
    profileService.listSessions(principal),
  ]);

  return (
    <PageBody className="pt-8 pb-16 sm:pt-12 sm:pb-24">
      <ProfileView initialProfile={profile} initialSessions={sessions} />
    </PageBody>
  );
}
