import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  VOUCHER_JOB_NAMES,
  VoucherIssueBookingPayloadSchema,
  voucherIssueBookingDefinition,
  voucherIssueBookingHandler,
} from "@/modules/voucher/job-handlers";
import { JOB_DEFINITIONS, JOB_NAMES } from "@/jobs/registry";
import {
  NotFoundError,
  ProviderTimeoutError,
  ProviderUnavailableError,
  ValidationError,
} from "@/lib/errors";

const mockIssueVoucher = vi.fn();

vi.mock("@/lib/container", () => ({
  getVoucherIssuanceService: () => ({
    issueVoucherForConfirmedBooking: mockIssueVoucher,
  }),
}));

describe("Voucher Issue Booking Background Job", () => {
  const validBookingId = "550e8400-e29b-41d4-a716-446655440000";

  const mockLogger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };

  const context = {
    logger: mockLogger as any,
    correlationId: "corr-123",
    attempt: 1,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("registers voucher.issue.booking in JOB_NAMES and JOB_DEFINITIONS", () => {
    expect(JOB_NAMES.voucherIssueBooking).toBe("voucher.issue.booking");
    expect(VOUCHER_JOB_NAMES.voucherIssueBooking).toBe("voucher.issue.booking");

    const found = JOB_DEFINITIONS.find((def) => def.name === "voucher.issue.booking");
    expect(found).toBeDefined();
    expect(found?.name).toBe("voucher.issue.booking");
    expect(found?.options?.retryLimit).toBe(3);
    expect(found?.options?.retryDelaySeconds).toBe(15);
    expect(found?.options?.expireInSeconds).toBe(60);
  });

  describe("Payload Validation", () => {
    it("accepts a valid UUID bookingId", () => {
      const parsed = voucherIssueBookingDefinition.parse({ bookingId: validBookingId });
      expect(parsed).toEqual({ bookingId: validBookingId });
    });

    it("rejects non-UUID bookingId", () => {
      expect(() =>
        voucherIssueBookingDefinition.parse({ bookingId: "invalid-id" }),
      ).toThrow();
    });

    it("rejects missing bookingId", () => {
      expect(() => voucherIssueBookingDefinition.parse({})).toThrow();
    });
  });

  describe("Handler Execution", () => {
    it("calls issueVoucherForConfirmedBooking with the payload bookingId", async () => {
      mockIssueVoucher.mockResolvedValueOnce({
        voucherId: "vch-123",
        bookingId: validBookingId,
        keyId: "kms-ed25519-v1",
        qrPayload: "LV1.kms-ed25519-v1.claims.sig",
        signatureHex: "abcd",
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
        claims: {} as any,
      });

      await voucherIssueBookingHandler({ bookingId: validBookingId }, context);

      expect(mockIssueVoucher).toHaveBeenCalledTimes(1);
      expect(mockIssueVoucher).toHaveBeenCalledWith(validBookingId);
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({ bookingId: validBookingId, attempt: 1 }),
        "Starting voucher issuance for confirmed booking",
      );
      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.objectContaining({
          bookingId: validBookingId,
          voucherId: "vch-123",
          keyId: "kms-ed25519-v1",
        }),
        "Voucher issued successfully for confirmed booking",
      );
    });

    it("is idempotent when voucher is already issued", async () => {
      // Existing active voucher returned by service
      mockIssueVoucher.mockResolvedValueOnce({
        voucherId: "existing-voucher-id",
        bookingId: validBookingId,
        keyId: "kms-ed25519-v1",
        qrPayload: "LV1.kms-ed25519-v1.existing.sig",
        signatureHex: "abcd",
        issuedAt: new Date(),
        expiresAt: new Date(Date.now() + 3600000),
        claims: {} as any,
      });

      await expect(
        voucherIssueBookingHandler({ bookingId: validBookingId }, context),
      ).resolves.not.toThrow();

      expect(mockIssueVoucher).toHaveBeenCalledWith(validBookingId);
    });

    it("rethrows transient KMS timeout so pg-boss applies retry policy", async () => {
      mockIssueVoucher.mockRejectedValueOnce(
        new ProviderTimeoutError("AWS KMS sign timed out"),
      );

      await expect(
        voucherIssueBookingHandler({ bookingId: validBookingId }, context),
      ).rejects.toThrow(ProviderTimeoutError);
    });

    it("rethrows transient KMS unavailability so pg-boss applies retry policy", async () => {
      mockIssueVoucher.mockRejectedValueOnce(
        new ProviderUnavailableError("AWS KMS throttled"),
      );

      await expect(
        voucherIssueBookingHandler({ bookingId: validBookingId }, context),
      ).rejects.toThrow(ProviderUnavailableError);
    });

    it("rethrows permanent validation error when booking is not confirmed", async () => {
      mockIssueVoucher.mockRejectedValueOnce(
        new ValidationError("Cannot issue voucher: booking must be CONFIRMED"),
      );

      await expect(
        voucherIssueBookingHandler({ bookingId: validBookingId }, context),
      ).rejects.toThrow(ValidationError);
    });

    it("rethrows NotFoundError when booking does not exist", async () => {
      mockIssueVoucher.mockRejectedValueOnce(
        new NotFoundError("Booking not found"),
      );

      await expect(
        voucherIssueBookingHandler({ bookingId: validBookingId }, context),
      ).rejects.toThrow(NotFoundError);
    });
  });
});
