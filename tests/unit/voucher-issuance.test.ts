/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it, vi } from "vitest";
import { ProviderUnavailableError, ValidationError } from "@/lib/errors";
import { LocalEd25519KmsAdapter } from "@/modules/voucher/kms-adapter";
import {
  computeVoucherCanonicalBytesAndDigest,
  fromBase64Url,
  packQrPayload,
  toBase64Url,
  unpackQrPayload,
} from "@/modules/voucher/serializer";
import { VoucherIssuanceService } from "@/modules/voucher/service";
import type { VoucherClaimsPayload } from "@/modules/voucher/ports";

describe("Voucher Cryptography & Serializer Unit Tests", () => {
  const sampleClaims: VoucherClaimsPayload = {
    voucherId: "550e8400-e29b-41d4-a716-446655440000",
    bookingId: "7c9e6679-7425-40de-944b-e07fc1f90ae7",
    bookingReference: "LV-2026-TEST",
    experienceId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    slotId: "123e4567-e89b-12d3-a456-426614174000",
    guestCount: 2,
    travellerEmail: "traveler@example.com",
    issuedAt: "2026-11-15T10:00:00.000Z",
    expiresAt: "2026-11-15T14:00:00.000Z",
  };

  it("produces deterministic canonical JCS bytes with domain separation prefix", () => {
    const res1 = computeVoucherCanonicalBytesAndDigest(sampleClaims);
    const res2 = computeVoucherCanonicalBytesAndDigest({
      // Same keys in different insertion order
      expiresAt: sampleClaims.expiresAt,
      guestCount: 2,
      bookingReference: sampleClaims.bookingReference,
      travellerEmail: sampleClaims.travellerEmail,
      voucherId: sampleClaims.voucherId,
      issuedAt: sampleClaims.issuedAt,
      experienceId: sampleClaims.experienceId,
      bookingId: sampleClaims.bookingId,
      slotId: sampleClaims.slotId,
    });

    expect(res1.canonicalJson).toEqual(res2.canonicalJson);
    expect(res1.digestHex).toEqual(res2.digestHex);
    expect(res1.canonicalMessageBytes.toString("utf8")).toContain("LV_VOUCHER_V1:{");
  });

  it("correctly encodes and decodes Base64URL without padding", () => {
    const raw = Buffer.from("Hello Antigravity + / = ?");
    const encoded = toBase64Url(raw);
    expect(encoded).not.toContain("+");
    expect(encoded).not.toContain("/");
    expect(encoded).not.toContain("=");
    const decoded = fromBase64Url(encoded);
    expect(decoded.toString("utf8")).toEqual("Hello Antigravity + / = ?");
  });

  it("packs and unpacks QR payload with format LV1.<kid>.<payload>.<sig>", () => {
    const keyId = "test-kid-1";
    const sigBytes = new Uint8Array(64).fill(7);
    const qr = packQrPayload(keyId, JSON.stringify(sampleClaims), sigBytes);

    expect(qr.startsWith("LV1.test-kid-1.")).toBe(true);

    const unpacked = unpackQrPayload(qr);
    expect(unpacked.version).toBe("LV1");
    expect(unpacked.keyId).toBe(keyId);
    expect(unpacked.claims.voucherId).toBe(sampleClaims.voucherId);
    expect(unpacked.claims.guestCount).toBe(2);
    expect(unpacked.signatureBytes).toEqual(sigBytes);
  });

  it("rejects invalid or tampered QR string formats", () => {
    expect(() => unpackQrPayload("INVALID.PREFIX.DATA.SIG")).toThrow(ValidationError);
    expect(() => unpackQrPayload("LV1.only.three")).toThrow(ValidationError);
  });
});

