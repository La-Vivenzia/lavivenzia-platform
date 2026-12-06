import type { Destination as CardDestination, Experience as CardExperience } from "@/data/content";
import type { CategorySummary, Destination, ExperienceSummary } from "@/modules/discovery/ports";
import { formatDuration, formatGuestRange, formatMoneyMinor } from "@/lib/format";

/**
 * Adapters from the domain to the approved home-screen components.
 *
 * The components were ported from the approved demo and their prop shapes came
 * with them. Rather than rewrite ~26 components to speak the domain's language
 * — which would risk the visual fidelity the port exists to preserve — the
 * translation happens here, once.
 *
 * That is the whole trick of this file: **the pixels stay exactly as approved
 * while the content becomes real.** The demo's arrays were a fixture; these are
 * the published catalogue.
 *
 * Every listing keeps its slug so the card can link to the real page. The demo
 * cards linked to `#` because there was nowhere to go.
 */

/** The hero photograph — a real published listing, when one has a photo. */
export interface HeroImage {
  readonly src: string;
  readonly alt: string;
  readonly place: string;
  readonly caption: string;
}

/** A card the traveller can actually open. */
export interface LinkedDestination extends CardDestination {
  readonly href: string;
}

export interface LinkedExperience extends CardExperience {
  readonly href: string;
}

/**
 * A published listing, as a destination-shaped card.
 *
 * The rails in the reference show *places*; the catalogue stores *experiences*.
 * The name is the listing's own title — using the city made every card in a
 * single-city catalogue read identically — and the place line carries the
 * city and region, falling back to the country. The badge is the category the
 * host chose. Nothing is invented.
 */
function formatExperiencePrice(
  experience: Pick<ExperienceSummary, "basePriceMinor" | "currency" | "pricingUnit">,
): string | undefined {
  if (experience.basePriceMinor === null || experience.basePriceMinor <= 0) return undefined;
  const formatted = formatMoneyMinor(experience.basePriceMinor, experience.currency);
  if (!formatted) return undefined;
  return experience.pricingUnit === "PER_GROUP" ? `${formatted} / group` : `${formatted} / guest`;
}

export function toDestinationCard(experience: ExperienceSummary): LinkedDestination | null {
  // No photograph means no card. The approved design is photography-led, and a
  // grey rectangle in a rail of images reads as a broken asset.
  if (!experience.coverUrl) return null;

  const priceLabel = formatExperiencePrice(experience);

  return {
    id: experience.id,
    name: experience.title,
    country: [experience.city, experience.region].filter(Boolean).join(", ") || experience.country,
    badge: experience.categoryName ?? "Experience",
    image: experience.coverUrl,
    // The host's own alt text. Empty rather than invented when absent, so a
    // screen reader skips the image instead of hearing a filename.
    alt: experience.coverAlt ?? "",
    href: `/experiences/${experience.slug}`,
    ...(priceLabel ? { priceLabel } : {}),
  };
}

/** A published listing, as an experience-shaped card. */
export function toExperienceCard(experience: ExperienceSummary): LinkedExperience | null {
  if (!experience.coverUrl) return null;

  const place = [experience.city, experience.region].filter(Boolean).join(", ");
  const priceLabel = formatExperiencePrice(experience);

  return {
    id: experience.id,
    title: experience.title,
    place: place || experience.country,
    // Duration where the host gave one, otherwise the party size — the card has
    // one line for this and an empty line looks like a rendering fault.
    duration:
      formatDuration(experience.durationMinutes) ??
      formatGuestRange(experience.minGuests, experience.maxGuests),
    image: experience.coverUrl,
    alt: experience.coverAlt ?? "",
    description: experience.summary ?? "",
    href: `/experiences/${experience.slug}`,
    ...(priceLabel ? { priceLabel } : {}),
  };
}

/** A derived destination, as a card. */
export function destinationToCard(destination: Destination): LinkedDestination | null {
  if (!destination.coverUrl) return null;

  return {
    id: destination.slug,
    name: destination.city,
    country: [destination.region, destination.country].filter(Boolean).join(", "),
    badge: `${destination.experienceCount} ${
      destination.experienceCount === 1 ? "experience" : "experiences"
    }`,
    image: destination.coverUrl,
    alt: `${destination.city}, ${destination.country}`,
    href: `/destinations/${destination.slug}`,
  };
}

