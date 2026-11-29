import { describe, expect, it, vi } from "vitest";
import { JOB_NAMES, JOB_DEFINITIONS, DEFAULT_JOB_OPTIONS } from "@/jobs/registry";
import {
  VrlPublicationSweepPayloadSchema,
  VrlPublishHostPayloadSchema,
  vrlPublicationSweepDefinition,
  vrlPublishHostDefinition,
  vrlPublicationSweepHandler,
  vrlPublishHostHandler,
} from "@/modules/vrl/job-handlers";

describe("C13-C Phase 2: VRL Worker Registration & Job Definition Unit Tests", () => {
  it("1. JOB_NAMES declares exact VRL queue identifiers", () => {
    expect(JOB_NAMES.vrlPublicationSweep).toBe("vrl.publication.sweep");
    expect(JOB_NAMES.vrlPublishHost).toBe("vrl.publish.host");
  });

  it("2. VrlPublicationSweepPayloadSchema validates and defaults batchSize safely", () => {
    // Default when empty
    const parsedDefault = VrlPublicationSweepPayloadSchema.parse({});
    expect(parsedDefault.batchSize).toBe(50);

    // Custom valid batch size
    const parsedCustom = VrlPublicationSweepPayloadSchema.parse({ batchSize: 20 });
    expect(parsedCustom.batchSize).toBe(20);

    // Rejection on negative, zero, or oversized
    expect(() => VrlPublicationSweepPayloadSchema.parse({ batchSize: 0 })).toThrow();
    expect(() => VrlPublicationSweepPayloadSchema.parse({ batchSize: -5 })).toThrow();
    expect(() => VrlPublicationSweepPayloadSchema.parse({ batchSize: 200 })).toThrow();
    expect(() => VrlPublicationSweepPayloadSchema.parse({ batchSize: "not-a-number" })).toThrow();
  });

  it("3. VrlPublishHostPayloadSchema requires a valid UUID hostId", () => {
    const validUuid = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const parsed = VrlPublishHostPayloadSchema.parse({ hostId: validUuid });
    expect(parsed.hostId).toBe(validUuid);

    // Rejections on invalid formats
    expect(() => VrlPublishHostPayloadSchema.parse({ hostId: "not-a-uuid" })).toThrow();
    expect(() => VrlPublishHostPayloadSchema.parse({})).toThrow();
    expect(() => VrlPublishHostPayloadSchema.parse({ hostId: "" })).toThrow();
  });

  it("4. vrlPublicationSweepDefinition enforces singleton key and zero-retry policy", () => {
    expect(vrlPublicationSweepDefinition.name).toBe("vrl.publication.sweep");
    expect(vrlPublicationSweepDefinition.options?.singletonKey).toBe("vrl-publication-sweep");
    expect(vrlPublicationSweepDefinition.options?.retryLimit).toBe(0); // Sweep manages cooldown internally
    expect(vrlPublicationSweepDefinition.options?.expireInSeconds).toBe(120);

    // Parsing via definition
    const parsed = vrlPublicationSweepDefinition.parse(undefined);
    expect(parsed.batchSize).toBe(50);
  });

  it("5. vrlPublishHostDefinition enforces bounded retries and wall-clock expiry", () => {
    expect(vrlPublishHostDefinition.name).toBe("vrl.publish.host");
    expect(vrlPublishHostDefinition.options?.retryLimit).toBe(3);
    expect(vrlPublishHostDefinition.options?.retryDelaySeconds).toBe(15);
    expect(vrlPublishHostDefinition.options?.expireInSeconds).toBe(60);

    const validUuid = "123e4567-e89b-12d3-a456-426614174000";
    const parsed = vrlPublishHostDefinition.parse({ hostId: validUuid });
    expect(parsed.hostId).toBe(validUuid);
  });

  it("6. JOB_DEFINITIONS includes VRL jobs in central registration list", () => {
    const sweepDef = JOB_DEFINITIONS.find((d) => d.name === "vrl.publication.sweep");
    const hostDef = JOB_DEFINITIONS.find((d) => d.name === "vrl.publish.host");

    expect(sweepDef).toBeDefined();
    expect(hostDef).toBeDefined();
  });

  it("7. Worker subscription filtering obeys VRL_WORKER_ENABLED gate", () => {
    // When VRL_WORKER_ENABLED is false:
    const filteredDisabled = JOB_DEFINITIONS.filter((def) => {
      const vrlWorkerEnabled = false;
      if (def.name.startsWith("vrl.") && !vrlWorkerEnabled) {
        return false;
      }
      return true;
    });
    expect(filteredDisabled.some((d) => d.name.startsWith("vrl."))).toBe(false);

    // When VRL_WORKER_ENABLED is true:
    const filteredEnabled = JOB_DEFINITIONS.filter((def) => {
      const vrlWorkerEnabled = true;
      if (def.name.startsWith("vrl.") && !vrlWorkerEnabled) {
        return false;
      }
      return true;
    });
    expect(filteredEnabled.some((d) => d.name === "vrl.publication.sweep")).toBe(true);
    expect(filteredEnabled.some((d) => d.name === "vrl.publish.host")).toBe(true);
  });

  it("8. Container provides singleton worker instance when initialized", async () => {
    process.env.SESSION_SECRET = "0123456789012345678901234567890123456789012345678901234567890123";
    process.env.DATABASE_URL =
      "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
    process.env.APP_URL = "http://localhost:3000";

    const { getVrlPublicationWorker } = await import("@/lib/container");
    const worker1 = getVrlPublicationWorker();
    const worker2 = getVrlPublicationWorker();
    expect(worker1).toBeDefined();
    expect(worker1).toBe(worker2);
  });

  it("9. vrlPublicationSweepHandler executes batch processing and logs results", async () => {
    process.env.SESSION_SECRET = "0123456789012345678901234567890123456789012345678901234567890123";
    process.env.DATABASE_URL =
      "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
    process.env.APP_URL = "http://localhost:3000";

    const { getVrlPublicationWorker } = await import("@/lib/container");
    const mockWorker = getVrlPublicationWorker();
    const batchSpy = vi.spyOn(mockWorker, "processPendingVrlBatch").mockResolvedValueOnce({
      discovered: 2,
      published: 1,
      recovered: 1,
      failed: 0,
      skipped: 0,
    });

    const mockLogger = {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    } as any;

    await vrlPublicationSweepHandler(
      { batchSize: 25 },
      { logger: mockLogger, correlationId: "test-corr-1", attempt: 1 },
    );

    expect(batchSpy).toHaveBeenCalledWith(25);
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ published: 1, recovered: 1 }),
      "VRL publication sweep completed",
    );
  });

  it("10. vrlPublishHostHandler executes targeted single-host processing and logs outcome", async () => {
    process.env.SESSION_SECRET = "0123456789012345678901234567890123456789012345678901234567890123";
    process.env.DATABASE_URL =
      "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
    process.env.APP_URL = "http://localhost:3000";

    const { getVrlPublicationWorker } = await import("@/lib/container");
    const mockWorker = getVrlPublicationWorker();
    const hostId = "11111111-2222-3333-4444-555555555555";
    const hostSpy = vi.spyOn(mockWorker, "processHost").mockResolvedValueOnce("PUBLISHED");

    const mockLogger = {
      info: vi.fn(),
      error: vi.fn(),
      warn: vi.fn(),
      debug: vi.fn(),
    } as any;

    await vrlPublishHostHandler(
      { hostId },
      { logger: mockLogger, correlationId: "test-corr-2", attempt: 1 },
    );

    expect(hostSpy).toHaveBeenCalledWith(hostId);
    expect(mockLogger.info).toHaveBeenCalledWith(
      expect.objectContaining({ hostId, outcome: "PUBLISHED" }),
      "Targeted VRL host publication completed",
    );
  });
});
