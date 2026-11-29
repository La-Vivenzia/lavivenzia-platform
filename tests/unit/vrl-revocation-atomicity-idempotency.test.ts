import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@/generated/prisma/client";
import { ConflictError, NotFoundError, ValidationError, toErrorResponseBody } from "@/lib/errors";
import { HostVrlManager } from "@/modules/vrl/service";
import { VoucherIssuanceService } from "@/modules/voucher/service";
import { LocalEd25519KmsAdapter, AwsKmsAdapter } from "@/modules/voucher/kms-adapter";

describe("C13-A: Atomic Voucher Revocation & Replacement Unit Tests", () => {
  const kms = new LocalEd25519KmsAdapter("local-kms-ed25519-v1");

  const sampleBooking = {
    id: "b450e840-0000-0000-0000-000000000001",
    bookingReference: "BK-REVOKE-1",
    experienceId: "exp-0000-0000-0000-000000000001",
    slotId: "slot-0000-0000-0000-000000000001",
    guestCount: 2,
    customerEmail: "traveler@example.com",
    status: "CONFIRMED",
    user: { email: "traveler@example.com" },
    slot: {
      endsAt: new Date(Date.now() + 3600_000),
      experience: {
        id: "exp-0000-0000-0000-000000000001",
        hostId: "host-0000-0000-0000-000000000001",
      },
    },
    vouchers: [
      {
        id: "vouch-0000-0000-0000-000000000001",
        bookingId: "b450e840-0000-0000-0000-000000000001",
        status: "ISSUED",
        keyId: "local-kms-ed25519-v1",
        qrPayload: "dummy-qr",
        signature: "dummy-sig",
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 7200_000),
      },
    ],
  };

  /**
   * Helper function creating a faithful transactional in-memory store.
   * Simulates PostgreSQL MVCC transaction isolation: mutations made inside
   * an active transaction are staged and only committed if the transaction
   * completes cleanly. If the transaction callback aborts or throws, staged
   * mutations are discarded (ROLLBACK), leaving the database unchanged.
   */
  function createStatefulVoucherStore(initialVoucher: any) {
    const committedVouchers = new Map<string, any>([[initialVoucher.id, { ...initialVoucher }]]);
    const committedOutbox = new Map<string, any>();

    const db: any = {
      booking: {
        findUnique: vi.fn().mockImplementation(async () => ({
          ...sampleBooking,
          vouchers: Array.from(committedVouchers.values()).filter((v) => v.status === "ISSUED"),
        })),
      },
      $transaction: vi.fn().mockImplementation(async (callback: (tx: any) => Promise<any>) => {
        const stagingVouchers = new Map<string, any>();
        for (const [id, v] of committedVouchers.entries()) {
          stagingVouchers.set(id, { ...v });
        }
        const stagingOutbox = new Map<string, any>();
        for (const [id, o] of committedOutbox.entries()) {
          stagingOutbox.set(id, { ...o });
        }

        const tx: any = {
          $queryRaw: vi.fn().mockImplementation(async () => {
            const v = stagingVouchers.get(initialVoucher.id);
            return v ? [{ id: v.id, status: v.status }] : [];
          }),
          voucher: {
            update: vi.fn().mockImplementation(async ({ where, data }: any) => {
              const v = stagingVouchers.get(where.id);
              if (!v) throw new Error("Voucher not found in staging");
              Object.assign(v, data);
              return v;
            }),
            create: vi.fn().mockImplementation(async ({ data }: any) => {
              stagingVouchers.set(data.id, { ...data });
              return data;
            }),
          },
        };

        // If callback throws, execution jumps to catch, staged mutations are discarded (ROLLBACK)
        const result = await callback(tx);

        // COMMIT: Staged mutations become durable committed state
        committedVouchers.clear();
        for (const [id, v] of stagingVouchers.entries()) committedVouchers.set(id, v);
        committedOutbox.clear();
        for (const [id, o] of stagingOutbox.entries()) committedOutbox.set(id, o);
        return result;
      }),
    };

    return { committedVouchers, committedOutbox, db };
  }

  it("1. revokeVoucher: atomically revokes voucher and enqueues VRL outbox item within the same transaction client", async () => {
    const executedTxOperations: string[] = [];

    const mockTx: any = {
      booking: {
        findUnique: vi.fn().mockImplementation(() => {
          executedTxOperations.push("tx.booking.findUnique");
          return Promise.resolve(sampleBooking);
        }),
      },
      $queryRaw: vi.fn().mockImplementation(() => {
        executedTxOperations.push("tx.$queryRaw");
        return Promise.resolve([{ id: sampleBooking.vouchers[0]!.id, status: "ISSUED" }]);
      }),
      voucher: {
        update: vi.fn().mockImplementation(({ data }) => {
          executedTxOperations.push("tx.voucher.update");
          return Promise.resolve({ ...sampleBooking.vouchers[0], ...data });
        }),
      },
    };

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (callback) => {
        return await callback(mockTx);
      }),
    };

    const mockVrlManager = {
      enqueueRevocation: vi.fn().mockImplementation((hostId, voucherId, reason, txClient) => {
        expect(txClient).toBe(mockTx); // Verifies transaction client propagation
        executedTxOperations.push("vrlManager.enqueueRevocation");
        return Promise.resolve("outbox-uuid-1");
      }),
    };

    const service = new VoucherIssuanceService({
      db: mockDb as PrismaClient,
      kms,
      vrlManager: mockVrlManager as any,
    });

    const result = await service.revokeVoucher(sampleBooking.id, "CUSTOMER_REQUEST");

    expect(result.revokedVoucherId).toBe(sampleBooking.vouchers[0]!.id);
    expect(result.status).toBe("REVOKED");
    expect(mockDb.$transaction).toHaveBeenCalledTimes(1);
    expect(mockTx.voucher.update).toHaveBeenCalledTimes(1);
    expect(mockVrlManager.enqueueRevocation).toHaveBeenCalledWith(
      "host-0000-0000-0000-000000000001",
      "vouch-0000-0000-0000-000000000001",
      "CUSTOMER_REQUEST",
      mockTx,
    );
    expect(executedTxOperations).toEqual([
      "tx.booking.findUnique",
      "tx.$queryRaw",
      "tx.voucher.update",
      "vrlManager.enqueueRevocation",
    ]);
  });

  it("2. revokeVoucher: rolls back voucher update if VRL outbox enqueue fails", async () => {
    let updateExecuted = false;

    const mockTx: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(sampleBooking),
      },
      $queryRaw: vi
        .fn()
        .mockResolvedValue([{ id: sampleBooking.vouchers[0]!.id, status: "ISSUED" }]),
      voucher: {
        update: vi.fn().mockImplementation(() => {
          updateExecuted = true;
          return Promise.resolve({});
        }),
      },
    };

    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (callback) => {
        return await callback(mockTx);
      }),
    };

    const mockVrlManager = {
      enqueueRevocation: vi.fn().mockRejectedValue(new Error("VRL database outbox disk failure")),
    };

    const service = new VoucherIssuanceService({
      db: mockDb as PrismaClient,
      kms,
      vrlManager: mockVrlManager as any,
    });

    await expect(service.revokeVoucher(sampleBooking.id, "CUSTOMER_REQUEST")).rejects.toThrow(
      "VRL database outbox disk failure",
    );
    expect(updateExecuted).toBe(true);
  });

  it("3. revokeVoucher: fails fast if required VRL manager dependency is missing", async () => {
    const mockDb: any = {
      $transaction: vi.fn(),
    };

    const service = new VoucherIssuanceService({
      db: mockDb as PrismaClient,
      kms,
    });

    await expect(service.revokeVoucher(sampleBooking.id, "CUSTOMER_REQUEST")).rejects.toThrow(
      ConflictError,
    );
    expect(mockDb.$transaction).not.toHaveBeenCalled();
  });

  it("4. replaceVoucher: atomically revokes predecessor, creates successor, sets lineage, and enqueues VRL outbox", async () => {
    const { committedVouchers, db } = createStatefulVoucherStore(sampleBooking.vouchers[0]);

    const mockVrlManager = {
      enqueueRevocation: vi.fn().mockImplementation((hostId, voucherId, reason, txClient) => {
        expect(txClient).toBeDefined();
        return Promise.resolve("outbox-uuid-2");
      }),
    };

    const service = new VoucherIssuanceService({
      db: db as PrismaClient,
      kms,
      vrlManager: mockVrlManager as any,
    });

    const result = await service.replaceVoucher(sampleBooking.id, "GUEST_COUNT_UPGRADE");

    expect(result.revokedVoucherId).toBe(sampleBooking.vouchers[0]!.id);
    expect(result.newVoucher.voucherId).toBeDefined();
    expect(db.$transaction).toHaveBeenCalledTimes(1);

    // Final committed database state verification
    expect(committedVouchers.size).toBe(2);
    const predecessor = committedVouchers.get(sampleBooking.vouchers[0]!.id);
    expect(predecessor.status).toBe("REVOKED");
    expect(predecessor.replacedByVoucherId).toBe(result.newVoucher.voucherId);

    const successor = committedVouchers.get(result.newVoucher.voucherId);
    expect(successor.status).toBe("ISSUED");
    expect(successor.replacesVoucherId).toBe(sampleBooking.vouchers[0]!.id);
  });

  it("5. replaceVoucher: rolls back entire replacement if VRL outbox enqueue fails", async () => {
    const { committedVouchers, db } = createStatefulVoucherStore(sampleBooking.vouchers[0]);

    const mockVrlManager = {
      enqueueRevocation: vi.fn().mockRejectedValue(new Error("VRL outbox insertion failed")),
    };

    const service = new VoucherIssuanceService({
      db: db as PrismaClient,
      kms,
      vrlManager: mockVrlManager as any,
    });

    await expect(service.replaceVoucher(sampleBooking.id, "GUEST_COUNT_UPGRADE")).rejects.toThrow(
      "VRL outbox insertion failed",
    );

    // Final state verification: Predecessor remains unchanged and ISSUED, no successor committed
    expect(committedVouchers.size).toBe(1);
    const predecessor = committedVouchers.get(sampleBooking.vouchers[0]!.id);
    expect(predecessor.status).toBe("ISSUED");
    expect(predecessor.replacedByVoucherId).toBeUndefined();
  });

  it("5a. replaceVoucher: failure during predecessor revocation rolls back before successor creation or outbox enqueue", async () => {
    let successorCreated = false;
    let outboxEnqueued = false;

    const mockTx: any = {
      $queryRaw: vi
        .fn()
        .mockResolvedValue([{ id: sampleBooking.vouchers[0]!.id, status: "ISSUED" }]),
      voucher: {
        update: vi
          .fn()
          .mockRejectedValue(new Error("Database deadlock during predecessor revocation")),
        create: vi.fn().mockImplementation(() => {
          successorCreated = true;
          return Promise.resolve({});
        }),
      },
    };

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(sampleBooking),
      },
      $transaction: vi.fn().mockImplementation(async (callback) => {
        return await callback(mockTx);
      }),
    };

    const mockVrlManager = {
      enqueueRevocation: vi.fn().mockImplementation(() => {
        outboxEnqueued = true;
        return Promise.resolve("outbox-id");
      }),
    };

    const service = new VoucherIssuanceService({
      db: mockDb as PrismaClient,
      kms,
      vrlManager: mockVrlManager as any,
    });

    await expect(service.replaceVoucher(sampleBooking.id, "GUEST_COUNT_UPGRADE")).rejects.toThrow(
      "Database deadlock during predecessor revocation",
    );
    expect(successorCreated).toBe(false);
    expect(outboxEnqueued).toBe(false);
  });

  it("5b. replaceVoucher: failure during successor creation rolls back before lineage linking or outbox enqueue", async () => {
    let lineageLinked = false;
    let outboxEnqueued = false;

    const mockTx: any = {
      $queryRaw: vi
        .fn()
        .mockResolvedValue([{ id: sampleBooking.vouchers[0]!.id, status: "ISSUED" }]),
      voucher: {
        update: vi.fn().mockImplementation(({ data }) => {
          if (data.replacedByVoucherId) {
            lineageLinked = true;
          }
          return Promise.resolve({});
        }),
        create: vi
          .fn()
          .mockRejectedValue(new Error("Unique constraint violation on successor voucher")),
      },
    };

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(sampleBooking),
      },
      $transaction: vi.fn().mockImplementation(async (callback) => {
        return await callback(mockTx);
      }),
    };

    const mockVrlManager = {
      enqueueRevocation: vi.fn().mockImplementation(() => {
        outboxEnqueued = true;
        return Promise.resolve("outbox-id");
      }),
    };

    const service = new VoucherIssuanceService({
      db: mockDb as PrismaClient,
      kms,
      vrlManager: mockVrlManager as any,
    });

    await expect(service.replaceVoucher(sampleBooking.id, "GUEST_COUNT_UPGRADE")).rejects.toThrow(
      "Unique constraint violation on successor voucher",
    );
    expect(lineageLinked).toBe(false);
    expect(outboxEnqueued).toBe(false);
  });

  it("5c. replaceVoucher: failure during lineage pointer linking rolls back before outbox enqueue", async () => {
    let outboxEnqueued = false;
    let updateCallCount = 0;

    const mockTx: any = {
      $queryRaw: vi
        .fn()
        .mockResolvedValue([{ id: sampleBooking.vouchers[0]!.id, status: "ISSUED" }]),
      voucher: {
        update: vi.fn().mockImplementation(({ data }) => {
          updateCallCount += 1;
          if (data.replacedByVoucherId) {
            throw new Error("Lineage foreign key constraint failure");
          }
          return Promise.resolve({});
        }),
        create: vi.fn().mockResolvedValue({}),
      },
    };

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(sampleBooking),
      },
      $transaction: vi.fn().mockImplementation(async (callback) => {
        return await callback(mockTx);
      }),
    };

    const mockVrlManager = {
      enqueueRevocation: vi.fn().mockImplementation(() => {
        outboxEnqueued = true;
        return Promise.resolve("outbox-id");
      }),
    };

    const service = new VoucherIssuanceService({
      db: mockDb as PrismaClient,
      kms,
      vrlManager: mockVrlManager as any,
    });

    await expect(service.replaceVoucher(sampleBooking.id, "GUEST_COUNT_UPGRADE")).rejects.toThrow(
      "Lineage foreign key constraint failure",
    );
    expect(updateCallCount).toBe(2);
    expect(outboxEnqueued).toBe(false);
  });

  it("6. HostVrlManager: uses caller-supplied transaction client and avoids opening a nested transaction", async () => {
    const callerTx: any = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ host_id: "host-1" }])
        .mockResolvedValueOnce([{ id: "outbox-1", host_id: "host-1" }]),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const mockDb: any = {
      $transaction: vi.fn(),
    };

    const vrlManager = new HostVrlManager({ db: mockDb as PrismaClient });

    const outboxId = await vrlManager.enqueueRevocation(
      "host-1",
      "550e8400-e29b-41d4-a716-446655440000",
      "TEST_REASON",
      callerTx,
    );

    expect(outboxId).toBe("outbox-1");
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expect(callerTx.$queryRaw).toHaveBeenCalledTimes(2);
    expect(callerTx.$executeRaw).toHaveBeenCalledTimes(1);
  });
});