describe("LocalEd25519KmsAdapter Unit Tests", () => {
  it("signs and verifies Ed25519 signatures correctly", async () => {
    const kms = new LocalEd25519KmsAdapter("test-key-1");
    const message = Buffer.from("Voucher Message to Sign", "utf8");

    const signResult = await kms.sign({
      keyId: "test-key-1",
      message,
    });

    expect(signResult.keyId).toBe("test-key-1");
    expect(signResult.signature.length).toBe(64);

    const isValid = await kms.verify({
      keyId: "test-key-1",
      message,
      signature: signResult.signature,
    });
    expect(isValid).toBe(true);

    const isTamperedValid = await kms.verify({
      keyId: "test-key-1",
      message: Buffer.from("Tampered message", "utf8"),
      signature: signResult.signature,
    });
    expect(isTamperedValid).toBe(false);
  });

  it("handles key rotation and key revocation", async () => {
    const kms = new LocalEd25519KmsAdapter("active-v1");
    const { newKeyId } = await kms.rotateKey("active-v1");
    expect(newKeyId).toContain("local-kms-ed25519-v");
    expect(newKeyId).not.toEqual("active-v1");

    const oldKey = await kms.getPublicKey("active-v1");
    expect(oldKey.status).toBe("ROTATED");

    await kms.revokeKey("active-v1", "Compromised credential test");
    const revokedKey = await kms.getPublicKey("active-v1");
    expect(revokedKey.status).toBe("REVOKED");

    // Signing with revoked key must fail
    await expect(
      kms.sign({
        keyId: "active-v1",
        message: Buffer.from("msg"),
      }),
    ).rejects.toThrow();
  });
});

describe("VoucherIssuanceService Unit Tests", () => {
  const fakeSlot = {
    id: "slot-123",
    endsAt: new Date(Date.now() + 3600_000),
    experience: {
      id: "exp-123",
      hostId: "host-123",
    },
  };

  const fakeUser = {
    id: "user-123",
    email: "traveller@example.com",
  };

  it("issues voucher for confirmed booking and initializes attendance", async () => {
    const kms = new LocalEd25519KmsAdapter();
    const createdVouchers: any[] = [];
    const upsertedAttendance: any[] = [];

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: "booking-abc",
          bookingReference: "LV-2026-ABC",
          experienceId: "exp-123",
          slotId: "slot-123",
          guestCount: 2,
          status: "CONFIRMED",
          slot: fakeSlot,
          user: fakeUser,
          voucher: null,
        }),
      },
      voucher: {
        create: vi.fn().mockImplementation(({ data }) => {
          createdVouchers.push(data);
          return Promise.resolve(data);
        }),
      },
      attendance: {
        upsert: vi.fn().mockImplementation(({ create }) => {
          upsertedAttendance.push(create);
          return Promise.resolve(create);
        }),
      },
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockDb)),
    };

    const service = new VoucherIssuanceService({
      db: mockDb,
      kms,
      activeKeyId: "local-kms-ed25519-v1",
    });

    const result = await service.issueVoucherForConfirmedBooking("booking-abc");

    expect(result.bookingId).toBe("booking-abc");
    expect(result.claims.guestCount).toBe(2);
    expect(result.qrPayload.startsWith("LV1.local-kms-ed25519-v1.")).toBe(true);
    expect(createdVouchers.length).toBe(1);
    expect(createdVouchers[0].status).toBe("ISSUED");
    expect(upsertedAttendance.length).toBe(1);
    expect(upsertedAttendance[0].status).toBe("NOT_ARRIVED");
  });

  it("is idempotent: returns existing active voucher if not expired", async () => {
    const kms = new LocalEd25519KmsAdapter();
    const existingQr = packQrPayload(
      "local-kms-ed25519-v1",
      JSON.stringify({
        voucherId: "v-existing",
        bookingId: "booking-abc",
        bookingReference: "LV-2026-ABC",
        experienceId: "exp-123",
        slotId: "slot-123",
        guestCount: 2,
        travellerEmail: "traveller@example.com",
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 7200_000).toISOString(),
      }),
      new Uint8Array(64).fill(1),
    );

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: "booking-abc",
          bookingReference: "LV-2026-ABC",
          experienceId: "exp-123",
          slotId: "slot-123",
          guestCount: 2,
          status: "CONFIRMED",
          slot: fakeSlot,
          user: fakeUser,
          vouchers: [
            {
              id: "v-existing",
              bookingId: "booking-abc",
              keyId: "local-kms-ed25519-v1",
              qrPayload: existingQr,
              signature: "sighex",
              status: "ISSUED",
              issuedAt: new Date(),
              expiresAt: new Date(Date.now() + 7200_000),
            },
          ],
        }),
      },
      voucher: {
        create: vi.fn(),
      },
      $transaction: vi.fn(),
    };

    const service = new VoucherIssuanceService({ db: mockDb, kms });
    const result = await service.issueVoucherForConfirmedBooking("booking-abc");

    expect(result.voucherId).toBe("v-existing");
    expect(mockDb.voucher.create).not.toHaveBeenCalled();
  });

  it("throws ValidationError when booking is not CONFIRMED", async () => {
    const kms = new LocalEd25519KmsAdapter();
    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue({
          id: "booking-draft",
          status: "DRAFT",
          slot: fakeSlot,
          user: fakeUser,
          voucher: null,
        }),
      },
    };

    const service = new VoucherIssuanceService({ db: mockDb, kms });
    await expect(service.issueVoucherForConfirmedBooking("booking-draft")).rejects.toThrow(
      ValidationError,
    );
  });
});

