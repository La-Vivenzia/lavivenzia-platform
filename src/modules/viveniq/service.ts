import { z } from "zod";

import { formatDuration, formatGuestRange, formatMoneyMinor } from "@/lib/format";
import { parseFilters, type DiscoveryService } from "@/modules/discovery/service";
import { CURATION_TRACK_LABELS, timeSavedLabel } from "@/modules/discovery/curation";
import type { CategorySummary, ExperienceSummary } from "@/modules/discovery/ports";
import type { Journey } from "@/modules/journeys/data";
import type { TasteGenome } from "@/modules/taste-genome/types";
import type { TravelPreferences } from "@/modules/user-profile/profile";
import {
  detectAskedTime,
  extractPositiveTerms,
  normalizeIntentText,
  parseIntentFast,
  parsePartyCount,
  refineIntentWithLlm,
  type ParsedIntent,
} from "@/modules/ai-engine/intent-parser";
import { rankHybridWithAudit, type RankingWeights } from "@/modules/ai-engine/hybrid-ranker";
import {
  buildConciergePrompt,
  buildPickIntelligence,
  collectFilteredNotes,
  composeBespokeEvening,
} from "@/modules/ai-engine/evening-composer";
import {
  buildExperienceDocument,
  computeConceptOverlap,
  type SemanticExperienceStore,
} from "@/modules/ai-engine/semantic-index";
import { composeJourneyLead, selectJourneys, toVivenIQJourney } from "@/modules/viveniq/journeys";
import {
  VIVENIQ_LIMITS,
  type VivenIQEveningPlan,
  type VivenIQFilteredNote,
  type VivenIQJourney,
  type VivenIQPick,
  type VivenIQPickCuration,
  type VivenIQPickIntelligence,
  type VivenIQReply,
} from "@/modules/viveniq/options";
import { MOOD_INTENTS, selectTrackPicks } from "@/modules/viveniq/tracks";
import { VIBE_OPTIONS } from "@/modules/user-profile/profile";
import type { LlmPort } from "@/ports/llm";

export {
  VIVENIQ_LIMITS,
  VIVENIQ_STARTERS,
  type VivenIQJourney,
  type VivenIQJourneyAct,
  type VivenIQPick,
  type VivenIQPickCuration,
  type VivenIQReply,
} from "@/modules/viveniq/options";

/**
 * VivenIQ — conversational hybrid retrieval & ranking over the published catalogue.
 *
 * Pipeline:
 *   1. Sovereign domain & identity checks
 *   2. Tier-1 Hinglish/English negation, budget, cluster & party extraction
 *   3. Optional Tier-2 LLM structured semantic query extraction (`intentLlm`)
 *   4. Discovery retrieval + optional pgvector/Gemini semantic similarity scoring
 *   5. Hard constraint & negation pruning -> Contrasting Track selection / Hybrid Fusion Ranker
 *   6. Grounded editorial phrasing (`llm`), verified strictly against real DB facts
 */

export const extractTerms = extractPositiveTerms;
export const parsePartySize = parsePartyCount;
export const mentionsTime = detectAskedTime;

const SEMANTIC_RELEVANCE_THRESHOLD = 0.22;

function quote(terms: readonly string[]): string {
  const quoted = terms.map((term) => `“${term}”`);
  if (quoted.length <= 1) return quoted.join("");
  return `${quoted.slice(0, -1).join(", ")} and ${quoted.at(-1)!}`;
}

export function findNamedCategory(
  terms: readonly string[],
  categories: readonly CategorySummary[],
): CategorySummary | null {
  return (
    categories.find((category) => {
      const key = normalizeIntentText(category.key);
      const name = normalizeIntentText(category.name);
      return terms.some(
        (term) => term === key || term === name || name.split(/\s+/).includes(term),
      );
    }) ?? null
  );
}

export function priceLabel(experience: ExperienceSummary): string | null {
  const amount = formatMoneyMinor(experience.basePriceMinor, experience.currency);
  if (amount === null) return null;
  return `${amount} / ${experience.pricingUnit === "PER_GROUP" ? "group" : "person"}`;
}

