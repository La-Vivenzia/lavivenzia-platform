import { z } from "zod";
import type { JobContext, JobDefinition, JobHandler } from "@/jobs/registry";

export const VOUCHER_JOB_NAMES = {
  voucherIssueBooking: "voucher.issue.booking",
} as const;

/**
 * Zod schema for runtime validation of queued voucher issuance job payloads.
 */
export const VoucherIssueBookingPayloadSchema = z.object({
  bookingId: z.string().uuid("Invalid bookingId UUID"),
});

export type VoucherIssueBookingPayload = z.infer<typeof VoucherIssueBookingPayloadSchema>;

/**
 * Job handler for asynchronous voucher issuance following booking confirmation.
 * Invokes existing VoucherIssuanceService without duplicating signing or business logic.
 */
export const voucherIssueBookingHandler: JobHandler<VoucherIssueBookingPayload> = async (
  payload: VoucherIssueBookingPayload,
  context: JobContext,
): Promise<void> => {
  context.logger.info(
    { bookingId: payload.bookingId, attempt: context.attempt },
    "Starting voucher issuance for confirmed booking",
  );

  const { getVoucherIssuanceService } = await import("@/lib/container");
  const service = getVoucherIssuanceService();
  const voucher = await service.issueVoucherForConfirmedBooking(payload.bookingId);

  context.logger.info(
    {
      bookingId: payload.bookingId,
      voucherId: voucher.voucherId,
      keyId: voucher.keyId,
      attempt: context.attempt,
    },
    "Voucher issued successfully for confirmed booking",
  );
};

/**
 * Job definition for voucher issuance background work.
 */
export const voucherIssueBookingDefinition: JobDefinition<VoucherIssueBookingPayload> = {
  name: VOUCHER_JOB_NAMES.voucherIssueBooking,
  parse: (raw: unknown) => VoucherIssueBookingPayloadSchema.parse(raw),
  handler: voucherIssueBookingHandler,
  options: {
    retryLimit: 3,
    retryDelaySeconds: 15,
    expireInSeconds: 60,
  },
};
