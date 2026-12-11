/**
 * The Pune pilot catalogue (East Pune, Koregaon Park, Kalyani Nagar, Viman Nagar).
 *
 * One definition, two readers. `scripts/seed-pune-pilot.ts` writes it into
 * PostgreSQL, which is where travellers and the copilot normally read it from.
 * The discovery repository's offline fallback serves it directly when the
 * database is unreachable outside production — so a developer without a
 * running Postgres sees exactly what the seed would have published, and the two
 * cannot drift apart.
 */

import type { ExperienceCuration } from "@/modules/discovery/curation";

export const PILOT_HOST = {
  email: "pune.pilot.host@lavivenzia.com",
  displayName: "La Vivenzia Pune Curations",
  headline: "Official Pilot Curation Team for Pune",
  about:
    "Curated, editorial local experiences and urban retreats across East Pune, Koregaon Park, Kalyani Nagar, and Viman Nagar.",
  city: "Pune",
  region: "Maharashtra",
  country: "IN",
} as const;

/** Every pilot listing is offered in these languages. */
export const PILOT_LANGUAGES: readonly string[] = ["en", "hi", "mr"];

export interface PilotExperienceInput {
  slug: string;
  title: string;
  summary: string;
  description: string;
  categoryKey: string;
  addressLine: string;
  city: string;
  region: string;
  postalCode: string;
  latitude: number;
  longitude: number;
  durationMinutes: number;
  minGuests: number;
  maxGuests: number;
  /** Verified price in minor units (paise), or null while Pune venue pricing is pending verification. */
  basePriceMinor: number | null;
  pricingUnit: "PER_PERSON" | "PER_GROUP";
  inclusions: string[];
  exclusions: string[];
  guestNotes: string;
  /**
   * Editorial layer: concierge coordination notes, insider timing advice and
   * the mood track. Not seeded into PostgreSQL — the discovery repositories
   * overlay it by slug (see `pilotCurationFor`), so editing copy needs no migration.
   */
  curation: ExperienceCuration;
  coverImageKey: string;
  altText: string;
}

