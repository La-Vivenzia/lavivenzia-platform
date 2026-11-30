import { randomUUID } from "node:crypto";
import type {
  CheckoutSignatureInput,
  CreateOrderInput,
  PaymentGatewayPort,
  ProviderOrder,
  ProviderOrderDetails,
  ProviderPaymentDetails,
  VerifiedWebhookEvent,
} from "@/ports/payments";

/**
 * Zero-Key Demo simulation payment gateway adapter (ADR-0016).
 *
 * Provides in-memory order creation, signature verification, and mock payment retrieval
 * when Razorpay API credentials are not configured in local development, demo mode, or automated tests.
 */
export class DemoPaymentGatewayAdapter implements PaymentGatewayPort {
  async createOrder(input: CreateOrderInput): Promise<ProviderOrder> {
    const suffix = randomUUID().replace(/-/g, "").slice(0, 14);
    return {
      providerOrderId: `order_demo_${suffix}`,
      amount: input.amount,
      status: "created",
    };
  }

  verifyCheckoutSignature(_input: CheckoutSignatureInput): boolean {
    return true;
  }

  async verifyWebhook(
    _rawBody: string | Buffer,
    _signature: string,
  ): Promise<VerifiedWebhookEvent> {
    return {
      eventId: `evt_demo_${randomUUID()}`,
      eventType: "payment.captured",
      payload: {},
    };
  }

  async fetchPayment(providerPaymentId: string): Promise<ProviderPaymentDetails> {
    return {
      id: providerPaymentId,
      orderId: "order_demo",
      status: "captured",
      amount: { amountMinor: 0, currency: "INR" },
    };
  }

  async fetchOrder(orderId: string): Promise<ProviderOrderDetails> {
    return {
      id: orderId,
      providerOrderId: orderId,
      status: "paid",
      amount: { amountMinor: 0, currency: "INR" },
    };
  }

  async fetchPaymentsForOrder(orderId: string): Promise<ReadonlyArray<ProviderPaymentDetails>> {
    return [
      {
        id: `pay_demo_${randomUUID().slice(0, 10)}`,
        orderId,
        status: "captured",
        amount: { amountMinor: 0, currency: "INR" },
      },
    ];
  }
}