/**
 * The four circular shortcuts.
 *
 * The reference labels them Stays · Experiences · AI Genie · Destinations. Two
 * of those have nothing behind them — there is no accommodation entity, and AI
 * planning is a later phase — so the shape is kept exactly and the destinations
 * point at routes that exist. Four taps into a 404 would be a worse betrayal of
 * the design than a different word.
 *
 * The fourth slot is a real category when one is published, because that is the
 * closest honest equivalent to a themed shortcut.
 */
/** One circular shortcut, with a destination that exists. */
export interface QuickAccessItem {
  readonly id: string;
  readonly label: string;
  readonly icon: "bed" | "compass" | "genie" | "pin";
  readonly href: string;
}

export function toQuickAccess(categories: readonly CategorySummary[]): readonly QuickAccessItem[] {
  const topCategory = categories[0];

  return [
    { id: "experiences", label: "Experiences", icon: "compass" as const, href: "/experiences" },
    { id: "destinations", label: "Destinations", icon: "pin" as const, href: "/destinations" },
    { id: "collections", label: "Collections", icon: "genie" as const, href: "/categories" },
    topCategory
      ? {
          id: topCategory.key,
          label: topCategory.name,
          icon: "bed" as const,
          href: `/categories/${encodeURIComponent(topCategory.key)}`,
        }
      : { id: "concierge", label: "Concierge", icon: "genie" as const, href: "/concierge" },
  ];
}

/** Initials for the header avatar, from the signed-in address. */
export function initialsFor(email: string): string {
  const local = email.split("@")[0] ?? "";
  const parts = local.split(/[._-]+/).filter(Boolean);

  if (parts.length >= 2) {
    return `${parts[0]![0]!}${parts[1]![0]!}`.toUpperCase();
  }

  return local.slice(0, 2).toUpperCase() || "·";
}

/** The brand photograph, for a catalogue with no listing photos yet. */
const FALLBACK_HERO_IMAGE: HeroImage = {
  src: "/images/hero-positano.jpg",
  alt: "The cliffside town of Positano at golden hour, terracotta houses stacked above a calm sea.",
  place: "La Vivenzia",
  caption: "Experiences beyond destinations",
};

/** How many photographs the hero cycles through. */
const HERO_SLIDE_LIMIT = 5;

/**
 * The hero photographs, in catalogue order.
 *
 * Up to five published listings that actually have a cover, one slide per
 * distinct photograph. The brand's Positano image is the fallback, not the
 * default: it is a stock photograph of a place La Vivenzia does not sell, so
 * real listings outrank it whenever one exists. Never empty.
 */
export function toHeroImages(experiences: readonly ExperienceSummary[]): readonly HeroImage[] {
  const seen = new Set<string>();
  const images: HeroImage[] = [];

  for (const experience of experiences) {
    if (images.length >= HERO_SLIDE_LIMIT) break;
    if (!experience.coverUrl || seen.has(experience.coverUrl)) continue;

    seen.add(experience.coverUrl);
    images.push({
      src: experience.coverUrl,
      alt: experience.coverAlt ?? "",
      place: [experience.city, experience.region].filter(Boolean).join(", ") || experience.title,
      caption: experience.categoryName ?? "A different perspective",
    });
  }

  return images.length > 0 ? images : [FALLBACK_HERO_IMAGE];
}

/** The single hero photograph — the first of `toHeroImages`. */
export function toHeroImage(experiences: readonly ExperienceSummary[]): HeroImage {
  return toHeroImages(experiences)[0]!;
}

/**
 * The slides a hero renders: the list when one was given, else the single
 * image, else the brand fallback — so a hero is never an empty frame.
 */
export function resolveHeroSlides(
  images: readonly HeroImage[] | undefined,
  image: HeroImage | undefined,
): readonly HeroImage[] {
  if (images && images.length > 0) return images;
  return [image ?? FALLBACK_HERO_IMAGE];
}
