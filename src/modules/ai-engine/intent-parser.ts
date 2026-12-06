import { z } from "zod";

import { detectMood, type MoodKey } from "@/modules/viveniq/tracks";
import { detectOccasion, type OccasionIntent } from "@/modules/viveniq/journeys";
import type { ClusterKey } from "@/modules/user-profile/profile";
import type { AcousticComfort, SeatingPreference } from "@/modules/taste-genome/types";
import type { LlmPort } from "@/ports/llm";

/**
 * Hinglish & English constraint-aware intent engine for VivenIQ.
 *
 * Replaces flat keyword splitting (which treated "no loud club, quiet wine place"
 * as a positive search for "club" and "loud") with:
 *   1. Deterministic Tier-1 extraction (<1ms): handles Hinglish/English negation
 *      clauses, price ceilings ("under 2k", "3000 ke andar"), party counts,
 *      neighborhood cues, sensory tone, and multi-turn carry-over.
 *   2. Optional Tier-2 LLM structured semantic decomposition under a strict
 *      1.6s budget & Zod schema that refines `semanticQuery` and soft attributes
 *      without ever overruling explicit hard constraints or inventing inventory.
 */

export interface ParsedIntent {
  readonly positiveTerms: readonly string[];
  readonly avoidConcepts: readonly string[];
  readonly semanticQuery: string;
  readonly mood: MoodKey | null;
  readonly occasion: OccasionIntent | null;
  readonly partySize: number | null;
  readonly maxPriceMinor: number | null;
  readonly preferredClusters: readonly ClusterKey[];
  readonly desiredAcoustic: AcousticComfort | null;
  readonly desiredSeating: SeatingPreference | null;
  readonly wantsOutdoor: boolean;
  readonly wantsMore: boolean;
  readonly askedTime: boolean;
}

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "some",
  "something",
  "somewhere",
  "want",
  "need",
  "like",
  "would",
  "could",
  "can",
  "you",
  "your",
  "our",
  "are",
  "any",
  "near",
  "nearby",
  "here",
  "there",
  "this",
  "that",
  "who",
  "whom",
  "which",
  "tell",
  "me",
  "kya",
  "kaun",
  "tum",
  "aap",
  "hai",
  "batao",
  "mujhe",
  "humein",
  "hume",
  "chahiye",
  "karna",
  "krna",
  "kuch",
  "koi",
  "yaar",
  "hain",
  "kahan",
  "kidhar",
  "wala",
  "wali",
  "wale",
  "pini",
  "peeni",
  "peena",
  "pina",
  "jana",
  "jaana",
  "chalo",
  "jagah",
  "par",
  "mein",
  "ke",
  "ka",
  "ki",
  "se",
  "aur",
  "nahi",
  "mat",
  "bina",
  "rakhna",
  "dena",
  "dikhao",
  "chhod",
  "without",
  "avoid",
  "except",
  "skip",
  "not",
  "dont",
  "don't",
  "what",
  "where",
  "when",
  "how",
  "from",
  "into",
  "about",
  "around",
  "good",
  "nice",
  "best",
  "place",
  "spot",
  "now",
  "today",
  "tonight",
  "tomorrow",
  "evening",
  "morning",
  "afternoon",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "weekend",
  "people",
  "person",
  "guests",
  "table",
  "please",
  "show",
  "find",
  "give",
  "get",
  "more",
  "less",
  "other",
  "else",
  "different",
  "alternative",
  "alternatives",
  "instead",
  "intimate",
  "thrilling",
  "minute",
  "minutes",
  "hour",
  "hours",
  "under",
  "below",
  "within",
  "budget",
  "andar",
  "tak",
  "rupees",
  "inr",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
]);

const MORE_WORDS = /\b(more|else|different|other|another|alternatives?|instead|aur kuch)\b/;

const NUMBER_WORDS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