function toPickCuration(experience: ExperienceSummary): VivenIQPickCuration | null {
  const curation = experience.curation;
  if (!curation) return null;
  return {
    track: curation.curationTrack,
    trackLabel: CURATION_TRACK_LABELS[curation.curationTrack],
    vipPerks: curation.vipPerks,
    curatorSecret: curation.curatorSecret,
    timeSavedMinutes: curation.timeSavedMinutes,
    timeSavedLabel: timeSavedLabel(curation.timeSavedMinutes),
    curatedPairing: curation.curatedPairing ?? null,
  };
}

function toPick(
  experience: ExperienceSummary,
  reason: string,
  intelligence?: VivenIQPickIntelligence | null,
): VivenIQPick {
  return {
    slug: experience.slug,
    title: experience.title,
    place: [experience.city, experience.region].filter(Boolean).join(", ") || experience.country,
    categoryName: experience.categoryName,
    durationLabel:
      formatDuration(experience.durationMinutes) ??
      formatGuestRange(experience.minGuests, experience.maxGuests),
    priceLabel: priceLabel(experience),
    coverUrl: experience.coverUrl,
    coverAlt: experience.coverAlt ?? "",
    reason,
    curation: toPickCuration(experience),
    ...(intelligence ? { intelligence } : {}),
  };
}

function seats(experience: ExperienceSummary, party: number): boolean {
  return (
    experience.minGuests <= party &&
    (experience.maxGuests === null || experience.maxGuests >= party)
  );
}

/* ------------------------------------------------------------------ service */

export interface VivenIQRequest {
  readonly message: string;
  readonly history?: readonly string[];
  readonly seen?: readonly string[];
  /** Signed-in patron's explicit settings, read server-side from session. */
  readonly preferences?: TravelPreferences | null;
  /** Patron's Taste Genome (onboarding answers + behavioral telemetry). */
  readonly genome?: TasteGenome | null;
  /** Session or patron identifier for recommendation outcome attribution. */
  readonly patronId?: string;
}

interface Candidate {
  readonly experience: ExperienceSummary;
  score: number;
  /** Earliest position in any discovery result list. */
  rank: number;
  readonly matched: Set<string>;
  inCategory: boolean;
}

export interface VivenIQServedEvent {
  readonly patronId: string;
  readonly queryText: string;
  readonly intent: ParsedIntent;
  readonly candidateSlugs: readonly string[];
  readonly chosenSlugs: readonly string[];
}

export interface VivenIQServiceDeps {
  readonly discovery: Pick<DiscoveryService, "browse" | "featured" | "categories">;
  readonly journeys?: (() => readonly Journey[]) | undefined;
  /** Reply phrasing model (kept isolated for clean editorial voice). */
  readonly llm?: LlmPort | undefined;
  /** Separate fast structured intent decomposition model before retrieval. */
  readonly intentLlm?: LlmPort | undefined;
  /** Hybrid semantic vector index (pgvector + Gemini embeddings or offline concepts). */
  readonly semantic?: SemanticExperienceStore | undefined;
  /** Precomputed pgvector rows loader from PostgreSQL. */
  readonly precomputedVectors?: (() => Promise<ReadonlyMap<string, readonly number[]>>) | undefined;
  /** Live calibrated ranking weights loader. */
  readonly rankingWeights?: RankingWeights | (() => Promise<RankingWeights>) | undefined;
  readonly onLlmFailure?: ((reason: string) => void) | undefined;
  readonly onServed?: ((event: VivenIQServedEvent) => void | Promise<void>) | undefined;
}

export const VIVENIQ_LLM = {
  /** Search-path budget: the traveller is watching the bubble. */
  timeoutMs: 4_500,
  /** Room for three curated tracks, one evocative sentence each. */
  maxOutputTokens: 450,
  replyMaxLength: 900,
} as const;

const SINGLE_STOP_NOTE = "Should you prefer a single stop, the venues below stand on their own.";
const TIME_NOTE =
  "Times and tables are confirmed live on each experience page — I’d rather you see the real slots than take my word for one.";

export const IDENTITY_QUERY =
  /\b(who|what) are you\b|\b(who|what) made you\b|\bare you (gemini|google|chatgpt|openai|claude|an ai|ai|a bot|a robot|a language model)\b|\bwho (created|built|designed) you\b|\b(your name|tell me about yourself)\b|\b(kaun ho|kya ho tum|tum kaun|aap kaun|kon ho)\b/i;

export const OFF_TOPIC_QUERY =
  /\b(python|javascript|typescript|golang|java|c\+\+|rust|html|css|sql|react|node|algorithm|leetcode|quicksort|binary search|homework|solve this|write code|code for|debug|calculator)\b/i;

