import { describe, expect, it } from "vitest";
import {
  extractGatewayCandidatePaymentId,
  normalizeWebhookPaymentEntity,
  normalizeProviderPayment,
  ALLOWED_REFUND_REASONS,
  CANONICAL_UUID_FORMAT_REGEX,
  CANONICAL_UUID_REGEX,
  RECEIPT_UUID_REGEX,
} from "@/modules/booking/webhook-ports";
import type { ProviderPaymentDetails } from "@/ports/payments";

describe("Gateway Metadata Validation (LA-12 Sprint 4 Stage 1)", () => {
  const VALID_UUID_1 = "123e4567-e89b-12d3-a456-426614174000";
  const VALID_UUID_2 = "987fcdeb-51a2-43d7-9876-543210987654";

  describe("extractGatewayCandidatePaymentId", () => {
    it("extracts candidate from valid receipt format 'p_<uuid>'", () => {
      const result = extractGatewayCandidatePaymentId({
        receipt: `p_${VALID_UUID_1}`,
      });

      expect(result.candidatePaymentId).toBe(VALID_UUID_1);
      expect(result.isDiscordant).toBe(false);
      expect(result.receiptPaymentId).toBe(VALID_UUID_1);
      expect(result.notesPaymentId).toBeNull();
    });

    it("normalizes uppercase UUID in receipt to lowercase", () => {
      const upperUuid = "123E4567-E89B-12D3-A456-426614174000";
      const result = extractGatewayCandidatePaymentId({
        receipt: `p_${upperUuid}`,
      });

      expect(result.candidatePaymentId).toBe(VALID_UUID_1);
      expect(result.receiptPaymentId).toBe(VALID_UUID_1);
    });

    it("extracts candidate from valid notes.paymentId", () => {
      const result = extractGatewayCandidatePaymentId({
        notes: { paymentId: VALID_UUID_2 },
      });

      expect(result.candidatePaymentId).toBe(VALID_UUID_2);
      expect(result.isDiscordant).toBe(false);
      expect(result.receiptPaymentId).toBeNull();
      expect(result.notesPaymentId).toBe(VALID_UUID_2);
    });

    it("normalizes uppercase UUID in notes.paymentId to lowercase", () => {
      const upperUuid = "987FCDEB-51A2-43D7-9876-543210987654";
      const result = extractGatewayCandidatePaymentId({
        notes: { paymentId: upperUuid },
      });

      expect(result.candidatePaymentId).toBe(VALID_UUID_2);
      expect(result.notesPaymentId).toBe(VALID_UUID_2);
    });

    it("succeeds when receipt and notes.paymentId are concordant (identical)", () => {
      const result = extractGatewayCandidatePaymentId({
        receipt: `p_${VALID_UUID_1}`,
        notes: { paymentId: VALID_UUID_1 },
      });

      expect(result.candidatePaymentId).toBe(VALID_UUID_1);
      expect(result.isDiscordant).toBe(false);
      expect(result.receiptPaymentId).toBe(VALID_UUID_1);
      expect(result.notesPaymentId).toBe(VALID_UUID_1);
    });

    it("detects discordance and flags isDiscordant when receipt and notes disagree", () => {
      const result = extractGatewayCandidatePaymentId({
        receipt: `p_${VALID_UUID_1}`,
        notes: { paymentId: VALID_UUID_2 },
      });

      expect(result.candidatePaymentId).toBeNull();
      expect(result.isDiscordant).toBe(true);
      expect(result.receiptPaymentId).toBe(VALID_UUID_1);
      expect(result.notesPaymentId).toBe(VALID_UUID_2);
    });

    it("returns null candidate without error when receipt and notes are absent", () => {
      const result = extractGatewayCandidatePaymentId({});

      expect(result.candidatePaymentId).toBeNull();
      expect(result.isDiscordant).toBe(false);
      expect(result.receiptPaymentId).toBeNull();
      expect(result.notesPaymentId).toBeNull();
    });

    it("safely handles malformed receipt formats without throwing", () => {
      const malformedReceipts = [
        "invalid_prefix_123e4567-e89b-12d3-a456-426614174000",
        "p_not-a-valid-uuid",
        "p_12345",
        "p_123e4567-e89b-12d3-a456-426614174000-extra",
        "p_",
        "",
        "   ",
        null,
        undefined,
      ];

      for (const receipt of malformedReceipts) {
        const result = extractGatewayCandidatePaymentId({ receipt });
        expect(result.candidatePaymentId).toBeNull();
        expect(result.isDiscordant).toBe(false);
        expect(result.receiptPaymentId).toBeNull();
      }
    });

    it("safely handles malformed notes.paymentId without throwing", () => {
      const malformedNotes = [
        "not-a-uuid",
        "12345",
        "123e4567-e89b-12d3-a456-426614174000-extra",
        "",
        "'; DROP TABLE payments; --",
        123 as unknown as string,
        null,
        undefined,
      ];

      for (const paymentId of malformedNotes) {
        const result = extractGatewayCandidatePaymentId({
          notes: { paymentId },
        });
        expect(result.candidatePaymentId).toBeNull();
        expect(result.isDiscordant).toBe(false);
        expect(result.notesPaymentId).toBeNull();
      }
    });

    it("trims whitespace from receipt and notes values", () => {
      const result = extractGatewayCandidatePaymentId({
        receipt: `   p_${VALID_UUID_1}   `,
        notes: { paymentId: `   ${VALID_UUID_1}   ` },
      });

      expect(result.candidatePaymentId).toBe(VALID_UUID_1);
      expect(result.isDiscordant).toBe(false);
    });
  });

  describe("normalizeWebhookPaymentEntity", () => {
    it("normalizes a standard Razorpay payment.captured webhook payload", () => {
      const payload = {
        event: "payment.captured",
        payload: {
          payment: {
            entity: {
              id: "pay_xyz123",
              order_id: "order_abc456",
              amount: 500000,
              currency: "INR",
              status: "captured",
              method: "upi",
              vpa: "customer@upi",
              fee: 1180,
              tax: 180,
              captured_at: 1731420000,
            },
          },
        },
      };

      const normalized = normalizeWebhookPaymentEntity(payload);
      expect(normalized).not.toBeNull();
      expect(normalized?.paymentId).toBe("pay_xyz123");
      expect(normalized?.orderId).toBe("order_abc456");
      expect(normalized?.amountMinorUnits).toBe(500000);
      expect(normalized?.currency).toBe("INR");
      expect(normalized?.status).toBe("captured");
      expect(normalized?.method).toBe("upi");
      expect(normalized?.vpa).toBe("customer@upi");
      expect(normalized?.feeMinorUnits).toBe(1180);
      expect(normalized?.taxMinorUnits).toBe(180);
      expect(normalized?.capturedAt).toEqual(new Date(1731420000 * 1000));
    });

    it("normalizes payment.failed payload with error details", () => {
      const payload = {
        event: "payment.failed",
        payload: {
          payment: {
            entity: {
              id: "pay_fail789",
              order_id: "order_abc456",
              amount: 500000,
              currency: "INR",
              status: "failed",
              error_code: "BAD_REQUEST_ERROR",
              error_description: "Payment failed due to insufficient funds",
            },
          },
        },
      };

      const normalized = normalizeWebhookPaymentEntity(payload);
      expect(normalized).not.toBeNull();
      expect(normalized?.paymentId).toBe("pay_fail789");
      expect(normalized?.status).toBe("failed");
      expect(normalized?.errorCode).toBe("BAD_REQUEST_ERROR");
      expect(normalized?.errorDescription).toBe("Payment failed due to insufficient funds");
    });

    it("returns null for payload missing payment entity or required fields", () => {
      expect(normalizeWebhookPaymentEntity(null)).toBeNull();
      expect(normalizeWebhookPaymentEntity({})).toBeNull();
      expect(normalizeWebhookPaymentEntity({ payload: {} })).toBeNull();
      expect(
        normalizeWebhookPaymentEntity({
          payload: { payment: { entity: { id: "pay_1" } } }, // missing order_id & amount
        }),
      ).toBeNull();
    });
  });

  describe("normalizeProviderPayment", () => {
    it("maps ProviderPaymentDetails to NormalizedGatewayPayment", () => {
      const details: ProviderPaymentDetails = {
        id: "pay_test123",
        orderId: "order_test456",
        status: "captured",
        amount: {
          amountMinor: 250000,
          currency: "INR",
        },
        method: "card",
        bank: "HDFC",
        feeMinorUnits: 590,
        taxMinorUnits: 90,
        capturedAt: new Date("2026-11-12T10:00:00Z"),
      };

      const normalized = normalizeProviderPayment(details);
      expect(normalized.paymentId).toBe("pay_test123");
      expect(normalized.orderId).toBe("order_test456");
      expect(normalized.amountMinorUnits).toBe(250000);
      expect(normalized.currency).toBe("INR");
      expect(normalized.status).toBe("captured");
      expect(normalized.method).toBe("card");
      expect(normalized.bank).toBe("HDFC");
      expect(normalized.feeMinorUnits).toBe(590);
      expect(normalized.taxMinorUnits).toBe(90);
      expect(normalized.capturedAt).toEqual(new Date("2026-11-12T10:00:00Z"));
    });
  });

  describe("Canonical Enums and Regex constants", () => {
    it("enforces canonical allowed refund reasons", () => {
      expect(ALLOWED_REFUND_REASONS.has("HOLD_EXPIRED")).toBe(true);
      expect(ALLOWED_REFUND_REASONS.has("CAPACITY_EXCEEDED")).toBe(true);
      expect(ALLOWED_REFUND_REASONS.has("BOOKING_CANCELLED")).toBe(true);
      expect(ALLOWED_REFUND_REASONS.has("BOOKING_INELIGIBLE")).toBe(true);
      expect(ALLOWED_REFUND_REASONS.has("UNFULFILLED_RECONCILIATION_FALLBACK")).toBe(true);
      expect(ALLOWED_REFUND_REASONS.size).toBe(5);
    });

    it("verifies canonical UUID textual-format regex patterns", () => {
      expect(CANONICAL_UUID_FORMAT_REGEX.test(VALID_UUID_1)).toBe(true);
      expect(CANONICAL_UUID_FORMAT_REGEX.test("not-a-uuid")).toBe(false);
      expect(CANONICAL_UUID_FORMAT_REGEX.test("123e4567-e89b-12d3-a456-4266141740001")).toBe(false);
      expect(CANONICAL_UUID_REGEX.test(VALID_UUID_1)).toBe(true);
      expect(CANONICAL_UUID_REGEX.test("not-a-uuid")).toBe(false);
      expect(RECEIPT_UUID_REGEX.test(`p_${VALID_UUID_1}`)).toBe(true);
      expect(RECEIPT_UUID_REGEX.test(`receipt_${VALID_UUID_1}`)).toBe(false);
    });
  });
});
