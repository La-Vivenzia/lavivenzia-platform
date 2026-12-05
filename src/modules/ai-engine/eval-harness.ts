import type { ExperienceSummary } from "@/modules/discovery/ports";
import type { TasteGenome } from "@/modules/taste-genome/types";
import type { TravelPreferences } from "@/modules/user-profile/profile";
import type { VivenIQService } from "@/modules/viveniq/service";

/**
 * Reusable evaluation harness measuring VivenIQ retrieval & constraint accuracy
 * across Hinglish, semantic vibe, negation, budget, capacity, and guard cases.
 */

export interface EvalCase {
  readonly id: string;
  readonly message: string;
  readonly history?: readonly string[];
  readonly seen?: readonly string[];
  readonly preferences?: TravelPreferences | null;
  readonly genome?: TasteGenome | null;
  /** At least one of these slugs must appear in top-3 picks when non-empty. */
  readonly expectedAnySlugs?: readonly string[];
  /** Slugs that MUST NOT appear anywhere in returned picks (negations / over-budget). */
  readonly forbiddenSlugs?: readonly string[];
  /** Maximum rupee price/unit permitted across all returned picks. */
  readonly maxAllowedPriceMinor?: number;
  /** Party size that every returned pick must seat. */
  readonly requiredPartySize?: number;
  /** Expect sovereign identity / off-topic deflection regex in reply. */
  readonly expectedReplyPattern?: RegExp;
}

export interface EvalSummary {
  readonly totalCases: number;
  readonly recallAt3Rate: number;
  readonly negationComplianceRate: number;
  readonly constraintComplianceRate: number;
  readonly meanReciprocalRank: number;
  readonly failures: readonly { readonly id: string; readonly reason: string }[];
}

export async function runVivenIQEvalSuite(input: {
  readonly service: VivenIQService;
  readonly cases: readonly EvalCase[];
  readonly catalogueBySlug: ReadonlyMap<string, ExperienceSummary>;
}): Promise<EvalSummary> {
  let recallHits = 0;
  let recallTotal = 0;
  let negationPasses = 0;
  let negationTotal = 0;
  let constraintPasses = 0;
  let constraintTotal = 0;
  let reciprocalSum = 0;
  const failures: { readonly id: string; readonly reason: string }[] = [];

  for (const testCase of input.cases) {
    const response = await input.service.respond({
      message: testCase.message,
      ...(testCase.history ? { history: testCase.history } : {}),
      ...(testCase.seen ? { seen: testCase.seen } : {}),
      ...(testCase.preferences !== undefined ? { preferences: testCase.preferences } : {}),
      ...(testCase.genome !== undefined ? { genome: testCase.genome } : {}),
    });

    const returnedSlugs = response.picks.map((pick) => pick.slug);

    if (testCase.expectedReplyPattern && !testCase.expectedReplyPattern.test(response.reply)) {
      failures.push({
        id: testCase.id,
        reason: `Reply did not match ${String(testCase.expectedReplyPattern)} (got "${response.reply}")`,
      });
    }

    if (testCase.expectedAnySlugs && testCase.expectedAnySlugs.length > 0) {
      recallTotal++;
      const top3 = returnedSlugs.slice(0, 3);
      const hitIdx = top3.findIndex((slug) => testCase.expectedAnySlugs!.includes(slug));
      if (hitIdx >= 0) {
        recallHits++;
        reciprocalSum += 1 / (hitIdx + 1);
      } else {
        failures.push({
          id: testCase.id,
          reason: `Expected one of [${testCase.expectedAnySlugs.join(", ")}] in top-3, got [${top3.join(", ")}]`,
        });
      }
    }

    if (testCase.forbiddenSlugs && testCase.forbiddenSlugs.length > 0) {
      negationTotal++;
      const violated = returnedSlugs.filter((slug) => testCase.forbiddenSlugs!.includes(slug));
      if (violated.length === 0) {
        negationPasses++;
      } else {
        failures.push({
          id: testCase.id,
          reason: `Forbidden slug(s) appeared: [${violated.join(", ")}]`,
        });
      }
    }

    if (testCase.maxAllowedPriceMinor !== undefined || testCase.requiredPartySize !== undefined) {
      constraintTotal++;
      const broken = returnedSlugs.some((slug) => {
        const exp = input.catalogueBySlug.get(slug);
        if (!exp) return false;
        if (
          testCase.maxAllowedPriceMinor !== undefined &&
          exp.basePriceMinor !== null &&
          exp.basePriceMinor > testCase.maxAllowedPriceMinor
        ) {
          return true;
        }
        if (
          testCase.requiredPartySize !== undefined &&
          (exp.minGuests > testCase.requiredPartySize ||
            (exp.maxGuests !== null && exp.maxGuests < testCase.requiredPartySize))
        ) {
          return true;
        }
        return false;
      });

      if (!broken) {
        constraintPasses++;
      } else {
        failures.push({
          id: testCase.id,
          reason: `Constraint violated across picks [${returnedSlugs.join(", ")}]`,
        });
      }
    }
  }

  return {
    totalCases: input.cases.length,
    recallAt3Rate: recallTotal > 0 ? recallHits / recallTotal : 1,
    negationComplianceRate: negationTotal > 0 ? negationPasses / negationTotal : 1,
    constraintComplianceRate: constraintTotal > 0 ? constraintPasses / constraintTotal : 1,
    meanReciprocalRank: recallTotal > 0 ? reciprocalSum / recallTotal : 1,
    failures,
  };
}