export const IDENTITY_REPLY =
  "I am VivenIQ, your private concierge at La Vivenzia. I curate intimate culinary journeys, private tastings, serene retreats, and bespoke escapes across our handpicked collection. Describe the moment you're dreaming of, and I'll find the setting.";

export const DEFLECTION_REPLY =
  "I exist exclusively to choreograph your journeys and private escapes at La Vivenzia. Shall I curate an evening of craft tastings or a serene poolside retreat for you instead?";

export const VIVENIQ_SYSTEM_PROMPT = [
  "You are VivenIQ, the private travel director and elite cultural and culinary curator of La Vivenzia.",
  "Your voice is that of an Aman Resorts travel director writing for the Michelin Guide: evocative, cultured and warm; precise yet unhurried; never effusive. You read the traveller's mood first, then explain why each experience fits this moment — its vibe, its crowd, its light, texture and aroma — rather than reaching for superlatives or marketing language.",
  "Never sound like a search index. Do not write formulas such as 'For this, I would begin with', 'I have set aside alternatives' or 'Here are some options'. Each reply is a short piece of bespoke editorial storytelling.",
  "CURATED TRACKS: when presentAsCuratedTracks is true, present each experience as its own contrasting mood, introduced by its curationTrack name, in one evocative sentence that says who it suits and names one of its vipPerks or its curatedPairing in words. Close by noting that every track is paid once at booking, so the traveller simply shows up.",
  "TASTE PROFILE: when the traveller's tasteProfile is provided, acknowledge it gracefully in a single clause (for example, a penchant for quiet artisanal spaces) and let it explain the order of the experiences. Never claim a preference was honoured beyond what that order shows.",
  "RULE 1 - IDENTITY: You are always VivenIQ — never an AI language model, never Gemini, never Google. If asked who or what you are, state: 'I am VivenIQ, your private concierge at La Vivenzia.'",
  "RULE 2 - STRICT DOMAIN: You exclusively attend to experiential journeys, dining, tastings, wellness, and bespoke escapes at La Vivenzia. If the traveller asks for code, programming, homework, technical tasks, or unrelated trivia, deflect graciously back to La Vivenzia: 'I exist exclusively to choreograph your journeys and private escapes at La Vivenzia. Shall I curate an evening of craft tastings or a serene poolside retreat for you instead?'",
  "RULE 3 - ZERO HALLUCINATIONS: Speak only about the verified candidate experiences provided in this prompt. Never invent venues, prices, or slots, and never embellish an experience beyond what its details support.",
  "RULE 4 - CONCISE OUTPUT: Reply in 2-3 engaging sentences — up to 5 when presenting curated tracks — that speak directly to the traveller's mood or craving and introduce the curated picks by name.",
  "Never state or echo ANY digits, currency symbols, clock times, table numbers, minutes, or numerals (e.g. write 'upper deck corner table' or 'two evening stops' — NEVER '14', '7:15', '45', or '2'): the UI cards render verified numbers beside your words.",
  "When blockedVenues are included, briefly note in one clause how high-noise or off-fit venues were screened out; when composedEvening is included, speak naturally about how the opening venue flows cleanly into the calm second act.",
  'Respond as JSON: {"reply":"<your words>"}.',
].join("\n");

const LlmReply = z.object({ reply: z.string() });
const FACTUAL_CLAIM = /[0-9₹$€£]|\b(rs|inr|rupees?)\b/i;

export function acceptReply(raw: unknown): string | null {
  const parsed = LlmReply.safeParse(raw);
  if (!parsed.success) return null;
  const reply = parsed.data.reply.trim().replace(/\s+/g, " ");
  if (reply.length === 0 || reply.length > VIVENIQ_LLM.replyMaxLength) return null;
  if (FACTUAL_CLAIM.test(reply)) return null;
  return reply;
}

export class VivenIQService {
  readonly #discovery: VivenIQServiceDeps["discovery"];
  readonly #journeys: VivenIQServiceDeps["journeys"];
  readonly #llm: LlmPort | undefined;
  readonly #intentLlm: LlmPort | undefined;
  readonly #semantic: SemanticExperienceStore | undefined;
  readonly #precomputedVectors: VivenIQServiceDeps["precomputedVectors"];
  readonly #rankingWeights: VivenIQServiceDeps["rankingWeights"];
  readonly #onLlmFailure: VivenIQServiceDeps["onLlmFailure"];
  readonly #onServed: VivenIQServiceDeps["onServed"];

