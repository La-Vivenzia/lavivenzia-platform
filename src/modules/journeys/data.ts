import { PILOT_EXPERIENCES, type PilotExperienceInput } from "@/data/pune-pilot";

/**
 * Curated journeys — two or three pilot listings sequenced into one evening.
 *
 * Two collections share one definition format and one set of invariants:
 *
 * - **Featured** (`listJourneys`) — the four launch arcs the home page and the
 *   taste profiler present. Kept deliberately short: a picker of eleven tabs is
 *   a directory, not a curation.
 * - **Curated** (`listCuratedJourneys`) — the featured arcs plus the signature
 *   collection. VivenIQ, the journey page and the companion map read this one.
 *
 * **Price and duration are never written here.** Each chapter names a pilot
 * listing by slug, and `resolveJourneys` copies its title, per-person price and
 * duration from `PILOT_EXPERIENCES` — the same definition the seed writes into
 * PostgreSQL. When every chapter carries a verified per-person price, a
 * journey's combined price is the exact sum of those listing prices; if any
 * chapter is unpriced (`basePriceMinor: null`), `totalPriceMinor` is `null`
 * rather than a partial or estimated figure (CLAUDE.md §7).
 *
 * What this file does own is editorial: the order, the suggested start times
 * and the privilege copy. Start times are a suggested running order, not
 * reserved slots — availability stays with each listing's own booking flow.
 *
 * **Privileges are not yet agreed with venues.** Every privilege ships with
 * `confirmed: false`, and the interface labels an unconfirmed privilege as a
 * request rather than a promise. Flip the flag only once the venue has signed
 * up to honour it.
 */

export type ChapterRole = "prelude" | "centerpiece" | "epilogue";

export const CHAPTER_ROLES: readonly ChapterRole[] = ["prelude", "centerpiece", "epilogue"];

export const CHAPTER_LABELS: Readonly<Record<ChapterRole, string>> = {
  prelude: "Prelude",
  centerpiece: "Centerpiece",
  epilogue: "Epilogue",
};

export interface VipPrivilege {
  readonly title: string;
  readonly detail: string;
  /** True only once the venue has agreed to honour it. */
  readonly confirmed: boolean;
}

/**
 * The moments a journey answers. VivenIQ maps a traveller's words onto one of
 * these and offers the journeys tagged with it.
 */
export type JourneyOccasion = "date" | "celebration" | "unwind" | "connoisseur" | "weekend";

export const JOURNEY_OCCASIONS: readonly JourneyOccasion[] = [
  "date",
  "celebration",
  "unwind",
  "connoisseur",
  "weekend",
];

/**
 * The transition between two acts, in minutes — enough to walk or take a short
 * cab between nearby venues, short enough that the evening keeps its thread.
 */
export const TRANSITION_MINUTES = { min: 15, max: 30 } as const;

/** How shielded a party is from the rest of the room, most open first. */
export type SeatingPrivacy = "open" | "semi-private" | "secluded" | "private";

export const SEATING_PRIVACY_LEVELS: readonly SeatingPrivacy[] = [
  "open",
  "semi-private",
  "secluded",
  "private",
];

/**
 * How an evening feels across its acts — what VivenIQ's sensory match
 * compares against a patron's Taste Genome.
 *
 * **Editorial estimates, not measurements.** Nobody has metered these rooms;
 * the figures are the curators' read of a typical evening, so the interface
 * may describe them ("conversation-quiet", "candle-dim") but must never print
 * them as a measured fact. Like privileges, the secret ritual is something the
 * traveller does, never a service a venue has agreed to provide.
 */
export interface SensoryProfile {
  /** Typical ambient level across the acts, dB(A). */
  readonly acousticDecibels: number;
  /** Typical light at the table, lux. */
  readonly lightingLux: number;
  readonly seatingPrivacy: SeatingPrivacy;
  /** How sharply the acts differ from one another, 0 (one mood) to 1 (a swing). */
  readonly sensoryContrast: number;
  /** A small, traveller-led ritual that threads the evening together. */
  readonly secretRitual: string;
}

