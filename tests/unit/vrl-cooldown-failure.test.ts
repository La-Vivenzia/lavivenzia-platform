import { describe, expect, it, vi } from "vitest";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import { HostVrlManager } from "@/modules/vrl/service";

describe("C13-C: Host VRL Cooldown and Failure Recovery Unit Tests", () => {
  const dummyHostId = "h0000000-0000-0000-0000-000000000001";
  const dummyWorkerId = "worker-1";
  const dummyReservationId = "r0000000-0000-0000-0000-000000000001";

  it("reserveSnapshot rejects if host has an unexpired active reservation", async () => {
    const fixedNow = new Date("2026-11-26T20:00:00Z");
    const expiresAt = new Date("2026-11-26T20:01:00Z");

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        const tx: any = {
          $executeRaw: vi.fn().mockResolvedValue(1),
          $queryRaw: vi.fn().mockResolvedValue([
            {
              host_id: dummyHostId,
              current_published_version: 1,
              active_reservation_id: dummyReservationId,
              active_reservation_expires_at: expiresAt,
              fencing_token: 5,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ]),
        };
        return await cb(tx);
      }),
    };

    const manager = new HostVrlManager({
      db: mockDb,
      now: () => fixedNow,
    });

    await expect(manager.reserveSnapshot(dummyHostId, dummyWorkerId, 60)).rejects.toThrow(
      ConflictError,
    );

    try {
      await manager.reserveSnapshot(dummyHostId, dummyWorkerId, 60);
    } catch (err: any) {
      expect(err.context?.code).toBe("VRL_RESERVATION_ACTIVE");
      expect(err.context?.activeReservationId).toBe(dummyReservationId);
    }
  });

  it("reserveSnapshot rejects if host has an expired reservation needing takeover", async () => {
    const fixedNow = new Date("2026-11-26T20:05:00Z");
    const expiresAt = new Date("2026-11-26T20:01:00Z"); // expired

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        const tx: any = {
          $executeRaw: vi.fn().mockResolvedValue(1),
          $queryRaw: vi.fn().mockResolvedValue([
            {
              host_id: dummyHostId,
              current_published_version: 1,
              active_reservation_id: dummyReservationId,
              active_reservation_expires_at: expiresAt,
              fencing_token: 5,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ]),
        };
        return await cb(tx);
      }),
    };

    const manager = new HostVrlManager({
      db: mockDb,
      now: () => fixedNow,
    });

    await expect(manager.reserveSnapshot(dummyHostId, dummyWorkerId, 60)).rejects.toThrow(
      ConflictError,
    );

    try {
      await manager.reserveSnapshot(dummyHostId, dummyWorkerId, 60);
    } catch (err: any) {
      expect(err.context?.code).toBe("VRL_RESERVATION_EXPIRED_TAKEOVER_REQUIRED");
      expect(err.context?.activeReservationId).toBe(dummyReservationId);
    }
  });

  it("reserveSnapshot rejects if host is currently in publication cooldown", async () => {
    const fixedNow = new Date("2026-11-26T20:00:00Z");
    const cooldownUntil = new Date("2026-11-26T20:02:00Z"); // in future

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        const tx: any = {
          $executeRaw: vi.fn().mockResolvedValue(1),
          $queryRaw: vi.fn().mockResolvedValue([
            {
              host_id: dummyHostId,
              current_published_version: 1,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 5,
              consecutive_failures: 2,
              cooldown_until: cooldownUntil,
            },
          ]),
        };
        return await cb(tx);
      }),
    };

    const manager = new HostVrlManager({
      db: mockDb,
      now: () => fixedNow,
    });

    await expect(manager.reserveSnapshot(dummyHostId, dummyWorkerId, 60)).rejects.toThrow(
      ConflictError,
    );

    try {
      await manager.reserveSnapshot(dummyHostId, dummyWorkerId, 60);
    } catch (err: any) {
      expect(err.context?.code).toBe("VRL_COOLDOWN_ACTIVE");
      expect(err.context?.cooldownUntil).toEqual(cooldownUntil);
    }
  });

  it("failActiveReservation validates required parameters", async () => {
    const manager = new HostVrlManager({ db: {} as any });

    await expect(
      manager.failActiveReservation({
        hostId: "",
        reservationId: dummyReservationId,
        observedFencingToken: 1,
        failureReason: "test",
      }),
    ).rejects.toThrow(ValidationError);
  });

  it("failActiveReservation rejects stale fencing token", async () => {
    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        const tx: any = {
          $queryRaw: vi.fn().mockResolvedValue([
            {
              host_id: dummyHostId,
              fencing_token: 3, // Current in DB is 3
              active_reservation_id: dummyReservationId,
              consecutive_failures: 1,
            },
          ]),
        };
        return await cb(tx);
      }),
    };

    const manager = new HostVrlManager({ db: mockDb });

    await expect(
      manager.failActiveReservation({
        hostId: dummyHostId,
        reservationId: dummyReservationId,
        observedFencingToken: 2, // Stale token 2
        failureReason: "Network timeout",
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("failActiveReservation rejects reservation ID mismatch", async () => {
    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        const tx: any = {
          $queryRaw: vi.fn().mockResolvedValue([
            {
              host_id: dummyHostId,
              fencing_token: 3,
              active_reservation_id: "other-res-id",
              consecutive_failures: 1,
            },
          ]),
        };
        return await cb(tx);
      }),
    };

    const manager = new HostVrlManager({ db: mockDb });

    await expect(
      manager.failActiveReservation({
        hostId: dummyHostId,
        reservationId: dummyReservationId,
        observedFencingToken: 3,
        failureReason: "Network timeout",
      }),
    ).rejects.toThrow(ConflictError);
  });

  it("failActiveReservation successfully marks ABANDONED, reclaims outbox items, and applies exponential backoff", async () => {
    const fixedNow = new Date("2026-11-26T20:00:00Z");
    let recordedUpdateReservation: any = null;
    let recordedUpdateHostState: any = null;

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        const tx: any = {
          $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
            const sqlStr = String(sql.strings ? sql.strings.join(" ") : sql);
            if (sqlStr.includes("vrl_host_states")) {
              return [
                {
                  host_id: dummyHostId,
                  fencing_token: 2,
                  active_reservation_id: dummyReservationId,
                  consecutive_failures: 1, // previous failure count
                },
              ];
            }
            if (sqlStr.includes("vrl_reservations")) {
              return [
                {
                  id: dummyReservationId,
                  status: "RESERVED",
                },
              ];
            }
            if (sqlStr.includes("reclaimed")) {
              return [{ count: 3n }];
            }
            return [];
          }),
          $executeRaw: vi.fn().mockImplementation(async (sql: any) => {
            const sqlStr = String(sql.strings ? sql.strings.join(" ") : sql);
            if (sqlStr.includes("vrl_reservations")) {
              recordedUpdateReservation = sql;
            }
            if (sqlStr.includes("vrl_host_states")) {
              recordedUpdateHostState = sql;
            }
            return 1;
          }),
        };
        return await cb(tx);
      }),
    };

    const manager = new HostVrlManager({
      db: mockDb,
      now: () => fixedNow,
    });

    const result = await manager.failActiveReservation({
      hostId: dummyHostId,
      reservationId: dummyReservationId,
      observedFencingToken: 2,
      failureReason: "KMS unreachable",
      baseBackoffSeconds: 15,
    });

    expect(result.abandonedReservationId).toBe(dummyReservationId);
    expect(result.newFencingToken).toBe(3);
    expect(result.consecutiveFailures).toBe(2);
    // Base 15 * 2^(2 - 1) = 30 seconds
    const expectedCooldown = new Date(fixedNow.getTime() + 30 * 1000);
    expect(result.cooldownUntil).toEqual(expectedCooldown);
    expect(result.reclaimedItemCount).toBe(3);
    expect(result.isQuarantined).toBe(false);
  });

  it("failActiveReservation with isPermanentFailure: true sets permanent quarantine date", async () => {
    const fixedNow = new Date("2026-11-26T20:00:00Z");

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        const tx: any = {
          $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
            const sqlStr = String(sql.strings ? sql.strings.join(" ") : sql);
            if (sqlStr.includes("vrl_host_states")) {
              return [
                {
                  host_id: dummyHostId,
                  fencing_token: 2,
                  active_reservation_id: dummyReservationId,
                  consecutive_failures: 1,
                },
              ];
            }
            if (sqlStr.includes("vrl_reservations")) {
              return [{ id: dummyReservationId, status: "RESERVED" }];
            }
            if (sqlStr.includes("vrl_outbox_items")) {
              return [{ count: 10n }];
            }
            return [];
          }),
          $executeRaw: vi.fn().mockResolvedValue(1),
        };
        return await cb(tx);
      }),
    };

    const manager = new HostVrlManager({
      db: mockDb,
      now: () => fixedNow,
    });

    const result = await manager.failActiveReservation({
      hostId: dummyHostId,
      reservationId: dummyReservationId,
      observedFencingToken: 2,
      failureReason: "VRL canonical message size (5200 bytes) exceeds AWS KMS limit of 4096 bytes",
      isPermanentFailure: true,
    });

    expect(result.abandonedReservationId).toBe(dummyReservationId);
    expect(result.newFencingToken).toBe(3);
    expect(result.consecutiveFailures).toBe(2);
    expect(result.isQuarantined).toBe(true);
    expect(result.cooldownUntil.getUTCFullYear()).toBe(9999);
  });

  it("liftHostQuarantine resets consecutive failures, clears cooldown, and advances fencing token", async () => {
    let capturedUpdateSql = "";

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        const tx: any = {
          $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
            const sqlStr = String(sql.strings ? sql.strings.join(" ") : sql);
            if (sqlStr.includes("vrl_host_states")) {
              return [
                {
                  host_id: dummyHostId,
                  fencing_token: 5,
                  cooldown_until: new Date("9999-12-31T23:59:59.999Z"),
                },
              ];
            }
            return [];
          }),
          $executeRaw: vi.fn().mockImplementation(async (sql: any) => {
            capturedUpdateSql = String(sql.strings ? sql.strings.join(" ") : sql);
            return 1;
          }),
        };
        return await cb(tx);
      }),
    };

    const manager = new HostVrlManager({ db: mockDb });
    const result = await manager.liftHostQuarantine(dummyHostId);

    expect(result.hostId).toBe(dummyHostId);
    expect(result.newFencingToken).toBe(6);
    expect(capturedUpdateSql).toContain("consecutive_failures = 0");
    expect(capturedUpdateSql).toContain("cooldown_until = NULL");
  });

  it("isHostQuarantined returns true only for far-future quarantine dates", async () => {
    const mockDb: any = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ cooldown_until: new Date("9999-12-31T23:59:59.999Z") }])
        .mockResolvedValueOnce([{ cooldown_until: new Date(Date.now() + 60000) }])
        .mockResolvedValueOnce([{ cooldown_until: null }]),
    };

    const manager = new HostVrlManager({ db: mockDb });

    expect(await manager.isHostQuarantined(dummyHostId)).toBe(true);
    expect(await manager.isHostQuarantined(dummyHostId)).toBe(false);
    expect(await manager.isHostQuarantined(dummyHostId)).toBe(false);
  });
});
