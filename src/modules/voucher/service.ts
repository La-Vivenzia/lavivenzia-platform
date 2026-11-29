import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  ConflictError,
  NotFoundError,
  ProviderUnavailableError,
  ValidationError,
} from "@/lib/errors";
import type { Logger } from "pino";
import type { HostVrlPort } from "@/modules/vrl/ports";
import type {
  KeyManagementServicePort,
  SignedVoucherResult,
  VoucherClaimsPayload,
  VoucherIssuancePort,
} from "./ports";
import { AwsKmsAdapter } from "./kms-adapter";
import {
  computeVoucherCanonicalBytesAndDigest,
  packQrPayload,
  unpackQrPayload,
} from "./serializer";

export interface VoucherIssuanceServiceDeps {
  readonly db: PrismaClient;
  readonly kms: KeyManagementServicePort;
  readonly activeKeyId?: string;
  readonly vrlManager?: HostVrlPort;
  readonly logger?: Logger;
  readonly expectedAlgorithm?: "ED25519_RAW" | "ED25519_SHA_512" | string;
}

export class VoucherIssuanceService implements VoucherIssuancePort {
  readonly #db: PrismaClient;
  readonly #kms: KeyManagementServicePort;
  readonly #activeKeyId: string;
  readonly #vrlManager?: HostVrlPort;
  readonly #logger?: Logger;
  readonly #expectedAlgorithm: string;

  constructor(deps: VoucherIssuanceServiceDeps) {
    this.#db = deps.db;
    this.#kms = deps.kms;
    const resolvedKeyId = deps.activeKeyId ?? deps.kms.getActiveKeyId();
    if (!resolvedKeyId || typeof resolvedKeyId !== "string" || !resolvedKeyId.trim()) {
      throw new ValidationError("Active KMS key identifier is required");
    }
    this.#activeKeyId = resolvedKeyId;
    this.#vrlManager = deps.vrlManager;
    this.#logger = deps.logger;

    this.#expectedAlgorithm =
      deps.expectedAlgorithm ??
      (deps.kms instanceof AwsKmsAdapter || deps.kms.constructor.name === "AwsKmsAdapter"
        ? "ED25519_SHA_512"
        : "ED25519_RAW");
  }

