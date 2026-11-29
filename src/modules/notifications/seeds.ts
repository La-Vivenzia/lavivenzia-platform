import type { Notification } from "./types";

/**
 * Build the four welcome and onboarding notifications for a patron's inbox (LA-22).
 *
 * Deterministic IDs (`seed-<userId>-<index>`) keep seeding idempotent across
 * both the in-memory store and concurrent PostgreSQL `createMany(..., skipDuplicates)`.
 */
export function buildSeedNotifications(userId: string, now = new Date()): readonly Notification[] {
  const nowMs = now.getTime();
  const sanitizedUserId = userId.replace(/[^a-z0-9]/gi, "");

  const seeds: Array<Omit<Notification, "id" | "userId" | "readAt">> = [
    {
      type: "system",
      title: "Welcome to the Patron Circle",
      body: "Your La Vivenzia membership is now active. Reserved tables, curated journeys and concierge privileges await.",
      actionUrl: "/journeys",
      createdAt: new Date(nowMs - 1000 * 60 * 60 * 24 * 2).toISOString(),
    },
    {
      type: "journey_pass",
      title: "Inaugural Journey Pass: East Pune Twilight",
      body: "Your Patron Journey Pass is issued. Experience an unhurried evening of craft tastings and alfresco dining across Kalyani Nagar and Magarpatta.",
      actionUrl: "/journeys/east-pune-twilight",
      createdAt: new Date(nowMs - 1000 * 60 * 60 * 24).toISOString(),
    },
    {
      type: "privilege_unlocked",
      title: "Host Privilege Confirmed: Effingut Reserve Table",
      body: "Your reserved corner table at Effingut Brewhouse, Seasons Mall is confirmed. Present your Patron pass on arrival.",
      actionUrl: "/experiences/effingut-brewhouse-craft-tasting-seasons",
      createdAt: new Date(nowMs - 1000 * 60 * 60 * 12).toISOString(),
    },
    {
      type: "concierge_update",
      title: "Evening Concierge Note",
      body: "Your butler has curated three additions to the East Pune Twilight itinerary based on tonight's availability.",
      actionUrl: "/journeys",
      createdAt: new Date(nowMs - 1000 * 60 * 90).toISOString(),
    },
  ];

  return seeds.map((seed, index) => ({
    id: `seed-${sanitizedUserId}-${index}`,
    userId,
    readAt: null,
    ...seed,
  }));
}