/** Sanity bounds for an editorial estimate — outside them a value is a typo. */
export const SENSORY_BOUNDS = {
  acousticDecibels: { min: 30, max: 100 },
  lightingLux: { min: 1, max: 2000 },
} as const;

interface ChapterDefinition {
  readonly role: ChapterRole;
  readonly experienceSlug: string;
  /** Suggested start, minutes after midnight (local time). */
  readonly startMinute: number;
  readonly privilege: VipPrivilege;
}

interface JourneyDefinition {
  readonly id: string;
  readonly title: string;
  readonly mood: string;
  readonly tagline: string;
  readonly occasions: readonly JourneyOccasion[];
  readonly sensoryProfile: SensoryProfile;
  /** Two acts (prelude, centerpiece) or three (prelude, centerpiece, epilogue). */
  readonly chapters:
    | readonly [ChapterDefinition, ChapterDefinition]
    | readonly [ChapterDefinition, ChapterDefinition, ChapterDefinition];
}

/** Every pilot listing is priced in rupees (scripts/seed-pune-pilot.ts). */
export const JOURNEY_CURRENCY = "INR";

const at = (hour: number, minute = 0): number => hour * 60 + minute;

const FEATURED_DEFINITIONS: readonly JourneyDefinition[] = [
  {
    id: "nocturne-epicurean",
    title: "The Nocturne Epicurean",
    mood: "Indulgent",
    tagline:
      "From a slow single-estate pour-over to late-evening craft cocktails across the river.",
    occasions: ["connoisseur", "date"],
    sensoryProfile: {
      acousticDecibels: 68,
      lightingLux: 120,
      seatingPrivacy: "semi-private",
      sensoryContrast: 0.55,
      secretRitual: "Ask the barista which origin they would drink themselves, and order that one.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "blue-tokai-pour-over-koregaon-park",
        startMinute: at(15, 30),
        privilege: {
          title: "Brew-bar counter seating request",
          detail: "Two seats by the pour-over bar requested ahead of arrival.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "effingut-brewhouse-craft-tasting-koregaon-park",
        startMinute: at(17, 15),
        privilege: {
          title: "Quiet corner table request",
          detail: "A table away from the main speaker stack requested for flight tasting.",
          confirmed: false,
        },
      },
      {
        role: "epilogue",
        experienceSlug: "cobbler-and-crew-craft-cocktails-kalyani-nagar",
        startMinute: at(19, 45),
        privilege: {
          title: "Bar-counter seats request",
          detail: "Seats facing the cocktail station requested for your arrival window.",
          confirmed: false,
        },
      },
    ],
  },
  {
    id: "adrenaline-pulse",
    title: "The Adrenaline Pulse",
    mood: "Thrilling",
    tagline:
      "Crack the locked room in Viman Nagar, take the lanes at Amanora, then head up to the Kharadi rooftop.",
    occasions: ["celebration", "weekend"],
    sensoryProfile: {
      acousticDecibels: 82,
      lightingLux: 250,
      seatingPrivacy: "open",
      sensoryContrast: 0.8,
      secretRitual:
        "Whoever misses the final bowling frame gives the opening toast on the rooftop.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "mystery-rooms-escape-challenge-viman-nagar",
        startMinute: at(16, 30),
        privilege: {
          title: "Briefing-on-arrival request",
          detail: "Pre-registered team check-in requested so your 60-minute clock starts promptly.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "smaaash-vr-bowling-amanora",
        startMinute: at(18, 0),
        privilege: {
          title: "Adjacent bowling lane request",
          detail: "A twilight lane timing note placed with the floor desk ahead of arrival.",
          confirmed: false,
        },
      },
      {
        role: "epilogue",
        experienceSlug: "spice-factory-rooftop-kharadi",
        startMinute: at(20, 30),
        privilege: {
          title: "Open-air parapet table request",
          detail: "A table along the breeze-facing rooftop edge requested for your group.",
          confirmed: false,
        },
      },
    ],
  },
  {
    id: "mindful-sanctuary",
    title: "The Mindful Sanctuary",
    mood: "Restorative",
    tagline:
      "Whole-leaf tea under the trees, stillness in the spa suite, supper in a Kalyani Nagar garden.",
    occasions: ["unwind", "weekend"],
    sensoryProfile: {
      acousticDecibels: 42,
      lightingLux: 60,
      seatingPrivacy: "private",
      sensoryContrast: 0.25,
      secretRitual: "Leave your phone face-down from the first steep of tea until supper arrives.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "bai-mu-dan-tea-house-koregaon-park",
        startMinute: at(15, 45),
        privilege: {
          title: "Garden courtyard table request",
          detail: "A shaded outdoor courtyard table requested away from the walkway.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "conrad-spa-wellness-ritual-koregaon-park",
        startMinute: at(17, 30),
        privilege: {
          title: "Aromatherapy oil preference note",
          detail:
            "Preferred pressure and essential-oil profile shared with the spa desk in advance.",
          confirmed: false,
        },
      },
      {
        role: "epilogue",
        experienceSlug: "the-flour-works-garden-brunch-kalyani-nagar",
        startMinute: at(19, 15),
        privilege: {
          title: "Canopy corner table request",
          detail: "A quieter outdoor table under the trees requested for an unhurried supper.",
          confirmed: false,
        },
      },
    ],
  },
  {
    id: "grand-date-night",
    title: "The Grand Date Night",
    mood: "Romantic",
    tagline:
      "Golden hour under the Kalyani Nagar trees, lantern-lit courtyard dining, and skyline views above the greens.",
    occasions: ["date", "celebration"],
    sensoryProfile: {
      acousticDecibels: 62,
      lightingLux: 90,
      seatingPrivacy: "secluded",
      sensoryContrast: 0.6,
      secretRitual:
        "Trade favourite dishes across the courtyard table before heading up to the rooftop.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "the-flour-works-garden-brunch-kalyani-nagar",
        startMinute: at(16, 30),
        privilege: {
          title: "Quiet garden corner request",
          detail: "A two-top set apart under the outdoor canopy requested for late afternoon.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "malaka-spice-courtyard-koregaon-park",
        startMinute: at(19, 0),
        privilege: {
          title: "Lantern courtyard two-top request",
          detail: "Outdoor Lane 5 courtyard seating away from the main service pass requested.",
          confirmed: false,
        },
      },
      {
        role: "epilogue",
        experienceSlug: "aasmana-rooftop-lounge-ritz-carlton-pune",
        startMinute: at(21, 30),
        privilege: {
          title: "West-edge skyline table request",
          detail:
            "Golf-course-facing outdoor lounge seating requested for your late-evening arrival.",
          confirmed: false,
        },
      },
    ],
  },
];