const NEGATION_CANONICAL: Readonly<Record<string, readonly string[]>> = {
  club: ["club", "nightlife", "bidding", "dance", "dj"],
  clubs: ["club", "nightlife", "bidding", "dance", "dj"],
  nightlife: ["club", "nightlife", "dj"],
  dj: ["dj", "club", "nightlife", "loud"],
  loud: ["loud", "dj", "high_octane"],
  noise: ["loud", "dj", "noisy"],
  noisy: ["loud", "dj"],
  crowd: ["crowded", "arcade", "smaaash", "club"],
  crowded: ["crowded", "arcade", "smaaash", "club"],
  buffet: ["buffet", "absolute barbecues"],
  alcohol: ["alcohol", "beer", "brewhouse", "wine", "cocktails", "bar", "pub"],
  drinks: ["alcohol", "beer", "cocktails", "bar", "pub"],
  beer: ["beer", "brewhouse", "brewery", "taproom"],
  gaming: ["gaming", "arcade", "vr", "bowling", "laser"],
  arcade: ["gaming", "arcade", "vr", "bowling"],
  meat: ["barbecue", "grill", "seafood"],
  nonveg: ["barbecue", "grill", "seafood"],
};

const CLUSTER_SIGNALS: Readonly<Record<ClusterKey, RegExp>> = {
  kalyani_nagar: /\b(kalyani(\s+nagar)?|kp|koregaon)\b/i,
  viman_nagar: /\b(viman(\s+nagar)?|phoenix|marketcity)\b/i,
  hadapsar: /\b(hadapsar|magarpatta|seasons(\s+mall)?)\b/i,
  amanora: /\b(amanora|amanora\s+mall)\b/i,
};

export function normalizeIntentText(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "");
}

/**
 * Split English & Hinglish negation phrases cleanly from positive text so negated
 * nouns ("club mat rakhna", "no loud dj") leave search queries and enter `avoidConcepts`.
 */
export function splitNegations(text: string): {
  readonly positiveText: string;
  readonly avoidConcepts: string[];
} {
  const normalized = normalizeIntentText(text);
  const avoidSet = new Set<string>();
  const clauses = normalized.split(/(?:[,;.]|\b(?:but|however|par)\b)+/);
  const cleanedClauses: string[] = [];

  for (const rawClause of clauses) {
    let clause = rawClause.trim();
    if (!clause) continue;

    // Pattern A: English prefixes ("no X", "not X", "without X", "avoid X", "skip X")
    const englishPrefix =
      /\b(?:no|not|without|avoid|except|skip|never)\s+([a-z0-9-]+(?:\s+(?:or|and)\s+[a-z0-9-]+|\s+[a-z0-9-]+){0,4})/g;
    clause = clause.replace(englishPrefix, (_full, target: string) => {
      addAvoidTokens(target, avoidSet);
      return " ";
    });

    // Pattern B: Hinglish suffix negations ("club aur loud dj mat rakhna", "buffet nahi chahiye")
    const hinglishSuffix =
      /([a-z0-9-]+(?:\s+(?:aur|ya|or|and)?\s*[a-z0-9-]+){0,5})\s+\b(?:mat|nahi|nhi|na|naa|hatao|hatake|chhod|chhodkar)\b(?:\s+(?:rakhna|chahiye|dikhao|dena|karna|hona))?/g;
    clause = clause.replace(hinglishSuffix, (_full, target: string) => {
      addAvoidTokens(target, avoidSet);
      return " ";
    });

    const trimmed = clause.replace(/\s+/g, " ").trim();
    if (trimmed) cleanedClauses.push(trimmed);
  }

  return { positiveText: cleanedClauses.join(" ").trim(), avoidConcepts: [...avoidSet] };
}

function addAvoidTokens(phrase: string, sink: Set<string>): void {
  const words = phrase
    .split(/[^a-z0-9-]+/)
    .map((w) => w.replace(/^-+|-+$/g, ""))
    .filter((w) => w.length >= 2 && !STOPWORDS.has(w) && w !== "aur" && w !== "or" && w !== "and");
  for (const word of words) {
    sink.add(word);
    const expanded = NEGATION_CANONICAL[word];
    if (expanded) {
      for (const item of expanded) sink.add(item);
    }
  }
}

