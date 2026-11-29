import { z } from "zod";
import type { JobContext, JobDefinition, JobHandler } from "@/jobs/registry";

export const VRL_JOB_NAMES = {
  vrlPublicationSweep: "vrl.publication.sweep",
  vrlPublishHost: "vrl.publish.host",
} as const;

/**
 * Zod schemas for runtime validation of queued VRL job payloads.
 */
export const VrlPublicationSweepPayloadSchema = z.object({
  batchSize: z.number().int().positive().max(100).default(50),
});

export type VrlPublicationSweepPayload = z.infer<typeof VrlPublicationSweepPayloadSchema>;

export const VrlPublishHostPayloadSchema = z.object({
  hostId: z.string().uuid("Invalid hostId UUID"),
});

export type VrlPublishHostPayload = z.infer<typeof VrlPublishHostPayloadSchema>;

/**
 * Job handler for periodic VRL publication sweep across eligible hosts.
 */
export const vrlPublicationSweepHandler: JobHandler<VrlPublicationSweepPayload> = async (
  payload: VrlPublicationSweepPayload,
  context: JobContext,
): Promise<void> => {
  context.logger.info(
    { batchSize: payload.batchSize, attempt: context.attempt },
    "Starting VRL publication sweep",
  );

  const { getVrlPublicationWorker } = await import("@/lib/container");
  const worker = getVrlPublicationWorker();
  const result = await worker.processPendingVrlBatch(payload.batchSize);

  context.logger.info(
    {
      discovered: result.discovered,
      published: result.published,
      recovered: result.recovered,
      failed: result.failed,
      skipped: result.skipped,
    },
    "VRL publication sweep completed",
  );
};

/**
 * Job handler for targeted single-host VRL publication.
 */
export const vrlPublishHostHandler: JobHandler<VrlPublishHostPayload> = async (
  payload: VrlPublishHostPayload,
  context: JobContext,
): Promise<void> => {
  context.logger.info(
    { hostId: payload.hostId, attempt: context.attempt },
    "Starting targeted VRL host publication",
  );

  const { getVrlPublicationWorker } = await import("@/lib/container");
  const worker = getVrlPublicationWorker();
  const outcome = await worker.processHost(payload.hostId);

  context.logger.info(
    { hostId: payload.hostId, outcome },
    "Targeted VRL host publication completed",
  );
};

/**
 * Job definitions for VRL publication background work.
 */
export const vrlPublicationSweepDefinition: JobDefinition<VrlPublicationSweepPayload> = {
  name: VRL_JOB_NAMES.vrlPublicationSweep,
  parse: (raw: unknown) => VrlPublicationSweepPayloadSchema.parse(raw ?? {}),
  handler: vrlPublicationSweepHandler,
  options: {
    retryLimit: 0, // Sweep handles its own failure tracking and exponential cooldown
    expireInSeconds: 120,
    singletonKey: "vrl-publication-sweep",
  },
};

export const vrlPublishHostDefinition: JobDefinition<VrlPublishHostPayload> = {
  name: VRL_JOB_NAMES.vrlPublishHost,
  parse: (raw: unknown) => VrlPublishHostPayloadSchema.parse(raw),
  handler: vrlPublishHostHandler,
  options: {
    retryLimit: 3,
    retryDelaySeconds: 15,
    expireInSeconds: 60,
  },
};