/**
 * The signature collection. Same rules as the featured arcs: every venue is a
 * pilot listing, every price is that listing's, every privilege unconfirmed.
 */
const SIGNATURE_DEFINITIONS: readonly JourneyDefinition[] = [
  {
    id: "starlit-romance",
    title: "The Starlit Romance",
    mood: "Romantic",
    tagline:
      "Sunset pours on an eighteenth-floor rooftop, then intimate craft cocktails in Kalyani Nagar.",
    occasions: ["date", "celebration"],
    sensoryProfile: {
      acousticDecibels: 60,
      lightingLux: 40,
      seatingPrivacy: "secluded",
      sensoryContrast: 0.4,
      secretRitual: "Time the first toast to the last light fading across the golf-course canopy.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "aasmana-rooftop-lounge-ritz-carlton-pune",
        startMinute: at(18, 0),
        privilege: {
          title: "Sunset parapet two-top request",
          detail: "An open-air edge table requested for the golden-hour window.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "cobbler-and-crew-craft-cocktails-kalyani-nagar",
        startMinute: at(20, 30),
        privilege: {
          title: "Intimate booth seating request",
          detail: "A quieter two-person seating corner requested away from the entry.",
          confirmed: false,
        },
      },
    ],
  },
  {
    id: "sunset-mindfulness-supper",
    title: "The Mindful Sanctuary & Garden Supper",
    mood: "Restorative",
    tagline:
      "An aromatherapy massage in Viman Nagar followed by an unhurried garden supper under the trees.",
    occasions: ["unwind", "weekend"],
    sensoryProfile: {
      acousticDecibels: 45,
      lightingLux: 150,
      seatingPrivacy: "semi-private",
      sensoryContrast: 0.3,
      secretRitual: "Walk slowly into dinner without checking a single message after the spa.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "tattva-spa-aromatherapy-novotel-viman-nagar",
        startMinute: at(17, 15),
        privilege: {
          title: "Quiet relaxation-lounge transition request",
          detail: "Unhurried herbal-tea transition time noted with the spa reception.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "the-flour-works-garden-brunch-kalyani-nagar",
        startMinute: at(19, 0),
        privilege: {
          title: "Lantern-lit garden table request",
          detail: "An outdoor table under the trees requested away from the main doorway.",
          confirmed: false,
        },
      },
    ],
  },
  {
    id: "pune-craft-pilgrimage",
    title: "The Craft Connoisseur’s Pilgrimage",
    mood: "Connoisseur",
    tagline:
      "A freshly tapped flight in Kalyani Nagar, then hand-folded dim sum and sushi in Viman Nagar.",
    occasions: ["connoisseur", "weekend"],
    sensoryProfile: {
      acousticDecibels: 72,
      lightingLux: 110,
      seatingPrivacy: "semi-private",
      sensoryContrast: 0.45,
      secretRitual:
        "Compare tasting notes on your favourite tap while the first steamer basket arrives.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "toit-brewery-craft-tasting-kalyani-nagar",
        startMinute: at(17, 0),
        privilege: {
          title: "Upper-mezzanine table request",
          detail: "Mezzanine seating overlooking the brewhouse tanks requested for early evening.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "shizusan-dimsum-sushi-phoenix-marketcity",
        startMinute: at(19, 30),
        privilege: {
          title: "Sushi-bar sightline table request",
          detail: "Indoor booth seating near the sushi counter requested ahead of dinner.",
          confirmed: false,
        },
      },
    ],
  },
  {
    id: "adrenaline-nightlife-sprint",
    title: "The High-Octane Celebration Arc",
    mood: "Celebratory",
    tagline:
      "Arcade lanes to warm up, Brazilian churrasco skewers to refuel, and an open-air neighbourhood bar to close.",
    occasions: ["celebration", "weekend"],
    sensoryProfile: {
      acousticDecibels: 85,
      lightingLux: 180,
      seatingPrivacy: "open",
      sensoryContrast: 0.85,
      secretRitual: "The arcade high-scorer picks the first round at the alfresco bar.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "timezone-arcade-bowling-phoenix-marketcity",
        startMinute: at(17, 0),
        privilege: {
          title: "Group lane timing request",
          detail: "Preferred early-evening bowling window noted for your group arrival.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "boteco-churrasco-grill-koregaon-park",
        startMinute: at(19, 0),
        privilege: {
          title: "Terrace grill table request",
          detail: "A group table with room for table-side skewer carving requested.",
          confirmed: false,
        },
      },
      {
        role: "epilogue",
        experienceSlug: "elephant-and-co-alfresco-kalyani-nagar",
        startMinute: at(21, 30),
        privilege: {
          title: "Canopy high-table request",
          detail: "An open-air high table under the trees requested for your arrival.",
          confirmed: false,
        },
      },
    ],
  },
  {
    id: "secret-mezzanine-date",
    title: "The Intimate Date Night",
    mood: "Romantic",
    tagline:
      "From a slow pour-over in Koregaon Park to wood-fired sourdough pizza under the brewery lights.",
    occasions: ["date"],
    sensoryProfile: {
      acousticDecibels: 66,
      lightingLux: 80,
      seatingPrivacy: "secluded",
      sensoryContrast: 0.5,
      secretRitual: "Order each other's coffee without asking, then compare notes over the pizza.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "blue-tokai-pour-over-koregaon-park",
        startMinute: at(17, 0),
        privilege: {
          title: "Shaded patio two-top request",
          detail: "A quieter two-person patio table requested for the early-evening pour.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "toit-brewery-craft-tasting-kalyani-nagar",
        startMinute: at(19, 0),
        privilege: {
          title: "Upper-deck corner table request",
          detail: "A two-top on the upper deck requested clear of the ground-floor rush.",
          confirmed: false,
        },
      },
    ],
  },
  {
    id: "fast-fun-weekend",
    title: "The Twilight Bowling & Rooftop Sprint",
    mood: "Thrilling",
    tagline: "Strikes under the UV lanes at Amanora, then open-air cocktails above Kharadi.",
    occasions: ["weekend", "celebration"],
    sensoryProfile: {
      acousticDecibels: 84,
      lightingLux: 220,
      seatingPrivacy: "open",
      sensoryContrast: 0.7,
      secretRitual: "Bank your best frame's score and let the winner choose the rooftop table.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "smaaash-vr-bowling-amanora",
        startMinute: at(17, 30),
        privilege: {
          title: "Twilight lane check-in request",
          detail: "Arrival window shared ahead so your group moves straight to lane assignment.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "spice-factory-rooftop-kharadi",
        startMinute: at(20, 0),
        privilege: {
          title: "Rooftop terrace table request",
          detail: "An open-air rooftop table requested away from the main DJ console.",
          confirmed: false,
        },
      },
    ],
  },
  {
    id: "artisanal-dessert-crawl",
    title: "The European Sourdough & Korean Bingsu Walk",
    mood: "Artisanal",
    tagline:
      "European bakery classics under the Kalyani Nagar trees, then Korean shaved-ice bingsu in Magarpatta.",
    occasions: ["weekend", "unwind"],
    sensoryProfile: {
      acousticDecibels: 55,
      lightingLux: 300,
      seatingPrivacy: "open",
      sensoryContrast: 0.35,
      secretRitual:
        "Pick one savoury tart at the bakery and save every sweet craving for the bingsu.",
    },
    chapters: [
      {
        role: "prelude",
        experienceSlug: "the-flour-works-garden-brunch-kalyani-nagar",
        startMinute: at(16, 30),
        privilege: {
          title: "Garden patio seating request",
          detail:
            "An outdoor table under the trees requested for late-afternoon coffee and pastry.",
          confirmed: false,
        },
      },
      {
        role: "centerpiece",
        experienceSlug: "cafe-peter-ramen-bingsu-magarpatta",
        startMinute: at(19, 0),
        privilege: {
          title: "Quiet mezzanine booth request",
          detail: "Booth seating away from the counter queue requested for ramen and bingsu.",
          confirmed: false,
        },
      },
    ],
  },
];

