import { afterEach, describe, expect, it, vi } from "vitest";
import { createConciergeRequestRepository } from "@/adapters/persistence/prisma/concierge-request-repositories";
import type { PrismaClient } from "@/lib/db";
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  UnauthenticatedError,
  ValidationError,
} from "@/lib/errors";
import type { Principal } from "@/modules/auth/authorization";
import { PERMISSIONS } from "@/modules/auth/permissions";
import type {
  ApplyOpsDecisionOutcome,
  ConciergeRequestRepository,
  ConciergeSlaBreachCandidate,
  OpsConciergeDecisionData,
  OpsConciergeRepository,
  PersistedConciergeRequest,
} from "@/modules/concierge-requests/ports";
import { ConciergeRequestService } from "@/modules/concierge-requests/service";
import {
  OPS_CONCIERGE_QUEUE_STATUSES,
  OpsConciergeDecisionInput,
  OpsConciergeRequestQueryInput,
  type ConciergeRequestStatus,
} from "@/modules/concierge-requests/types";
import type { DiscoveryRepository } from "@/modules/discovery/ports";

const OPS_USER_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const PATRON_ID = "33333333-3333-4333-8333-333333333333";
const REQ_1 = "44444444-4444-4444-8444-444444444444";
const REQ_2 = "55555555-5555-4555-8555-555555555555";
const FIXED_NOW = new Date("2026-12-13T10:00:00.000Z");

function makePrincipal(overrides: Partial<Principal> = {}): Principal {
  return {
    userId: OPS_USER_ID,
    email: "ops@lavivenzia.com",
    sessionId: SESSION_ID,
    roles: ["operations"],
    permissions: new Set([
      PERMISSIONS.EXPERIENCE_READ_ALL,
      PERMISSIONS.EXPERIENCE_APPROVE,
      PERMISSIONS.BOOKING_READ_ALL,
    ]),
    mfaSatisfied: true,
    lastAuthenticatedAt: FIXED_NOW,
    ...overrides,
  };
}

function makePersisted(
  id: string,
  status: ConciergeRequestStatus,
  createdAt: Date = new Date("2026-12-13T09:00:00.000Z"),
): PersistedConciergeRequest {
  return {
    id,
    reference: `LV-CR-${id.slice(0, 6).toUpperCase()}`,
    userId: PATRON_ID,
    sourceType: "evening_plan",
    planShareCode: "k9m2x7pq",
    patronName: "Aarav Mehta",
    patronPhone: "+91-9876543210",
    requestedDate: new Date("2026-12-24T00:00:00.000Z"),
    preferredWindow: "19:30-22:30",
    guestCount: 2,
    estimatedTotalMinor: 369800,
    currency: "INR",
    specialNotes: "Corner booth",
    status,
    opsConfirmationRef: null,
    opsTableNote: null,
    confirmedAt: null,
    createdAt,
    updatedAt: createdAt,
    stops: [
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2",
        stepOrder: 2,
        experienceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2",
        experienceSlug: "act-two",
        title: "Act Two",
        unitPriceMinor: 95000,
        pricingUnit: "PER_PERSON",
      },
      {
        id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
        stepOrder: 1,
        experienceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
        experienceSlug: "act-one",
        title: "Act One",
        unitPriceMinor: 89900,
        pricingUnit: "PER_PERSON",
      },
    ],
  };
}

const emptyDiscovery: DiscoveryRepository = {
  async listExperiences() {
    return { items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 };
  },
  async findExperienceBySlug() {
    return null;
  },
  async featuredExperiences() {
    return [];
  },
  async listDestinations() {
    return [];
  },
  async findDestination() {
    return null;
  },
  async listCategories() {
    return [];
  },
};