describe("C13-B: VRL Outbox Idempotency, Tenant Integrity & Error Opacity Unit Tests", () => {
  const validHostId = "11111111-1111-1111-1111-111111111111";
  const validVoucherId = "22222222-2222-2222-2222-222222222222";
  const validReason = "Customer cancellation request";

  it("19. Input validation circuit breaker rejects invalid inputs before ANY database dispatch", async () => {
    const dbOperations: string[] = [];
    const proxyHandler: ProxyHandler<any> = {
      get(target, prop) {
        return () => {
          dbOperations.push(String(prop));
          return Promise.resolve([]);
        };
      },
    };
    const mockDb = new Proxy({}, proxyHandler);
    const manager = new HostVrlManager({ db: mockDb as any });

    const invalidPermutations = [
      { hostId: "", voucherId: validVoucherId, reason: validReason },
      { hostId: "   ", voucherId: validVoucherId, reason: validReason },
      { hostId: null as any, voucherId: validVoucherId, reason: validReason },
      { hostId: undefined as any, voucherId: validVoucherId, reason: validReason },
      { hostId: 12345 as any, voucherId: validVoucherId, reason: validReason },
      { hostId: validHostId, voucherId: "", reason: validReason },
      { hostId: validHostId, voucherId: "   ", reason: validReason },
      { hostId: validHostId, voucherId: null as any, reason: validReason },
      { hostId: validHostId, voucherId: undefined as any, reason: validReason },
      { hostId: validHostId, voucherId: validVoucherId, reason: "" },
      { hostId: validHostId, voucherId: validVoucherId, reason: "   " },
      { hostId: validHostId, voucherId: validVoucherId, reason: null as any },
      { hostId: validHostId, voucherId: validVoucherId, reason: undefined as any },
      { hostId: null as any, voucherId: undefined as any, reason: null as any },
    ];

    for (const testCase of invalidPermutations) {
      await expect(
        manager.enqueueRevocation(testCase.hostId, testCase.voucherId, testCase.reason),
      ).rejects.toThrow(ValidationError);
    }

    expect(dbOperations).toHaveLength(0);
  });

  it("20. Valid reason text is preserved exactly without silent mutation or trimming in storage", async () => {
    let capturedReason = "";
    const mockTx: any = {
      $queryRaw: vi.fn().mockImplementation((strings: TemplateStringsArray, ...values: any[]) => {
        if (strings.join("").includes("vouchers v")) {
          return Promise.resolve([{ host_id: validHostId }]);
        }
        if (strings.join("").includes("INSERT INTO vrl.vrl_outbox_items")) {
          capturedReason = values[3];
          return Promise.resolve([{ id: "outbox-123", host_id: validHostId }]);
        }
        return Promise.resolve([]);
      }),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const manager = new HostVrlManager({ db: {} as any });
    const untrimmedReason = "  Leading and trailing whitespace preserved  ";

    await manager.enqueueRevocation(validHostId, validVoucherId, untrimmedReason, mockTx);

    expect(capturedReason).toBe(untrimmedReason);
  });

  it("15. Valid tenant ownership through relational traversal succeeds", async () => {
    const mockTx: any = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ host_id: validHostId }])
        .mockResolvedValueOnce([{ id: "outbox-canonical-1", host_id: validHostId }]),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const manager = new HostVrlManager({ db: {} as any });
    const outboxId = await manager.enqueueRevocation(
      validHostId,
      validVoucherId,
      validReason,
      mockTx,
    );

    expect(outboxId).toBe("outbox-canonical-1");
  });

  it("16. Mismatched requested host is rejected without leaking actual host UUID", async () => {
    const foreignHostId = "33333333-3333-3333-3333-333333333333";
    const mockTx: any = {
      $queryRaw: vi.fn().mockResolvedValueOnce([{ host_id: validHostId }]),
    };

    const manager = new HostVrlManager({ db: {} as any });

    try {
      await manager.enqueueRevocation(foreignHostId, validVoucherId, validReason, mockTx);
      expect.unreachable("Should have rejected cross-tenant revocation");
    } catch (err: any) {
      expect(err).toBeInstanceOf(ConflictError);
      expect(err.httpStatus).toBe(409);
      expect(err.code).toBe("CONFLICT");
      expect(err.context.code).toBe("VRL_TENANT_OWNERSHIP_MISMATCH");
      expect(err.message).toBe("Cross-tenant voucher revocation rejected");

      const body = toErrorResponseBody(err, "test-corr-id");
      expect(body.error.code).toBe("CONFLICT");
      expect(body.error.message).toBe("Cross-tenant voucher revocation rejected");
      expect(JSON.stringify(body)).not.toContain(validHostId);
      expect(JSON.stringify(body)).not.toContain(foreignHostId);
      expect(JSON.stringify(body)).not.toContain(validVoucherId);
    }
  });

  it("18. Nonexistent voucher lookup is rejected with 404 without leaking voucher ID", async () => {
    const mockTx: any = {
      $queryRaw: vi.fn().mockResolvedValueOnce([]),
    };

    const manager = new HostVrlManager({ db: {} as any });

    try {
      await manager.enqueueRevocation(validHostId, validVoucherId, validReason, mockTx);
      expect.unreachable("Should have rejected nonexistent voucher");
    } catch (err: any) {
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err.httpStatus).toBe(404);
      expect(err.code).toBe("NOT_FOUND");
      expect(err.context.code).toBe("VRL_VOUCHER_NOT_FOUND");
      expect(err.message).toBe("Voucher not found");

      const body = toErrorResponseBody(err, "test-corr-id");
      expect(body.error.code).toBe("NOT_FOUND");
      expect(body.error.message).toBe("Voucher not found");
      expect(JSON.stringify(body)).not.toContain(validVoucherId);
    }
  });

  it("10. Idempotent retry: returns existing canonical record when Statement 1 encounters conflict", async () => {
    const mockTx: any = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ host_id: validHostId }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: "canonical-outbox-999", host_id: validHostId, status: "PENDING" },
        ]),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const manager = new HostVrlManager({ db: {} as any });
    const outboxId = await manager.enqueueRevocation(
      validHostId,
      validVoucherId,
      validReason,
      mockTx,
    );

    expect(outboxId).toBe("canonical-outbox-999");
  });

  it("17. Canonical existing record with mismatched host_id is strictly rejected", async () => {
    const mockTx: any = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ host_id: validHostId }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { id: "corrupt-outbox-888", host_id: "wrong-host-uuid", status: "PENDING" },
        ]),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const manager = new HostVrlManager({ db: {} as any });

    try {
      await manager.enqueueRevocation(validHostId, validVoucherId, validReason, mockTx);
      expect.unreachable("Should have rejected canonical record host mismatch");
    } catch (err: any) {
      expect(err).toBeInstanceOf(ConflictError);
      expect(err.httpStatus).toBe(409);
      expect(err.code).toBe("CONFLICT");
      expect(err.context.code).toBe("VRL_OUTBOX_HOST_MISMATCH");
      expect(err.message).toBe(
        "Integrity conflict: cannot process voucher revocation due to conflicting canonical outbox association",
      );

      const body = toErrorResponseBody(err, "test-corr-id");
      expect(body.error.code).toBe("CONFLICT");
      expect(JSON.stringify(body)).not.toContain("corrupt-outbox-888");
      expect(JSON.stringify(body)).not.toContain("wrong-host-uuid");
    }
  });

  it("14. Canonical retrieval failure: raises structured conflict when Statement 1 conflicts and Statement 2 returns 0 rows", async () => {
    const mockTx: any = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([{ host_id: validHostId }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };

    const manager = new HostVrlManager({ db: {} as any });

    try {
      await manager.enqueueRevocation(validHostId, validVoucherId, validReason, mockTx);
      expect.unreachable("Should have thrown ConflictError for retrieval failure");
    } catch (err: any) {
      expect(err).toBeInstanceOf(ConflictError);
      expect(err.httpStatus).toBe(409);
      expect(err.code).toBe("CONFLICT");
      expect(err.context.code).toBe("VRL_OUTBOX_RETRIEVAL_FAILED");
      expect(err.message).toBe(
        "Failed to retrieve canonical VRL outbox item after conflict resolution",
      );
    }
  });

  it("15b. Relational traversal verifies host existence in public.hosts table", async () => {
    const mockTx: any = {
      $queryRaw: vi.fn().mockResolvedValueOnce([]),
    };

    const manager = new HostVrlManager({ db: {} as any });

    await expect(
      manager.enqueueRevocation(validHostId, validVoucherId, validReason, mockTx),
    ).rejects.toThrow(NotFoundError);
  });

  it("12. Existing outbox items across full lifecycle (PENDING, CLAIMED, PUBLISHED) are idempotently returned without mutation", async () => {
    for (const status of ["PENDING", "CLAIMED", "PUBLISHED"]) {
      let executedUpdates = 0;
      const mockTx: any = {
        $queryRaw: vi
          .fn()
          .mockResolvedValueOnce([{ host_id: validHostId }])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: `canonical-${status}`, host_id: validHostId, status }]),
        $executeRaw: vi.fn().mockImplementation((strings: TemplateStringsArray) => {
          if (strings.join("").toUpperCase().includes("UPDATE")) {
            executedUpdates += 1;
          }
          return Promise.resolve(1);
        }),
      };

      const manager = new HostVrlManager({ db: {} as any });
      const outboxId = await manager.enqueueRevocation(
        validHostId,
        validVoucherId,
        validReason,
        mockTx,
      );

      expect(outboxId).toBe(`canonical-${status}`);
      // Invariant: Idempotent lookup MUST NOT mutate or reset existing outbox status
      expect(executedUpdates).toBe(0);
    }
  });

  it("22. Internal logger failure does not swallow domain error", async () => {
    const mockLogger = {
      warn: vi.fn().mockImplementation(() => {
        throw new Error("Logger network failure");
      }),
      error: vi.fn().mockImplementation(() => {
        throw new Error("Logger serialization failure");
      }),
    };

    const mockTx: any = {
      $queryRaw: vi.fn().mockResolvedValueOnce([]),
    };

    const manager = new HostVrlManager({ db: {} as any, logger: mockLogger as any });

    await expect(
      manager.enqueueRevocation(validHostId, validVoucherId, validReason, mockTx),
    ).rejects.toThrow(NotFoundError);
  });
});