export interface JourneyChapter {
  readonly role: ChapterRole;
  readonly label: string;
  readonly experienceSlug: string;
  readonly experienceTitle: string;
  readonly addressLine: string;
  /** The listing's stored pin — the companion map routes to it. */
  readonly coordinates: { readonly lat: number; readonly lng: number };
  readonly startMinute: number;
  readonly endMinute: number;
  readonly durationMinutes: number;
  /** Copied from the listing; per person, or null when venue pricing is on enquiry. */
  readonly priceMinor: number | null;
  /** Copied from the listing's curation record; 0 when none is claimed. */
  readonly timeSavedMinutes: number;
  readonly privilege: VipPrivilege;
  /** The listing's cover photograph and its alt text. */
  readonly coverImage: string;
  readonly coverAlt: string;
}

export interface Journey {
  readonly id: string;
  readonly title: string;
  readonly mood: string;
  readonly tagline: string;
  readonly occasions: readonly JourneyOccasion[];
  readonly sensoryProfile: SensoryProfile;
  /** True for the four launch arcs the home page presents. */
  readonly featured: boolean;
  /** First start to last finish, including the walks between venues. */
  readonly totalDurationMinutes: number;
  /** Sum of the chapter prices per person when all chapters are priced; null if any chapter is unpriced. */
  readonly totalPriceMinor: number | null;
  /** Sum of the chapters' curated time savings. */
  readonly timeSavedMinutes: number;
  readonly currency: string;
  readonly chapters: readonly JourneyChapter[];
  /** The centerpiece's cover photograph — the journey's face on a card. */
  readonly coverImage: string;
  readonly coverAlt: string;
}