function createInMemoryOpsRepo(initial: readonly PersistedConciergeRequest[] = []) {
  const records = new Map<string, PersistedConciergeRequest>(initial.map((r) => [r.id, r]));
  const auditLogs: Array<Record<string, unknown>> = [];
  const breachedIds = new Set<string>();

  const repository: ConciergeRequestRepository & OpsConciergeRepository = {
    async create() {
      throw new Error("Not used in LA-32 unit tests");
    },
    async listByUserId() {
      return [];
    },
    async cancelIfCancellable() {
      return { outcome: "not_found" };
    },
    async listForOps(status) {
      const allowed = status
        ? new Set<string>([status])
        : new Set<string>(OPS_CONCIERGE_QUEUE_STATUSES);
      return [...records.values()]
        .filter((r) => allowed.has(r.status))
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },
    async applyOpsDecision(data: OpsConciergeDecisionData): Promise<ApplyOpsDecisionOutcome> {
      const existing = records.get(data.id);
      if (!existing) return { outcome: "not_found" };
      if (!data.allowedFromStatuses.includes(existing.status)) {
        return { outcome: "conflict" };
      }
      const updated: PersistedConciergeRequest = {
        ...existing,
        status: data.nextStatus,
        opsConfirmationRef: data.opsConfirmationRef ?? existing.opsConfirmationRef,
        opsTableNote: data.opsTableNote ?? existing.opsTableNote,
        confirmedAt: data.confirmedAt ?? existing.confirmedAt,
        updatedAt: FIXED_NOW,
      };
      records.set(data.id, updated);
      auditLogs.push({
        actorId: data.audit.actorId,
        sessionId: data.audit.sessionId,
        action: `concierge.request.${data.action}`,
        subjectType: "concierge_request",
        subjectId: data.id,
        before: { status: existing.status },
        after: {
          status: data.nextStatus,
          ...(data.declineReason ? { declineReason: data.declineReason } : {}),
        },
        ipAddress: data.audit.ipAddress,
        correlationId: data.audit.correlationId,
      });
      return { outcome: "updated", request: updated };
    },
    async findStaleRequested(cutoff: Date): Promise<readonly ConciergeSlaBreachCandidate[]> {
      return [...records.values()]
        .filter((r) => r.status === "REQUESTED" && r.createdAt < cutoff)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .map((r) => ({
          id: r.id,
          reference: r.reference,
          createdAt: r.createdAt,
          userId: r.userId,
        }));
    },
    async recordSlaBreachIfUnflagged(candidate, metadata): Promise<boolean> {
      if (breachedIds.has(candidate.id)) return false;
      breachedIds.add(candidate.id);
      auditLogs.push({
        actorId: null,
        action: "concierge.sla_breached",
        subjectType: "concierge_request",
        subjectId: candidate.id,
        after: { reference: candidate.reference, ...metadata },
      });
      return true;
    },
  };

  return { repository, records, auditLogs, breachedIds };
}