/** Extract positive keywords cleanly (ignores numbers, stopwords, and negated targets). */
export function extractPositiveTerms(text: string): string[] {
  const { positiveText } = splitNegations(text);
  const words = positiveText
    .split(/[^a-z0-9-]+/)
    .map((word) => word.replace(/^-+|-+$/g, ""))
    .filter((word) => word.length >= 3 && !/^\d+$/.test(word) && !STOPWORDS.has(word));
  return [...new Set(words)];
}

/** Parse "under 2000", "2k ke andar", "within ₹3,500", "budget 1500" into minor INR paise. */
export function parseMaxBudgetMinor(text: string): number | null {
  const norm = normalizeIntentText(text).replace(/,/g, "");
  const patterns = [
    /\b(?:under|below|within|upto|up to|max|less than|budget(?:\s+of)?)\s*(?:rs\.?|inr|₹)?\s*(\d+(?:\.\d+)?)\s*(k)?\b/,
    /(?:rs\.?|inr|₹)\s*(\d+(?:\.\d+)?)\s*(k)?\s*(?:ke\s+(?:andar|neeche)|tak|below|under|or\s+less)\b/,
    /\b(\d+(?:\.\d+)?)\s*(k)\s*(?:ke\s+(?:andar|neeche)|tak)\b/,
    /\b(\d{3,5})\s*(?:rupees|rs|inr)?\s*(?:ke\s+(?:andar|neeche)|tak)\b/,
  ];

  for (const regex of patterns) {
    const match = regex.exec(norm);
    if (!match) continue;
    const raw = Number(match[1]);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const rupees = match[2] === "k" ? raw * 1000 : raw;
    if (rupees >= 100 && rupees <= 500_000) {
      return Math.round(rupees * 100);
    }
  }
  return null;
}

export function parsePartyCount(text: string): number | null {
  const lower = normalizeIntentText(text);
  const number = String.raw`(\d{1,3}|${Object.keys(NUMBER_WORDS).join("|")})`;
  const patterns = [
    new RegExp(String.raw`\b(?:table|party|group|booking)\s+(?:for|of)\s+${number}\b`),
    new RegExp(String.raw`\bfor\s+${number}\b(?!\s*(?:pm|am|min|minutes|hours?|:))`),
    new RegExp(
      String.raw`\b${number}\s+(?:people|persons|guests|adults|of us|pax|log|logon|logo)\b`,
    ),
    new RegExp(String.raw`\b(\d{1,2})\s+(?:log|logon)\s+(?:ke liye|hai|hain)\b`),
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(lower)?.[1];
    if (!match) continue;
    const value = NUMBER_WORDS[match] ?? Number(match);
    if (Number.isInteger(value) && value >= 1 && value <= 500) return value;
  }

  return null;
}

export function detectAskedTime(text: string): boolean {
  return /\b(\d{1,2}(:\d{2})?\s*(am|pm)|\d{1,2}:\d{2}|tonight|tomorrow|this evening|today|aaj|kal|baje|o'?clock)\b/.test(
    normalizeIntentText(text),
  );
}

function detectPreferredClusters(text: string): ClusterKey[] {
  const norm = normalizeIntentText(text);
  return (Object.entries(CLUSTER_SIGNALS) as [ClusterKey, RegExp][])
    .filter(([, regex]) => regex.test(norm))
    .map(([key]) => key);
}