export class JourneyDefinitionError extends Error {
  override readonly name = "JourneyDefinitionError";
}

function resolveChapter(
  journeyId: string,
  chapter: ChapterDefinition,
  catalogue: ReadonlyMap<string, PilotExperienceInput>,
): JourneyChapter {
  const listing = catalogue.get(chapter.experienceSlug);
  if (!listing) {
    throw new JourneyDefinitionError(
      `Journey "${journeyId}" names "${chapter.experienceSlug}", which is not in the catalogue.`,
    );
  }
  if (listing.basePriceMinor !== null) {
    if (!Number.isSafeInteger(listing.basePriceMinor) || listing.basePriceMinor <= 0) {
      throw new JourneyDefinitionError(
        `Journey "${journeyId}" chapter "${listing.slug}" has an invalid price.`,
      );
    }
    // A group-priced chapter cannot be summed with per-person ones without
    // knowing the party size. Refuse rather than print a misleading total.
    if (listing.pricingUnit !== "PER_PERSON") {
      throw new JourneyDefinitionError(
        `Journey "${journeyId}" chapter "${listing.slug}" is not priced per person.`,
      );
    }
  }

  return {
    role: chapter.role,
    label: CHAPTER_LABELS[chapter.role],
    experienceSlug: listing.slug,
    experienceTitle: listing.title,
    addressLine: listing.addressLine,
    coordinates: { lat: listing.latitude, lng: listing.longitude },
    startMinute: chapter.startMinute,
    endMinute: chapter.startMinute + listing.durationMinutes,
    durationMinutes: listing.durationMinutes,
    priceMinor: listing.basePriceMinor,
    timeSavedMinutes: listing.curation.timeSavedMinutes,
    privilege: chapter.privilege,
    coverImage: listing.coverImageKey,
    coverAlt: listing.altText,
  };
}