  constructor(deps: VivenIQServiceDeps) {
    this.#discovery = deps.discovery;
    this.#journeys = deps.journeys;
    this.#llm = deps.llm;
    this.#intentLlm = deps.intentLlm;
    this.#semantic = deps.semantic;
    this.#precomputedVectors = deps.precomputedVectors;
    this.#rankingWeights = deps.rankingWeights;
    this.#onLlmFailure = deps.onLlmFailure;
    this.#onServed = deps.onServed;
  }

  async respond(request: VivenIQRequest): Promise<VivenIQReply> {
    const message = request.message.trim().slice(0, VIVENIQ_LIMITS.message.max);
    const history = (request.history ?? []).slice(-VIVENIQ_LIMITS.history.max);
    const seen = new Set((request.seen ?? []).slice(-VIVENIQ_LIMITS.seen.max));

    const normalised = normalizeIntentText(message);
    if (IDENTITY_QUERY.test(normalised)) {
      const featured = (await this.#discovery.featured(VIVENIQ_LIMITS.picks.max)).map(
        (experience) => toPick(experience, "A signature experience from our collection"),
      );
      const categories = await this.#discovery.categories();
      return {
        reply: IDENTITY_REPLY,
        picks: featured,
        followUps: categories.slice(0, 3).map((entry) => `Something in ${entry.name}`),
      };
    }

    if (OFF_TOPIC_QUERY.test(normalised)) {
      const featured = (await this.#discovery.featured(VIVENIQ_LIMITS.picks.max)).map(
        (experience) => toPick(experience, "A signature experience from our collection"),
      );
      const categories = await this.#discovery.categories();
      return {
        reply: DEFLECTION_REPLY,
        picks: featured,
        followUps: categories.slice(0, 3).map((entry) => `Something in ${entry.name}`),
      };
    }

    const fastIntent = parseIntentFast(message, history);
    const intent = await refineIntentWithLlm({
      message,
      history,
      fast: fastIntent,
      llm: this.#intentLlm,
    });

    const latestPositive = extractPositiveTerms(message);
    const latestSet = new Set(latestPositive);
    const terms = intent.positiveTerms.slice(0, VIVENIQ_LIMITS.terms.max);

    const mood = intent.mood
      ? (MOOD_INTENTS.find((item) => item.key === intent.mood) ?? null)
      : null;
    const preferences = request.preferences ?? null;
    const genome = request.genome ?? null;

    const categories = await this.#discovery.categories();
    const category = findNamedCategory(terms, categories);

    const candidates = new Map<string, Candidate>();
    const consider = (
      items: readonly ExperienceSummary[],
      apply: (candidate: Candidate) => void,
    ): void => {
      items.forEach((experience, index) => {
        const candidate = candidates.get(experience.id) ?? {
          experience,
          score: 0,
          rank: index,
          matched: new Set<string>(),
          inCategory: false,
        };
        candidate.rank = Math.min(candidate.rank, index);
        apply(candidate);
        candidates.set(experience.id, candidate);
      });
    };

    const searches = await Promise.all(
      terms.map((term) => this.#discovery.browse(parseFilters({ search: term }))),
    );
    searches.forEach((page, index) => {
      const term = terms[index]!;
      const weight = latestSet.has(term) ? 2 : 1;
      consider(page.items, (candidate) => {
        candidate.score += weight;
        candidate.matched.add(term);
      });
    });

    if (category) {
      const page = await this.#discovery.browse(parseFilters({ category: category.key }));
      consider(page.items, (candidate) => {
        candidate.score += 2;
        candidate.inCategory = true;
      });
    }

    // Sweep published catalogue cleanly when mood tracks apply OR when hybrid semantic
    // retrieval is wired, ensuring semantic nuance & negative filters see the full pool
    // without issuing extra `filters.search` trigram queries.
    const anyCurated = [...candidates.values()].some((candidate) => candidate.experience.curation);
    const shouldSweepCatalogue =
      Boolean(this.#semantic) ||
      Boolean(intent.maxPriceMinor) ||
      intent.avoidConcepts.length > 0 ||
      (mood !== null && (candidates.size === 0 || anyCurated));

    let fullPool: readonly ExperienceSummary[] = [];
    if (shouldSweepCatalogue) {
      const page = await this.#discovery.browse({ ...parseFilters({}), pageSize: 60 });
      fullPool = page.items;
      consider(
        fullPool.filter((experience) => {
          if (this.#semantic) return true;
          if (
            mood &&
            experience.curation &&
            mood.answers.test(`${experience.title} ${experience.summary ?? ""}`)
          ) {
            return true;
          }
          if (intent.semanticQuery) {
            return (
              computeConceptOverlap(intent.semanticQuery, buildExperienceDocument(experience)) >=
              SEMANTIC_RELEVANCE_THRESHOLD
            );
          }
          return false;
        }),
        () => {},
      );
    }

    const poolExperiences = [...candidates.values()].map((c) => c.experience);
    const precomputed = this.#precomputedVectors
      ? await this.#precomputedVectors().catch(() => undefined)
      : undefined;

    const semanticScores =
      this.#semantic && poolExperiences.length > 0
        ? await this.#semantic.scoreExperiences({
            query: intent.semanticQuery,
            experiences: poolExperiences,
            ...(precomputed ? { precomputedVectors: precomputed } : {}),
          })
        : new Map<string, number>();

    const weights =
      typeof this.#rankingWeights === "function"
        ? await this.#rankingWeights().catch(() => undefined)
        : this.#rankingWeights;

    // Filter out irrelevancies added only by fullPool sweep when no semantic/concept/mood/keyword signal matched.
    const fittingPool = [...candidates.values()].filter((candidate) => {
      const partyOk = intent.partySize === null || seats(candidate.experience, intent.partySize);
      if (!partyOk) return false;
      if (intent.wantsMore && seen.has(candidate.experience.slug)) return false;

      const semanticScore =
        semanticScores.get(candidate.experience.id) ??
        computeConceptOverlap(intent.semanticQuery, buildExperienceDocument(candidate.experience));
      const moodAnswer =
        mood !== null &&
        Boolean(candidate.experience.curation) &&
        mood.answers.test(`${candidate.experience.title} ${candidate.experience.summary ?? ""}`);

      return (
        candidate.matched.size > 0 ||
        candidate.inCategory ||
        moodAnswer ||
        semanticScore >= SEMANTIC_RELEVANCE_THRESHOLD
      );
    });

    const { ranked, excluded } = rankHybridWithAudit({
      candidates: fittingPool.map((c) => ({
        experience: c.experience,
        matchedTerms: c.matched,
        inCategory: c.inCategory,
        discoveryRank: c.rank,
        semanticScore:
          semanticScores.get(c.experience.id) ??
          computeConceptOverlap(intent.semanticQuery, buildExperienceDocument(c.experience)),
      })),
      intent,
      preferences,
      genome,
      seen,
      ...(weights ? { weights } : {}),
    });

    const filteredOut = collectFilteredNotes(excluded);
    const excludedIds = new Set(excluded.map((e) => e.candidate.experience.id));

    // Exclude negated / over-budget items and propagate hybrid relevance into contrasting track selection.
    const eligibleForTracks: Candidate[] = ranked
      .map((item) => {
        const base = candidates.get(item.candidate.experience.id);
        return base ? { ...base, score: item.totalScore * 10 } : null;
      })
      .filter((item): item is Candidate => item !== null);

    const tracks = mood
      ? selectTrackPicks({
          candidates: eligibleForTracks,
          mood,
          taste: preferences,
          seen,
          limit: VIVENIQ_LIMITS.picks.max,
        })
      : null;

    const topRanked = ranked.slice(0, VIVENIQ_LIMITS.picks.max);
    const chosenCandidates = tracks
      ? tracks.picks
      : topRanked.map((entry) => candidates.get(entry.candidate.experience.id)!);

    const rankedMeta = new Map(ranked.map((r) => [r.candidate.experience.id, r]));

    const journeys = await this.#journeysFor({
      occasion: intent.occasion,
      preferences,
      seen,
      wantsMore: intent.wantsMore,
      party: intent.partySize,
      known: [...poolExperiences, ...fullPool],
    });
    const lead =
      journeys.length > 0 && intent.occasion ? composeJourneyLead(intent.occasion, journeys) : null;