describe("KMS Signing-Result Validation & Verification (Correction C)", () => {
  const fakeSlot = {
    id: "slot-456",
    endsAt: new Date(Date.now() + 3600_000),
    experience: {
      id: "exp-456",
      hostId: "host-456",
    },
  };

  const fakeUser = {
    id: "user-456",
    email: "guest@example.com",
  };

  const sampleConfirmedBooking = {
    id: "booking-kms-verify",
    bookingReference: "LV-2026-KMS",
    experienceId: "exp-456",
    slotId: "slot-456",
    guestCount: 2,
    status: "CONFIRMED",
    slot: fakeSlot,
    user: fakeUser,
    vouchers: [],
  };

  it("1. accepts valid signing result with matching keyId, expected algorithm, and 64-byte signature", async () => {
    const validSignature = new Uint8Array(64).fill(7);
    const mockKms: any = {
      getActiveKeyId: vi.fn().mockReturnValue("kms-active-key-1"),
      sign: vi.fn().mockResolvedValue({
        signature: validSignature,
        keyId: "kms-active-key-1",
        algorithm: "ED25519_RAW",
      }),
    };

    let persistedVoucher: any = null;
    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(sampleConfirmedBooking),
      },
      voucher: {
        create: vi.fn().mockImplementation(({ data }) => {
          persistedVoucher = data;
          return Promise.resolve(data);
        }),
      },
      attendance: {
        upsert: vi.fn().mockResolvedValue({}),
      },
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockDb)),
    };

    const service = new VoucherIssuanceService({
      db: mockDb,
      kms: mockKms,
      activeKeyId: "kms-active-key-1",
    });

    const result = await service.issueVoucherForConfirmedBooking("booking-kms-verify");
    expect(result.keyId).toBe("kms-active-key-1");
    expect(persistedVoucher).not.toBeNull();
    expect(persistedVoucher.keyId).toBe("kms-active-key-1");
    expect(persistedVoucher.status).toBe("ISSUED");
  });

  it("2. supports and validates AWS KMS algorithm (ED25519_SHA_512) when configured", async () => {
    const validSignature = new Uint8Array(64).fill(9);
    const mockKms: any = {
      getActiveKeyId: vi.fn().mockReturnValue("aws-kms-key-v1"),
      sign: vi.fn().mockResolvedValue({
        signature: validSignature,
        keyId: "aws-kms-key-v1",
        algorithm: "ED25519_SHA_512",
      }),
    };

    let persistedVoucher: any = null;
    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(sampleConfirmedBooking),
      },
      voucher: {
        create: vi.fn().mockImplementation(({ data }) => {
          persistedVoucher = data;
          return Promise.resolve(data);
        }),
      },
      attendance: {
        upsert: vi.fn().mockResolvedValue({}),
      },
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockDb)),
    };

    const service = new VoucherIssuanceService({
      db: mockDb,
      kms: mockKms,
      activeKeyId: "aws-kms-key-v1",
      expectedAlgorithm: "ED25519_SHA_512",
    });

    const result = await service.issueVoucherForConfirmedBooking("booking-kms-verify");
    expect(result.keyId).toBe("aws-kms-key-v1");
    expect(persistedVoucher).not.toBeNull();
    expect(persistedVoucher.keyId).toBe("aws-kms-key-v1");
  });

  it("3. fails closed and throws ProviderUnavailableError on mismatched returned keyId", async () => {
    const validSignature = new Uint8Array(64).fill(1);
    const mockKms: any = {
      getActiveKeyId: vi.fn().mockReturnValue("expected-key-id"),
      sign: vi.fn().mockResolvedValue({
        signature: validSignature,
        keyId: "unexpected-or-stale-key-id", // Mismatched!
        algorithm: "ED25519_RAW",
      }),
    };

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(sampleConfirmedBooking),
      },
      voucher: {
        create: vi.fn(),
      },
      $transaction: vi.fn(),
    };

    const service = new VoucherIssuanceService({
      db: mockDb,
      kms: mockKms,
      activeKeyId: "expected-key-id",
    });

    await expect(service.issueVoucherForConfirmedBooking("booking-kms-verify")).rejects.toThrow(
      ProviderUnavailableError,
    );
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expect(mockDb.voucher.create).not.toHaveBeenCalled();
  });

  it("4. fails closed and throws ProviderUnavailableError on unexpected returned algorithm", async () => {
    const validSignature = new Uint8Array(64).fill(1);
    const mockKms: any = {
      getActiveKeyId: vi.fn().mockReturnValue("active-key-id"),
      sign: vi.fn().mockResolvedValue({
        signature: validSignature,
        keyId: "active-key-id",
        algorithm: "RSASSA_PSS_SHA_256", // Unexpected algorithm!
      }),
    };

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(sampleConfirmedBooking),
      },
      voucher: {
        create: vi.fn(),
      },
      $transaction: vi.fn(),
    };

    const service = new VoucherIssuanceService({
      db: mockDb,
      kms: mockKms,
      activeKeyId: "active-key-id",
      expectedAlgorithm: "ED25519_RAW",
    });

    await expect(service.issueVoucherForConfirmedBooking("booking-kms-verify")).rejects.toThrow(
      ProviderUnavailableError,
    );
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expect(mockDb.voucher.create).not.toHaveBeenCalled();
  });

  it("5. fails closed and throws ProviderUnavailableError on empty or malformed signature bytes", async () => {
    const mockKms: any = {
      getActiveKeyId: vi.fn().mockReturnValue("active-key-id"),
      sign: vi.fn().mockResolvedValue({
        signature: new Uint8Array(32), // Invalid length: expected 64
        keyId: "active-key-id",
        algorithm: "ED25519_RAW",
      }),
    };

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(sampleConfirmedBooking),
      },
      voucher: {
        create: vi.fn(),
      },
      $transaction: vi.fn(),
    };

    const service = new VoucherIssuanceService({
      db: mockDb,
      kms: mockKms,
      activeKeyId: "active-key-id",
    });

    await expect(service.issueVoucherForConfirmedBooking("booking-kms-verify")).rejects.toThrow(
      ProviderUnavailableError,
    );
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expect(mockDb.voucher.create).not.toHaveBeenCalled();
  });

  it("6. replaceVoucher aborts without revoking predecessor or creating successor when signing validation fails", async () => {
    const existingActiveVoucher = {
      id: "predecessor-voucher-id",
      status: "ISSUED",
    };

    const bookingWithActiveVoucher = {
      ...sampleConfirmedBooking,
      vouchers: [existingActiveVoucher],
    };

    const mockKms: any = {
      getActiveKeyId: vi.fn().mockReturnValue("active-key-id"),
      sign: vi.fn().mockResolvedValue({
        signature: new Uint8Array(64).fill(1),
        keyId: "wrong-signing-key", // Mismatched!
        algorithm: "ED25519_RAW",
      }),
    };

    const mockVrl = {
      enqueueRevocation: vi.fn(),
    };

    const mockTx: any = {
      $queryRaw: vi.fn().mockResolvedValue([{ id: existingActiveVoucher.id, status: "ISSUED" }]),
      voucher: {
        update: vi.fn(),
        create: vi.fn(),
      },
    };

    const mockDb: any = {
      booking: {
        findUnique: vi.fn().mockResolvedValue(bookingWithActiveVoucher),
      },
      $transaction: vi.fn().mockImplementation(async (cb) => cb(mockTx)),
      voucher: {
        update: vi.fn(),
        create: vi.fn(),
      },
    };

    const service = new VoucherIssuanceService({
      db: mockDb,
      kms: mockKms,
      activeKeyId: "active-key-id",
      vrlManager: mockVrl as any,
    });

    await expect(
      service.replaceVoucher(bookingWithActiveVoucher.id, "GUEST_COUNT_UPGRADE"),
    ).rejects.toThrow(ProviderUnavailableError);

    // Verify transaction was NEVER entered: predecessor was not revoked, successor not created, outbox not called
    expect(mockDb.$transaction).not.toHaveBeenCalled();
    expect(mockTx.voucher.update).not.toHaveBeenCalled();
    expect(mockTx.voucher.create).not.toHaveBeenCalled();
    expect(mockVrl.enqueueRevocation).not.toHaveBeenCalled();
  });
});
