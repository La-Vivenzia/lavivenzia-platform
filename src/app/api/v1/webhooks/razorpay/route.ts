import { getWebhookEventProcessor } from "@/lib/container";
import { getLogger } from "@/lib/logger";
import { jsonResponse } from "@/lib/responses";
import {
  UnauthenticatedError,
  ValidationError,
  ProviderTimeoutError,
  ProviderUnavailableError,
} from "@/lib/errors";

export const dynamic = "force-dynamic";

/** Maximum allowed payload size for Razorpay webhooks (256 KB). */
export const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

/**
 * Reads the request body as bounded raw bytes up to maxBytes.
 * Cancels the underlying stream immediately if the payload exceeds maxBytes,
 * protecting against memory exhaustion attacks (chunked or spoofed Content-Length).
 * Retains exact incoming bytes without decoding for strict raw-byte HMAC verification.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number,
): Promise<{ rawBytes: Buffer; exceeded: boolean }> {
  if (!request.body) {
    return { rawBytes: Buffer.alloc(0), exceeded: false };
  }

  // Graceful fallback for mock environments or already-consumed streams without getReader
  if (typeof request.body.getReader !== "function") {
    const arrayBuffer = await request.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (buffer.byteLength > maxBytes) {
      return { rawBytes: Buffer.alloc(0), exceeded: true };
    }
    return { rawBytes: buffer, exceeded: false };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel("Payload exceeds maximum allowed size");
          } catch {
            // Ignore cancel errors
          }
          return { rawBytes: Buffer.alloc(0), exceeded: true };
        }
        chunks.push(value);
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore releaseLock errors if stream was cancelled or closed
    }
  }

  return { rawBytes: Buffer.concat(chunks), exceeded: false };
}

/**
 * POST /api/v1/webhooks/razorpay — Authoritative Razorpay Webhook Ingress (LA-12 Phase 2 Sprint 4).
 *
 * Implements:
 * 1. Strict raw-body HMAC-SHA256 signature verification over incoming bytes.
 * 2. Incremental bounded streaming read (<= 256 KB) protecting against memory exhaustion.
 * 3. Constant-time signature verification preventing timing attacks.
 * 4. Distributed lease acquisition and monotonically increasing fencing tokens.
 * 5. Zero credentials, authorization headers, or secrets in application logs.
 * 6. Explicit HTTP status mapping matching Razorpay retry policies:
 *    - 200: Successfully processed, idempotent replay, or permanently recorded terminal failure.
 *    - 400: Missing signature, malformed JSON, or non-object body.
 *    - 401: Invalid signature (failed verification).
 *    - 413: Payload exceeds 256 KB.
 *    - 429: Active lease held by competing worker (signals Razorpay to retry).
 *    - 500: Retryable gateway or database failure.
 */
export async function POST(request: Request): Promise<Response> {
  const logger = getLogger();
  const startedAt = Date.now();

  // 1. Fast-path check: Enforce content-length header bound if present
  const contentLength = request.headers.get("content-length");
  if (contentLength && parseInt(contentLength, 10) > MAX_WEBHOOK_BODY_BYTES) {
    return jsonResponse({ error: "Payload too large", code: "PAYLOAD_TOO_LARGE" }, 413);
  }

  // 2. Signature header assertion
  const signature = request.headers.get("x-razorpay-signature");
  if (!signature || typeof signature !== "string" || signature.trim() === "") {
    return jsonResponse(
      { error: "Missing x-razorpay-signature header", code: "MISSING_SIGNATURE" },
      400,
    );
  }

  // 3. Read exact raw body bytes with bounded stream accumulator
  let rawBytes: Buffer;
  try {
    const { rawBytes: bytes, exceeded } = await readBoundedBody(request, MAX_WEBHOOK_BODY_BYTES);
    if (exceeded) {
      return jsonResponse({ error: "Payload too large", code: "PAYLOAD_TOO_LARGE" }, 413);
    }
    rawBytes = bytes;
  } catch (cause) {
    logger.warn({ err: cause }, "failed to read raw request body");
    return jsonResponse({ error: "Unreadable request body", code: "BODY_UNREADABLE" }, 400);
  }

  try {
    const processor = getWebhookEventProcessor();
    const result = await processor.processWebhook(rawBytes, signature.trim());

    return jsonResponse(
      {
        received: true,
        eventId: result.eventId,
        status: result.reason,
        duplicate: result.reason === "ALREADY_PROCESSED" || result.reason === "ALREADY_FAILED",
      },
      result.statusCode,
    );
  } catch (caught: unknown) {
    // 401: Invalid signature
    if (caught instanceof UnauthenticatedError) {
      logger.warn(
        { durationMs: Date.now() - startedAt },
        "rejected webhook request with invalid signature",
      );
      return jsonResponse({ error: "Invalid webhook signature", code: "INVALID_SIGNATURE" }, 401);
    }

    // 400: Malformed JSON or validation error before lease
    if (caught instanceof ValidationError) {
      logger.warn(
        { err: (caught as Error).message, durationMs: Date.now() - startedAt },
        "rejected webhook request with malformed body or data",
      );
      return jsonResponse({ error: "Invalid webhook payload", code: "BAD_REQUEST" }, 400);
    }

    // 500: Temporary provider unavailability or timeout (tells Razorpay to retry)
    if (caught instanceof ProviderTimeoutError || caught instanceof ProviderUnavailableError) {
      logger.error(
        { err: (caught as Error).message, durationMs: Date.now() - startedAt },
        "retryable gateway failure during webhook reconciliation",
      );
      return jsonResponse({ error: "Payment gateway temporary failure", retryable: true }, 500);
    }

    // Default 500: Internal error (safe response without leaking stack or DB details)
    logger.error(
      { err: caught, durationMs: Date.now() - startedAt },
      "unhandled error processing razorpay webhook",
    );
    return jsonResponse({ error: "Internal processing error", retryable: true }, 500);
  }
}