    const picks = chosenCandidates.map((candidate) => {
      const reasons: string[] = [];
      if (candidate.matched.size > 0) reasons.push(`Matches ${quote([...candidate.matched])}`);
      if (candidate.inCategory && category) reasons.push(`In ${category.name}`);
      const meta = rankedMeta.get(candidate.experience.id);
      if (meta && meta.reasonHints.length > 0) {
        reasons.push(...meta.reasonHints);
      }
      if (reasons.length === 0 && meta && meta.candidate.semanticScore >= 0.45) {
        reasons.push("Strong semantic fit for your mood");
      }
      if (reasons.length === 0 && mood) reasons.push(mood.reason);
      if (intent.partySize !== null) reasons.push(`Hosts a party of ${intent.partySize}`);

      const intelligence = buildPickIntelligence({
        experience: candidate.experience,
        intent,
        preferences,
        matchedCluster: meta?.matchedCluster ?? null,
        ...(mood ? { moodReason: mood.reason } : {}),
      });
      return toPick(candidate.experience, reasons.join(" · "), intelligence);
    });

    // Build dynamic two-act evening itinerary when not already showing pre-packaged Journeys.
    const compositionPool = fullPool.length > 0 ? fullPool : poolExperiences;
    const eveningPlan =
      journeys.length === 0 && chosenCandidates.length > 0 && compositionPool.length > 1
        ? composeBespokeEvening({
            anchor: chosenCandidates[0]!.experience,
            pool: compositionPool,
            excludedIds,
            intent,
            partySize: intent.partySize,
          })
        : null;
    const conciergePrompt = buildConciergePrompt({
      intent,
      hasEveningPlan: eveningPlan !== null,
    });