describe("LA-32 Ops Concierge Domain, RBAC, Transitions & SLA", () => {
  it("enforces MFA and EXPERIENCE_READ_ALL permission, including content_admin policy", async () => {
    const { repository } = createInMemoryOpsRepo([makePersisted(REQ_1, "REQUESTED")]);
    const service = new ConciergeRequestService({
      repository,
      opsRepository: repository,
      discovery: emptyDiscovery,
      now: () => FIXED_NOW,
    });

    await expect(
      service.listOpsRequests(makePrincipal({ mfaSatisfied: false }), {}),
    ).rejects.toThrow(UnauthenticatedError);

    await expect(
      service.listOpsRequests(
        makePrincipal({
          roles: ["traveller"],
          permissions: new Set([PERMISSIONS.BOOKING_READ_OWN]),
        }),
        {},
      ),
    ).rejects.toThrow(ForbiddenError);

    const contentAdmin = makePrincipal({
      roles: ["content_admin"],
      permissions: new Set([PERMISSIONS.EXPERIENCE_READ_ALL, PERMISSIONS.CONTENT_MODERATE]),
      mfaSatisfied: true,
    });
    const listRes = await service.listOpsRequests(contentAdmin, {});
    expect(listRes.requests).toHaveLength(1);
  });

  it("lists ops queue oldest-first, orders stops by stepOrder, and filters by status", async () => {
    const older = makePersisted(REQ_1, "REQUESTED", new Date("2026-12-13T08:00:00.000Z"));
    const newer = makePersisted(REQ_2, "CONFIRMING", new Date("2026-12-13T09:00:00.000Z"));
    const cancelled = makePersisted("66666666-6666-4666-8666-666666666666", "CANCELLED");

    const { repository } = createInMemoryOpsRepo([newer, cancelled, older]);
    const service = new ConciergeRequestService({
      repository,
      opsRepository: repository,
      discovery: emptyDiscovery,
      now: () => FIXED_NOW,
    });

    const allOps = await service.listOpsRequests(makePrincipal(), {});
    expect(allOps.requests.map((r) => r.id)).toEqual([REQ_1, REQ_2]);
    expect(allOps.requests[0]?.stops.map((s) => s.stepOrder)).toEqual([1, 2]);

    const confirmingOnly = await service.listOpsRequests(
      makePrincipal(),
      OpsConciergeRequestQueryInput.parse({ status: "CONFIRMING" }),
    );
    expect(confirmingOnly.requests.map((r) => r.id)).toEqual([REQ_2]);

    expect(() => OpsConciergeRequestQueryInput.parse({ status: "CANCELLED" })).toThrow();
  });

  it("validates decision payloads strictly and rejects unknown or action-mismatched fields", () => {
    expect(() =>
      OpsConciergeDecisionInput.parse({
        action: "confirm",
        actorId: "spoofed",
      }),
    ).toThrow();

    expect(() =>
      OpsConciergeDecisionInput.parse({
        action: "mark_confirming",
        opsConfirmationRef: "REF-1",
      }),
    ).toThrow();

    expect(() =>
      OpsConciergeDecisionInput.parse({
        action: "confirm",
        declineReason: "Not allowed here",
      }),
    ).toThrow();

    expect(() =>
      OpsConciergeDecisionInput.parse({
        action: "decline",
        opsConfirmationRef: "REF-1",
      }),
    ).toThrow();

    const parsedDecline = OpsConciergeDecisionInput.parse({
      action: "decline",
      declineReason: "Venue fully booked for private event",
    });
    expect(parsedDecline.declineReason).toBe("Venue fully booked for private event");
  });

  it("enforces all allowed/invalid state transitions, sets confirmedAt from server clock, and handles 404/409", async () => {
    const reqA = makePersisted(REQ_1, "REQUESTED");
    const reqB = makePersisted(REQ_2, "REQUESTED");
    const finalizedCancelled = makePersisted("66666666-6666-4666-8666-666666666666", "CANCELLED");
    const finalizedCompleted = makePersisted("77777777-7777-4777-8777-777777777777", "COMPLETED");

    const { repository, auditLogs } = createInMemoryOpsRepo([
      reqA,
      reqB,
      finalizedCancelled,
      finalizedCompleted,
    ]);
    const service = new ConciergeRequestService({
      repository,
      opsRepository: repository,
      discovery: emptyDiscovery,
      now: () => FIXED_NOW,
    });
    const ctx = { ipAddress: "203.0.113.10", correlationId: "corr-123" };

    await expect(
      service.decideOnOpsRequest(makePrincipal(), "not-a-uuid", { action: "confirm" }, ctx),
    ).rejects.toThrow(ValidationError);

    await expect(
      service.decideOnOpsRequest(
        makePrincipal(),
        "88888888-8888-4888-8888-888888888888",
        { action: "confirm" },
        ctx,
      ),
    ).rejects.toThrow(NotFoundError);

    // REQUESTED -> CONFIRMING
    const confirming = await service.decideOnOpsRequest(
      makePrincipal(),
      REQ_1,
      { action: "mark_confirming", opsTableNote: "Called venue manager" },
      ctx,
    );
    expect(confirming.request.status).toBe("CONFIRMING");
    expect(confirming.request.confirmedAt).toBeNull();

    // CONFIRMING -> mark_confirming -> 409
    await expect(
      service.decideOnOpsRequest(makePrincipal(), REQ_1, { action: "mark_confirming" }, ctx),
    ).rejects.toThrow(ConflictError);

    // CONFIRMING -> CONFIRMED_AT_VENUE
    const confirmed = await service.decideOnOpsRequest(
      makePrincipal(),
      REQ_1,
      { action: "confirm", opsConfirmationRef: "VEN-991", opsTableNote: "Terrace booth" },
      ctx,
    );
    expect(confirmed.request.status).toBe("CONFIRMED_AT_VENUE");
    expect(confirmed.request.confirmedAt).toBe(FIXED_NOW.toISOString());
    expect(confirmed.request.opsConfirmationRef).toBe("VEN-991");

    // REQUESTED -> DECLINED with declineReason in AuditLog
    const declined = await service.decideOnOpsRequest(
      makePrincipal(),
      REQ_2,
      { action: "decline", declineReason: "Sold out on NYE" },
      ctx,
    );
    expect(declined.request.status).toBe("DECLINED");
    expect(auditLogs[auditLogs.length - 1]).toMatchObject({
      actorId: OPS_USER_ID,
      action: "concierge.request.decline",
      subjectId: REQ_2,
      ipAddress: "203.0.113.10",
      correlationId: "corr-123",
      after: { status: "DECLINED", declineReason: "Sold out on NYE" },
    });

    // Finalized states -> 409
    for (const id of [REQ_1, REQ_2, finalizedCancelled.id, finalizedCompleted.id]) {
      await expect(
        service.decideOnOpsRequest(makePrincipal(), id, { action: "confirm" }, ctx),
      ).rejects.toThrow(ConflictError);
    }
  });

  it("enforces atomic transaction boundary in Prisma repository for decisions and AuditLog rollback", async () => {
    const baseRow = makePersisted(REQ_1, "REQUESTED");
    let persistedStatus: ConciergeRequestStatus = "REQUESTED";
    let topLevelAuditCalled = false;

    const makeFakePrisma = (failAudit: boolean, updateCount = 1) => {
      const opOrder: string[] = [];
      const txQueryRaw = vi.fn(async () => {
        opOrder.push("row_for_update");
        return [{ status: persistedStatus }];
      });
      const txUpdateMany = vi.fn(async () => {
        opOrder.push("update_many");
        if (updateCount === 1) {
          persistedStatus = "DECLINED";
        }
        return { count: updateCount };
      });
      const txAuditCreate = vi.fn(async () => {
        opOrder.push("audit_create");
        if (failAudit) {
          throw new Error("audit_log write failed");
        }
        return { id: BigInt(1) };
      });

      const tx = {
        $queryRaw: txQueryRaw,
        conciergeRequest: {
          findUnique: vi.fn(async (args: { include?: unknown }) => {
            if (args.include) {
              return { ...baseRow, status: persistedStatus };
            }
            return { id: REQ_1, status: persistedStatus };
          }),
          updateMany: txUpdateMany,
        },
        auditLog: {
          create: txAuditCreate,
        },
      };

      const prisma = {
        $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) => {
          const snapshot = persistedStatus;
          try {
            return await fn(tx);
          } catch (err) {
            persistedStatus = snapshot;
            throw err;
          }
        }),
        auditLog: {
          create: vi.fn(async () => {
            topLevelAuditCalled = true;
            return { id: BigInt(99) };
          }),
        },
      } as unknown as PrismaClient;

      return { prisma, txQueryRaw, txUpdateMany, txAuditCreate, opOrder };
    };

    // 1. Audit failure rolls back status update inside same tx
    const failCase = makeFakePrisma(true, 1);
    const repoFail = createConciergeRequestRepository(failCase.prisma);
    await expect(
      repoFail.applyOpsDecision({
        id: REQ_1,
        action: "decline",
        allowedFromStatuses: ["REQUESTED", "CONFIRMING"],
        nextStatus: "DECLINED",
        opsConfirmationRef: null,
        opsTableNote: null,
        declineReason: "Venue closed",
        confirmedAt: null,
        audit: {
          actorId: OPS_USER_ID,
          sessionId: SESSION_ID,
          ipAddress: "203.0.113.10",
          correlationId: "corr-fail",
        },
      }),
    ).rejects.toThrow("audit_log write failed");
    expect(persistedStatus).toBe("REQUESTED");
    expect(topLevelAuditCalled).toBe(false);

    // 2. Conditional update conflict creates zero audit entries
    const conflictCase = makeFakePrisma(false, 0);
    const repoConflict = createConciergeRequestRepository(conflictCase.prisma);
    const conflictRes = await repoConflict.applyOpsDecision({
      id: REQ_1,
      action: "confirm",
      allowedFromStatuses: ["REQUESTED", "CONFIRMING"],
      nextStatus: "CONFIRMED_AT_VENUE",
      opsConfirmationRef: "REF",
      opsTableNote: null,
      declineReason: null,
      confirmedAt: FIXED_NOW,
      audit: {
        actorId: OPS_USER_ID,
        sessionId: SESSION_ID,
        ipAddress: "203.0.113.10",
        correlationId: "corr-conflict",
      },
    });
    expect(conflictRes).toEqual({ outcome: "conflict" });
    expect(conflictCase.txAuditCreate).not.toHaveBeenCalled();

    // 3. Success uses same tx client and stores declineReason in AuditLog.after
    const okCase = makeFakePrisma(false, 1);
    const repoOk = createConciergeRequestRepository(okCase.prisma);
    const okRes = await repoOk.applyOpsDecision({
      id: REQ_1,
      action: "decline",
      allowedFromStatuses: ["REQUESTED", "CONFIRMING"],
      nextStatus: "DECLINED",
      opsConfirmationRef: null,
      opsTableNote: null,
      declineReason: "Private buyout",
      confirmedAt: null,
      audit: {
        actorId: OPS_USER_ID,
        sessionId: SESSION_ID,
        ipAddress: "203.0.113.10",
        correlationId: "corr-ok",
      },
    });
    expect(okRes.outcome).toBe("updated");
    expect(okCase.txAuditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          actorId: OPS_USER_ID,
          sessionId: SESSION_ID,
          action: "concierge.request.decline",
          subjectType: "concierge_request",
          subjectId: REQ_1,
          before: { status: "REQUESTED" },
          after: { status: "DECLINED", declineReason: "Private buyout" },
          ipAddress: "203.0.113.10",
          correlationId: "corr-ok",
        }),
      }),
    );
    expect(topLevelAuditCalled).toBe(false);
    expect(okCase.txQueryRaw).toHaveBeenCalledTimes(1);
    expect(okCase.opOrder).toEqual(["row_for_update", "update_many", "audit_create"]);
  });

  it("enforces SLA 15-minute strict boundary, ignores non-REQUESTED, deduplicates with advisory lock, and surfaces audit errors", async () => {
    const exactly15m = makePersisted(
      "10000000-0000-4000-8000-000000000001",
      "REQUESTED",
      new Date(FIXED_NOW.getTime() - 15 * 60_000),
    );
    const younger14m = makePersisted(
      "10000000-0000-4000-8000-000000000002",
      "REQUESTED",
      new Date(FIXED_NOW.getTime() - 14 * 60_000),
    );
    const older16m = makePersisted(
      "10000000-0000-4000-8000-000000000003",
      "REQUESTED",
      new Date(FIXED_NOW.getTime() - 16 * 60_000),
    );
    const confirming20m = makePersisted(
      "10000000-0000-4000-8000-000000000004",
      "CONFIRMING",
      new Date(FIXED_NOW.getTime() - 20 * 60_000),
    );

    const { repository, records, auditLogs } = createInMemoryOpsRepo([
      exactly15m,
      younger14m,
      older16m,
      confirming20m,
    ]);
    const service = new ConciergeRequestService({
      repository,
      opsRepository: repository,
      discovery: emptyDiscovery,
      now: () => FIXED_NOW,
    });

    const sweep1 = await service.runSlaWatch("sla-corr-1");
    expect(sweep1.checkedCount).toBe(1);
    expect(sweep1.breachedCount).toBe(1);
    expect(sweep1.breached.map((b) => b.id)).toEqual([older16m.id]);
    // No automatic state transition occurs
    expect(records.get(older16m.id)?.status).toBe("REQUESTED");

    // Duplicate run -> deduplicated, zero new breach audit rows
    const sweep2 = await service.runSlaWatch("sla-corr-2");
    expect(sweep2.checkedCount).toBe(1);
    expect(sweep2.breachedCount).toBe(0);
    expect(auditLogs).toHaveLength(1);

    // Verify Prisma advisory lock + row lock + deduplication query in repository adapter
    const lockCalls: unknown[] = [];
    let existingBreach = false;
    let lockChain = Promise.resolve();
    const fakeSlaPrisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          $executeRaw: vi.fn(async (...args: unknown[]) => {
            lockCalls.push(args);
            const prev = lockChain;
            let release!: () => void;
            lockChain = new Promise<void>((resolve) => {
              release = resolve;
            });
            await prev;
            txRelease = release;
            return 1;
          }),
          $queryRaw: vi.fn(async () => [{ status: "REQUESTED", created_at: older16m.createdAt }]),
          auditLog: {
            findFirst: vi.fn(async () => (existingBreach ? { id: BigInt(1) } : null)),
            create: vi.fn(async () => {
              existingBreach = true;
              return { id: BigInt(1) };
            }),
          },
        };
        let txRelease: (() => void) | undefined;
        try {
          return await fn(tx);
        } finally {
          txRelease?.();
        }
      }),
    } as unknown as PrismaClient;

    const repoSla = createConciergeRequestRepository(fakeSlaPrisma);
    const candidate: ConciergeSlaBreachCandidate = {
      id: older16m.id,
      reference: older16m.reference,
      createdAt: older16m.createdAt,
      userId: PATRON_ID,
    };
    const cutoff = new Date(FIXED_NOW.getTime() - 15 * 60_000);
    const meta = { cutoff, thresholdMinutes: 15, ageMinutes: 16, correlationId: "sla-lock" };
    const [first, second] = await Promise.all([
      repoSla.recordSlaBreachIfUnflagged(candidate, meta),
      repoSla.recordSlaBreachIfUnflagged(candidate, meta),
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(lockCalls).toHaveLength(2);
  });

  it("LA32-F1: revalidates row-locked status and cutoff inside transaction before SLA audit creation", async () => {
    const cutoff = new Date(FIXED_NOW.getTime() - 15 * 60_000);
    const olderCreatedAt = new Date(cutoff.getTime() - 60_000);
    const candidate: ConciergeSlaBreachCandidate = {
      id: REQ_1,
      reference: "LV-CR-444444",
      createdAt: olderCreatedAt,
      userId: PATRON_ID,
    };
    const meta = { cutoff, thresholdMinutes: 15, ageMinutes: 16, correlationId: "sla-recheck" };

    function runWithLockedRow(opts: {
      lockedRows: Array<{ status: string; created_at: Date }>;
      hasExistingAudit?: boolean;
      failAuditInsert?: boolean;
    }) {
      const opOrder: string[] = [];
      let auditInserted = false;
      const fakePrisma = {
        $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
          const tx = {
            $executeRaw: vi.fn(async () => {
              opOrder.push("advisory_lock");
              return 1;
            }),
            $queryRaw: vi.fn(async () => {
              opOrder.push("row_for_update");
              return opts.lockedRows;
            }),
            auditLog: {
              findFirst: vi.fn(async () => {
                opOrder.push("audit_find_first");
                return opts.hasExistingAudit ? { id: BigInt(1) } : null;
              }),
              create: vi.fn(async () => {
                opOrder.push("audit_create");
                if (opts.failAuditInsert) {
                  throw new Error("audit insert failed");
                }
                auditInserted = true;
                return { id: BigInt(1) };
              }),
            },
          };
          try {
            return await fn(tx);
          } catch (err) {
            auditInserted = false;
            throw err;
          }
        }),
      } as unknown as PrismaClient;

      return {
        repo: createConciergeRequestRepository(fakePrisma),
        opOrder,
        wasAuditInserted: () => auditInserted,
      };
    }

    // 1 & 9. Still REQUESTED and older than cutoff -> advisory_lock -> row_for_update -> audit_find_first -> audit_create
    const eligible = runWithLockedRow({
      lockedRows: [{ status: "REQUESTED", created_at: olderCreatedAt }],
    });
    await expect(eligible.repo.recordSlaBreachIfUnflagged(candidate, meta)).resolves.toBe(true);
    expect(eligible.opOrder).toEqual([
      "advisory_lock",
      "row_for_update",
      "audit_find_first",
      "audit_create",
    ]);
    expect(eligible.wasAuditInserted()).toBe(true);

    // 2, 3, 4. Status changed before row lock (CONFIRMING, CONFIRMED_AT_VENUE, DECLINED) -> no audit
    for (const status of ["CONFIRMING", "CONFIRMED_AT_VENUE", "DECLINED"] as const) {
      const changed = runWithLockedRow({
        lockedRows: [{ status, created_at: olderCreatedAt }],
      });
      await expect(changed.repo.recordSlaBreachIfUnflagged(candidate, meta)).resolves.toBe(false);
      expect(changed.opOrder).toEqual(["advisory_lock", "row_for_update"]);
      expect(changed.wasAuditInserted()).toBe(false);
    }

    // 5. Request no longer exists -> no audit
    const missing = runWithLockedRow({ lockedRows: [] });
    await expect(missing.repo.recordSlaBreachIfUnflagged(candidate, meta)).resolves.toBe(false);
    expect(missing.opOrder).toEqual(["advisory_lock", "row_for_update"]);

    // 6. Request is exactly 15 minutes old (createdAt === cutoff) -> no audit
    const exact15 = runWithLockedRow({
      lockedRows: [{ status: "REQUESTED", created_at: cutoff }],
    });
    await expect(exact15.repo.recordSlaBreachIfUnflagged(candidate, meta)).resolves.toBe(false);
    expect(exact15.opOrder).toEqual(["advisory_lock", "row_for_update"]);

    // 7. Request is newer than cutoff -> no audit
    const newer = runWithLockedRow({
      lockedRows: [{ status: "REQUESTED", created_at: new Date(cutoff.getTime() + 1000) }],
    });
    await expect(newer.repo.recordSlaBreachIfUnflagged(candidate, meta)).resolves.toBe(false);
    expect(newer.opOrder).toEqual(["advisory_lock", "row_for_update"]);

    // 8. Existing breach audit -> no duplicate audit
    const dup = runWithLockedRow({
      lockedRows: [{ status: "REQUESTED", created_at: olderCreatedAt }],
      hasExistingAudit: true,
    });
    await expect(dup.repo.recordSlaBreachIfUnflagged(candidate, meta)).resolves.toBe(false);
    expect(dup.opOrder).toEqual(["advisory_lock", "row_for_update", "audit_find_first"]);
    expect(dup.wasAuditInserted()).toBe(false);

    // 10. Audit insertion failure rolls back transaction
    const failAudit = runWithLockedRow({
      lockedRows: [{ status: "REQUESTED", created_at: olderCreatedAt }],
      failAuditInsert: true,
    });
    await expect(failAudit.repo.recordSlaBreachIfUnflagged(candidate, meta)).rejects.toThrow(
      "audit insert failed",
    );
    expect(failAudit.wasAuditInserted()).toBe(false);
  });

  it("registers concierge.sla-watch job with */5 * * * * cron in JOB_DEFINITIONS", async () => {
    vi.resetModules();
    vi.doMock("@/lib/logger", () => ({
      getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      withLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
    }));
    vi.doMock("@/lib/container", () => ({
      env: { APP_URL: "http://localhost:3000" },
      getAiRepository: () => ({}),
      getConciergeRequestService: () => ({}),
    }));
    vi.doMock("@/lib/env", () => ({
      env: { APP_URL: "http://localhost:3000" },
    }));

    const { CONCIERGE_SLA_WATCH_CRON, CONCIERGE_SLA_WATCH_JOB_NAME } =
      await import("@/jobs/concierge-sla-watch");
    const { JOB_DEFINITIONS, JOB_NAMES } = await import("@/jobs/registry");

    expect(JOB_NAMES.CONCIERGE_SLA_WATCH).toBe(CONCIERGE_SLA_WATCH_JOB_NAME);
    const def = JOB_DEFINITIONS.find((j) => j.name === CONCIERGE_SLA_WATCH_JOB_NAME);
    expect(def).toBeDefined();
    expect(def?.schedule).toBe(CONCIERGE_SLA_WATCH_CRON);
    expect(def?.schedule).toBe("*/5 * * * *");
    vi.resetModules();
  });
});