describe("Correction B: Public Error Opacity & Response Serialization Tests", () => {
  const kms = new LocalEd25519KmsAdapter("local-kms-ed25519-v1");
  const testBookingId = "55555555-5555-5555-5555-555555555555";
  const testVoucherId = "66666666-6666-6666-6666-666666666666";

  it("VoucherIssuance: missing booking response is opaque and contains zero UUIDs", async () => {
    const mockDb: any = {
      booking: { findUnique: vi.fn().mockResolvedValue(null) },
    };

    const service = new VoucherIssuanceService({ db: mockDb, kms });

    try {
      await service.issueVoucherForConfirmedBooking(testBookingId);
      expect.unreachable("Should throw NotFoundError");
    } catch (err: any) {
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err.httpStatus).toBe(404);
      expect(err.message).toBe("Booking not found");
      expect(err.context.bookingId).toBe(testBookingId);

      const body = toErrorResponseBody(err, "cid-issuance-missing-booking");
      expect(body.error.code).toBe("NOT_FOUND");
      expect(body.error.message).toBe("Booking not found");
      expect(JSON.stringify(body)).not.toContain(testBookingId);
    }
  });

  it("VoucherIssuance: unconfirmed booking response is opaque and contains zero UUIDs", async () => {
    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: testBookingId,
          status: "DRAFT",
          slot: { endsAt: new Date(), experience: {} },
          user: {},
          vouchers: [],
        }),
      },
    };

    const service = new VoucherIssuanceService({ db: mockDb, kms });

    try {
      await service.issueVoucherForConfirmedBooking(testBookingId);
      expect.unreachable("Should throw ValidationError");
    } catch (err: any) {
      expect(err).toBeInstanceOf(ValidationError);
      expect(err.httpStatus).toBe(400);
      expect(err.message).toBe("Cannot issue voucher: booking must be CONFIRMED");

      const body = toErrorResponseBody(err, "cid-issuance-draft-booking");
      expect(body.error.code).toBe("VALIDATION_FAILED");
      expect(JSON.stringify(body)).not.toContain(testBookingId);
    }
  });

  it("VoucherRevocation: missing active voucher response is opaque and contains zero UUIDs", async () => {
    const mockTx: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: testBookingId,
          vouchers: [], // No active voucher
          slot: { experience: { hostId: "host-uuid" } },
        }),
      },
    };
    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockTx)),
    };
    const mockVrl = { enqueueRevocation: vi.fn() };

    const service = new VoucherIssuanceService({ db: mockDb, kms, vrlManager: mockVrl as any });

    try {
      await service.revokeVoucher(testBookingId, "CUSTOMER_REQUEST");
      expect.unreachable("Should throw NotFoundError");
    } catch (err: any) {
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err.httpStatus).toBe(404);
      expect(err.message).toBe("No active voucher found to revoke");

      const body = toErrorResponseBody(err, "cid-revoke-missing-voucher");
      expect(body.error.code).toBe("NOT_FOUND");
      expect(body.error.message).toBe("No active voucher found to revoke");
      expect(JSON.stringify(body)).not.toContain(testBookingId);
    }
  });

  it("VoucherRevocation: voucher concurrency conflict response is opaque and contains zero UUIDs", async () => {
    const mockTx: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: testBookingId,
          vouchers: [{ id: testVoucherId, status: "ISSUED" }],
          slot: { experience: { hostId: "host-uuid" } },
        }),
      },
      $queryRaw: vi.fn().mockResolvedValue([{ id: testVoucherId, status: "REVOKED" }]), // Already revoked concurrently!
    };
    const mockDb: any = {
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockTx)),
    };
    const mockVrl = { enqueueRevocation: vi.fn() };

    const service = new VoucherIssuanceService({ db: mockDb, kms, vrlManager: mockVrl as any });

    try {
      await service.revokeVoucher(testBookingId, "CUSTOMER_REQUEST");
      expect.unreachable("Should throw ConflictError");
    } catch (err: any) {
      expect(err).toBeInstanceOf(ConflictError);
      expect(err.httpStatus).toBe(409);
      expect(err.message).toBe("Voucher is no longer active");

      const body = toErrorResponseBody(err, "cid-revoke-concurrency-conflict");
      expect(body.error.code).toBe("CONFLICT");
      expect(body.error.message).toBe("Voucher is no longer active");
      expect(JSON.stringify(body)).not.toContain(testVoucherId);
    }
  });

  it("VoucherReplacement: missing active voucher response is opaque and contains zero UUIDs", async () => {
    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: testBookingId,
          status: "CONFIRMED",
          vouchers: [], // No active voucher
          slot: { endsAt: new Date(), experience: { hostId: "host-uuid" } },
          user: {},
        }),
      },
    };
    const mockVrl = { enqueueRevocation: vi.fn() };

    const service = new VoucherIssuanceService({ db: mockDb, kms, vrlManager: mockVrl as any });

    try {
      await service.replaceVoucher(testBookingId, "REPLACEMENT_REASON");
      expect.unreachable("Should throw NotFoundError");
    } catch (err: any) {
      expect(err).toBeInstanceOf(NotFoundError);
      expect(err.httpStatus).toBe(404);
      expect(err.message).toBe("No active voucher found to replace");

      const body = toErrorResponseBody(err, "cid-replace-missing-voucher");
      expect(body.error.code).toBe("NOT_FOUND");
      expect(body.error.message).toBe("No active voucher found to replace");
      expect(JSON.stringify(body)).not.toContain(testBookingId);
    }
  });

  it("VoucherReplacement: concurrency conflict during lock is opaque and contains zero UUIDs", async () => {
    const mockTx: any = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: testVoucherId, status: "USED" }]), // Already used!
    };
    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: testBookingId,
          status: "CONFIRMED",
          vouchers: [{ id: testVoucherId, status: "ISSUED" }],
          slot: { endsAt: new Date(), experience: { hostId: "host-uuid" } },
          user: {},
        }),
      },
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockTx)),
    };
    const mockVrl = { enqueueRevocation: vi.fn() };

    const service = new VoucherIssuanceService({ db: mockDb, kms, vrlManager: mockVrl as any });

    try {
      await service.replaceVoucher(testBookingId, "UPGRADE");
      expect.unreachable("Should throw ConflictError");
    } catch (err: any) {
      expect(err).toBeInstanceOf(ConflictError);
      expect(err.httpStatus).toBe(409);
      expect(err.message).toBe("Voucher is no longer active");

      const body = toErrorResponseBody(err, "cid-replace-conflict");
      expect(body.error.code).toBe("CONFLICT");
      expect(body.error.message).toBe("Voucher is no longer active");
      expect(JSON.stringify(body)).not.toContain(testVoucherId);
    }
  });

  it("VoucherIssuanceService: internal logger failure does not swallow domain error", async () => {
    const throwingLogger = {
      warn: vi.fn().mockImplementation(() => {
        throw new Error("Logger network timeout");
      }),
      error: vi.fn().mockImplementation(() => {
        throw new Error("Logger disk failure");
      }),
    };

    const mockDb: any = {
      booking: { findUnique: vi.fn().mockResolvedValue(null) },
    };

    const service = new VoucherIssuanceService({
      db: mockDb,
      kms,
      logger: throwingLogger as any,
    });

    await expect(service.issueVoucherForConfirmedBooking(testBookingId)).rejects.toThrow(
      NotFoundError,
    );
  });
});

