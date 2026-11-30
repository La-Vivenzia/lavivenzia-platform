import type { PrismaClient } from "@/generated/prisma/client";
import { NotFoundError, ValidationError } from "@/lib/errors";
import type { Logger } from "pino";
import { renderSVG } from "uqr";

/**
 * Public Customer-Facing Voucher Representation (LA-12 Phase 2 Sprint 4 Step 2).
 *
 * Exposes only approved customer fields:
 * - id: Cryptographic bearer credential identifier
 * - bookingId: Associated booking UUID
 * - bookingReference: Customer human-readable booking reference
 * - serialNumber: Alias for human-readable reference / serial
 * - status: Voucher status ("ISSUED", "REDEEMED", "EXPIRED")
 * - qrPayload: Compact signed QR payload ("LV1.<kid>.<payload>.<sig>")
 * - qrDataUri: Optional SVG Data URI for instantaneous visual QR presentation
 * - issuedAt: UTC ISO 8601 issuance timestamp
 * - expiresAt: UTC ISO 8601 admission validity cutoff timestamp
 *
 * STRICTLY EXCLUDES:
 * - Private keys (never held on application server)
 * - Raw KMS Key ARNs / Key Identifiers
 * - Internal worker job identifiers and retry counters
 * - Internal tenant / host configuration details
 * - Payment transactions, payment secrets, or provider notes
 * - Audit logs and security event hashes
 */
export interface CustomerVoucherDTO {
  readonly id: string;
  readonly bookingId: string;
  readonly bookingReference: string;
  readonly serialNumber: string;
  readonly status: string;
  readonly qrPayload: string;
  readonly qrDataUri?: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
}

export interface GetCustomerVoucherInput {
  readonly bookingId: string;
  readonly userId: string;
  readonly tenantHostId?: string;
}

export interface VoucherRetrievalServiceDeps {
  readonly db: PrismaClient;
  readonly logger?: Logger;
}

/**
 * Customer Voucher Retrieval Service.
 *
 * Pure read-only service for fetching existing customer vouchers.
 * Guarantees zero writes, zero KMS signing invocations, and strict tenant isolation.
 */
export class VoucherRetrievalService {
  readonly #db: PrismaClient;
  readonly #logger?: Logger;

  constructor(deps: VoucherRetrievalServiceDeps) {
    this.#db = deps.db;
    this.#logger = deps.logger;
  }

  /**
   * Retrieves the active issued voucher for an authenticated customer's confirmed booking.
   */
  async getCustomerVoucher(input: GetCustomerVoucherInput): Promise<CustomerVoucherDTO> {
    const { bookingId, userId, tenantHostId } = input;

    if (!bookingId || typeof bookingId !== "string" || !bookingId.trim()) {
      throw new ValidationError("Booking ID is required", { code: "INVALID_BOOKING_ID" });
    }

    if (!userId || typeof userId !== "string" || !userId.trim()) {
      throw new ValidationError("User ID is required", { code: "INVALID_USER_ID" });
    }

    // Direct tenant/customer ownership filter: avoids check-then-fetch race conditions
    const booking = await this.#db.booking.findFirst({
      where: {
        id: bookingId,
        userId,
        ...(tenantHostId ? { experience: { hostId: tenantHostId } } : {}),
      },
      include: {
        experience: {
          select: {
            hostId: true,
          },
        },
        vouchers: {
          orderBy: { createdAt: "desc" },
        },
      },
    });

    // Inaccessible or nonexistent booking returns generic 404 to prevent enumeration
    if (!booking) {
      if (this.#logger) {
        this.#logger.warn(
          { event: "CUSTOMER_VOUCHER_BOOKING_NOT_FOUND", bookingId, userId, tenantHostId },
          "Booking not found or customer ownership / tenant verification failed",
        );
      }
      throw new NotFoundError("Booking not found", {
        code: "BOOKING_NOT_FOUND",
        bookingId,
      });
    }

    // Booking must be CONFIRMED to have a valid voucher
    if (booking.status !== "CONFIRMED") {
      if (this.#logger) {
        this.#logger.warn(
          {
            event: "CUSTOMER_VOUCHER_BOOKING_NOT_CONFIRMED",
            bookingId,
            status: booking.status,
          },
          "Cannot retrieve voucher for unconfirmed booking",
        );
      }
      throw new ValidationError("Cannot retrieve voucher: booking must be CONFIRMED", {
        code: "BOOKING_NOT_CONFIRMED",
        bookingId,
        status: booking.status,
      });
    }

    // If no vouchers exist yet, the background worker issuance is in flight
    if (!booking.vouchers || booking.vouchers.length === 0) {
      if (this.#logger) {
        this.#logger.info(
          { event: "CUSTOMER_VOUCHER_PENDING_ISSUANCE", bookingId },
          "Voucher issuance is pending for confirmed booking",
        );
      }
      throw new NotFoundError("Voucher has not been issued yet. Issuance is in progress.", {
        code: "VOUCHER_PENDING",
        bookingId,
      });
    }

    // Replacement-chain resolution: Look for the latest un-superseded voucher (leaf node)
    const latestVoucher = booking.vouchers.find((v) => v.replacedByVoucherId === null);

    if (!latestVoucher) {
      if (this.#logger) {
        this.#logger.warn(
          { event: "CUSTOMER_VOUCHER_NOT_FOUND", bookingId },
          "No un-superseded voucher found for booking",
        );
      }
      throw new NotFoundError("No active voucher found for this booking", {
        code: "VOUCHER_NOT_FOUND",
        bookingId,
      });
    }

    // Revoked vouchers are strictly excluded from customer presentation
    if (latestVoucher.status === "REVOKED") {
      if (this.#logger) {
        this.#logger.warn(
          { event: "CUSTOMER_VOUCHER_REVOKED", bookingId, voucherId: latestVoucher.id },
          "Latest voucher for booking has been revoked",
        );
      }
      throw new NotFoundError("No active voucher found for this booking", {
        code: "VOUCHER_REVOKED",
        bookingId,
      });
    }

    // Return the un-superseded voucher with its persisted status (ISSUED, EXPIRED, or REDEEMED).
    // Invariant: Pure read-only operation; never silently mutates status in the database.
    let qrDataUri: string | undefined;
    try {
      const svg = renderSVG(latestVoucher.qrPayload);
      qrDataUri = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    } catch {
      // Non-fatal: visual SVG generation does not block payload retrieval
    }

    return {
      id: latestVoucher.id,
      bookingId: latestVoucher.bookingId,
      bookingReference: booking.bookingReference,
      serialNumber: booking.bookingReference,
      status: latestVoucher.status,
      qrPayload: latestVoucher.qrPayload,
      qrDataUri,
      issuedAt: latestVoucher.issuedAt.toISOString(),
      expiresAt: latestVoucher.expiresAt.toISOString(),
    };
  }
}