function assertSensoryProfile(journeyId: string, profile: SensoryProfile): void {
  const within = (value: number, bounds: { readonly min: number; readonly max: number }) =>
    Number.isFinite(value) && value >= bounds.min && value <= bounds.max;
  if (!within(profile.acousticDecibels, SENSORY_BOUNDS.acousticDecibels)) {
    throw new JourneyDefinitionError(`Journey "${journeyId}" has an implausible decibel level.`);
  }
  if (!within(profile.lightingLux, SENSORY_BOUNDS.lightingLux)) {
    throw new JourneyDefinitionError(`Journey "${journeyId}" has an implausible lighting level.`);
  }
  if (!within(profile.sensoryContrast, { min: 0, max: 1 })) {
    throw new JourneyDefinitionError(`Journey "${journeyId}" sensory contrast must be 0–1.`);
  }
  if (profile.secretRitual.trim().length === 0) {
    throw new JourneyDefinitionError(`Journey "${journeyId}" has no secret ritual.`);
  }
}

function resolveJourney(
  definition: JourneyDefinition,
  catalogue: ReadonlyMap<string, PilotExperienceInput>,
  featured: boolean,
): Journey {
  const chapters = definition.chapters.map((chapter) =>
    resolveChapter(definition.id, chapter, catalogue),
  );

  if (definition.occasions.length === 0) {
    throw new JourneyDefinitionError(`Journey "${definition.id}" answers no occasion.`);
  }
  assertSensoryProfile(definition.id, definition.sensoryProfile);

  chapters.forEach((chapter, index) => {
    // Acts follow the arc in order: two acts are a prelude and a centerpiece,
    // three add the epilogue. Nothing is skipped or repeated.
    if (chapter.role !== CHAPTER_ROLES[index]) {
      throw new JourneyDefinitionError(
        `Journey "${definition.id}" chapter ${index + 1} must be the ${CHAPTER_ROLES[index]}.`,
      );
    }
    const previous = chapters[index - 1];
    if (!previous) return;
    if (chapter.startMinute < previous.endMinute) {
      throw new JourneyDefinitionError(
        `Journey "${definition.id}" ${chapter.role} starts before the ${previous.role} ends.`,
      );
    }
    const transition = chapter.startMinute - previous.endMinute;
    if (transition < TRANSITION_MINUTES.min || transition > TRANSITION_MINUTES.max) {
      throw new JourneyDefinitionError(
        `Journey "${definition.id}" leaves ${transition} minutes before the ${chapter.role}; ` +
          `transitions run ${TRANSITION_MINUTES.min}–${TRANSITION_MINUTES.max}.`,
      );
    }
  });

  const first = chapters[0]!;
  const last = chapters[chapters.length - 1]!;
  const cover = chapters.find((chapter) => chapter.role === "centerpiece") ?? first;
  const totalPriceMinor = chapters.every((chapter) => chapter.priceMinor !== null)
    ? chapters.reduce((sum, chapter) => sum + (chapter.priceMinor ?? 0), 0)
    : null;

  return {
    id: definition.id,
    title: definition.title,
    mood: definition.mood,
    tagline: definition.tagline,
    occasions: definition.occasions,
    sensoryProfile: definition.sensoryProfile,
    featured,
    totalDurationMinutes: last.endMinute - first.startMinute,
    totalPriceMinor,
    timeSavedMinutes: chapters.reduce((sum, chapter) => sum + chapter.timeSavedMinutes, 0),
    currency: JOURNEY_CURRENCY,
    chapters,
    coverImage: cover.coverImage,
    coverAlt: cover.coverAlt,
  };
}

