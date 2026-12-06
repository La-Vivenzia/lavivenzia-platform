import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { desktopNav } from "@/data/content";
import { shortVenueTitle } from "@/lib/format";
import { toDestinationCard, toExperienceCard } from "@/lib/home-content";
import type { ExperienceSummary } from "@/modules/discovery/ports";

function sampleExperience(overrides: Partial<ExperienceSummary> = {}): ExperienceSummary {
  return {
    id: "exp-1",
    slug: "effingut-brewhouse",
    title: "Effingut Brewhouse: Craft Beer Tasting Flight",
    summary: "Tasting flight with brewmaster.",
    city: "Pune",
    region: "Maharashtra",
    country: "India",
    categoryKey: "nightlife",
    categoryName: "Nightlife",
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 6,
    basePriceMinor: 180_000,
    currency: "INR",
    pricingUnit: "PER_PERSON",
    coverUrl: "/images/effingut.jpg",
    coverAlt: "Taproom interior",
    hostName: "Chef Aarav",
    publishedAt: new Date("2026-12-01T12:00:00Z"),
    distanceMetres: null,
    ...overrides,
  };
}

describe("card adapters and concise formatting", () => {
  it("formats per-guest and per-group price labels cleanly for Home and catalogue cards", () => {
    const perGuest = toExperienceCard(sampleExperience());
    expect(perGuest?.priceLabel).toBe("₹1,800 / guest");

    const perGroup = toDestinationCard(
      sampleExperience({ basePriceMinor: 450_000, pricingUnit: "PER_GROUP" }),
    );
    expect(perGroup?.priceLabel).toBe("₹4,500 / group");

    const onRequest = toExperienceCard(sampleExperience({ basePriceMinor: null }));
    expect(onRequest?.priceLabel).toBeUndefined();
  });

  it("extracts concise venue names from colon-separated titles", () => {
    expect(shortVenueTitle("Amanora Lake Walk: Sunset Stroll")).toBe("Amanora Lake Walk");
    expect(shortVenueTitle("Single Title Venue")).toBe("Single Title Venue");
  });

  it("keeps Home and catalogue gallery cards restrained without legacy multi-line clutter", () => {
    const root = process.cwd();
    const journeyRail = readFileSync(
      path.join(root, "src/components/journeys/JourneyRail.tsx"),
      "utf8",
    );
    const experienceCard = readFileSync(
      path.join(root, "src/components/ExperienceCard.tsx"),
      "utf8",
    );
    const desktopHeader = readFileSync(path.join(root, "src/components/DesktopHeader.tsx"), "utf8");

    expect(journeyRail).not.toContain("Privilege on request");
    expect(journeyRail).not.toContain("Signature Arc ·");
    expect(experienceCard).not.toContain("{subtitle}");
    expect(desktopHeader).not.toContain("Curate With VivenIQ");
    expect(desktopNav).toContainEqual({ label: "Curate With VivenIQ", href: "/viveniq" });
  });
});
