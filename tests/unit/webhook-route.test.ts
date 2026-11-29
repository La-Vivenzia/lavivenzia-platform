import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/env", () => ({
  env: {
    NODE_ENV: "test",
    LOG_LEVEL: "silent",
    APP_URL: "https://lavivenzia.test",
    DATABASE_URL: "postgresql://localhost:5432/test",
    SESSION_SECRET: "0123456789abcdef0123456789abcdef",
    RAZORPAY_WEBHOOK_SECRET: "whsec_test_secret",
  },
  isProduction: false,
  isTest: true,
}));

import { POST, MAX_WEBHOOK_BODY_BYTES } from "@/app/api/v1/webhooks/razorpay/route";
import * as container from "@/lib/container";
import { UnauthenticatedError, ValidationError, ProviderTimeoutError } from "@/lib/errors";

describe("POST /api/v1/webhooks/razorpay Route Handler (LA-12 Phase 2 Sprint 4 Stage 3)", () => {
  const SIGNATURE = "valid_hex_signature_abcdef1234567890";
  const EVENT_ID = "evt_route_test_123";
  let mockProcessor: { processWebhook: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    mockProcessor = {
      processWebhook: vi.fn(),
    };
    vi.spyOn(container, "getWebhookEventProcessor").mockReturnValue(
      mockProcessor as unknown as ReturnType<typeof container.getWebhookEventProcessor>,
    );
  });

  function makeRequest(
    body: string,
    headers: Record<string, string> = { "x-razorpay-signature": SIGNATURE },
  ): Request {
    return new Request("https://lavivenzia.test/api/v1/webhooks/razorpay", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body,
    });
  }

  it("returns HTTP 400 when x-razorpay-signature header is missing", async () => {
    const request = makeRequest("{}", {}); // Missing signature header
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.code).toBe("MISSING_SIGNATURE");
    expect(mockProcessor.processWebhook).not.toHaveBeenCalled();
  });

  it("returns HTTP 400 when x-razorpay-signature header is empty or whitespace", async () => {
    const request = makeRequest("{}", { "x-razorpay-signature": "   " });
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.code).toBe("MISSING_SIGNATURE");
    expect(mockProcessor.processWebhook).not.toHaveBeenCalled();
  });

  it("returns HTTP 413 when content-length exceeds MAX_WEBHOOK_BODY_BYTES (256 KB)", async () => {
    const oversizedLength = (MAX_WEBHOOK_BODY_BYTES + 1024).toString();
    const request = makeRequest("{}", {
      "x-razorpay-signature": SIGNATURE,
      "content-length": oversizedLength,
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(413);
    expect(body.code).toBe("PAYLOAD_TOO_LARGE");
    expect(mockProcessor.processWebhook).not.toHaveBeenCalled();
  });

  it("returns HTTP 413 when actual body byte length exceeds MAX_WEBHOOK_BODY_BYTES", async () => {
    // Large payload without content-length header
    const hugePayload = "x".repeat(MAX_WEBHOOK_BODY_BYTES + 10);
    const request = new Request("https://lavivenzia.test/api/v1/webhooks/razorpay", {
      method: "POST",
      headers: { "x-razorpay-signature": SIGNATURE },
      body: hugePayload,
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(413);
    expect(body.code).toBe("PAYLOAD_TOO_LARGE");
    expect(mockProcessor.processWebhook).not.toHaveBeenCalled();
  });

  it("returns HTTP 401 when processor throws UnauthenticatedError (signature invalid)", async () => {
    mockProcessor.processWebhook.mockRejectedValueOnce(
      new UnauthenticatedError("Invalid webhook signature"),
    );

    const request = makeRequest('{"id":"evt_1"}');
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(401);
    expect(body.code).toBe("INVALID_SIGNATURE");
  });

  it("returns HTTP 400 when processor throws ValidationError (malformed JSON or body)", async () => {
    mockProcessor.processWebhook.mockRejectedValueOnce(
      new ValidationError("Webhook body is not valid JSON"),
    );

    const request = makeRequest("{not json");
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.code).toBe("BAD_REQUEST");
  });

  it("returns HTTP 429 when processor reports LEASE_ACTIVE_ANOTHER_WORKER", async () => {
    mockProcessor.processWebhook.mockResolvedValueOnce({
      success: false,
      statusCode: 429,
      eventId: EVENT_ID,
      eventType: "payment.captured",
      reason: "LEASE_ACTIVE_ANOTHER_WORKER",
      retryable: true,
    });

    const request = makeRequest('{"id":"evt_1"}');
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(429);
    expect(body.status).toBe("LEASE_ACTIVE_ANOTHER_WORKER");
  });

  it("returns HTTP 500 when processor encounters a temporary gateway timeout", async () => {
    mockProcessor.processWebhook.mockRejectedValueOnce(
      new ProviderTimeoutError("Payment provider timed out"),
    );

    const request = makeRequest('{"id":"evt_1"}');
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.retryable).toBe(true);
    expect(body.error).toBe("Payment gateway temporary failure");
  });

  it("returns HTTP 500 when processor encounters an unexpected internal error", async () => {
    mockProcessor.processWebhook.mockRejectedValueOnce(
      new Error("Database connection dropped unexpectedly"),
    );

    const request = makeRequest('{"id":"evt_1"}');
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body.retryable).toBe(true);
    // Asserts no database or internal exception message leakage to external client
    expect(body.error).toBe("Internal processing error");
    expect(body.stack).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("Database connection dropped");
  });

  it("returns HTTP 200 with structured response on successful event processing", async () => {
    mockProcessor.processWebhook.mockResolvedValueOnce({
      success: true,
      statusCode: 200,
      eventId: EVENT_ID,
      eventType: "payment.captured",
      reason: "PROCESSED",
      retryable: false,
      paymentId: "pay_1",
      bookingId: "book_1",
      paymentStatus: "CAPTURED",
      bookingStatus: "CONFIRMED",
    });

    const request = makeRequest('{"id":"evt_1"}');
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.received).toBe(true);
    expect(body.eventId).toBe(EVENT_ID);
    expect(body.status).toBe("PROCESSED");
    expect(body.duplicate).toBe(false);
  });

  it("returns HTTP 200 with duplicate flag on idempotent already-processed replay", async () => {
    mockProcessor.processWebhook.mockResolvedValueOnce({
      success: true,
      statusCode: 200,
      eventId: EVENT_ID,
      eventType: "payment.captured",
      reason: "ALREADY_PROCESSED",
      retryable: false,
    });

    const request = makeRequest('{"id":"evt_1"}');
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.received).toBe(true);
    expect(body.eventId).toBe(EVENT_ID);
    expect(body.status).toBe("ALREADY_PROCESSED");
    expect(body.duplicate).toBe(true);
  });

  it("cancels reader immediately when chunked streaming payload exceeds 256 KB", async () => {
    let cancelCalledWith: unknown = null;
    const chunk1 = new Uint8Array(150 * 1024); // 150 KB
    const chunk2 = new Uint8Array(150 * 1024); // 150 KB -> Total 300 KB > 256 KB
    let chunkIndex = 0;

    const stream = new ReadableStream({
      pull(controller) {
        if (chunkIndex === 0) {
          controller.enqueue(chunk1);
          chunkIndex++;
        } else if (chunkIndex === 1) {
          controller.enqueue(chunk2);
          chunkIndex++;
        } else {
          controller.close();
        }
      },
      cancel(reason) {
        cancelCalledWith = reason;
      },
    });

    // Request with duplex: 'half' or standard web Request body stream
    const request = new Request("https://lavivenzia.test/api/v1/webhooks/razorpay", {
      method: "POST",
      headers: {
        "x-razorpay-signature": SIGNATURE,
        "content-type": "application/json",
      },
      body: stream,
      // @ts-expect-error Node.js RequestInit supports duplex
      duplex: "half",
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(413);
    expect(body.code).toBe("PAYLOAD_TOO_LARGE");
    expect(cancelCalledWith).toBe("Payload exceeds maximum allowed size");
    expect(mockProcessor.processWebhook).not.toHaveBeenCalled();
  });

  it("cancels stream when Content-Length is spoofed to a small value but stream exceeds 256 KB", async () => {
    let cancelCalled = false;
    const chunk1 = new Uint8Array(200 * 1024);
    const chunk2 = new Uint8Array(100 * 1024);
    let chunkIndex = 0;

    const stream = new ReadableStream({
      pull(controller) {
        if (chunkIndex === 0) {
          controller.enqueue(chunk1);
          chunkIndex++;
        } else if (chunkIndex === 1) {
          controller.enqueue(chunk2);
          chunkIndex++;
        } else {
          controller.close();
        }
      },
      cancel() {
        cancelCalled = true;
      },
    });

    const request = new Request("https://lavivenzia.test/api/v1/webhooks/razorpay", {
      method: "POST",
      headers: {
        "x-razorpay-signature": SIGNATURE,
        "content-type": "application/json",
        "content-length": "100", // Spoofed small Content-Length
      },
      body: stream,
      // @ts-expect-error Node.js RequestInit supports duplex
      duplex: "half",
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(413);
    expect(body.code).toBe("PAYLOAD_TOO_LARGE");
    expect(cancelCalled).toBe(true);
    expect(mockProcessor.processWebhook).not.toHaveBeenCalled();
  });

  it("returns HTTP 400 when request body stream aborts or errors during read", async () => {
    const errorStream = new ReadableStream({
      pull(controller) {
        controller.error(new Error("Connection reset by peer"));
      },
    });

    const request = new Request("https://lavivenzia.test/api/v1/webhooks/razorpay", {
      method: "POST",
      headers: {
        "x-razorpay-signature": SIGNATURE,
        "content-type": "application/json",
      },
      body: errorStream,
      // @ts-expect-error Node.js RequestInit supports duplex
      duplex: "half",
    });

    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.code).toBe("BODY_UNREADABLE");
    expect(mockProcessor.processWebhook).not.toHaveBeenCalled();
  });

  it("accepts and processes a payload that is exactly MAX_WEBHOOK_BODY_BYTES (256 KB)", async () => {
    mockProcessor.processWebhook.mockResolvedValueOnce({
      success: true,
      statusCode: 200,
      eventId: EVENT_ID,
      eventType: "payment.captured",
      reason: "PROCESSED",
      retryable: false,
    });

    // Create a payload that is exactly 256 KB
    const prefix = '{"id":"evt_1","padding":"';
    const suffix = '"}';
    const paddingLength = MAX_WEBHOOK_BODY_BYTES - Buffer.byteLength(prefix + suffix, "utf8");
    const exactPayload = prefix + "a".repeat(paddingLength) + suffix;

    expect(Buffer.byteLength(exactPayload, "utf8")).toBe(MAX_WEBHOOK_BODY_BYTES);

    const request = makeRequest(exactPayload);
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.received).toBe(true);
    expect(mockProcessor.processWebhook).toHaveBeenCalledWith(
      Buffer.from(exactPayload, "utf8"),
      SIGNATURE,
    );
  });

  it("passes exact raw Buffer to processor without decoding inside route handler", async () => {
    mockProcessor.processWebhook.mockResolvedValueOnce({
      success: true,
      statusCode: 200,
      eventId: EVENT_ID,
      eventType: "payment.captured",
      reason: "PROCESSED",
      retryable: false,
    });

    const payload = '{"id":"evt_bytes_test","note":"₹500 नमस्ते"}';
    const request = makeRequest(payload);
    const response = await POST(request);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.received).toBe(true);

    expect(mockProcessor.processWebhook).toHaveBeenCalled();
    const [calledPayload] = mockProcessor.processWebhook.mock.calls[0]!;
    expect(Buffer.isBuffer(calledPayload)).toBe(true);
    expect(calledPayload).toEqual(Buffer.from(payload, "utf8"));
  });
});