export const PILOT_EXPERIENCES: readonly PilotExperienceInput[] = [
  // ── Zone 1: East Pune (Amanora, Magarpatta, Kharadi) ──────────────────────
  {
    slug: "smaaash-vr-bowling-amanora",
    title: "Smaaash Arena: Twilight Bowling, VR Simulators & Arcade Gaming",
    summary:
      "High-energy indoor gaming hub at Amanora Mall featuring UV twilight bowling lanes, cricket simulators, and VR attractions.",
    description:
      "Step into East Pune's indoor gaming arena on the first floor of Amanora Mall's East Block. Take on friends across UV-lit twilight bowling lanes, face virtual deliveries in the 360-degree cricket simulator, and explore immersive VR attractions and arcade classics in one energetic session.",
    categoryKey: "adventure",
    addressLine: "1st Floor, East Block, Amanora Mall, Amanora Park Town, Hadapsar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411028",
    latitude: 18.518012,
    longitude: 73.934521,
    durationMinutes: 120,
    minGuests: 1,
    maxGuests: 10,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: [
      "Access to twilight bowling and VR arcade booking coordination",
      "Suggested game sequence tailored to your party size",
    ],
    exclusions: ["Individual game card top-ups, food, and beverages billed directly by the venue"],
    guestNotes:
      "Socks are mandatory for bowling shoe rental. Dynamic weekday and weekend lane tariffs apply directly at the venue counter or official booking portal.",
    curation: {
      curationTrack: "HIGH_OCTANE_NIGHTLIFE",
      vipPerks: [
        "Concierge slot-timing guidance to avoid weekend counter bottlenecks",
        "Recommended lane-zone preference noted on your booking request",
      ],
      curatorSecret:
        "Aim for an 8:00 PM weekday slot when family arcade traffic thins out, and request the far-end bowling lanes away from the main arcade entrance.",
      timeSavedMinutes: 35,
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1538388149542-5e24932d11a8?auto=format&fit=crop&w=1600&q=80",
    altText: "Neon twilight bowling lanes and VR arcade floor at Smaaash Amanora Mall",
  },
  {
    slug: "cafe-peter-ramen-bingsu-magarpatta",
    title: "Café Peter: Korean Ramen Bowls, Shaved-Ice Bingsu & All-Day Café",
    summary:
      "Cozy all-day café in Cybercity Magarpatta known for comforting Korean ramen bowls, snowflake bingsu desserts, and specialty coffee.",
    description:
      "Tucked inside Cybercity at Magarpatta City, Café Peter pairs relaxed work-friendly seating with an upbeat Indo-Korean and continental café menu. Settle in for steaming bowls of spicy or miso ramen, specialty espresso pours, and towering shaved-ice milk bingsu topped with fresh fruit and condensed milk.",
    categoryKey: "culinary",
    addressLine:
      "Shop No. 102, 1st Floor, Yummy Tummy Food Court, Near Principal Tower, Cybercity, Magarpatta City, Hadapsar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411013",
    latitude: 18.5142,
    longitude: 73.9276,
    durationMinutes: 90,
    minGuests: 1,
    maxGuests: 6,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Editorial dining itinerary guidance and seating timing recommendations"],
    exclusions: ["À la carte food and beverages settled directly at the café"],
    guestNotes:
      "Walk-in friendly all day. Mid-afternoon hours between 3:00 PM and 5:30 PM are the calmest outside the Cybercity office lunch rush.",
    curation: {
      curationTrack: "ARTISANAL_FOCUS",
      vipPerks: [
        "Off-peak arrival window coordinated around Cybercity lunch rushes",
        "Quiet corner table preference noted when submitting a group request",
      ],
      curatorSecret:
        "Place your bingsu order alongside your ramen rather than after — the shaved-ice bowl takes longest to assemble and lands right as savoury bowls finish.",
      timeSavedMinutes: 20,
      curatedPairing: "Spicy Korean ramen bowl followed by a shared mango bingsu",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1569718212165-3a8278d5f624?auto=format&fit=crop&w=1600&q=80",
    altText: "Steaming Korean ramen bowl and café table spread at Café Peter Magarpatta",
  },
  {
    slug: "spice-factory-rooftop-kharadi",
    title: "Spice Factory: Open-Air Rooftop Lounge & Evening Cocktails (Kharadi)",
    summary:
      "Breezy open-air rooftop lounge in Kharadi serving North Indian and Asian small plates, house cocktails, and skyline evening views.",
    description:
      "Perched on the third floor of Goodwill Landmark along Kharadi Main Road, Spice Factory offers an open-air terrace setting built for unhurried sundowners and lively group dinners. Share tandoori platters, multi-cuisine mains, and house cocktails as evening lights come up across East Pune's IT corridor.",
    categoryKey: "celebrations",
    addressLine:
      "3rd Floor, Goodwill Landmark, Above ICICI Bank & SBI Bank, Kharadi Main Road, Kharadi",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411014",
    latitude: 18.5515,
    longitude: 73.9348,
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 8,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Concierge table-request coordination and golden-hour arrival timing guidance"],
    exclusions: ["À la carte food, cocktails, and taxes billed directly by the restaurant"],
    guestNotes:
      "Smart casual attire recommended for weekend evenings. Terrace seating is weather permitting, with covered lounge tables available year-round.",
    curation: {
      curationTrack: "ALFRESCO_SUNDOWNER",
      vipPerks: [
        "Outer-terrace seating preference noted on your concierge booking request",
        "Golden-hour arrival timing matched to sunset over the Kharadi skyline",
      ],
      curatorSecret:
        "Arrive between 6:30 PM and 7:00 PM to request the outer parapet tables — you catch the evening breeze well before the 8:30 PM dinner crowd builds.",
      timeSavedMinutes: 35,
      curatedPairing: "Charcoal-grilled tandoori starters paired with a citrus house cooler",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1533105079780-92b9be482077?auto=format&fit=crop&w=1600&q=80",
    altText: "Open-air rooftop dining terrace illuminated at dusk at Spice Factory Kharadi",
  },

  // ── Zone 2: Koregaon Park ─────────────────────────────────────────────────
  {
    slug: "effingut-brewhouse-craft-tasting-koregaon-park",
    title: "Effingut Brewhouse: Flagship Craft Beer Flights & Gastropub Dining",
    summary:
      "Pune's iconic Lane 6 Koregaon Park microbrewery pouring rotating small-batch craft ales, ciders, and hearty gastropub plates.",
    description:
      "Settle into the warm wood-and-brick taproom of Effingut's flagship Koregaon Park brewpub on Lane 6. Explore rotating taps spanning cloudy Hefeweizens, crisp apple ciders, dark stouts, and bold India Pale Ales alongside gastropub bar plates in one of Pune's liveliest craft-beer institutions.",
    categoryKey: "culinary",
    addressLine: "No. 21/A, Plot No. 389, Serene Bay, Lane Number 6, Koregaon Park",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411001",
    latitude: 18.5362,
    longitude: 73.8981,
    durationMinutes: 120,
    minGuests: 1,
    maxGuests: 8,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Editorial taproom flight guide and concierge table-request coordination"],
    exclusions: ["Craft beer flights, pints, food, and taxes settled directly at the brewpub"],
    guestNotes:
      "Valid government ID confirming legal drinking age (21+ for beer in Maharashtra) is required for alcoholic pours.",
    curation: {
      curationTrack: "CONNOISSEUR",
      vipPerks: [
        "Early-evening seating window coordinated before Lane 6 weekend waitlists",
        "Curated tasting-order notes from lightest wheat brew to seasonal IPA",
      ],
      curatorSecret:
        "Reach Lane 6 by 7:15 PM on Fridays or Saturdays and ask to sample the rotating seasonal cider or experimental tap before ordering full pints.",
      timeSavedMinutes: 40,
      curatedPairing: "House Hefeweizen or dry apple cider paired with spiced gastropub bites",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1514933651103-005eec06c04b?auto=format&fit=crop&w=1600&q=80",
    altText: "Artisanal craft beer tasting glasses on a wooden counter at Effingut Koregaon Park",
  },
  {
    slug: "malaka-spice-courtyard-koregaon-park",
    title: "Malaka Spice: Leafy Courtyard Southeast Asian Dining (Koregaon Park)",
    summary:
      "Beloved Lane 5 Koregaon Park garden-courtyard restaurant celebrating Southeast Asian flavours, farm-inspired plates, and art-filled alfresco tables.",
    description:
      "Beneath a leafy canopy on Lane 5 in Koregaon Park, Malaka Spice has defined unhurried Southeast Asian dining in Pune for decades. Gather around lantern-lit garden tables for fragrant Thai, Malaysian, Vietnamese, and Burmese dishes crafted with fresh herbs, house curry pastes, and vibrant regional produce.",
    categoryKey: "culinary",
    addressLine: "Lane No. 5, North Main Road, Opposite Oxford Properties, Koregaon Park",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411001",
    latitude: 18.5371,
    longitude: 73.8939,
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 10,
    basePriceMinor: null,
    pricingUnit: "PER_GROUP",
    inclusions: ["Outdoor garden-courtyard seating request and multi-course ordering guidance"],
    exclusions: ["À la carte Southeast Asian dishes and beverages billed directly at the venue"],
    guestNotes:
      "Advance table reservations are strongly advised on weekend evenings when the Lane 5 outdoor courtyard fills early.",
    curation: {
      curationTrack: "ALFRESCO_SUNDOWNER",
      vipPerks: [
        "Shaded outdoor courtyard table preference noted on your reservation request",
        "Paced sharing-menu recommendations suited to your party's spice comfort",
      ],
      curatorSecret:
        "Request a table in the inner tree-shaded garden section around 7:00 PM — it stays conversation-quiet and distanced from the street-side entry.",
      timeSavedMinutes: 35,
      curatedPairing:
        "Crispy Top Hats and lotus stem starters with a kaffir-lime lemongrass cooler",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1555396273-367ea4eb4db5?auto=format&fit=crop&w=1600&q=80",
    altText: "Lantern-lit leafy outdoor garden dining courtyard at Malaka Spice Koregaon Park",
  },
  {
    slug: "blue-tokai-pour-over-koregaon-park",
    title: "Blue Tokai Coffee Roasters: Single-Estate Pour-Over & Slow Café Hour",
    summary:
      "Specialty Indian single-origin coffee roastery on Lane 5, Koregaon Park offering manual pour-overs, cold brews, and artisanal bakes.",
    description:
      "Step off leafy Lane 5 in Koregaon Park into the calm aroma of freshly roasted Indian estate Arabica at Blue Tokai Coffee Roasters. Explore clean manual extractions — from V60 pour-overs to chilled single-origin brews — alongside flaky viennoiserie in a sunlit neighbourhood café.",
    categoryKey: "culinary",
    addressLine:
      "Plot No. 334/335, Sr No. 31/2, Ashok Chakra Society, Lane Number 5, Koregaon Park",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411001",
    latitude: 18.5368,
    longitude: 73.8945,
    durationMinutes: 90,
    minGuests: 1,
    maxGuests: 4,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Editorial single-estate roast selection guide and quiet-hour timing advice"],
    exclusions: [
      "Pour-over coffees, bakery items, and retail bean bags billed directly at the café",
    ],
    guestNotes:
      "Seating is first-come at the café. Weekday mornings (8:30–11:00 AM) and mid-afternoons (3:30–5:30 PM) offer the calmest tables.",
    curation: {
      curationTrack: "ARTISANAL_FOCUS",
      vipPerks: [
        "Quiet-window scheduling tailored for slow conversation or focused reading",
        "Roast-profile notes matching fruit-forward vs. chocolatey Indian estates",
      ],
      curatorSecret:
        "Visit between 4:00 PM and 5:30 PM on Lane 5 and ask the barista which seasonal single-estate light roast is currently dialled in for hot V60 pour-over.",
      timeSavedMinutes: 20,
      curatedPairing:
        "Hot single-estate V60 pour-over alongside a flaky butter or almond croissant",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1495474472287-4d71bcdd2085?auto=format&fit=crop&w=1600&q=80",
    altText: "Barista pouring hot water over single-origin coffee grounds in a glass V60 brewer",
  },
  {
    slug: "bai-mu-dan-tea-house-koregaon-park",
    title: "Bai Mu Dan: Mindful Garden Tea House & Wholesome Kitchen (Lane 1 KP)",
    summary:
      "Tranquil tea house inside Sunderban Resort & Spa on Lane 1, Koregaon Park serving Japanese green teas, matcha, and nourish bowls.",
    description:
      "Nestled inside the tree-shaded grounds of Sunderban Resort & Spa on Lane 1 in Koregaon Park, Bai Mu Dan is a serene sanctuary away from city noise. Linger over ceremonial matcha, Japanese sencha and genmaicha infusions, specialty espresso, and wholesome nourish bowls beneath dappled greenery.",
    categoryKey: "wellness",
    addressLine: "Sunderban Resort & Spa, Plot No. 19, Lane No. 1, Koregaon Park",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411001",
    latitude: 18.5385,
    longitude: 73.8868,
    durationMinutes: 90,
    minGuests: 1,
    maxGuests: 6,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Editorial tea-pairing notes and serene courtyard timing guidance"],
    exclusions: ["À la carte teas, coffees, bowls, and desserts settled directly at the café"],
    guestNotes:
      "Closes at 9:30 PM daily. Outdoor garden tables are shaded and peaceful throughout late morning and late-afternoon tea hours.",
    curation: {
      curationTrack: "MINDFUL_WELLNESS",
      vipPerks: [
        "Courtyard patio seating preference noted for unhurried afternoon tea",
        "Mindful itinerary pacing connecting Lane 1 tea time with nearby wellness stops",
      ],
      curatorSecret:
        "Choose a patio table under the courtyard trees between 4:30 PM and 6:00 PM — the Lane 1 enclave stays remarkably still as afternoon light filters through.",
      timeSavedMinutes: 25,
      curatedPairing: "Steamed Japanese Sencha or Hojicha latte paired with a quinoa falafel bowl",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1544787219-7f47ccb76574?auto=format&fit=crop&w=1600&q=80",
    altText: "Artisanal green tea infusion and ceramic cups in a tranquil garden courtyard",
  },
  {
    slug: "conrad-spa-wellness-ritual-koregaon-park",
    title: "Conrad Spa: 75-Minute Holistic Herbal Poultice & Restorative Ritual",
    summary:
      "Five-star wellness sanctuary at Conrad Pune offering warm herbal poultice therapy, Ayurvedic bodywork, and serene relaxation lounges.",
    description:
      "Retreat to Level 2 of Conrad Pune on Mangaldas Road bordering Koregaon Park for a deeply restorative five-star spa ritual. Warm botanical herbal poultices and measured therapeutic strokes release deep muscular tension in a tranquil private treatment suite designed for unhurried stillness.",
    categoryKey: "wellness",
    addressLine: "Level 2, Conrad Pune, 7 Mangaldas Road, Koregaon Park Annex",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411001",
    latitude: 18.5355,
    longitude: 73.8836,
    durationMinutes: 75,
    minGuests: 1,
    maxGuests: 2,
    basePriceMinor: 695000,
    pricingUnit: "PER_PERSON",
    inclusions: [
      "75-minute Hot Herbal Poultice / Compress spa therapy (published single-guest base tariff)",
      "Pre-treatment consultation and quiet relaxation lounge access",
    ],
    exclusions: ["Applicable government taxes, salon services, and extended multi-hour packages"],
    guestNotes:
      "Advance appointment reservation is required. Arrive 20 minutes prior to your scheduled therapy to complete intake and settle in calmly.",
    curation: {
      curationTrack: "MINDFUL_WELLNESS",
      vipPerks: [
        "Advance appointment window coordinated for unhurried pre-therapy relaxation",
        "Pressure and therapy preference noted on your concierge booking request",
      ],
      curatorSecret:
        "Schedule a late-morning or mid-afternoon weekday appointment and arrive 20 minutes early so the transition into the treatment suite feels completely unhurried.",
      timeSavedMinutes: 40,
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1544161515-4ab6ce6db874?auto=format&fit=crop&w=1600&q=80",
    altText: "Serene luxury hotel spa suite with warm herbal compresses and soft ambient light",
  },
  {
    slug: "boteco-churrasco-grill-koregaon-park",
    title: "Boteco — Restaurante Brasileiro: Brazilian Churrasco Grill & Tapas Bar",
    summary:
      "Authentic Brazilian churrascaria and tapas bar on Lane 7, Koregaon Park serving flame-grilled skewers, steaks, and South American cocktails.",
    description:
      "Experience authentic South American fire-grilling at Boteco on Lane 7 in Koregaon Park. Known for Brazilian churrasco meats carved off skewers, prime steaks, handcrafted tapas, and vibrant citrus-led cocktails, Boteco brings warm Latin hospitality to Pune's culinary heart.",
    categoryKey: "culinary",
    addressLine: "302, Power Plaza, Lane Number 7, Above SBI Bank, Koregaon Park",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411001",
    latitude: 18.5354,
    longitude: 73.9004,
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 10,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Concierge reservation timing and Brazilian grill menu recommendations"],
    exclusions: [
      "À la carte steaks, tapas, weekend churrasco menus, and drinks billed by the restaurant",
    ],
    guestNotes:
      "Weekend lunch churrasco sessions and Friday–Saturday dinners draw high demand; advance table booking is recommended.",
    curation: {
      curationTrack: "CONNOISSEUR",
      vipPerks: [
        "Weekend lunch vs. evening grill seating advice matched to your group's appetite",
        "Table-placement preference noted on your concierge reservation request",
      ],
      curatorSecret:
        "Book ahead for a 7:30 PM dinner seating or inquire early in the week about Saturday and Sunday afternoon churrasco availability before prime tables fill.",
      timeSavedMinutes: 35,
      curatedPairing: "Flame-grilled Brazilian skewers paired with a classic lime caipirinha",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1555939594-58d7cb561ad1?auto=format&fit=crop&w=1600&q=80",
    altText: "Sizzling Brazilian flame-grilled skewers and artisan steak platter at Boteco Pune",
  },

  // ── Zone 3: Kalyani Nagar & Airport Road Corridor ─────────────────────────
  {
    slug: "toit-brewery-craft-tasting-kalyani-nagar",
    title: "Toit Brewery: Flagship Craft Beer Sampler & Wood-Fired Sourdough Pizza",
    summary:
      "Celebrated Kalyani Nagar microbrewery pouring house-brewed Belgian wits, IPAs, and stouts alongside blistered wood-fired sourdough pizzas.",
    description:
      "Immerse yourself in Pune's craft-brewing culture at Toit in Kalyani Nagar. Sample fresh house-brewed ales — from the signature Tint-In-Wit Belgian witbier and Basmati Blonde to rich Nitro Stout — paired with hand-tossed sourdough pizzas baked in a blazing wood-fired brick oven.",
    categoryKey: "culinary",
    addressLine: "Metro Traders Compound, Near Bishop's Co-Ed School, East Avenue, Kalyani Nagar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411006",
    latitude: 18.553466,
    longitude: 73.905882,
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 10,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Editorial taproom flight-and-pizza pairing notes and arrival timing guidance"],
    exclusions: [
      "Craft beer samplers, pints, wood-fired pizzas, and taxes billed directly at Toit",
    ],
    guestNotes:
      "Valid government photo ID confirming legal drinking age (21+) is required for alcoholic beverages. Peak weekend evenings frequently carry walk-in queues after 8:00 PM.",
    curation: {
      curationTrack: "CONNOISSEUR",
      vipPerks: [
        "Pre-rush arrival timing planned to minimize weekend taproom door waits",
        "Upper-deck conversational seating preference noted where reservations apply",
      ],
      curatorSecret:
        "Arrive between 6:30 PM and 7:15 PM and head for the upper deck — you get evening air and conversational acoustics before the ground floor surges after 9:00 PM.",
      timeSavedMinutes: 45,
      curatedPairing: "Tint-In-Wit Belgian witbier with a wood-fired Tartufo mushroom pizza",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1575037614876-c38a4d44f5b8?auto=format&fit=crop&w=1600&q=80",
    altText: "Craft beer sampler flight and wood-fired sourdough pizza at Toit Kalyani Nagar",
  },
  {
    slug: "the-flour-works-garden-brunch-kalyani-nagar",
    title: "The Flour Works: Artisanal Sourdough Bistro & Leafy Garden Dining",
    summary:
      "Flagship European bistro on North Avenue, Kalyani Nagar celebrated for slow-fermented sourdough tartines, all-day brunch, and shaded patio tables.",
    description:
      "A cornerstone of Kalyani Nagar's café culture on North Avenue, The Flour Works pairs classic European baking with breezy tree-lined patio dining. Linger over slow-fermented sourdough toasts, hearty breakfast platters, handmade pastas, and rich house hot chocolate from morning through evening.",
    categoryKey: "culinary",
    addressLine:
      "Nirvana Commercial, 3, Ground & 1st Floor, North Avenue, Near ICICI Bank, Kalyani Nagar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411014",
    latitude: 18.5488,
    longitude: 73.9024,
    durationMinutes: 120,
    minGuests: 1,
    maxGuests: 6,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Outdoor patio timing guidance and artisanal sourdough menu recommendations"],
    exclusions: [
      "À la carte brunch dishes, bakery loaves, and beverages billed directly by the bistro",
    ],
    guestNotes:
      "Pet-friendly outdoor seating area. Sunday late mornings see brisk walk-in demand; arriving before 10:00 AM or for early supper avoids waitlists.",
    curation: {
      curationTrack: "ARTISANAL_FOCUS",
      vipPerks: [
        "Shaded garden-patio seating preference noted on your concierge table request",
        "Timing guidance avoiding the peak Sunday 11:00 AM walk-in queue",
      ],
      curatorSecret:
        "Take an outdoor North Avenue patio table before 10:00 AM or around 5:30 PM when the avenue quietens down and fresh sourdough batches come out of the kitchen.",
      timeSavedMinutes: 30,
      curatedPairing: "Avocado loaded sourdough toast paired with signature Belgian hot chocolate",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?auto=format&fit=crop&w=1600&q=80",
    altText: "Shaded European bistro garden table with sourdough brunch plates in Kalyani Nagar",
  },
  {
    slug: "cobbler-and-crew-craft-cocktails-kalyani-nagar",
    title: "Cobbler & Crew: Technique-Driven Craft Mixology & Contemporary Plates",
    summary:
      "Acclaimed cocktail bar opposite Jogger's Park in Kalyani Nagar crafting inventive spirit-forward signatures and refined bar plates.",
    description:
      "Set opposite Jogger's Park on North Avenue in Kalyani Nagar, Cobbler & Crew is one of India's most celebrated cocktail rooms. Watch bartenders build clarified, infused, and technique-led signature cocktails alongside thoughtful contemporary small plates in an intimate, design-forward room.",
    categoryKey: "celebrations",
    addressLine: "Ground Floor, Barons Club, North Avenue, Opposite Jogger's Park, Kalyani Nagar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411006",
    latitude: 18.5497,
    longitude: 73.9029,
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 6,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Concierge evening seating request and craft-cocktail flight ordering notes"],
    exclusions: [
      "Signature cocktails, spirits, small plates, and taxes billed directly at the bar",
    ],
    guestNotes:
      "Smart evening attire recommended; legal drinking age rules apply. Advance reservations are strongly recommended on Friday and Saturday nights.",
    curation: {
      curationTrack: "CONNOISSEUR",
      vipPerks: [
        "Bar-counter vs. intimate booth seating preference noted on your request",
        "Early-evening mixology window planned before late-night room volume rises",
      ],
      curatorSecret:
        "Request seats near the main cocktail station between 7:30 PM and 8:30 PM — the bartenders have time to walk you through house infusions before peak service.",
      timeSavedMinutes: 40,
      curatedPairing: "Clarified botanical signature cocktail paired with gourmet bar small plates",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1572116469696-31de0f17cc34?auto=format&fit=crop&w=1600&q=80",
    altText: "Bartender crafting an artisanal cocktail under warm lighting at Cobbler & Crew",
  },
  {
    slug: "elephant-and-co-alfresco-kalyani-nagar",
    title: "Elephant & Co. (ECO): Open-Air Courtyard Sundowners & Gastropub Bites",
    summary:
      "Relaxed neighbourhood courtyard gastropub in Kalyani Nagar serving botanical gin pours, house cocktails, and Asian-fusion small plates.",
    description:
      "With its breezy open-air courtyard in Kalyani Nagar's Metro Traders Compound, Elephant & Co. captures Pune's effortless neighbourhood gastropub spirit. Gather under string-lit trees for refreshing gin tonics, tropical cocktails, fusion tacos, and shareable comfort plates from dusk into the evening.",
    categoryKey: "culinary",
    addressLine: "Pushpak Society, Metro Traders Compound, Plot No. 88, Kalyani Nagar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411006",
    latitude: 18.5526,
    longitude: 73.9052,
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 10,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: [
      "Alfresco courtyard timing guidance and concierge group-table request coordination",
    ],
    exclusions: ["Drinks, gastropub plates, and taxes settled directly at the venue"],
    guestNotes:
      "Legal drinking age applies for alcoholic beverages. Early evening sundowner hours are noticeably calmer than late Friday–Saturday DJ sets.",
    curation: {
      curationTrack: "ALFRESCO_SUNDOWNER",
      vipPerks: [
        "Open-air courtyard seating preference noted on your concierge request",
        "Sundowner timing aligned for easy walkable transitions within Kalyani Nagar",
      ],
      curatorSecret:
        "Settle into the outdoor courtyard between 6:15 PM and 7:30 PM when the trees catch the evening breeze and the playlist stays at easy conversation level.",
      timeSavedMinutes: 30,
      curatedPairing: "Botanical gin spritz paired with crispy Asian-fusion tacos",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1535958636474-b021ee887b13?auto=format&fit=crop&w=1600&q=80",
    altText: "String-lit open-air gastropub courtyard tables at Elephant & Co. Kalyani Nagar",
  },
  {
    slug: "aasmana-rooftop-lounge-ritz-carlton-pune",
    title: "Aasmana at The Ritz-Carlton: 18th-Floor Skyline Rooftop & Modern Indian",
    summary:
      "Elevated 18th-floor rooftop lounge at The Ritz-Carlton, Pune offering panoramic golf-course views, barrel-aged cocktails, and progressive Indian plates.",
    description:
      "High on the 18th floor of The Ritz-Carlton, Pune overlooking the lush Poona Club Golf Course, Aasmana delivers one of the city's most striking open-air evening settings. Savour progressive Indian small plates, tandoor specialities, and barrel-aged signature cocktails as twilight settles across the skyline.",
    categoryKey: "celebrations",
    addressLine: "18th Floor, The Ritz-Carlton, Pune, Golf Course Square, Airport Road, Yerwada",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411006",
    latitude: 18.5549,
    longitude: 73.8931,
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 8,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: ["Concierge skyline-table request coordination and sunset arrival timing notes"],
    exclusions: [
      "Signature cocktails, wines, modern Indian plates, and hotel taxes billed directly",
    ],
    guestNotes:
      "Opens at 6:00 PM daily. Smart casual / evening dress code and 21+ age policy enforced by the hotel lounge; prior reservation is essential.",
    curation: {
      curationTrack: "ALFRESCO_SUNDOWNER",
      vipPerks: [
        "Golf-course-facing terrace table preference requested ahead of arrival",
        "Opening-hour sunset timing planned before peak evening lounge occupancy",
      ],
      curatorSecret:
        "Book right at 6:15 PM opening to claim a west-facing terrace table overlooking the golf course greens as the last daylight fades into city lights.",
      timeSavedMinutes: 45,
      curatedPairing:
        "Barrel-aged Negroni or botanical punch with progressive tandoor small plates",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1514362545857-3bc16c4c7d1b?auto=format&fit=crop&w=1600&q=80",
    altText: "Luxury high-rise rooftop cocktail lounge overlooking city lights at dusk",
  },

  // ── Zone 4: Viman Nagar ───────────────────────────────────────────────────
  {
    slug: "hyatt-regency-pune-14-brunch-viman-nagar",
    title: "Pune 14 at Hyatt Regency: Crossover Sunday Brunch & Live Culinary Stations",
    summary:
      "Five-star Sunday brunch at Pune 14 inside Hyatt Regency Pune, Viman Nagar featuring live global cooking counters and artisanal desserts.",
    description:
      "Spend an unhurried Sunday afternoon at Pune 14, the signature all-day dining room inside Hyatt Regency Pune & Residences in Viman Nagar. Explore live Asian, Mediterranean, and Indian culinary stations, wood-fired breads, and handcrafted patisserie spreads in a sunlit five-star hotel dining room.",
    categoryKey: "culinary",
    addressLine:
      "Pune 14, Hyatt Regency Pune & Residences, Weikfield IT Park, Nagar Road, Viman Nagar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411014",
    latitude: 18.5594209,
    longitude: 73.9120476,
    durationMinutes: 150,
    minGuests: 1,
    maxGuests: 8,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: [
      "Concierge Sunday brunch table-request coordination and live-counter timing notes",
    ],
    exclusions: [
      "Non-alcoholic or alcoholic Sunday brunch buffet packages and taxes billed by the hotel",
    ],
    guestNotes:
      "Sunday Brunch runs from 1:00 PM to 4:00 PM. Smart casual attire recommended; seasonal brunch package tariffs are confirmed directly with Hyatt Regency Pune.",
    curation: {
      curationTrack: "ALFRESCO_SUNDOWNER",
      vipPerks: [
        "1:00 PM opening-wave seating request noted for uncrowded live-station access",
        "Daylight window-side table preference included with your concierge inquiry",
      ],
      curatorSecret:
        "Arrive right at the 1:00 PM brunch opening and start at the live grill and Asian wok stations before the 2:00 PM family rush builds across the room.",
      timeSavedMinutes: 40,
      curatedPairing: "Fresh live-grill mains paired with seasonal fruit coolers",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1540541338287-41700207dee6?auto=format&fit=crop&w=1600&q=80",
    altText: "Sunlit five-star hotel dining room and gourmet brunch spread at Hyatt Regency Pune",
  },
  {
    slug: "shizusan-dimsum-sushi-phoenix-marketcity",
    title: "Shizusan Shophouse & Bar: Handcrafted Dim Sum & Sushi (Phoenix Marketcity)",
    summary:
      "1920s-inspired Southeast Asian shophouse at Phoenix Marketcity, Viman Nagar serving pleated dim sum baskets, sushi rolls, and Asian cocktails.",
    description:
      "Step inside the atmospheric shophouse interiors of Shizusan on the Upper Ground Floor of Phoenix Marketcity, Viman Nagar. Share steaming bamboo baskets of translucent dim sums, freshly rolled maki and nigiri sushi, wok-tossed Asian mains, and fragrant jasmine tea or Tokyo-inspired cocktails.",
    categoryKey: "culinary",
    addressLine: "Upper Ground Floor (UG-65), Phoenix Marketcity, Nagar Road, Viman Nagar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411014",
    latitude: 18.5623075,
    longitude: 73.9166721,
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 6,
    basePriceMinor: null,
    pricingUnit: "PER_GROUP",
    inclusions: ["Concierge booth-seating request and Pan-Asian sharing-menu curation notes"],
    exclusions: ["À la carte dim sum, sushi, drinks, taxes, and mall parking fees"],
    guestNotes:
      "Notify servers directly of seafood, soy, or gluten allergies before ordering. Weekend dinner queues build quickly inside Phoenix Marketcity after 8:00 PM.",
    curation: {
      curationTrack: "CONNOISSEUR",
      vipPerks: [
        "Booth seating near the open dim sum kitchen requested ahead of arrival",
        "Pre-peak mall arrival window coordinated to bypass 8:00 PM dinner queues",
      ],
      curatorSecret:
        "Ask for a booth beside the open dim sum pass before 7:30 PM — you watch the dumplings pleated to order and avoid the main mall corridor bustle.",
      timeSavedMinutes: 35,
      curatedPairing: "Steamed dim sum basket and aburi nigiri paired with warm jasmine tea",
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1563245372-f21724e3856d?auto=format&fit=crop&w=1600&q=80",
    altText: "Steaming bamboo dim sum basket and handcrafted sushi platter at Shizusan",
  },
  {
    slug: "tattva-spa-aromatherapy-novotel-viman-nagar",
    title: "Tattva Wellness Spa at Novotel: 60-Minute Swedish & Abhyanga Therapy",
    summary:
      "Calm hotel wellness retreat inside Novotel Pune, Viman Nagar offering classic Swedish and Abhyanga massages with steam and shower access.",
    description:
      "Unwind inside Tattva Wellness Spa at Novotel Pune on Nagar Road in Viman Nagar. Begin with a calming welcome foot-cleansing ritual before a 60-minute full-body Swedish or traditional Abhyanga oil massage in a quiet private therapy room equipped with attached steam and shower amenities.",
    categoryKey: "wellness",
    addressLine:
      "Tattva Wellness Spa, Novotel Pune Nagar Road, Weikfield IT Citi Info Park, Sakore Nagar, Viman Nagar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411014",
    latitude: 18.5608,
    longitude: 73.9135,
    durationMinutes: 75,
    minGuests: 1,
    maxGuests: 2,
    basePriceMinor: 364000,
    pricingUnit: "PER_PERSON",
    inclusions: [
      "60-minute single-guest Swedish or Abhyanga full-body massage (published base tariff)",
      "Welcome foot-cleansing ritual plus private room steam and shower time (75 min total)",
    ],
    exclusions: ["Applicable government taxes, 90-minute upgrades, and couples-package surcharges"],
    guestNotes:
      "Open daily 10:00 AM to 8:00 PM. Please arrive 15 minutes early and share any injury history or pressure preferences with your therapist before starting.",
    curation: {
      curationTrack: "MINDFUL_WELLNESS",
      vipPerks: [
        "Daytime quiet-wing appointment timing coordinated well ahead of the 8:00 PM close",
        "Therapy style and pressure notes shared with your booking inquiry",
      ],
      curatorSecret:
        "Book an 11:00 AM or 2:30 PM weekday slot when the hotel wing is at its quietest, leaving unhurried time for the steam ritual after your 60-minute massage.",
      timeSavedMinutes: 35,
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1600334089648-b0d9d3028eb2?auto=format&fit=crop&w=1600&q=80",
    altText: "Peaceful aromatherapy massage room with warm towels and botanical oils at Tattva Spa",
  },
  {
    slug: "timezone-arcade-bowling-phoenix-marketcity",
    title: "Timezone Phoenix Avenue of Stars: Bowling, VR & High-Score Arcade",
    summary:
      "Vibrant indoor entertainment arena at Phoenix Marketcity, Viman Nagar featuring ten-pin bowling, VR rides, bumper cars, and arcade classics.",
    description:
      "Kick off a playful afternoon or pre-dinner warm-up at Timezone Phoenix Avenue of Stars inside Phoenix Marketcity, Viman Nagar. Tap through competitive arcade cabinets, VR simulator rides, bumper cars, and bowling lanes using Timezone's Powercard system under one roof.",
    categoryKey: "adventure",
    addressLine:
      "Phoenix Avenue of Stars, Lower Ground Floor, Phoenix Marketcity, Viman Nagar Road, Viman Nagar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411014",
    latitude: 18.5621,
    longitude: 73.9169,
    durationMinutes: 90,
    minGuests: 2,
    maxGuests: 12,
    basePriceMinor: null,
    pricingUnit: "PER_PERSON",
    inclusions: [
      "Editorial game-circuit plan and pre-dinner Phoenix Marketcity timing coordination",
    ],
    exclusions: [
      "Timezone Powercard reloads and per-game attraction credits purchased at the venue",
    ],
    guestNotes:
      "Operates 11:00 AM to 10:00 PM daily on customizable Powercard top-ups. Weekday late afternoons have the shortest waits on bowling and VR bays.",
    curation: {
      curationTrack: "HIGH_OCTANE_NIGHTLIFE",
      vipPerks: [
        "Pre-dinner timing matched cleanly with Upper Ground Floor dining at Phoenix Marketcity",
        "Powercard tier and reload guidance suited to your group size and play duration",
      ],
      curatorSecret:
        "Start around 5:45 PM before the weekend mall crowd peaks — ninety minutes on the lanes and VR rigs wraps right in time to walk upstairs for a 7:30 PM dinner.",
      timeSavedMinutes: 25,
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1511882150382-421056c89033?auto=format&fit=crop&w=1600&q=80",
    altText: "Neon-lit arcade cabinets and indoor gaming arena at Timezone Phoenix Marketcity",
  },
  {
    slug: "mystery-rooms-escape-challenge-viman-nagar",
    title: "Mystery Rooms Viman Nagar: 60-Minute Live Escape Room Mission",
    summary:
      "Immersive 60-minute team puzzle mission at Nyati Empress, Clover Park, Viman Nagar — crack ciphers, unlock hidden chambers, and beat the clock.",
    description:
      "Gather your team at Mystery Rooms in Nyati Empress on Viman Nagar Road for a 60-minute real-life escape challenge. Step inside a themed mission chamber — from high-stakes bomb defusals to mystery investigations — where every lock, code, and tactile mechanism demands sharp collaboration before time runs out.",
    categoryKey: "adventure",
    addressLine:
      "2nd Floor, A Wing, Nyati Empress, Viman Nagar Road, next to Baker Gauges India Pvt. Ltd., Clover Park, Viman Nagar",
    city: "Pune",
    region: "Maharashtra",
    postalCode: "411014",
    latitude: 18.567,
    longitude: 73.909,
    durationMinutes: 60,
    minGuests: 2,
    maxGuests: 8,
    basePriceMinor: 90000,
    pricingUnit: "PER_PERSON",
    inclusions: [
      "60-minute themed escape room mission (published weekday 4-player per-person base tier)",
      "Pre-game briefing and rules walkthrough by a dedicated game master",
    ],
    exclusions: [
      "Weekend or smaller-team rate differentials (₹750–₹1,200/person by group size and day) and live-actor room surcharges",
    ],
    guestNotes:
      "Arrive 15 minutes before your scheduled slot for the mission briefing. Published per-person pricing varies from ₹750 to ₹1,200 across 2–8 players and weekday vs. weekend slots.",
    curation: {
      curationTrack: "HIGH_OCTANE_NIGHTLIFE",
      vipPerks: [
        "Slot-selection guidance matched to your group's puzzle experience level",
        "Seamless short-hop pairing into Viman Nagar and Kalyani Nagar evening dining afterwards",
      ],
      curatorSecret:
        "Teams of four hit the sweet spot for parallel clue solving without crowding the chamber; arrive 15 minutes early so briefing never eats into clock time.",
      timeSavedMinutes: 30,
    },
    coverImageKey:
      "https://images.unsplash.com/photo-1518709268805-4e9042af9f23?auto=format&fit=crop&w=1600&q=80",
    altText: "Atmospheric puzzle locks and clues inside a Mystery Rooms escape chamber",
  },
];

const CURATION_BY_SLUG: ReadonlyMap<string, ExperienceCuration> = new Map(
  PILOT_EXPERIENCES.map((experience) => [experience.slug, experience.curation]),
);

/**
 * The editorial layer for a published slug, or null when our curators have not
 * written one. Discovery overlays this onto whatever the database returned, so
 * a host-created listing simply carries no curation rather than a made-up one.
 */
export function pilotCurationFor(slug: string): ExperienceCuration | null {
  return CURATION_BY_SLUG.get(slug) ?? null;
}
