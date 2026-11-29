import { describe, expect, it, vi } from "vitest";
import { RazorpayAdapter } from "@/adapters/payments/razorpay";
import {
  InternalError,
  ProviderTimeoutError,
  ProviderUnavailableError,
  ValidationError,
} from "@/lib/errors";

describe("RazorpayAdapter Fetch Operations (LA-12 Sprint 4 Stage 1)", () => {
  const KEY_ID = "rzp_test_key123";
  const KEY_SECRET = "test_key_secret456";

  function makeAdapter(mockFetch: typeof fetch) {
    return new RazorpayAdapter({
      keyId: KEY_ID,
      keySecret: KEY_SECRET,
      webhookSecret: "secret",
      fetch: mockFetch,
    });
  }

  describe("fetchOrder", () => {
    it("fetches order successfully with receipt and notes", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "order_abc123",
            amount: 500000,
            currency: "INR",
            status: "paid",
            receipt: "p_123e4567-e89b-12d3-a456-426614174000",
            notes: {
              paymentId: "123e4567-e89b-12d3-a456-426614174000",
              bookingId: "booking_789",
            },
            attempts: 1,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const adapter = makeAdapter(mockFetch);
      const order = await adapter.fetchOrder("order_abc123");

      expect(order.id).toBe("order_abc123");
      expect(order.providerOrderId).toBe("order_abc123");
      expect(order.amount.amountMinor).toBe(500000);
      expect(order.amount.currency).toBe("INR");
      expect(order.status).toBe("paid");
      expect(order.receipt).toBe("p_123e4567-e89b-12d3-a456-426614174000");
      expect(order.notes?.paymentId).toBe("123e4567-e89b-12d3-a456-426614174000");
      expect(order.notes?.bookingId).toBe("booking_789");
      expect(order.attempts).toBe(1);

      expect(mockFetch).toHaveBeenCalledWith(
        "https://api.razorpay.com/v1/orders/order_abc123",
        expect.objectContaining({
          method: "GET",
          headers: expect.objectContaining({
            authorization: `Basic ${Buffer.from(`${KEY_ID}:${KEY_SECRET}`).toString("base64")}`,
          }),
        }),
      );
    });

    it("rejects empty orderId with ValidationError", async () => {
      const adapter = makeAdapter(vi.fn());
      await expect(adapter.fetchOrder("")).rejects.toThrow(ValidationError);
      await expect(adapter.fetchOrder(null as unknown as string)).rejects.toThrow(ValidationError);
    });

    it("maps network timeout to ProviderTimeoutError", async () => {
      const timeoutError = new Error("The operation was aborted");
      timeoutError.name = "TimeoutError";
      const mockFetch = vi.fn().mockRejectedValue(timeoutError);

      const adapter = makeAdapter(mockFetch);
      await expect(adapter.fetchOrder("order_timeout")).rejects.toThrow(ProviderTimeoutError);
    });

    it("maps network disconnect to ProviderUnavailableError", async () => {
      const mockFetch = vi.fn().mockRejectedValue(new Error("Connection reset by peer"));
      const adapter = makeAdapter(mockFetch);

      await expect(adapter.fetchOrder("order_disconnect")).rejects.toThrow(
        ProviderUnavailableError,
      );
    });

    it("maps HTTP 400 and 401 to InternalError (non-operational)", async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: { description: "Invalid Key" } }), { status: 401 }),
        );
      const adapter = makeAdapter(mockFetch);

      await expect(adapter.fetchOrder("order_bad_key")).rejects.toThrow(InternalError);
    });

    it("maps HTTP 500 to ProviderUnavailableError", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("Gateway error", { status: 500 }));
      const adapter = makeAdapter(mockFetch);

      await expect(adapter.fetchOrder("order_500")).rejects.toThrow(ProviderUnavailableError);
    });

    it("rejects response when returned order.id differs from requested orderId", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "order_DIFFERENT",
            amount: 500000,
            currency: "INR",
            status: "paid",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      const adapter = makeAdapter(mockFetch);

      await expect(adapter.fetchOrder("order_requested")).rejects.toThrow(ProviderUnavailableError);
    });

    it("rejects response with missing, negative, or invalid financial fields", async () => {
      const adapter = makeAdapter(
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              id: "order_inv_1",
              amount: -500,
              currency: "INR",
              status: "created",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );
      await expect(adapter.fetchOrder("order_inv_1")).rejects.toThrow(ProviderUnavailableError);

      const adapterMissingCurrency = makeAdapter(
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              id: "order_inv_2",
              amount: 500000,
              currency: "   ",
              status: "created",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );
      await expect(adapterMissingCurrency.fetchOrder("order_inv_2")).rejects.toThrow(
        ProviderUnavailableError,
      );
    });
  });

  describe("fetchPayment", () => {
    it("fetches payment successfully with financial and error details", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "pay_test999",
            order_id: "order_abc123",
            amount: 500000,
            currency: "INR",
            status: "captured",
            method: "upi",
            vpa: "user@okhdfcbank",
            fee: 1180,
            tax: 180,
            captured_at: 1731420000,
            created_at: 1731419900,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const adapter = makeAdapter(mockFetch);
      const payment = await adapter.fetchPayment("pay_test999");

      expect(payment.id).toBe("pay_test999");
      expect(payment.orderId).toBe("order_abc123");
      expect(payment.status).toBe("captured");
      expect(payment.amount.amountMinor).toBe(500000);
      expect(payment.amount.currency).toBe("INR");
      expect(payment.method).toBe("upi");
      expect(payment.vpa).toBe("user@okhdfcbank");
      expect(payment.feeMinorUnits).toBe(1180);
      expect(payment.taxMinorUnits).toBe(180);
      expect(payment.capturedAt).toEqual(new Date(1731420000 * 1000));
      expect(payment.createdAt).toEqual(new Date(1731419900 * 1000));
    });

    it("fetches failed payment with error code and description", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "pay_failed111",
            order_id: "order_abc123",
            amount: 500000,
            currency: "INR",
            status: "failed",
            error_code: "BAD_REQUEST_ERROR",
            error_description: "Payment failed at issuing bank",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const adapter = makeAdapter(mockFetch);
      const payment = await adapter.fetchPayment("pay_failed111");

      expect(payment.id).toBe("pay_failed111");
      expect(payment.status).toBe("failed");
      expect(payment.errorCode).toBe("BAD_REQUEST_ERROR");
      expect(payment.errorDescription).toBe("Payment failed at issuing bank");
      expect(payment.capturedAt).toBeNull();
    });

    it("rejects empty paymentId with ValidationError", async () => {
      const adapter = makeAdapter(vi.fn());
      await expect(adapter.fetchPayment("")).rejects.toThrow(ValidationError);
    });

    it("maps timeout to ProviderTimeoutError", async () => {
      const timeoutError = new Error("AbortError");
      timeoutError.name = "AbortError";
      const mockFetch = vi.fn().mockRejectedValue(timeoutError);

      const adapter = makeAdapter(mockFetch);
      await expect(adapter.fetchPayment("pay_timeout")).rejects.toThrow(ProviderTimeoutError);
    });

    it("rejects response when returned payment.id differs from requested paymentId", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            id: "pay_DIFFERENT",
            order_id: "order_abc123",
            amount: 500000,
            currency: "INR",
            status: "captured",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );
      const adapter = makeAdapter(mockFetch);

      await expect(adapter.fetchPayment("pay_requested")).rejects.toThrow(ProviderUnavailableError);
    });

    it("rejects response with missing, negative, or invalid financial fields", async () => {
      const adapter = makeAdapter(
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              id: "pay_bad_fin",
              order_id: "order_abc123",
              amount: 0,
              currency: "INR",
              status: "captured",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );

      await expect(adapter.fetchPayment("pay_bad_fin")).rejects.toThrow(ProviderUnavailableError);
    });
  });

  describe("fetchPaymentsForOrder", () => {
    it("fetches payments list for an order", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pay_item_1",
                order_id: "order_multi",
                amount: 250000,
                currency: "INR",
                status: "failed",
              },
              {
                id: "pay_item_2",
                order_id: "order_multi",
                amount: 250000,
                currency: "INR",
                status: "captured",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const adapter = makeAdapter(mockFetch);
      const items = await adapter.fetchPaymentsForOrder("order_multi");

      expect(items).toHaveLength(2);
      expect(items[0]!.id).toBe("pay_item_1");
      expect(items[0]!.status).toBe("failed");
      expect(items[1]!.id).toBe("pay_item_2");
      expect(items[1]!.status).toBe("captured");
      expect(items[1]!.amount.amountMinor).toBe(250000);
    });

    it("traverses paginated pages correctly and bounds retrieval", async () => {
      // Page 1: 100 items (triggers page 2 fetch)
      const page1Items = Array.from({ length: 100 }, (_, i) => ({
        id: `pay_p1_${i}`,
        order_id: "order_paged",
        amount: 100000,
        currency: "INR",
        status: "captured",
      }));

      // Page 2: 25 items (< 100, terminates pagination)
      const page2Items = Array.from({ length: 25 }, (_, i) => ({
        id: `pay_p2_${i}`,
        order_id: "order_paged",
        amount: 100000,
        currency: "INR",
        status: "captured",
      }));

      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ items: page1Items }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ items: page2Items }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );

      const adapter = makeAdapter(mockFetch);
      const items = await adapter.fetchPaymentsForOrder("order_paged");

      expect(items).toHaveLength(125);
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch).toHaveBeenNthCalledWith(
        1,
        "https://api.razorpay.com/v1/orders/order_paged/payments?count=100&skip=0",
        expect.anything(),
      );
      expect(mockFetch).toHaveBeenNthCalledWith(
        2,
        "https://api.razorpay.com/v1/orders/order_paged/payments?count=100&skip=100",
        expect.anything(),
      );
    });

    it("rejects with ProviderUnavailableError when all MAX_PAYMENTS_PAGES return full pages because completeness cannot be established", async () => {
      const mockFetch = vi.fn();
      for (let p = 0; p < 5; p++) {
        const pageItems = Array.from({ length: 100 }, (_, i) => ({
          id: `pay_p${p}_${i}`,
          order_id: "order_full_pages",
          amount: 100000,
          currency: "INR",
          status: "captured",
        }));
        mockFetch.mockResolvedValueOnce(
          new Response(JSON.stringify({ items: pageItems }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        );
      }

      const adapter = makeAdapter(mockFetch);
      await expect(adapter.fetchPaymentsForOrder("order_full_pages")).rejects.toThrow(
        ProviderUnavailableError,
      );
      expect(mockFetch).toHaveBeenCalledTimes(5);
    });

    it("rejects items collection containing mismatched order_id", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            items: [
              {
                id: "pay_rogue",
                order_id: "order_FOREIGN_WRONG",
                amount: 100000,
                currency: "INR",
                status: "captured",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      );

      const adapter = makeAdapter(mockFetch);
      await expect(adapter.fetchPaymentsForOrder("order_expected")).rejects.toThrow(
        ProviderUnavailableError,
      );
    });

    it("rejects items collection containing invalid financial fields or missing ID", async () => {
      const adapterMissingId = makeAdapter(
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: "   ",
                  order_id: "order_bad_item",
                  amount: 100000,
                  currency: "INR",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );
      await expect(adapterMissingId.fetchPaymentsForOrder("order_bad_item")).rejects.toThrow(
        ProviderUnavailableError,
      );

      const adapterInvalidAmount = makeAdapter(
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: "pay_ok",
                  order_id: "order_bad_amt",
                  amount: "not-a-number",
                  currency: "INR",
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        ),
      );
      await expect(adapterInvalidAmount.fetchPaymentsForOrder("order_bad_amt")).rejects.toThrow(
        ProviderUnavailableError,
      );
    });

    it("returns empty array when order has no payments", async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );

      const adapter = makeAdapter(mockFetch);
      const items = await adapter.fetchPaymentsForOrder("order_no_payments");
      expect(items).toEqual([]);
    });

    it("rejects empty orderId with ValidationError", async () => {
      const adapter = makeAdapter(vi.fn());
      await expect(adapter.fetchPaymentsForOrder("")).rejects.toThrow(ValidationError);
    });

    it("maps 5xx response to ProviderUnavailableError", async () => {
      const mockFetch = vi.fn().mockResolvedValue(new Response("Service error", { status: 503 }));
      const adapter = makeAdapter(mockFetch);

      await expect(adapter.fetchPaymentsForOrder("order_err")).rejects.toThrow(
        ProviderUnavailableError,
      );
    });
  });
});
