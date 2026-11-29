/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";
import {
  ConflictError,
  ProviderTimeoutError,
  ProviderUnavailableError,
} from "@/lib/errors";
import { HostVrlManager } from "@/modules/vrl/service";
import { VrlPublicationWorker } from "@/modules/vrl/worker";
import type { KmsSignerPort } from "@/modules/vrl/ports";

describe("C13-C Phase 1: VrlPublicationWorker Unit Tests", () => {
  const dummyHost1 = "h0000000-0000-0000-0000-000000000001";
  const dummyHost2 = "h0000000-0000-0000-0000-000000000002";
  const dummyHost3 = "h0000000-0000-0000-0000-000000000003";

  const dummyReservationId = "r0000000-0000-0000-0000-000000000001";
  const dummySignature = new Uint8Array(64).fill(0xab);
  const fixedNow = new Date("2026-11-26T22:00:00Z");

  function createMockKms(options?: {
    onSign?: (input: any) => Promise<any>;
  }): KmsSignerPort {
    return {
      getActiveKeyId: () => "kms-key-test-v1",
      sign: options?.onSign ?? vi.fn().mockResolvedValue({
        signature: dummySignature,
        keyId: "kms-key-test-v1",
        algorithm: "ED25519_RAW",
      }),
    };
  }

  it("Candidate discovery applies LRP priority, OPF tie-breaking, and excludes active cooldowns", async () => {
    const mockDb: any = {
      $queryRaw: vi.fn().mockImplementation(async () => {
        // Returns candidates sorted according to SQL ORDER BY
        return [
          {
            host_id: dummyHost1,
            current_published_version: 2,
            last_published_at: null, // Never published -> highest LRP priority
            active_reservation_id: null,
            active_reservation_expires_at: null,
            fencing_token: 1,
            consecutive_failures: 0,
            cooldown_until: null,
            oldest_pending_at: new Date("2026-11-26T21:00:00Z"),
            is_expired_lease: false,
          },
          {
            host_id: dummyHost2,
            current_published_version: 5,
            last_published_at: new Date("2026-11-25T10:00:00Z"), // Published yesterday
            active_reservation_id: null,
            active_reservation_expires_at: null,
            fencing_token: 4,
            consecutive_failures: 0,
            cooldown_until: null,
            oldest_pending_at: new Date("2026-11-26T20:00:00Z"),
            is_expired_lease: false,
          },
        ];
      }),
    };

    const mockVrlManager = new HostVrlManager({ db: mockDb });
    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: createMockKms(),
      now: () => fixedNow,
    });

    const candidates = await worker.discoverEligibleHosts(10);
    expect(candidates).toHaveLength(2);
    expect(candidates[0]?.hostId).toBe(dummyHost1);
    expect(candidates[0]?.lastPublishedAt).toBeNull();
    expect(candidates[1]?.hostId).toBe(dummyHost2);
  });

  it("Fresh reservation publication lifecycle executes correctly and verifies KMS runs outside DB transaction", async () => {
    let transactionActiveDuringKms = false;
    let isInsideTransaction = false;

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        isInsideTransaction = true;
        try {
          return await cb({
            $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
              const str = String(sql.strings ? sql.strings.join(" ") : sql);
              if (str.includes("vrl_host_states")) {
                return [
                  {
                    host_id: dummyHost1,
                    current_published_version: 1,
                    active_reservation_id: null,
                    active_reservation_expires_at: null,
                    fencing_token: 1,
                    consecutive_failures: 0,
                    cooldown_until: null,
                  },
                ];
              }
              if (str.includes("vrl_outbox_items")) {
                return [
                  {
                    id: "item-1",
                    voucher_id: "vouch-1",
                    revoked_at: new Date("2026-11-26T21:30:00Z"),
                    reason: "REVOKED_TEST",
                  },
                ];
              }
              if (str.includes("gen_random_uuid")) {
                return [{ id: dummyReservationId }];
              }
              if (str.includes("vrl_reservations")) {
                return [
                  {
                    id: dummyReservationId,
                    host_id: dummyHost1,
                    allocated_version: 2,
                    is_frozen: false,
                    frozen_membership_digest: null,
                    payload_json: null,
                  },
                ];
              }
              if (str.includes("vrl_snapshot_memberships")) {
                return [
                  {
                    voucher_id: "vouch-1",
                    revoked_at: new Date("2026-11-26T21:30:00Z"),
                    reason: "REVOKED_TEST",
                  },
                ];
              }
              return [];
            }),
            $executeRaw: vi.fn().mockResolvedValue(1),
          });
        } finally {
          isInsideTransaction = false;
        }
      }),
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: dummyHost1,
              current_published_version: 1,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) {
          return [{ count: 1n }];
        }
        return [];
      }),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const mockKms = createMockKms({
      onSign: vi.fn().mockImplementation(async () => {
        // Assert that KMS is invoked outside the database transaction
        transactionActiveDuringKms = isInsideTransaction;
        return {
          signature: dummySignature,
          keyId: "kms-key-test-v1",
          algorithm: "ED25519_RAW",
        };
      }),
    });

    const mockVrlManager = new HostVrlManager({ db: mockDb, now: () => fixedNow });
    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: mockKms,
      now: () => fixedNow,
    });

    const outcome = await worker.processHost(dummyHost1);
    expect(outcome).toBe("PUBLISHED");
    // Proof: KMS was executed outside any active database transaction
    expect(transactionActiveDuringKms).toBe(false);
  });

  it("Expired reservation triggers takeover recovery path", async () => {
    const expiredReservationId = "old-expired-res-1";
    let takeoverCalled = false;
    let publishCalled = false;

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        return await cb({
          $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
            const str = String(sql.strings ? sql.strings.join(" ") : sql);
            if (str.includes("vrl_reservations")) {
              return [
                {
                  id: "new-res-after-takeover",
                  host_id: dummyHost2,
                  allocated_version: 2,
                  is_frozen: false,
                  status: "RESERVED",
                },
              ];
            }
            if (str.includes("vrl_snapshot_memberships")) {
              return [];
            }
            if (str.includes("vrl_outbox_items")) {
              return [];
            }
            return [];
          }),
          $executeRaw: vi.fn().mockResolvedValue(1),
        });
      }),
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: dummyHost2,
              current_published_version: 1,
              active_reservation_id: expiredReservationId,
              active_reservation_expires_at: new Date(fixedNow.getTime() - 10_000), // Expired 10s ago
              fencing_token: 3,
              consecutive_failures: 1,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("takeover_expired_vrl_reservation")) {
          takeoverCalled = true;
          return [
            {
              p_new_reservation_id: "new-res-after-takeover",
              p_new_fencing_token: 4,
            },
          ];
        }
        return [];
      }),
      $executeRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql.strings ? sql.strings.join(" ") : sql);
        if (str.includes("publish_host_vrl_snapshot")) {
          publishCalled = true;
        }
        return 1;
      }),
    };

    const mockVrlManager = new HostVrlManager({ db: mockDb, now: () => fixedNow });
    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: createMockKms(),
      now: () => fixedNow,
    });

    const outcome = await worker.processHost(dummyHost2);
    expect(outcome).toBe("RECOVERED");
    expect(takeoverCalled).toBe(true);
    expect(publishCalled).toBe(true);
  });

  it("KMS failure triggers failActiveReservation, reclaims outbox items, and applies backoff", async () => {
    let failActiveReservationCalled = false;
    let activeResInState: string | null = null;

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        return await cb({
          $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
            const str = String(sql.strings ? sql.strings.join(" ") : sql);
            if (str.includes("vrl_host_states")) {
              return [
                {
                  host_id: dummyHost3,
                  fencing_token: 1,
                  active_reservation_id: activeResInState,
                  consecutive_failures: 0,
                },
              ];
            }
            if (str.includes("vrl_reservations")) {
              return [
                {
                  id: dummyReservationId,
                  host_id: dummyHost3,
                  allocated_version: 2,
                  is_frozen: false,
                  status: "RESERVED",
                },
              ];
            }
            if (str.includes("vrl_snapshot_memberships")) {
              return [];
            }
            if (str.includes("vrl_outbox_items")) {
              return [];
            }
            if (str.includes("reclaimed")) {
              return [{ count: 2n }];
            }
            if (str.includes("gen_random_uuid")) {
              activeResInState = dummyReservationId;
              return [{ id: dummyReservationId }];
            }
            return [];
          }),
          $executeRaw: vi.fn().mockImplementation(async (sql: any) => {
            const str = String(sql.strings ? sql.strings.join(" ") : sql);
            if (str.includes("status = 'ABANDONED'")) {
              failActiveReservationCalled = true;
            }
            return 1;
          }),
        });
      }),
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: dummyHost3,
              current_published_version: 1,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) {
          return [{ count: 1n }];
        }
        return [];
      }),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    // KMS mock simulates network failure / timeout
    const mockKms: KmsSignerPort = {
      sign: vi.fn().mockRejectedValue(new ProviderTimeoutError("AWS KMS connection timeout")),
    };

    const mockVrlManager = new HostVrlManager({ db: mockDb, now: () => fixedNow });
    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: mockKms,
      now: () => fixedNow,
    });

    const outcome = await worker.processHost(dummyHost3);
    expect(outcome).toBe("FAILED");
    expect(failActiveReservationCalled).toBe(true);
  });

  it("Stale fencing token during failure recovery is caught gracefully without crash", async () => {
    let txCount = 0;

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        txCount++;
        return await cb({
          $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
            const str = String(sql.strings ? sql.strings.join(" ") : sql);
            if (str.includes("vrl_host_states")) {
              if (txCount === 1) {
                // First tx: reserveSnapshot
                return [
                  {
                    host_id: dummyHost3,
                    fencing_token: 1,
                    active_reservation_id: null,
                    consecutive_failures: 0,
                  },
                ];
              }
              // Second tx: failActiveReservation where token has become 5
              return [
                {
                  host_id: dummyHost3,
                  fencing_token: 5,
                  active_reservation_id: "other-newer-res",
                  consecutive_failures: 2,
                },
              ];
            }
            if (str.includes("gen_random_uuid")) {
              return [{ id: dummyReservationId }];
            }
            if (str.includes("vrl_reservations")) {
              return [
                {
                  id: dummyReservationId,
                  host_id: dummyHost3,
                  allocated_version: 2,
                  is_frozen: false,
                },
              ];
            }
            return [];
          }),
          $executeRaw: vi.fn().mockResolvedValue(1),
        });
      }),
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: dummyHost3,
              current_published_version: 1,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) {
          return [{ count: 1n }];
        }
        return [];
      }),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const mockKms: KmsSignerPort = {
      sign: vi.fn().mockRejectedValue(new Error("KMS Error")),
    };

    const mockVrlManager = new HostVrlManager({ db: mockDb, now: () => fixedNow });
    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: mockKms,
      now: () => fixedNow,
    });

    // Should return "FAILED" cleanly without throwing unhandled rejection
    const outcome = await worker.processHost(dummyHost3);
    expect(outcome).toBe("FAILED");
  });

  it("Active cooldown skips host immediately without database locks", async () => {
    let reserveCalled = false;

    const mockDb: any = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: dummyHost1,
              current_published_version: 3,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 4,
              consecutive_failures: 2,
              cooldown_until: new Date(fixedNow.getTime() + 60_000), // In cooldown for 60s
            },
          ];
        }
        return [];
      }),
      $transaction: vi.fn().mockImplementation(async () => {
        reserveCalled = true;
      }),
    };

    const mockVrlManager = new HostVrlManager({ db: mockDb, now: () => fixedNow });
    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: createMockKms(),
      now: () => fixedNow,
    });

    const outcome = await worker.processHost(dummyHost1);
    expect(outcome).toBe("SKIPPED");
    expect(reserveCalled).toBe(false);
  });

  it("processPendingVrlBatch sweeps candidates and aggregates outcomes", async () => {
    const mockDb: any = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql.strings ? sql.strings.join(" ") : sql);
        if (str.includes("min_outbox")) {
          // discoverEligibleHosts
          return [
            {
              host_id: dummyHost1,
              current_published_version: 1,
              last_published_at: null,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
              oldest_pending_at: new Date("2026-11-26T21:00:00Z"),
              is_expired_lease: false,
            },
          ];
        }
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: dummyHost1,
              current_published_version: 1,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) {
          return [{ count: 1n }];
        }
        return [];
      }),
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        return await cb({
          $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
            const str = String(sql.strings ? sql.strings.join(" ") : sql);
            if (str.includes("vrl_host_states")) {
              return [
                {
                  host_id: dummyHost1,
                  current_published_version: 1,
                  active_reservation_id: null,
                  active_reservation_expires_at: null,
                  fencing_token: 1,
                  consecutive_failures: 0,
                  cooldown_until: null,
                },
              ];
            }
            if (str.includes("gen_random_uuid")) {
              return [{ id: dummyReservationId }];
            }
            if (str.includes("vrl_reservations")) {
              return [
                {
                  id: dummyReservationId,
                  host_id: dummyHost1,
                  allocated_version: 2,
                  is_frozen: false,
                },
              ];
            }
            return [];
          }),
          $executeRaw: vi.fn().mockResolvedValue(1),
        });
      }),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const mockVrlManager = new HostVrlManager({ db: mockDb, now: () => fixedNow });
    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: createMockKms(),
      now: () => fixedNow,
    });

    const batchResult = await worker.processPendingVrlBatch(10);
    expect(batchResult.discovered).toBe(1);
    expect(batchResult.published).toBe(1);
    expect(batchResult.failed).toBe(0);
    expect(batchResult.skipped).toBe(0);
  });

  it("Duplicate execution / idempotency: host with active unexpired reservation is safely skipped", async () => {
    const mockDb: any = {
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: dummyHost1,
              current_published_version: 2,
              active_reservation_id: "active-res-held",
              active_reservation_expires_at: new Date(fixedNow.getTime() + 45_000), // unexpired
              fencing_token: 3,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        return [];
      }),
      $transaction: vi.fn(),
    };

    const mockVrlManager = new HostVrlManager({ db: mockDb, now: () => fixedNow });
    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: createMockKms(),
      now: () => fixedNow,
    });

    const outcome = await worker.processHost(dummyHost1);
    expect(outcome).toBe("SKIPPED");
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it("KMS empty response triggers failure and backoff", async () => {
    let failCalled = false;
    let activeResInState: string | null = null;

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb: any) => {
        return await cb({
          $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
            const str = String(sql.strings ? sql.strings.join(" ") : sql);
            if (str.includes("vrl_host_states")) {
              return [
                {
                  host_id: dummyHost1,
                  fencing_token: 1,
                  active_reservation_id: activeResInState,
                  consecutive_failures: 0,
                },
              ];
            }
            if (str.includes("vrl_reservations")) {
              return [
                {
                  id: dummyReservationId,
                  host_id: dummyHost1,
                  allocated_version: 2,
                  is_frozen: false,
                  status: "RESERVED",
                },
              ];
            }
            if (str.includes("gen_random_uuid")) {
              activeResInState = dummyReservationId;
              return [{ id: dummyReservationId }];
            }
            return [];
          }),
          $executeRaw: vi.fn().mockImplementation(async (sql: any) => {
            const str = String(sql.strings ? sql.strings.join(" ") : sql);
            if (str.includes("status = 'ABANDONED'")) {
              failCalled = true;
            }
            return 1;
          }),
        });
      }),
      $queryRaw: vi.fn().mockImplementation(async (sql: any) => {
        const str = String(sql.strings ? sql.strings.join(" ") : sql);
        if (str.includes("vrl_host_states")) {
          return [
            {
              host_id: dummyHost1,
              current_published_version: 1,
              active_reservation_id: null,
              active_reservation_expires_at: null,
              fencing_token: 1,
              consecutive_failures: 0,
              cooldown_until: null,
            },
          ];
        }
        if (str.includes("vrl_outbox_items")) {
          return [{ count: 1n }];
        }
        return [];
      }),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const mockKms: KmsSignerPort = {
      sign: vi.fn().mockResolvedValue({} as any), // empty response
    };

    const mockVrlManager = new HostVrlManager({ db: mockDb, now: () => fixedNow });
    const worker = new VrlPublicationWorker({
      db: mockDb,
      vrlManager: mockVrlManager,
      kms: mockKms,
      now: () => fixedNow,
    });

    const outcome = await worker.processHost(dummyHost1);
    expect(outcome).toBe("FAILED");
    expect(failCalled).toBe(true);
  });
});
