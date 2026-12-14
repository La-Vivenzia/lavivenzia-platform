import { z } from "zod";
import { getConciergeRequestService } from "@/lib/container";
import { CONCIERGE_SLA_THRESHOLD_MINUTES } from "@/modules/concierge-requests/service";
import type { JobDefinition } from "@/jobs/registry";

export const CONCIERGE_SLA_WATCH_JOB_NAME = "concierge.sla-watch";
export const CONCIERGE_SLA_WATCH_CRON = "*/5 * * * *";

const emptyPayloadSchema = z.object({}).passthrough();

/**
 * Recurring SLA escalation monitor for hostless concierge requests (LA-32).
 *
 * Runs every 5 minutes, identifies `REQUESTED` requests strictly older than
 * 15 minutes, logs structured breach metadata, and records an idempotent
 * `AuditLog` entry without transitioning request state.
 */
export const conciergeSlaWatchJob: JobDefinition<Record<string, unknown>> = {
  name: CONCIERGE_SLA_WATCH_JOB_NAME,
  schedule: CONCIERGE_SLA_WATCH_CRON,
  parse: (raw) => emptyPayloadSchema.parse(raw ?? {}),
  handler: async (_payload, context) => {
    const result = await getConciergeRequestService().runSlaWatch(context.correlationId);

    if (result.breachedCount > 0) {
      context.logger.warn(
        {
          thresholdMinutes: CONCIERGE_SLA_THRESHOLD_MINUTES,
          checkedCount: result.checkedCount,
          breachedCount: result.breachedCount,
          breachedReferences: result.breached.map((item) => item.reference),
        },
        "concierge request SLA breach detected",
      );
      return;
    }

    context.logger.info(
      {
        thresholdMinutes: CONCIERGE_SLA_THRESHOLD_MINUTES,
        checkedCount: result.checkedCount,
        breachedCount: 0,
      },
      "concierge request SLA sweep completed",
    );
  },
  options: { expireInSeconds: 120 },
};
