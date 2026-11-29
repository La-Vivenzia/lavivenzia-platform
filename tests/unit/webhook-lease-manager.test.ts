import { describe, expect, it, vi } from "vitest";
import {
  WebhookLeaseManager,
  assertValidWorkerId,
  VALID_WORKER_ID_REGEX,
  LINE_TERMINATOR_OR_WHITESPACE_REGEX,
} from "@/modules/booking/webhook-lease-manager";
import {
  FencingTokenCompromisedError,
  FencingTokenExpiredError,
} from "@/modules/booking/webhook-errors";
import { ValidationError } from "@/lib/errors";

describe("WebhookLeaseManager Unit Tests (LA-12 Sprint 4 Stage 2 & 2.1)", () => {
  const EVENT_ID = "evt_unit_test_123";
  const WORKER_1 = "worker-alpha";
  const WORKER_2 = "worker-beta";

  it("acquires initial lease with fencingToken=1 when event does not exist", async () => {
    const mockTx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi
        .fn()
        // 1. select payment_events (returns empty array)
        .mockResolvedValueOnce([])
        // 2. select clock_timestamp
        .mockResolvedValueOnce([{ initialNowMs: 1731420000000n }])
        // 3. insert payment_events returning id
        .mockResolvedValueOnce([{ id: "ev_new" }]),
    };

    const mockPrisma = {
      $transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
    };

    const leaseManager = new WebhookLeaseManager(mockPrisma as unknown as never, 15000);
    const result = await leaseManager.acquireOrReclaimLease(EVENT_ID, WORKER_1);

    expect(result.acquired).toBe(true);
    expect(result.fencingToken).toBe(1);
    expect(result.leasedUntilEpochMs).toBe(1731420015000);
    expect(result.reason).toBe("ACQUIRED");
  });

  it("rejects lease acquisition if event is already PROCESSED", async () => {
    const mockTx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi
        .fn()
        // 1. select payment_events
        .mockResolvedValueOnce([
          {
            id: "ev_1",
            status: "PROCESSED",
            error_message: null,
            db_now_ms: 1731420000000n,
          },
        ]),
    };

    const mockPrisma = {
      $transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
    };

    const leaseManager = new WebhookLeaseManager(mockPrisma as unknown as never);
    const result = await leaseManager.acquireOrReclaimLease(EVENT_ID, WORKER_1);

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe("ALREADY_PROCESSED");
  });

  it("rejects lease acquisition if event is already FAILED", async () => {
    const mockTx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValueOnce([
        {
          id: "ev_1",
          status: "FAILED",
          error_message: "Terminal error",
          db_now_ms: 1731420000000n,
        },
      ]),
    };

    const mockPrisma = {
      $transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
    };

    const leaseManager = new WebhookLeaseManager(mockPrisma as unknown as never);
    const result = await leaseManager.acquireOrReclaimLease(EVENT_ID, WORKER_1);

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe("ALREADY_FAILED");
  });

  it("rejects lease acquisition if another worker actively holds the unexpired lease", async () => {
    const dbNow = 1731420000000n;
    const activeExpires = 1731420010000n; // 10s in future

    const mockTx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValueOnce([
        {
          id: "ev_1",
          status: "RECEIVED",
          error_message: `CLAIMED:${WORKER_1}:token=1:expires=${activeExpires}`,
          db_now_ms: dbNow,
        },
      ]),
    };

    const mockPrisma = {
      $transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
    };

    const leaseManager = new WebhookLeaseManager(mockPrisma as unknown as never);
    const result = await leaseManager.acquireOrReclaimLease(EVENT_ID, WORKER_2);

    expect(result.acquired).toBe(false);
    expect(result.reason).toBe("LEASE_ACTIVE_ANOTHER_WORKER");
  });

  it("reclaims expired lease by advancing fencing token from 1 to 2", async () => {
    const dbNow = 1731420020000n;
    const expiredAt = 1731420010000n; // 10s in the past

    const mockTx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi
        .fn()
        // Current state: held by worker 1, expired
        .mockResolvedValueOnce([
          {
            id: "ev_1",
            status: "RECEIVED",
            error_message: `CLAIMED:${WORKER_1}:token=1:expires=${expiredAt}`,
            db_now_ms: dbNow,
          },
        ])
        // Update returning id
        .mockResolvedValueOnce([{ id: "ev_1" }]),
    };

    const mockPrisma = {
      $transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
    };

    const leaseManager = new WebhookLeaseManager(mockPrisma as unknown as never, 15000);
    const result = await leaseManager.acquireOrReclaimLease(EVENT_ID, WORKER_2);

    expect(result.acquired).toBe(true);
    expect(result.fencingToken).toBe(2);
    expect(result.leasedUntilEpochMs).toBe(1731420035000);
    expect(result.reason).toBe("RECLAIMED_EXPIRED");
  });

  it("allows same worker to renew its lease advancing the fencing token", async () => {
    const dbNow = 1731420005000n;
    const existingExpires = 1731420010000n; // Still 5s remaining

    const mockTx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([
          {
            id: "ev_1",
            status: "RECEIVED",
            error_message: `CLAIMED:${WORKER_1}:token=1:expires=${existingExpires}`,
            db_now_ms: dbNow,
          },
        ])
        .mockResolvedValueOnce([{ id: "ev_1" }]),
    };

    const mockPrisma = {
      $transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
    };

    const leaseManager = new WebhookLeaseManager(mockPrisma as unknown as never, 15000);
    const result = await leaseManager.acquireOrReclaimLease(EVENT_ID, WORKER_1);

    expect(result.acquired).toBe(true);
    expect(result.fencingToken).toBe(2);
    expect(result.reason).toBe("RENEWED");
  });

  it("throws FencingTokenExpiredError when elevation matches 0 rows (stale token)", async () => {
    const mockTx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi
        .fn()
        // update returns 0 rows
        .mockResolvedValueOnce([]),
    };

    const leaseManager = new WebhookLeaseManager({} as unknown as never);
    await expect(
      leaseManager.verifyAndElevateFencingToken(mockTx, EVENT_ID, WORKER_1, 1),
    ).rejects.toThrow(FencingTokenExpiredError);
  });

  it("throws FencingTokenCompromisedError when finalization matches 0 rows (compromised lease)", async () => {
    const mockTx = {
      $queryRaw: vi.fn().mockResolvedValueOnce([]), // 0 rows updated
    };

    const leaseManager = new WebhookLeaseManager({} as unknown as never);
    await expect(leaseManager.finalizeEvent(mockTx, EVENT_ID, 1)).rejects.toThrow(
      FencingTokenCompromisedError,
    );
  });

  describe("Worker ID Validation (Stage 2.1)", () => {
    it("accepts valid worker IDs conforming to alphanumeric and hyphen character set (including UUIDs)", () => {
      const validIds = [
        "worker-1",
        "worker-alpha",
        "w1",
        "123",
        "c9bf56d0-8339-4416-a197-f57ef518c728",
        "550e8400-e29b-41d4-a716-446655440000",
        "a".repeat(128),
      ];

      for (const id of validIds) {
        expect(() => assertValidWorkerId(id)).not.toThrow();
        expect(VALID_WORKER_ID_REGEX.test(id)).toBe(true);
        expect(LINE_TERMINATOR_OR_WHITESPACE_REGEX.test(id)).toBe(false);
      }
    });

    it("rejects empty worker ID with ValidationError", () => {
      expect(() => assertValidWorkerId("")).toThrow(ValidationError);
    });

    it("rejects worker ID containing SQL wildcard '%'", () => {
      expect(() => assertValidWorkerId("worker%1")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("%")).toThrow(ValidationError);
    });

    it("rejects worker ID containing SQL wildcard '_'", () => {
      expect(() => assertValidWorkerId("worker_1")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("_")).toThrow(ValidationError);
    });

    it("rejects worker ID containing protocol delimiter ':'", () => {
      expect(() => assertValidWorkerId("worker:1")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("node:worker:pod")).toThrow(ValidationError);
    });

    it("rejects worker ID containing whitespace (spaces, tabs, embedded newlines)", () => {
      expect(() => assertValidWorkerId("worker 1")).toThrow(ValidationError);
      expect(() => assertValidWorkerId(" worker")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("worker ")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("worker\t1")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("worker\n1")).toThrow(ValidationError);
    });

    it("rejects worker IDs ending in newline, carriage return, or other line terminators", () => {
      expect(() => assertValidWorkerId("worker-1\n")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("worker-1\r")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("worker-1\r\n")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("worker-1\u2028")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("worker-1\u2029")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("\nworker-1")).toThrow(ValidationError);
      expect(() => assertValidWorkerId("worker-1\n\n")).toThrow(ValidationError);
      expect(LINE_TERMINATOR_OR_WHITESPACE_REGEX.test("worker-1\n")).toBe(true);
      expect(LINE_TERMINATOR_OR_WHITESPACE_REGEX.test("worker-1\r")).toBe(true);
      expect(LINE_TERMINATOR_OR_WHITESPACE_REGEX.test("worker-1\r\n")).toBe(true);
      expect(LINE_TERMINATOR_OR_WHITESPACE_REGEX.test("worker-1\u2028")).toBe(true);
      expect(LINE_TERMINATOR_OR_WHITESPACE_REGEX.test("worker-1\u2029")).toBe(true);
    });

    it("rejects malformed worker IDs (null, undefined, number, object)", () => {
      expect(() => assertValidWorkerId(null)).toThrow(ValidationError);
      expect(() => assertValidWorkerId(undefined)).toThrow(ValidationError);
      expect(() => assertValidWorkerId(12345)).toThrow(ValidationError);
      expect(() => assertValidWorkerId({})).toThrow(ValidationError);
    });

    it("rejects acquireOrReclaimLease immediately on invalid worker ID before database calls", async () => {
      const mockPrisma = {
        $transaction: vi.fn(),
      };
      const leaseManager = new WebhookLeaseManager(mockPrisma as unknown as never);

      await expect(
        leaseManager.acquireOrReclaimLease(EVENT_ID, "worker_with_underscore"),
      ).rejects.toThrow(ValidationError);
      await expect(leaseManager.acquireOrReclaimLease(EVENT_ID, "worker%wildcard")).rejects.toThrow(
        ValidationError,
      );
      await expect(leaseManager.acquireOrReclaimLease(EVENT_ID, "")).rejects.toThrow(
        ValidationError,
      );

      // Verify zero transactions were started
      expect(mockPrisma.$transaction).not.toHaveBeenCalled();
    });

    it("rejects verifyAndElevateFencingToken immediately on invalid worker ID before database calls", async () => {
      const mockTx = {
        $executeRaw: vi.fn(),
        $queryRaw: vi.fn(),
      };
      const leaseManager = new WebhookLeaseManager({} as unknown as never);

      await expect(
        leaseManager.verifyAndElevateFencingToken(mockTx, EVENT_ID, "worker:invalid", 1),
      ).rejects.toThrow(ValidationError);

      expect(mockTx.$executeRaw).not.toHaveBeenCalled();
      expect(mockTx.$queryRaw).not.toHaveBeenCalled();
    });

    it("ensures a stale worker cannot elevate another worker's active lease", async () => {
      const mockTx = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        // Update query matches 0 rows because workerId does not match the active claim
        $queryRaw: vi.fn().mockResolvedValueOnce([]),
      };

      const leaseManager = new WebhookLeaseManager({} as unknown as never);
      await expect(
        leaseManager.verifyAndElevateFencingToken(mockTx, EVENT_ID, "worker-stale", 1),
      ).rejects.toThrow(FencingTokenExpiredError);
    });
  });
});