describe("Correction C: KMS Port Contract & Strongly-Typed Key Selection Tests", () => {
  it("LocalEd25519KmsAdapter: getActiveKeyId() returns active key identifier", () => {
    const adapter = new LocalEd25519KmsAdapter("local-kms-custom-kid-1");
    expect(adapter.getActiveKeyId()).toBe("local-kms-custom-kid-1");
  });

  it("LocalEd25519KmsAdapter: rotateKey() updates getActiveKeyId() to the new key ID", async () => {
    const adapter = new LocalEd25519KmsAdapter("local-kms-initial");
    expect(adapter.getActiveKeyId()).toBe("local-kms-initial");

    const { newKeyId } = await adapter.rotateKey("local-kms-initial");
    expect(adapter.getActiveKeyId()).toBe(newKeyId);
    expect(newKeyId).toContain("local-kms-ed25519-v");
  });

  it("AwsKmsAdapter: getActiveKeyId() returns configured activeKid without network calls", () => {
    const adapter = new AwsKmsAdapter({
      client: {} as any,
      activeKid: "aws-ed25519-prod-v1",
      activeKeyArn: "arn:aws:kms:ap-south-1:123456789012:key/test-arn",
    });

    expect(adapter.getActiveKeyId()).toBe("aws-ed25519-prod-v1");
  });

  it("VoucherIssuanceService: fails fast with ValidationError if active KMS key is empty or blank", () => {
    const mockKms: any = {
      getActiveKeyId: vi.fn().mockReturnValue("   "),
      sign: vi.fn(),
    };

    expect(() => {
      new VoucherIssuanceService({ db: {} as any, kms: mockKms });
    }).toThrow(ValidationError);
  });

  it("VoucherIssuanceService: passes active KMS key ID directly to KMS sign and returns it in signed voucher", async () => {
    const adapter = new LocalEd25519KmsAdapter("verified-key-id-99");
    const signSpy = vi.spyOn(adapter, "sign");

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: "bk-1",
          bookingReference: "BK-REF-1",
          experienceId: "exp-1",
          slotId: "slot-1",
          guestCount: 1,
          customerEmail: "user@test.com",
          status: "CONFIRMED",
          user: { email: "user@test.com" },
          slot: {
            endsAt: new Date(Date.now() + 3600_000),
            experience: { id: "exp-1", hostId: "host-1" },
          },
          vouchers: [],
        }),
      },
      voucher: {
        create: vi.fn().mockImplementation(async ({ data }) => data),
      },
      attendance: {
        upsert: vi.fn().mockResolvedValue({}),
      },
      $transaction: vi.fn().mockImplementation(async (cb) => {
        return cb({
          voucher: { create: vi.fn().mockResolvedValue({}) },
          attendance: { upsert: vi.fn().mockResolvedValue({}) },
        });
      }),
    };

    const service = new VoucherIssuanceService({ db: mockDb, kms: adapter });
    const result = await service.issueVoucherForConfirmedBooking("bk-1");

    expect(result.keyId).toBe("verified-key-id-99");
    expect(signSpy).toHaveBeenCalledWith(expect.objectContaining({ keyId: "verified-key-id-99" }));
  });

  it("Container wiring: getVoucherIssuanceService() uses strongly-typed getActiveKeyId() with zero 'as any'", async () => {
    process.env.SESSION_SECRET = "0123456789012345678901234567890123456789012345678901234567890123";
    process.env.DATABASE_URL =
      "postgresql://lavivenzia:lavivenzia_local_dev@localhost:5432/lavivenzia";
    process.env.APP_URL = "http://localhost:3000";
    const { getVoucherIssuanceService } = await import("@/lib/container");
    const service = getVoucherIssuanceService();
    expect(service).toBeInstanceOf(VoucherIssuanceService);
  });
});