function resolveAll(
  definitions: readonly JourneyDefinition[],
  catalogue: readonly PilotExperienceInput[],
  featured: boolean,
): Journey[] {
  const bySlug = new Map(catalogue.map((listing) => [listing.slug, listing]));
  return definitions.map((definition) => resolveJourney(definition, bySlug, featured));
}

/**
 * Resolve the featured journeys against a catalogue. Throws
 * `JourneyDefinitionError` on any inconsistency — a definition error is a
 * defect, not a runtime state, and the unit suite exercises it.
 */
export function resolveJourneys(
  catalogue: readonly PilotExperienceInput[] = PILOT_EXPERIENCES,
): readonly Journey[] {
  return resolveAll(FEATURED_DEFINITIONS, catalogue, true);
}

/** Resolve the whole curated collection — featured first, then signature. */
export function resolveCuratedJourneys(
  catalogue: readonly PilotExperienceInput[] = PILOT_EXPERIENCES,
): readonly Journey[] {
  const journeys = [
    ...resolveAll(FEATURED_DEFINITIONS, catalogue, true),
    ...resolveAll(SIGNATURE_DEFINITIONS, catalogue, false),
  ];
  const ids = new Set<string>();
  for (const journey of journeys) {
    if (ids.has(journey.id)) {
      throw new JourneyDefinitionError(`Journey id "${journey.id}" is defined twice.`);
    }
    ids.add(journey.id);
  }
  return journeys;
}

let cachedCurated: readonly Journey[] | undefined;

/** The whole curated collection, resolved once per process. */
export function listCuratedJourneys(): readonly Journey[] {
  cachedCurated ??= resolveCuratedJourneys();
  return cachedCurated;
}

/** The featured launch journeys — the home page's arc picker. */
export function listJourneys(): readonly Journey[] {
  return listCuratedJourneys().filter((journey) => journey.featured);
}

/** One curated journey by id, or undefined. */
export function findJourney(id: string): Journey | undefined {
  return listCuratedJourneys().find((journey) => journey.id === id);
}
