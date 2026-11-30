import { describe, expect, it } from "vitest";
import { DemoPaymentGatewayAdapter } from "@/adapters/payments/demo";

describe("DemoPaymentGatewayAdapter", () => {
  const adapter = new DemoPaymentGatewayAdapter();

  it("creates a demo order with expected prefix and amount", async () => {
    const order = await adapter.createOrder({
      amount: { amountMinor: 249900, currency: "INR" },
      referenceId: "p_12345",
    });

    expect(order.providerOrderId).toMatch(/^order_demo_/);
    expect(order.amount).toEqual({ amountMinor: 249900, currency: "INR" });
    expect(order.status).toBe("created");
  });

  it("verifies signatures and webhooks unconditionally for demo flow", async () => {
    expect(
      adapter.verifyCheckoutSignature({
        orderId: "order_demo_123",
        paymentId: "pay_demo_123",
        signature: "sig_demo_123",
      }),
    ).toBe(true);

    const event = await adapter.verifyWebhook("{}", "dummy-sig");
    expect(event.eventType).toBe("payment.captured");
    expect(event.eventId).toMatch(/^evt_demo_/);
  });

  it("fetches mock payment and order details", async () => {
    const payment = await adapter.fetchPayment("pay_demo_123");
    expect(payment.id).toBe("pay_demo_123");
    expect(payment.status).toBe("captured");

    const order = await adapter.fetchOrder("order_demo_123");
    expect(order.id).toBe("order_demo_123");
    expect(order.status).toBe("paid");
  });
});