  #validateSignResult(
    signResult: { signature: Uint8Array; keyId: string; algorithm: string },
    expectedKeyId: string,
  ): void {
    if (!signResult) {
      throw new ProviderUnavailableError("KMS signing returned empty response");
    }

    if (signResult.keyId !== expectedKeyId) {
      throw new ProviderUnavailableError(
        `KMS signing returned mismatched keyId: expected "${expectedKeyId}", received "${signResult.keyId}"`,
        { expectedKeyId, receivedKeyId: signResult.keyId },
      );
    }

    if (signResult.algorithm !== this.#expectedAlgorithm) {
      throw new ProviderUnavailableError(
        `KMS signing returned unexpected algorithm: expected "${this.#expectedAlgorithm}", received "${signResult.algorithm}"`,
        { expectedAlgorithm: this.#expectedAlgorithm, receivedAlgorithm: signResult.algorithm },
      );
    }

    if (
      !signResult.signature ||
      !(signResult.signature instanceof Uint8Array || Buffer.isBuffer(signResult.signature))
    ) {
      throw new ProviderUnavailableError(
        "KMS signing returned invalid signature format: expected Uint8Array",
      );
    }

    if (signResult.signature.length !== 64) {
      throw new ProviderUnavailableError(
        `KMS signing returned invalid signature length: expected 64 bytes for Ed25519, received ${signResult.signature.length}`,
        { expectedLength: 64, receivedLength: signResult.signature.length },
      );
    }
  }

  async issueVoucherForConfirmedBooking(bookingId: string): Promise<SignedVoucherResult> {
    const booking = await this.#db.booking.findUnique({
      where: { id: bookingId },
      include: {
        slot: {
          include: {
            experience: true,
          },
        },
        user: true,
        vouchers: {
          where: { status: "ISSUED" },
        },
      },
    });

    if (!booking) {
      if (this.#logger) {
        try {
          this.#logger.warn(
            { event: "VOUCHER_ISSUANCE_BOOKING_NOT_FOUND", bookingId },
            "Booking not found for voucher issuance",
          );
        } catch (logErr) {
          console.error("FATAL: Failed to emit internal log for missing booking:", logErr);
        }
      }
      throw new NotFoundError("Booking not found", { code: "BOOKING_NOT_FOUND", bookingId });
    }

    if (booking.status !== "CONFIRMED") {
      if (this.#logger) {
        try {
          this.#logger.warn(
            { event: "VOUCHER_ISSUANCE_INVALID_BOOKING_STATUS", bookingId, status: booking.status },
            "Cannot issue voucher for unconfirmed booking",
          );
        } catch (logErr) {
          console.error("FATAL: Failed to emit internal log for invalid booking status:", logErr);
        }
      }
      throw new ValidationError("Cannot issue voucher: booking must be CONFIRMED", {
        code: "BOOKING_NOT_CONFIRMED",
        bookingId,
        status: booking.status,
      });
    }

    // Idempotency: Return active non-expired voucher if one already exists
    const existingActive = (booking.vouchers && booking.vouchers[0]) ?? null;
    if (
      existingActive &&
      existingActive.status === "ISSUED" &&
      existingActive.expiresAt.getTime() > Date.now()
    ) {
      try {
        const unpacked = unpackQrPayload(existingActive.qrPayload);
        return {
          voucherId: existingActive.id,
          bookingId: existingActive.bookingId,
          keyId: existingActive.keyId,
          qrPayload: existingActive.qrPayload,
          signatureHex: existingActive.signature,
          issuedAt: existingActive.issuedAt,
          expiresAt: existingActive.expiresAt,
          claims: unpacked.claims,
        };
      } catch {
        // If existing QR fails unpacking, fall through and reissue
      }
    }

    // D-03: Voucher valid until slot.endsAt + 120 minutes (2-hour operational grace window)
    const expiresAt = new Date(booking.slot.endsAt.getTime() + 120 * 60 * 1000);
    const voucherId = randomUUID();
    const issuedAt = new Date();

    const claims: VoucherClaimsPayload = {
      voucherId,
      bookingId: booking.id,
      bookingReference: booking.bookingReference,
      experienceId: booking.experienceId,
      slotId: booking.slotId,
      guestCount: booking.guestCount,
      travellerEmail: booking.customerEmail || booking.user.email,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };

    const { canonicalJson, canonicalMessageBytes } = computeVoucherCanonicalBytesAndDigest(claims);

    const signResult = await this.#kms.sign({
      keyId: this.#activeKeyId,
      message: canonicalMessageBytes,
    });

    this.#validateSignResult(signResult, this.#activeKeyId);

    const signatureBytes = signResult.signature;
    const signatureHex = Buffer.from(signatureBytes).toString("hex");
    const qrPayload = packQrPayload(signResult.keyId, canonicalJson, signatureBytes);

    // Atomically persist Voucher and initialize Attendance record if absent
    await this.#db.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.voucher.create({
        data: {
          id: voucherId,
          bookingId: booking.id,
          keyId: signResult.keyId,
          qrPayload,
          signature: signatureHex,
          status: "ISSUED",
          issuedAt,
          expiresAt,
        },
      });

      await tx.attendance.upsert({
        where: { bookingId: booking.id },
        create: {
          bookingId: booking.id,
          guestCount: booking.guestCount,
          status: "NOT_ARRIVED",
        },
        update: {},
      });
    });

    return {
      voucherId,
      bookingId: booking.id,
      keyId: signResult.keyId,
      qrPayload,
      signatureHex,
      issuedAt,
      expiresAt,
      claims,
    };
  }

  async revokeVoucher(
    bookingId: string,
    reason: string,
  ): Promise<{
    readonly revokedVoucherId: string;
    readonly status: string;
  }> {
    if (!this.#vrlManager) {
      throw new ConflictError(
        "VRL manager dependency is required for voucher revocation outbox persistence",
        { code: "VRL_DEPENDENCY_MISSING" },
      );
    }

    if (!bookingId || !reason || !reason.trim()) {
      throw new ValidationError("bookingId and reason are required");
    }

    const now = new Date();

    return await this.#db.$transaction(async (tx: Prisma.TransactionClient) => {
      const booking = await tx.booking.findUnique({
        where: { id: bookingId },
        include: {
          slot: {
            include: {
              experience: true,
            },
          },
          user: true,
          vouchers: {
            where: { status: "ISSUED" },
          },
        },
      });

      if (!booking) {
        if (this.#logger) {
          try {
            this.#logger.warn(
              { event: "VOUCHER_REVOCATION_BOOKING_NOT_FOUND", bookingId },
              "Booking not found for revocation",
            );
          } catch (logErr) {
            console.error("FATAL: Failed to emit internal log for missing booking:", logErr);
          }
        }
        throw new NotFoundError("Booking not found", { code: "BOOKING_NOT_FOUND", bookingId });
      }

      const existingVoucher = (booking.vouchers && booking.vouchers[0]) ?? null;
      if (!existingVoucher) {
        if (this.#logger) {
          try {
            this.#logger.warn(
              { event: "VOUCHER_REVOCATION_ACTIVE_NOT_FOUND", bookingId },
              "No active voucher found to revoke",
            );
          } catch (logErr) {
            console.error("FATAL: Failed to emit internal log for missing voucher:", logErr);
          }
        }
        throw new NotFoundError("No active voucher found to revoke", {
          code: "VOUCHER_NOT_FOUND",
          bookingId,
        });
      }

      // Step 0: Row-lock active voucher and verify it is still ISSUED (concurrency protection)
      const lockedRows = await tx.$queryRaw<{ id: string; status: string }[]>`
        SELECT id, status FROM public.vouchers
        WHERE id = ${existingVoucher.id}::uuid
        FOR UPDATE
      `;

      if (!lockedRows[0] || lockedRows[0].status !== "ISSUED") {
        if (this.#logger) {
          try {
            this.#logger.warn(
              {
                event: "VOUCHER_REVOCATION_CONCURRENCY_CONFLICT",
                voucherId: existingVoucher.id,
                status: lockedRows[0]?.status,
              },
              "Voucher is no longer active for revocation",
            );
          } catch (logErr) {
            console.error(
              "FATAL: Failed to emit internal log for voucher concurrency conflict:",
              logErr,
            );
          }
        }
        throw new ConflictError("Voucher is no longer active", {
          code: "VOUCHER_NOT_ACTIVE",
          voucherId: existingVoucher.id,
          status: lockedRows[0]?.status ?? "NOT_FOUND",
        });
      }

      // Step 1: Mark voucher REVOKED
      await tx.voucher.update({
        where: { id: existingVoucher.id },
        data: {
          status: "REVOKED",
          revokedAt: now,
          revocationReason: reason,
        },
      });

      // Step 2: Enqueue revocation into Host VRL outbox within the same transaction client (C13-A)
      const hostId = booking.slot.experience.hostId;
      await this.#vrlManager!.enqueueRevocation(hostId, existingVoucher.id, reason, tx);

      return {
        revokedVoucherId: existingVoucher.id,
        status: "REVOKED",
      };
    });
  }

  /**
   * Option C linear replacement: revokes current active voucher and mints a successor voucher,
   * maintaining the immutable predecessor/successor chain and enqueuing revocation in VRL atomically.
   */
  async replaceVoucher(
    bookingId: string,
    reason: string,
  ): Promise<{
    readonly revokedVoucherId: string;
    readonly newVoucher: SignedVoucherResult;
  }> {
    if (!this.#vrlManager) {
      throw new ConflictError(
        "VRL manager dependency is required for voucher replacement outbox persistence",
        { code: "VRL_DEPENDENCY_MISSING" },
      );
    }

    if (!bookingId || !reason || !reason.trim()) {
      throw new ValidationError("bookingId and reason are required");
    }

    const booking = await this.#db.booking.findUnique({
      where: { id: bookingId },
      include: {
        slot: {
          include: {
            experience: true,
          },
        },
        user: true,
        vouchers: {
          where: { status: "ISSUED" },
        },
      },
    });

    if (!booking) {
      if (this.#logger) {
        try {
          this.#logger.warn(
            { event: "VOUCHER_REPLACEMENT_BOOKING_NOT_FOUND", bookingId },
            "Booking not found for replacement",
          );
        } catch (logErr) {
          console.error("FATAL: Failed to emit internal log for missing booking:", logErr);
        }
      }
      throw new NotFoundError("Booking not found", { code: "BOOKING_NOT_FOUND", bookingId });
    }

    if (booking.status !== "CONFIRMED") {
      if (this.#logger) {
        try {
          this.#logger.warn(
            {
              event: "VOUCHER_REPLACEMENT_INVALID_BOOKING_STATUS",
              bookingId,
              status: booking.status,
            },
            "Cannot replace voucher for unconfirmed booking",
          );
        } catch (logErr) {
          console.error("FATAL: Failed to emit internal log for invalid booking status:", logErr);
        }
      }
      throw new ValidationError("Cannot replace voucher: booking must be CONFIRMED", {
        code: "BOOKING_NOT_CONFIRMED",
        bookingId,
        status: booking.status,
      });
    }

    const currentVoucher = (booking.vouchers && booking.vouchers[0]) ?? null;
    if (!currentVoucher) {
      if (this.#logger) {
        try {
          this.#logger.warn(
            { event: "VOUCHER_REPLACEMENT_ACTIVE_NOT_FOUND", bookingId },
            "No active voucher found to replace",
          );
        } catch (logErr) {
          console.error("FATAL: Failed to emit internal log for missing voucher:", logErr);
        }
      }
      throw new NotFoundError("No active voucher found to replace", {
        code: "VOUCHER_NOT_FOUND",
        bookingId,
      });
    }

    const newVoucherId = randomUUID();
    const issuedAt = new Date();
    const expiresAt = new Date(booking.slot.endsAt.getTime() + 120 * 60 * 1000);

    const claims: VoucherClaimsPayload = {
      voucherId: newVoucherId,
      bookingId: booking.id,
      bookingReference: booking.bookingReference,
      experienceId: booking.experienceId,
      slotId: booking.slotId,
      guestCount: booking.guestCount,
      travellerEmail: booking.customerEmail || booking.user.email,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
    };

    const { canonicalJson, canonicalMessageBytes } = computeVoucherCanonicalBytesAndDigest(claims);

    // Cryptographic signing remains OUTSIDE the database transaction
    const signResult = await this.#kms.sign({
      keyId: this.#activeKeyId,
      message: canonicalMessageBytes,
    });

    this.#validateSignResult(signResult, this.#activeKeyId);

    const signatureBytes = signResult.signature;
    const signatureHex = Buffer.from(signatureBytes).toString("hex");
    const qrPayload = packQrPayload(signResult.keyId, canonicalJson, signatureBytes);

    // Atomically transition old voucher to REVOKED, insert successor voucher, and enqueue outbox event (C13-A)
    await this.#db.$transaction(async (tx: Prisma.TransactionClient) => {
      // Step 0: Row-lock active voucher and verify it is still ISSUED (concurrency protection)
      const lockedRows = await tx.$queryRaw<{ id: string; status: string }[]>`
        SELECT id, status FROM public.vouchers
        WHERE id = ${currentVoucher.id}::uuid
        FOR UPDATE
      `;

      if (!lockedRows[0] || lockedRows[0].status !== "ISSUED") {
        if (this.#logger) {
          try {
            this.#logger.warn(
              {
                event: "VOUCHER_REPLACEMENT_CONCURRENCY_CONFLICT",
                voucherId: currentVoucher.id,
                status: lockedRows[0]?.status,
              },
              "Voucher is no longer active for replacement",
            );
          } catch (logErr) {
            console.error(
              "FATAL: Failed to emit internal log for voucher concurrency conflict:",
              logErr,
            );
          }
        }
        throw new ConflictError("Voucher is no longer active", {
          code: "VOUCHER_NOT_ACTIVE",
          voucherId: currentVoucher.id,
          status: lockedRows[0]?.status ?? "NOT_FOUND",
        });
      }

      // Step A: Mark current voucher REVOKED to avoid partial unique index violation on status='ISSUED'
      await tx.voucher.update({
        where: { id: currentVoucher.id },
        data: {
          status: "REVOKED",
          revokedAt: issuedAt,
          revocationReason: reason,
        },
      });

      // Step B: Create successor voucher pointing to predecessor
      await tx.voucher.create({
        data: {
          id: newVoucherId,
          bookingId: booking.id,
          keyId: signResult.keyId,
          qrPayload,
          signature: signatureHex,
          status: "ISSUED",
          issuedAt,
          expiresAt,
          replacesVoucherId: currentVoucher.id,
        },
      });

      // Step C: Link predecessor's replacedBy pointer to successor
      await tx.voucher.update({
        where: { id: currentVoucher.id },
        data: {
          replacedByVoucherId: newVoucherId,
        },
      });

      // Step D: Enqueue predecessor revocation in Host VRL Option C outbox in the same transaction (C13-A)
      const hostId = booking.slot.experience.hostId;
      await this.#vrlManager!.enqueueRevocation(hostId, currentVoucher.id, reason, tx);
    });

    return {
      revokedVoucherId: currentVoucher.id,
      newVoucher: {
        voucherId: newVoucherId,
        bookingId: booking.id,
        keyId: signResult.keyId,
        qrPayload,
        signatureHex,
        issuedAt,
        expiresAt,
        claims,
      },
    };
  }

  async getVoucherById(voucherId: string) {
    const voucher = await this.#db.voucher.findUnique({
      where: { id: voucherId },
      select: {
        id: true,
        bookingId: true,
        keyId: true,
        qrPayload: true,
        signature: true,
        status: true,
        expiresAt: true,
        issuedAt: true,
      },
    });

    return voucher;
  }
}