function detectSensoryFromText(
  positiveText: string,
  avoidConcepts: readonly string[],
): {
  readonly desiredAcoustic: AcousticComfort | null;
  readonly desiredSeating: SeatingPreference | null;
  readonly wantsOutdoor: boolean;
} {
  const avoidsNoise =
    avoidConcepts.includes("loud") ||
    avoidConcepts.includes("dj") ||
    avoidConcepts.includes("club");

  let desiredAcoustic: AcousticComfort | null = null;
  if (
    avoidsNoise ||
    /\b(quiet|calm|whisper|peaceful|sukoon|shant|talk|conversation|serene|slow)\b/.test(
      positiveText,
    )
  ) {
    desiredAcoustic = "WHISPER_CONVERSATION";
  } else if (/\b(jazz|acoustic|live music|unplugged|bossa)\b/.test(positiveText)) {
    desiredAcoustic = "LIVE_JAZZ_ACOUSTIC";
  } else if (
    /\b(party|dj|upbeat|club|dance|energetic|high energy|buzz|lively)\b/.test(positiveText)
  ) {
    desiredAcoustic = "UPBEAT_LOUNGE";
  }

  let desiredSeating: SeatingPreference | null = null;
  const wantsOutdoor = /\b(rooftop|terrace|alfresco|open air|garden|lake|outdoor|sunset)\b/.test(
    positiveText,
  );
  if (wantsOutdoor) {
    desiredSeating = "ALFRESCO_ROOFTOP";
  } else if (
    /\b(private|secluded|intimate|anniversary|date|candlelit|cozy|cosy)\b/.test(positiveText)
  ) {
    desiredSeating = "SECLUDED_BOOTH";
  } else if (/\b(chef|counter|tasting|taster|barista|workshop|brewmaster)\b/.test(positiveText)) {
    desiredSeating = "CHEF_COUNTER";
  }

  return { desiredAcoustic, desiredSeating, wantsOutdoor };
}

/**
 * Pure Tier-1 intent parser (<1ms) combining positive & negated constraints across
 * the latest message and multi-turn conversation history.
 */
export function parseIntentFast(message: string, history: readonly string[] = []): ParsedIntent {
  const currentSplit = splitNegations(message);
  const historyJoined = history.join(" ");
  const historySplit = splitNegations(historyJoined);

  const positiveCurrent = extractPositiveTerms(currentSplit.positiveText);
  const currentSet = new Set(positiveCurrent);
  const positiveContext = extractPositiveTerms(historySplit.positiveText).filter(
    (term) => !currentSet.has(term),
  );
  const positiveTerms = [...positiveCurrent, ...positiveContext];

  const avoidConcepts = [
    ...new Set([...currentSplit.avoidConcepts, ...historySplit.avoidConcepts]),
  ];

  const partySize =
    parsePartyCount(message) ??
    [...history].reverse().reduce<number | null>((acc, turn) => acc ?? parsePartyCount(turn), null);

  const maxPriceMinor =
    parseMaxBudgetMinor(message) ??
    [...history]
      .reverse()
      .reduce<number | null>((acc, turn) => acc ?? parseMaxBudgetMinor(turn), null);

  const preferredClusters = [
    ...new Set([
      ...detectPreferredClusters(currentSplit.positiveText),
      ...detectPreferredClusters(historySplit.positiveText),
    ]),
  ];

  const moodIntent = detectMood(currentSplit.positiveText) ?? detectMood(historySplit.positiveText);
  const occasion =
    detectOccasion(currentSplit.positiveText) ?? detectOccasion(historySplit.positiveText);

  const sensory = detectSensoryFromText(
    `${currentSplit.positiveText} ${historySplit.positiveText}`,
    avoidConcepts,
  );

  const semanticQuery = [currentSplit.positiveText, ...positiveContext.slice(0, 6)]
    .filter(Boolean)
    .join(" ")
    .trim();

  return {
    positiveTerms,
    avoidConcepts,
    semanticQuery: semanticQuery || normalizeIntentText(message),
    mood: moodIntent?.key ?? null,
    occasion,
    partySize,
    maxPriceMinor,
    preferredClusters,
    desiredAcoustic: sensory.desiredAcoustic,
    desiredSeating: sensory.desiredSeating,
    wantsOutdoor: sensory.wantsOutdoor,
    wantsMore: MORE_WORDS.test(normalizeIntentText(message)),
    askedTime: detectAskedTime(message),
  };
}