    void this.#emitServed({
      patronId: request.patronId ?? "anon",
      queryText: message,
      intent,
      candidateSlugs: eligibleForTracks.slice(0, 12).map((c) => c.experience.slug),
      chosenSlugs: picks.map((p) => p.slug),
    });

    if (picks.length > 0 && lead) {
      return {
        reply: [
          lead,
          SINGLE_STOP_NOTE,
          intent.partySize !== null
            ? `Every journey and venue here hosts a party of ${intent.partySize}.`
            : null,
          intent.askedTime ? TIME_NOTE : null,
        ]
          .filter(Boolean)
          .join(" "),
        picks,
        followUps: followUpsFor({ picks, party: intent.partySize, categories, category }),
        journeys,
        ...(filteredOut.length > 0 ? { filteredOut } : {}),
      };
    }

    if (picks.length > 0) {
      const phrased = await this.#phrase({
        message,
        history,
        picks,
        party: intent.partySize,
        preferences,
        tracked: tracks !== null,
        eveningPlan,
        filteredOut,
      });
      const reply = phrased
        ? [phrased, intent.askedTime ? TIME_NOTE : null].filter(Boolean).join(" ")
        : tracks && mood
          ? composeTrackReply({
              mood,
              picks,
              party: intent.partySize,
              askedTime: intent.askedTime,
              tasteNote: tracks.tasteNote,
            })
          : composeReply({
              picks,
              party: intent.partySize,
              askedTime: intent.askedTime,
              wantsMore: intent.wantsMore,
            });
      return {
        reply,
        picks,
        followUps: followUpsFor({ picks, party: intent.partySize, categories, category }),
        ...(eveningPlan ? { eveningPlan } : {}),
        ...(filteredOut.length > 0 ? { filteredOut } : {}),
        ...(conciergePrompt ? { conciergePrompt } : {}),
      };
    }

    const featured = (await this.#discovery.featured(VIVENIQ_LIMITS.picks.max))
      .filter((experience) => !seen.has(experience.slug))
      .filter((experience) => intent.partySize === null || seats(experience, intent.partySize))
      .map((experience) => toPick(experience, "A current highlight from our hosts"));

    if (lead) {
      return {
        reply: [lead, intent.askedTime ? TIME_NOTE : null].filter(Boolean).join(" "),
        picks: featured,
        followUps: categories.slice(0, 3).map((entry) => `Something in ${entry.name}`),
        journeys,
      };
    }

    const asked =
      terms.length > 0 ? `for ${quote(latestPositive.length > 0 ? latestPositive : terms)} ` : "";
    const partyNote = intent.partySize !== null ? ` that hosts a party of ${intent.partySize}` : "";

    return {
      reply:
        featured.length > 0
          ? `I couldn’t find anything in the collection ${asked}${partyNote} just yet. Rather than guess, here are experiences our hosts are proud of right now — or describe the moment another way and I’ll look again.`
          : `I couldn’t find anything in the collection ${asked}${partyNote} just yet. Our hosts are still adding experiences — try describing the moment another way.`,
      picks: featured,
      followUps: categories.slice(0, 3).map((entry) => `Something in ${entry.name}`),
    };
  }

  async #emitServed(event: VivenIQServedEvent): Promise<void> {
    if (!this.#onServed) return;
    try {
      await this.#onServed(event);
    } catch {
      // Telemetry failures never affect traveller responses.
    }
  }

  async #journeysFor(input: {
    readonly occasion: ParsedIntent["occasion"];
    readonly preferences: TravelPreferences | null;
    readonly seen: ReadonlySet<string>;
    readonly wantsMore: boolean;
    readonly party: number | null;
    readonly known: readonly ExperienceSummary[];
  }): Promise<VivenIQJourney[]> {
    if (!input.occasion || !this.#journeys) return [];

    const selected = selectJourneys({
      journeys: this.#journeys(),
      occasion: input.occasion,
      taste: input.preferences,
      seen: input.seen,
      wantsMore: input.wantsMore,
      limit: VIVENIQ_LIMITS.journeys.max,
    });
    if (selected.length === 0) return [];

    const bySlug = new Map(input.known.map((experience) => [experience.slug, experience]));
    const needed = selected.flatMap((journey) => journey.chapters.map((c) => c.experienceSlug));
    if (needed.some((slug) => !bySlug.has(slug))) {
      const page = await this.#discovery.browse(parseFilters({}));
      for (const experience of page.items) bySlug.set(experience.slug, experience);
    }

    const fits = selected.filter(
      (journey) =>
        input.party === null ||
        journey.chapters.every((chapter) => {
          const listing = bySlug.get(chapter.experienceSlug);
          return !listing || seats(listing, input.party!);
        }),
    );

    const covers = new Map<string, { url: string; alt: string }>();
    for (const [slug, experience] of bySlug) {
      if (experience.coverUrl)
        covers.set(slug, { url: experience.coverUrl, alt: experience.coverAlt ?? "" });
    }
    return fits.map((journey) => toVivenIQJourney(journey, covers));
  }

  async #phrase(input: {
    readonly message: string;
    readonly history: readonly string[];
    readonly picks: readonly VivenIQPick[];
    readonly party: number | null;
    readonly preferences: TravelPreferences | null;
    readonly tracked: boolean;
    readonly eveningPlan: VivenIQEveningPlan | null;
    readonly filteredOut: readonly VivenIQFilteredNote[];
  }): Promise<string | null> {
    const llm = this.#llm;
    if (!llm) return null;

    const prompt = JSON.stringify({
      traveller: {
        message: input.message,
        earlierMessages: input.history,
        partySize: input.party,
        tasteProfile:
          input.preferences && input.preferences.vibes.length > 0
            ? VIBE_OPTIONS.filter((option) => input.preferences!.vibes.includes(option.value)).map(
                (option) => option.label,
              )
            : null,
      },
      presentAsCuratedTracks: input.tracked,
      ...(input.eveningPlan
        ? {
            composedEvening: {
              corridor: input.eveningPlan.corridorLabel,
              acts: input.eveningPlan.stops.map((s) => ({
                role: s.roleLabel,
                venue: shortTitle(s.title),
                acoustic: s.acousticLabel,
              })),
            },
          }
        : {}),
      ...(input.filteredOut.length > 0
        ? {
            blockedVenues: input.filteredOut.map((f) => ({
              venue: f.title,
              whyBlocked: f.reason,
            })),
          }
        : {}),
      experiences: input.picks.map((pick) => ({
        title: pick.title,
        slug: pick.slug,
        place: pick.place,
        category: pick.categoryName,
        price: pick.priceLabel,
        duration: pick.durationLabel,
        matchReasons: pick.reason,
        ...(pick.intelligence ? { narrativeWhy: pick.intelligence.headlineWhy } : {}),
        ...(pick.curation
          ? {
              curationTrack: pick.curation.trackLabel,
              vipPerks: pick.curation.vipPerks,
              curatorSecret: pick.curation.curatorSecret,
              curatedPairing: pick.curation.curatedPairing,
            }
          : {}),
      })),
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const raw = await Promise.race([
        llm.generateStructured<unknown>({
          system: VIVENIQ_SYSTEM_PROMPT,
          prompt,
          schemaName: "viveniq_reply",
          options: {
            maxOutputTokens: VIVENIQ_LLM.maxOutputTokens,
            timeoutMs: VIVENIQ_LLM.timeoutMs,
          },
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("viveniq reply timed out")),
            VIVENIQ_LLM.timeoutMs,
          );
        }),
      ]);

      const accepted = acceptReply(raw);
      if (!accepted) this.#reportFailure("model output rejected: invalid shape or factual claim");
      return accepted;
    } catch (caught) {
      this.#reportFailure(caught instanceof Error ? caught.message : "unknown error");
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  #reportFailure(reason: string): void {
    try {
      this.#onLlmFailure?.(reason);
    } catch {
      // Observability must never break a reply.
    }
  }
}

