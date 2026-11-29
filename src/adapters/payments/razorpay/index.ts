import { createHmac, timingSafeEqual } from "node:crypto";
import type {
  CheckoutSignatureInput,
  CreateOrderInput,
  PaymentGatewayPort,
  ProviderOrder,
  ProviderOrderDetails,
  ProviderPaymentDetails,
  VerifiedWebhookEvent,
} from "@/ports/payments";
import {
  InternalError,
  ProviderTimeoutError,
  ProviderUnavailableError,
  UnauthenticatedError,
  ValidationError,
} from "@/lib/errors";

/**
 * Razorpay adapter.
 *
 * Implemented: webhook signature verification, order creation and checkout
 * signature verification (ADR-0010, ADR-0016). Payment fetch — the
 * reconciliation sweep's read — stays unimplemented until bookings are
 * persisted, because there is nothing yet to reconcile against.
 *
 * Each operation asserts the credential it needs when it is called rather than
 * at construction, so a deployment with only the webhook secret (or only the
 * key pair) still boots, and a missing credential fails at the point of use.
 */

const ORDERS_URL = "https://api.razorpay.com/v1/orders";
const PAYMENTS_URL = "https://api.razorpay.com/v1/payments";

/** Maximum records per page supported by Razorpay (default: 10, max: 100). */
const PAYMENTS_PAGE_SIZE = 100;

/**
 * Maximum pages traversed to protect against infinite loops or excessive latency.
 * 5 pages * 100 = 500 payment attempts per order, which orders of magnitude
 * exceeds any legitimate customer checkout session.
 */
const MAX_PAYMENTS_PAGES = 5;

/**
 * Network budget for order creation. The traveller is waiting on this request
 * with a spinner on the reserve button.
 */
const REQUEST_TIMEOUT_MS = 8_000;

/** Razorpay caps `receipt` at 40 characters. */
const MAX_RECEIPT_LENGTH = 40;

export interface RazorpayAdapterConfig {
  readonly webhookSecret?: string | undefined;
  readonly keyId?: string | undefined;
  readonly keySecret?: string | undefined;
  /** Injected for tests; the global `fetch` otherwise. */
  readonly fetch?: typeof fetch;
}

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  // timingSafeEqual throws on length mismatch, so compare lengths first —
  // a length difference is already a failed signature.
  return left.length === right.length && timingSafeEqual(left, right);
}

export class RazorpayAdapter implements PaymentGatewayPort {
  readonly #config: RazorpayAdapterConfig;
  readonly #fetch: typeof fetch;

  constructor(config: RazorpayAdapterConfig) {
    if (!config.webhookSecret && !(config.keyId && config.keySecret)) {
      throw new ValidationError("Razorpay is not configured: no webhook secret or key pair");
    }
    this.#config = config;
    this.#fetch = config.fetch ?? fetch;
  }