describe("LA-32 Ops HTTP Routes & SLA Job Handler", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function setupHttpMocks(overrides?: {
    principal?: Principal | null;
    assertSameOrigin?: () => Promise<void>;
    listOpsRequests?: ConciergeRequestService["listOpsRequests"];
    decideOnOpsRequest?: ConciergeRequestService["decideOnOpsRequest"];
    runSlaWatch?: ConciergeRequestService["runSlaWatch"];
  }) {
    vi.resetModules();
    const errors = await import("@/lib/errors");
    const assertSameOrigin = vi.fn(overrides?.assertSameOrigin ?? (async () => {}));
    const requirePrincipal = vi.fn(async () => {
      if (overrides?.principal === null) {
        throw new errors.UnauthenticatedError();
      }
      return overrides?.principal ?? makePrincipal();
    });
    const getRequestContext = vi.fn(async () => ({
      ipAddress: "203.0.113.55",
      userAgent: "vitest",
      correlationId: "corr-http-1",
    }));

    const { ConciergeRequestService: DynamicService } =
      await import("@/modules/concierge-requests/service");
    const { repository } = createInMemoryOpsRepo([makePersisted(REQ_1, "REQUESTED")]);
    const realService = new DynamicService({
      repository,
      opsRepository: repository,
      discovery: emptyDiscovery,
      now: () => FIXED_NOW,
    });

    const serviceProxy = {
      listOpsRequests: overrides?.listOpsRequests ?? realService.listOpsRequests.bind(realService),
      decideOnOpsRequest:
        overrides?.decideOnOpsRequest ?? realService.decideOnOpsRequest.bind(realService),
      runSlaWatch: overrides?.runSlaWatch ?? realService.runSlaWatch.bind(realService),
    };

    vi.doMock("@/lib/logger", () => ({
      getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      withLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
    }));
    vi.doMock("@/lib/auth-context", () => ({
      assertSameOrigin,
      requirePrincipal,
      getRequestContext,
    }));
    vi.doMock("@/lib/container", () => ({
      env: { APP_URL: "http://localhost:3000" },
      getConciergeRequestService: () => serviceProxy,
    }));

    const { GET: listRoute } = await import("@/app/api/v1/ops/requests/route");
    const { POST: decisionRoute } = await import("@/app/api/v1/ops/requests/[id]/decision/route");
    const { conciergeSlaWatchJob } = await import("@/jobs/concierge-sla-watch");

    return { listRoute, decisionRoute, conciergeSlaWatchJob };
  }

  it("GET /api/v1/ops/requests enforces auth (401), MFA (401), RBAC (403), CSRF (403), query validation (400), and 200", async () => {
    const unauth = await setupHttpMocks({ principal: null });
    const r401 = await unauth.listRoute(
      new Request("http://localhost/api/v1/ops/requests"),
      undefined,
    );
    expect(r401.status).toBe(401);

    const noMfa = await setupHttpMocks({ principal: makePrincipal({ mfaSatisfied: false }) });
    const r401Mfa = await noMfa.listRoute(
      new Request("http://localhost/api/v1/ops/requests"),
      undefined,
    );
    expect(r401Mfa.status).toBe(401);

    const noPerm = await setupHttpMocks({
      principal: makePrincipal({ roles: ["host"], permissions: new Set() }),
    });
    const r403 = await noPerm.listRoute(
      new Request("http://localhost/api/v1/ops/requests"),
      undefined,
    );
    expect(r403.status).toBe(403);

    const badOrigin = await setupHttpMocks({
      assertSameOrigin: async () => {
        const { ForbiddenError: FErr } = await import("@/lib/errors");
        throw new FErr("Cross-origin request rejected.");
      },
    });
    const r403Origin = await badOrigin.listRoute(
      new Request("http://localhost/api/v1/ops/requests"),
      undefined,
    );
    expect(r403Origin.status).toBe(403);

    const ok = await setupHttpMocks();
    const r400 = await ok.listRoute(
      new Request("http://localhost/api/v1/ops/requests?status=CANCELLED"),
      undefined,
    );
    expect(r400.status).toBe(400);

    const r200 = await ok.listRoute(
      new Request("http://localhost/api/v1/ops/requests?status=REQUESTED"),
      undefined,
    );
    expect(r200.status).toBe(200);
    const body = (await r200.json()) as { requests: unknown[] };
    expect(body.requests).toHaveLength(1);
  });

  it("POST /api/v1/ops/requests/[id]/decision enforces CSRF, auth, validation, 200, and 409", async () => {
    const ok = await setupHttpMocks();
    const r400Unknown = await ok.decisionRoute(
      new Request(`http://localhost/api/v1/ops/requests/${REQ_1}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm", status: "COMPLETED" }),
      }),
      { params: Promise.resolve({ id: REQ_1 }) },
    );
    expect(r400Unknown.status).toBe(400);

    const r200 = await ok.decisionRoute(
      new Request(`http://localhost/api/v1/ops/requests/${REQ_1}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm", opsConfirmationRef: "CONF-100" }),
      }),
      { params: Promise.resolve({ id: REQ_1 }) },
    );
    expect(r200.status).toBe(200);

    const r409 = await ok.decisionRoute(
      new Request(`http://localhost/api/v1/ops/requests/${REQ_1}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "decline", declineReason: "Too late" }),
      }),
      { params: Promise.resolve({ id: REQ_1 }) },
    );
    expect(r409.status).toBe(409);
  });

  it("conciergeSlaWatchJob propagates audit errors cleanly for pg-boss retry handling", async () => {
    const failingJob = await setupHttpMocks({
      runSlaWatch: async () => {
        throw new Error("audit write failure during SLA sweep");
      },
    });
    const fakeLogger = {
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as Parameters<typeof failingJob.conciergeSlaWatchJob.handler>[1]["logger"];

    await expect(
      failingJob.conciergeSlaWatchJob.handler(
        {},
        { logger: fakeLogger, correlationId: "job-corr-1", attempt: 1 },
      ),
    ).rejects.toThrow("audit write failure during SLA sweep");
  });

  it("LA32-SEC-02: rejects null bytes, oversized strings, malformed JSON, and adversarial HTTP auth/CSRF/opaque-500 on decision route", async () => {
    expect(() =>
      OpsConciergeDecisionInput.parse({
        action: "decline",
        declineReason: "bad\u0000byte",
      }),
    ).toThrow();

    expect(() =>
      OpsConciergeDecisionInput.parse({
        action: "confirm",
        opsConfirmationRef: "REF\u0000123",
      }),
    ).toThrow();

    expect(() =>
      OpsConciergeDecisionInput.parse({
        action: "mark_confirming",
        opsTableNote: "x".repeat(501),
      }),
    ).toThrow();

    // SQL-injection-like & script-like strings remain safely validated as plain text without throwing
    const safeText = OpsConciergeDecisionInput.parse({
      action: "decline",
      declineReason: "'; DROP TABLE concierge_requests; -- <script>alert(1)</script>",
    });
    expect(safeText.declineReason).toContain("DROP TABLE");

    // Decision route auth (401), MFA (401), RBAC (403), CSRF (403), malformed JSON (400), invalid UUID (400), opaque 500
    const unauth = await setupHttpMocks({ principal: null });
    const d401 = await unauth.decisionRoute(
      new Request(`http://localhost/api/v1/ops/requests/${REQ_1}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm" }),
      }),
      { params: Promise.resolve({ id: REQ_1 }) },
    );
    expect(d401.status).toBe(401);

    const noMfa = await setupHttpMocks({ principal: makePrincipal({ mfaSatisfied: false }) });
    const d401Mfa = await noMfa.decisionRoute(
      new Request(`http://localhost/api/v1/ops/requests/${REQ_1}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm" }),
      }),
      { params: Promise.resolve({ id: REQ_1 }) },
    );
    expect(d401Mfa.status).toBe(401);

    const patron = await setupHttpMocks({
      principal: makePrincipal({
        roles: ["traveller"],
        permissions: new Set([PERMISSIONS.BOOKING_READ_OWN]),
      }),
    });
    const d403Role = await patron.decisionRoute(
      new Request(`http://localhost/api/v1/ops/requests/${REQ_1}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm" }),
      }),
      { params: Promise.resolve({ id: REQ_1 }) },
    );
    expect(d403Role.status).toBe(403);

    const csrf = await setupHttpMocks({
      assertSameOrigin: async () => {
        const { ForbiddenError: FErr } = await import("@/lib/errors");
        throw new FErr("Cross-origin request rejected.");
      },
    });
    const d403Csrf = await csrf.decisionRoute(
      new Request(`http://localhost/api/v1/ops/requests/${REQ_1}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm" }),
      }),
      { params: Promise.resolve({ id: REQ_1 }) },
    );
    expect(d403Csrf.status).toBe(403);

    const ok = await setupHttpMocks();
    const d400Json = await ok.decisionRoute(
      new Request(`http://localhost/api/v1/ops/requests/${REQ_1}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{malformed",
      }),
      { params: Promise.resolve({ id: REQ_1 }) },
    );
    expect(d400Json.status).toBe(400);

    const failing = await setupHttpMocks({
      decideOnOpsRequest: async () => {
        throw new Error("postgresql://sensitive_db_leak");
      },
    });
    const d500 = await failing.decisionRoute(
      new Request(`http://localhost/api/v1/ops/requests/${REQ_1}/decision`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "confirm" }),
      }),
      { params: Promise.resolve({ id: REQ_1 }) },
    );
    expect(d500.status).toBe(500);
    expect(await d500.text()).not.toContain("sensitive_db_leak");
  });

  it("LA32-SEC-03: bounds findStaleRequested backlog query with take: 200", async () => {
    const findMany = vi.fn(async () => []);
    const prisma = {
      conciergeRequest: { findMany },
    } as unknown as PrismaClient;

    const repo = createConciergeRequestRepository(prisma);
    await repo.findStaleRequested(new Date(FIXED_NOW.getTime() - 15 * 60_000));
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: "REQUESTED" }),
        orderBy: { createdAt: "asc" },
        take: 200,
      }),
    );
  });
});