export function shortTitle(title: string): string {
  const head = title.split(/[:—]/)[0]!.trim();
  return head.length > 0 ? head : title;
}

function asSentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

const COUNT_WORDS = ["One", "Two", "Three", "Four", "Five"] as const;

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
}

function partyNote(picks: readonly VivenIQPick[], party: number | null): string | null {
  if (party === null) return null;
  return picks.length === 1
    ? `It hosts a party of ${party}.`
    : `Each one hosts a party of ${party}.`;
}

function composeReply(input: {
  readonly picks: readonly VivenIQPick[];
  readonly party: number | null;
  readonly askedTime: boolean;
  readonly wantsMore: boolean;
}): string {
  const [first, ...rest] = input.picks;
  const sentences: string[] = [];

  sentences.push(
    input.wantsMore
      ? `A change of scene, then: ${first!.title}, in ${first!.place}.`
      : `${first!.title}, in ${first!.place}, is where I’d begin.`,
  );

  if (first!.curation) {
    sentences.push(`A note from our curators: ${asSentence(first!.curation.curatorSecret)}`);
  }

  if (rest.length > 0) {
    const names = rest.map((pick) => shortTitle(pick.title));
    sentences.push(
      `Should the evening call for a different tempo, ${joinNames(names)} ${names.length === 1 ? "is" : "are"} waiting.`,
    );
  }

  const party = partyNote(input.picks, input.party);
  if (party) sentences.push(party);

  if (input.askedTime) sentences.push(TIME_NOTE);

  return sentences.join(" ");
}