const LlmIntentPlanSchema = z.object({
  semanticQuery: z.string().min(2).max(220),
  mood: z.enum(["drinks", "nightlife", "dining", "unwind", "plan"]).nullable().optional(),
  partySize: z.number().int().min(1).max(200).nullable().optional(),
  maxPriceRupees: z.number().finite().positive().max(500_000).nullable().optional(),
  avoidConcepts: z.array(z.string().trim().min(2).max(40)).max(12).optional(),
  desiredAcoustic: z
    .enum(["WHISPER_CONVERSATION", "LIVE_JAZZ_ACOUSTIC", "UPBEAT_LOUNGE"])
    .nullable()
    .optional(),
  desiredSetting: z.enum(["outdoor", "private", "counter", "social"]).nullable().optional(),
});

const INTENT_SYSTEM_PROMPT = [
  "You extract structured hospitality search intent for La Vivenzia in Pune from English or Hinglish queries.",
  "Translate Hinglish nuances cleanly (e.g., 'sukoon/shant' -> quiet intimate setting, 'mat rakhna/nahi chahiye' -> put avoided venues in avoidConcepts).",
  "Never put negated terms in semanticQuery. Keep semanticQuery rich with atmosphere, cuisine, beverage, and occasion cues.",
  'Respond as JSON: {"semanticQuery":"<string>","mood":"drinks|nightlife|dining|unwind|plan|null","partySize":null,"maxPriceRupees":null,"avoidConcepts":[],"desiredAcoustic":null,"desiredSetting":null}.',
].join(" ");

const SETTING_MAP: Readonly<Record<string, SeatingPreference>> = {
  outdoor: "ALFRESCO_ROOFTOP",
  private: "SECLUDED_BOOTH",
  counter: "CHEF_COUNTER",
  social: "ALFRESCO_ROOFTOP",
};

/**
 * Enrich `ParsedIntent` with structured LLM semantic extraction under a strict
 * timeout budget. Any provider timeout or malformed JSON degrades cleanly to `fast`.
 */
export async function refineIntentWithLlm(input: {
  readonly message: string;
  readonly history: readonly string[];
  readonly fast: ParsedIntent;
  readonly llm: LlmPort | undefined;
  readonly timeoutMs?: number;
}): Promise<ParsedIntent> {
  if (!input.llm) return input.fast;

  const timeoutMs = input.timeoutMs ?? 1_600;
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const raw = await Promise.race([
      input.llm.generateStructured<unknown>({
        system: INTENT_SYSTEM_PROMPT,
        prompt: JSON.stringify({
          latestMessage: input.message,
          earlierMessages: input.history.slice(-4),
        }),
        schemaName: "viveniq_intent_plan",
        options: { maxOutputTokens: 320, timeoutMs },
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("intent planner timed out")), timeoutMs);
      }),
    ]);

    const parsed = LlmIntentPlanSchema.safeParse(raw);
    if (!parsed.success) return input.fast;
    const plan = parsed.data;

    const mergedAvoid = new Set(input.fast.avoidConcepts);
    for (const item of plan.avoidConcepts ?? []) {
      addAvoidTokens(normalizeIntentText(item), mergedAvoid);
    }

    const planBudgetMinor =
      plan.maxPriceRupees !== undefined && plan.maxPriceRupees !== null
        ? Math.round(plan.maxPriceRupees * 100)
        : null;

    return {
      ...input.fast,
      semanticQuery: plan.semanticQuery.trim() || input.fast.semanticQuery,
      mood: input.fast.mood ?? plan.mood ?? null,
      partySize: input.fast.partySize ?? plan.partySize ?? null,
      maxPriceMinor: input.fast.maxPriceMinor ?? planBudgetMinor,
      avoidConcepts: [...mergedAvoid],
      desiredAcoustic: input.fast.desiredAcoustic ?? plan.desiredAcoustic ?? null,
      desiredSeating:
        input.fast.desiredSeating ??
        (plan.desiredSetting ? (SETTING_MAP[plan.desiredSetting] ?? null) : null),
      wantsOutdoor: input.fast.wantsOutdoor || plan.desiredSetting === "outdoor",
    };
  } catch {
    return input.fast;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