  #keys(): { keyId: string; keySecret: string } {
    const { keyId, keySecret } = this.#config;
    if (!keyId || !keySecret) {
      throw new ValidationError("Razorpay key id and secret are not configured");
    }
    return { keyId, keySecret };
  }

  /**
   * Create an order for a server-computed amount.
   *
   * **Not retried.** Razorpay orders carry no idempotency key, so a retry after
   * a timeout can create a second order; the traveller retries from the panel
   * instead, which prepares a fresh intent. A stray unpaid order expires on
   * Razorpay's side and moves no money.
   */
  async createOrder(input: CreateOrderInput): Promise<ProviderOrder> {
    const { keyId, keySecret } = this.#keys();
    if (!Number.isSafeInteger(input.amount.amountMinor) || input.amount.amountMinor <= 0) {
      throw new ValidationError("Order amount must be a positive integer of minor units");
    }

    let response: Response;
    try {
      response = await this.#fetch(ORDERS_URL, {
        method: "POST",
        headers: {
          authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          amount: input.amount.amountMinor,
          currency: input.amount.currency,
          receipt: input.referenceId.slice(0, MAX_RECEIPT_LENGTH),
          ...(input.notes ? { notes: input.notes } : {}),
        }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (caught) {
      const name = (caught as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ProviderTimeoutError(
          "Payment provider timed out.",
          { provider: "razorpay" },
          {
            cause: caught,
          },
        );
      }
      throw new ProviderUnavailableError(
        "Payment provider is unreachable.",
        { provider: "razorpay" },
        {
          cause: caught,
        },
      );
    }

    const context = { provider: "razorpay", httpStatus: response.status };

    if (!response.ok) {
      // 401 and 400 are our configuration or our request, not the traveller's:
      // non-operational, so the message is not echoed and someone is alerted.
      if (response.status === 401 || response.status === 400) {
        throw new InternalError("Payment provider rejected the order request.", context);
      }
      throw new ProviderUnavailableError("Payment provider is unavailable.", context);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (cause) {
      throw new ProviderUnavailableError(
        "Payment provider returned an unreadable response.",
        context,
        {
          cause,
        },
      );
    }

    const order = (body ?? {}) as {
      id?: unknown;
      amount?: unknown;
      currency?: unknown;
      status?: unknown;
    };
    if (
      typeof order.id !== "string" ||
      order.amount !== input.amount.amountMinor ||
      order.currency !== input.amount.currency
    ) {
      // An order for a different amount than we asked for must never reach checkout.
      throw new ProviderUnavailableError("Payment provider returned an unexpected order.", context);
    }

    return {
      providerOrderId: order.id,
      amount: input.amount,
      status: typeof order.status === "string" ? order.status : "created",
    };
  }

  /**
   * Razorpay signs `order_id|payment_id` with the key secret (HMAC-SHA256,
   * hex). Matching it proves the payment belongs to the order we created.
   */
  verifyCheckoutSignature(input: CheckoutSignatureInput): boolean {
    const { keySecret } = this.#keys();
    if (!input.orderId || !input.paymentId || !input.signature) return false;
    const expected = createHmac("sha256", keySecret)
      .update(`${input.orderId}|${input.paymentId}`)
      .digest("hex");
    return constantTimeEqual(input.signature, expected);
  }

  /**
   * Fetch order from Razorpay by gateway order ID.
   */
  async fetchOrder(orderId: string): Promise<ProviderOrderDetails> {
    const { keyId, keySecret } = this.#keys();
    if (!orderId || typeof orderId !== "string") {
      throw new ValidationError("Order ID is required");
    }

    const url = `${ORDERS_URL}/${encodeURIComponent(orderId)}`;
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        headers: {
          authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (caught) {
      const name = (caught as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ProviderTimeoutError(
          "Payment provider timed out fetching order.",
          { provider: "razorpay", orderId },
          { cause: caught },
        );
      }
      throw new ProviderUnavailableError(
        "Payment provider is unreachable.",
        { provider: "razorpay", orderId },
        { cause: caught },
      );
    }

    const context = { provider: "razorpay", httpStatus: response.status, orderId };
    if (!response.ok) {
      if (response.status === 401 || response.status === 400) {
        throw new InternalError("Payment provider rejected the order query.", context);
      }
      throw new ProviderUnavailableError("Payment provider is unavailable.", context);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (cause) {
      throw new ProviderUnavailableError(
        "Payment provider returned an unreadable response.",
        context,
        { cause },
      );
    }

    const order = (body ?? {}) as Record<string, unknown>;
    if (typeof order.id !== "string" || order.id !== orderId) {
      throw new ProviderUnavailableError(
        "Payment provider returned an order with mismatched or missing ID.",
        context,
      );
    }

    if (
      typeof order.amount !== "number" ||
      !Number.isSafeInteger(order.amount) ||
      order.amount <= 0 ||
      typeof order.currency !== "string" ||
      !order.currency.trim()
    ) {
      throw new ProviderUnavailableError(
        "Payment provider returned an order with missing or invalid financial attributes.",
        context,
      );
    }

    return {
      id: order.id,
      providerOrderId: order.id,
      amount: {
        amountMinor: order.amount,
        currency: order.currency.trim().toUpperCase(),
      },
      status: typeof order.status === "string" ? order.status : "unknown",
      receipt: typeof order.receipt === "string" ? order.receipt : null,
      notes:
        order.notes && typeof order.notes === "object"
          ? (order.notes as Record<string, string>)
          : undefined,
      attempts: typeof order.attempts === "number" ? order.attempts : 0,
    };
  }

  /**
   * Fetch payment from Razorpay by gateway payment ID.
   */
  async fetchPayment(providerPaymentId: string): Promise<ProviderPaymentDetails> {
    const { keyId, keySecret } = this.#keys();
    if (!providerPaymentId || typeof providerPaymentId !== "string") {
      throw new ValidationError("Payment ID is required");
    }

    const url = `${PAYMENTS_URL}/${encodeURIComponent(providerPaymentId)}`;
    let response: Response;
    try {
      response = await this.#fetch(url, {
        method: "GET",
        headers: {
          authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (caught) {
      const name = (caught as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new ProviderTimeoutError(
          "Payment provider timed out fetching payment.",
          { provider: "razorpay", paymentId: providerPaymentId },
          { cause: caught },
        );
      }
      throw new ProviderUnavailableError(
        "Payment provider is unreachable.",
        { provider: "razorpay", paymentId: providerPaymentId },
        { cause: caught },
      );
    }

    const context = {
      provider: "razorpay",
      httpStatus: response.status,
      paymentId: providerPaymentId,
    };
    if (!response.ok) {
      if (response.status === 401 || response.status === 400) {
        throw new InternalError("Payment provider rejected the payment query.", context);
      }
      throw new ProviderUnavailableError("Payment provider is unavailable.", context);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (cause) {
      throw new ProviderUnavailableError(
        "Payment provider returned an unreadable response.",
        context,
        { cause },
      );
    }

    const payment = (body ?? {}) as Record<string, unknown>;
    if (typeof payment.id !== "string" || payment.id !== providerPaymentId) {
      throw new ProviderUnavailableError(
        "Payment provider returned a payment with mismatched or missing ID.",
        context,
      );
    }

    if (
      typeof payment.amount !== "number" ||
      !Number.isSafeInteger(payment.amount) ||
      payment.amount <= 0 ||
      typeof payment.currency !== "string" ||
      !payment.currency.trim()
    ) {
      throw new ProviderUnavailableError(
        "Payment provider returned a payment with missing or invalid financial attributes.",
        context,
      );
    }

    return {
      id: payment.id,
      orderId: typeof payment.order_id === "string" ? payment.order_id : null,
      status: typeof payment.status === "string" ? payment.status : "unknown",
      amount: {
        amountMinor: payment.amount,
        currency: payment.currency.trim().toUpperCase(),
      },
      method: typeof payment.method === "string" ? payment.method : null,
      bank: typeof payment.bank === "string" ? payment.bank : null,
      wallet: typeof payment.wallet === "string" ? payment.wallet : null,
      vpa: typeof payment.vpa === "string" ? payment.vpa : null,
      feeMinorUnits: typeof payment.fee === "number" ? payment.fee : null,
      taxMinorUnits: typeof payment.tax === "number" ? payment.tax : null,
      errorCode: typeof payment.error_code === "string" ? payment.error_code : null,
      errorDescription:
        typeof payment.error_description === "string" ? payment.error_description : null,
      capturedAt:
        typeof payment.captured_at === "number" ? new Date(payment.captured_at * 1000) : null,
      createdAt:
        typeof payment.created_at === "number" ? new Date(payment.created_at * 1000) : undefined,
    };
  }

  /**
   * Fetch all payments associated with an order ID from Razorpay.
   * Traverses paginated items up to MAX_PAYMENTS_PAGES (bounded retrieval policy).
   * Validates every item's ID, order association, and financial integrity.
   */
  async fetchPaymentsForOrder(orderId: string): Promise<ReadonlyArray<ProviderPaymentDetails>> {
    const { keyId, keySecret } = this.#keys();
    if (!orderId || typeof orderId !== "string") {
      throw new ValidationError("Order ID is required");
    }

    const allPayments: ProviderPaymentDetails[] = [];
    let skip = 0;
    let page = 0;
    let hasMore = false;

    while (page < MAX_PAYMENTS_PAGES) {
      const url = `${ORDERS_URL}/${encodeURIComponent(orderId)}/payments?count=${PAYMENTS_PAGE_SIZE}&skip=${skip}`;
      let response: Response;
      try {
        response = await this.#fetch(url, {
          method: "GET",
          headers: {
            authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
          },
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (caught) {
        const name = (caught as { name?: string } | null)?.name;
        if (name === "TimeoutError" || name === "AbortError") {
          throw new ProviderTimeoutError(
            "Payment provider timed out fetching order payments.",
            { provider: "razorpay", orderId, page },
            { cause: caught },
          );
        }
        throw new ProviderUnavailableError(
          "Payment provider is unreachable.",
          { provider: "razorpay", orderId, page },
          { cause: caught },
        );
      }

      const context = { provider: "razorpay", httpStatus: response.status, orderId, page };
      if (!response.ok) {
        if (response.status === 401 || response.status === 400) {
          throw new InternalError("Payment provider rejected the order payments query.", context);
        }
        throw new ProviderUnavailableError("Payment provider is unavailable.", context);
      }

      let body: unknown;
      try {
        body = await response.json();
      } catch (cause) {
        throw new ProviderUnavailableError(
          "Payment provider returned an unreadable response.",
          context,
          { cause },
        );
      }

      const collection = (body ?? {}) as { items?: unknown };
      if (!collection || typeof collection !== "object" || !Array.isArray(collection.items)) {
        throw new ProviderUnavailableError(
          "Payment provider returned an unexpected items collection.",
          context,
        );
      }

      const items = collection.items;
      if (items.length === 0) {
        break;
      }

      for (let i = 0; i < items.length; i++) {
        const item = (items[i] ?? {}) as Record<string, unknown>;
        const itemContext = { ...context, itemIndex: i, itemId: item.id };

        // 1. Validate ID
        if (typeof item.id !== "string" || !item.id.trim()) {
          throw new ProviderUnavailableError(
            "Payment provider returned a payment item with missing or invalid ID.",
            itemContext,
          );
        }

        // 2. Validate Order Association (Must strictly match requested orderId)
        if (typeof item.order_id !== "string" || item.order_id !== orderId) {
          throw new ProviderUnavailableError(
            "Payment provider returned a payment item with mismatched order ID.",
            { ...itemContext, returnedOrderId: item.order_id },
          );
        }

        // 3. Validate Financial Attributes (No unsafe defaults)
        if (
          typeof item.amount !== "number" ||
          !Number.isSafeInteger(item.amount) ||
          item.amount <= 0 ||
          typeof item.currency !== "string" ||
          !item.currency.trim()
        ) {
          throw new ProviderUnavailableError(
            "Payment provider returned a payment item with missing or invalid financial attributes.",
            itemContext,
          );
        }

        allPayments.push({
          id: item.id,
          orderId: item.order_id,
          status: typeof item.status === "string" ? item.status : "unknown",
          amount: {
            amountMinor: item.amount,
            currency: item.currency.trim().toUpperCase(),
          },
          method: typeof item.method === "string" ? item.method : null,
          bank: typeof item.bank === "string" ? item.bank : null,
          wallet: typeof item.wallet === "string" ? item.wallet : null,
          vpa: typeof item.vpa === "string" ? item.vpa : null,
          feeMinorUnits: typeof item.fee === "number" ? item.fee : null,
          taxMinorUnits: typeof item.tax === "number" ? item.tax : null,
          errorCode: typeof item.error_code === "string" ? item.error_code : null,
          errorDescription:
            typeof item.error_description === "string" ? item.error_description : null,
          capturedAt:
            typeof item.captured_at === "number" ? new Date(item.captured_at * 1000) : null,
          createdAt:
            typeof item.created_at === "number" ? new Date(item.created_at * 1000) : undefined,
        });
      }

      // If page had fewer items than PAYMENTS_PAGE_SIZE, we have reached the end
      if (items.length < PAYMENTS_PAGE_SIZE) {
        break;
      }

      // If this full page reached MAX_PAYMENTS_PAGES, completeness cannot be established
      if (page + 1 >= MAX_PAYMENTS_PAGES) {
        hasMore = true;
        break;
      }

      skip += items.length;
      page++;
    }

    if (hasMore) {
      throw new ProviderUnavailableError(
        "Payment provider returned more payment attempts than the bounded pagination limit.",
        {
          provider: "razorpay",
          orderId,
          maxPages: MAX_PAYMENTS_PAGES,
          pageSize: PAYMENTS_PAGE_SIZE,
          retrievedCount: allPayments.length,
        },
      );
    }

    return allPayments;
  }

  /**
   * Verify `X-Razorpay-Signature` (HMAC-SHA256 directly over raw request bytes)
   * in constant time, then decode and parse JSON. Returning the provider event ID
   * gives the caller the idempotency key it needs to make duplicate delivery a no-op.
   */
  async verifyWebhook(rawBody: string | Buffer, signature: string): Promise<VerifiedWebhookEvent> {
    const secret = this.#config.webhookSecret;
    if (!secret) throw new ValidationError("Razorpay webhook secret is not configured");

    // 1. Calculate HMAC-SHA256 directly over the exact raw bytes without prior decoding
    const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
    if (!constantTimeEqual(signature, expected)) {
      throw new UnauthenticatedError("Invalid webhook signature");
    }

    // 2. Decode bytes as UTF-8 strictly AFTER successful signature verification
    let rawString: string;
    try {
      if (typeof rawBody === "string") {
        rawString = rawBody;
      } else {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        rawString = decoder.decode(rawBody);
      }
    } catch (cause) {
      throw new ValidationError("Webhook body is not valid UTF-8", {}, { cause });
    }

    // 3. Parse JSON from verified UTF-8 payload
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawString);
    } catch (cause) {
      throw new ValidationError("Webhook body is not valid JSON", {}, { cause });
    }

    if (typeof parsed !== "object" || parsed === null) {
      throw new ValidationError("Webhook body is not an object");
    }

    const event = parsed as Record<string, unknown>;
    const eventId = event.id;
    const eventType = event.event;

    if (typeof eventId !== "string" || typeof eventType !== "string") {
      throw new ValidationError("Webhook body is missing 'id' or 'event'");
    }

    return { eventId, eventType, payload: parsed };
  }
}