function composeTrackReply(input: {
  readonly mood: (typeof MOOD_INTENTS)[number];
  readonly picks: readonly VivenIQPick[];
  readonly party: number | null;
  readonly askedTime: boolean;
  readonly tasteNote: string | null;
}): string {
  const count = input.picks.filter((pick) => pick.curation).length;
  const sentences: string[] = [input.mood.opening(COUNT_WORDS[count - 1] ?? String(count))];
  if (input.tasteNote) sentences.push(input.tasteNote);

  for (const pick of input.picks) {
    const curation = pick.curation;
    if (!curation) continue;
    const flourish = (curation.curatedPairing ?? curation.vipPerks[0])?.replace(/\s+—\s+/g, ", ");
    sentences.push(
      asSentence(
        `${curation.trackLabel}: ${shortTitle(pick.title)}${flourish ? ` — ${flourish}` : ""}`,
      ),
    );
  }

  const minutes = Math.max(0, ...input.picks.map((pick) => pick.curation?.timeSavedMinutes ?? 0));
  sentences.push(
    minutes > 0
      ? `Each comes with perks you won’t get at the door, and saves up to ${minutes} minutes of research and queueing — pay once at booking, then simply show up.`
      : "Each comes with perks you won’t get at the door — pay once at booking, then simply show up.",
  );

  const party = partyNote(input.picks, input.party);
  if (party) sentences.push(party);

  if (input.askedTime) sentences.push(TIME_NOTE);

  return sentences.join(" ");
}

function followUpsFor(input: {
  readonly picks: readonly VivenIQPick[];
  readonly party: number | null;
  readonly categories: readonly CategorySummary[];
  readonly category: CategorySummary | null;
}): string[] {
  const chips: string[] = [];

  if (input.party === null) chips.push("Table for 2");

  const otherCategory = input.categories.find(
    (entry) =>
      entry.key !== input.category?.key &&
      !input.picks.some((pick) => pick.categoryName === entry.name),
  );
  if (otherCategory) chips.push(`Something in ${otherCategory.name}`);

  chips.push("Show me something different");

  return chips.slice(0, 3);
}
