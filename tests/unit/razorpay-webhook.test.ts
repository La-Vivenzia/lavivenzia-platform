import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RazorpayAdapter } from "@/adapters/payments/razorpay";
import { UnauthenticatedError, ValidationError } from "@/lib/errors";

const SECRET = "test_webhook_secret";

function sign(body: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

const adapter = new RazorpayAdapter({ webhookSecret: SECRET });

describe("RazorpayAdapter.verifyWebhook", () => {
  const body = JSON.stringify({ id: "evt_123", event: "payment.captured", payload: {} });

  it("accepts a correctly signed payload and returns the idempotency key", async () => {
    const event = await adapter.verifyWebhook(body, sign(body));

    expect(event.eventId).toBe("evt_123");
    expect(event.eventType).toBe("payment.captured");
  });

  it("rejects a payload signed with the wrong secret", async () => {
    await expect(adapter.verifyWebhook(body, sign(body, "wrong_secret"))).rejects.toThrow(
      UnauthenticatedError,
    );
  });

  it("rejects a tampered body even when the signature is well formed", async () => {
    const signature = sign(body);
    const tampered = JSON.stringify({ id: "evt_123", event: "payment.failed", payload: {} });

    await expect(adapter.verifyWebhook(tampered, signature)).rejects.toThrow(UnauthenticatedError);
  });

  it("rejects a signature of the wrong length without throwing on the comparison", async () => {
    await expect(adapter.verifyWebhook(body, "abc")).rejects.toThrow(UnauthenticatedError);
  });

  it("rejects an empty signature", async () => {
    await expect(adapter.verifyWebhook(body, "")).rejects.toThrow(UnauthenticatedError);
  });

  it("verifies the signature before parsing the body", async () => {
    // Malformed JSON with a bad signature must fail as a signature error, not a
    // parse error: we must never parse unverified input.
    await expect(adapter.verifyWebhook("{not json", "deadbeef")).rejects.toThrow(
      UnauthenticatedError,
    );
  });

  it("rejects a verified body that is not valid JSON", async () => {
    const malformed = "{not json";
    await expect(adapter.verifyWebhook(malformed, sign(malformed))).rejects.toThrow(
      ValidationError,
    );
  });

  it("rejects a verified body missing the event id", async () => {
    const missing = JSON.stringify({ event: "payment.captured" });
    await expect(adapter.verifyWebhook(missing, sign(missing))).rejects.toThrow(ValidationError);
  });

  describe("Strict Raw-Byte HMAC Verification (LA-12 Sprint 4 Stage 3.1.3)", () => {
    it("accepts a valid ASCII JSON payload passed directly as a raw Buffer", async () => {
      const payloadString = JSON.stringify({
        id: "evt_buf_ascii",
        event: "payment.captured",
        payload: {},
      });
      const rawBytes = Buffer.from(payloadString, "utf8");
      const signature = sign(payloadString);

      const event = await adapter.verifyWebhook(rawBytes, signature);

      expect(event.eventId).toBe("evt_buf_ascii");
      expect(event.eventType).toBe("payment.captured");
    });

    it("accepts a valid non-ASCII UTF-8 JSON payload passed directly as a raw Buffer", async () => {
      const payloadString = JSON.stringify({
        id: "evt_buf_unicode",
        event: "payment.captured",
        payload: {
          currency: "₹ INR",
          customerName: "नमस्ते भारत",
          notes: "Café au lait 🥐",
        },
      });
      const rawBytes = Buffer.from(payloadString, "utf8");
      // HMAC calculated directly over raw bytes
      const signature = createHmac("sha256", SECRET).update(rawBytes).digest("hex");

      const event = await adapter.verifyWebhook(rawBytes, signature);

      expect(event.eventId).toBe("evt_buf_unicode");
      expect(event.eventType).toBe("payment.captured");
      expect((event.payload as { payload: { customerName: string } }).payload.customerName).toBe(
        "नमस्ते भारत",
      );
    });

    it("verifies HMAC directly over original Buffer and fails if a single byte is modified", async () => {
      const rawBytes = Buffer.from('{"id":"evt_tamper_1","event":"payment.captured"}', "utf8");
      const signature = createHmac("sha256", SECRET).update(rawBytes).digest("hex");

      // Valid bytes pass
      const event = await adapter.verifyWebhook(rawBytes, signature);
      expect(event.eventId).toBe("evt_tamper_1");

      // Flip a single byte in the buffer
      const tamperedBytes = Buffer.from(rawBytes);
      tamperedBytes[tamperedBytes.length - 2] = "X".charCodeAt(0);

      await expect(adapter.verifyWebhook(tamperedBytes, signature)).rejects.toThrow(
        UnauthenticatedError,
      );
    });

    it("does not silently normalize malformed UTF-8 before HMAC; succeeds signature check then safely rejects in decode", async () => {
      // Byte 0xff and 0xfe are invalid in UTF-8
      const malformedUtf8Bytes = Buffer.from([
        0x7b, 0x22, 0x69, 0x64, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d,
      ]);
      const validHmacForMalformedBytes = createHmac("sha256", SECRET)
        .update(malformedUtf8Bytes)
        .digest("hex");

      // Signature verification over raw bytes succeeds, then UTF-8 decoding throws ValidationError
      await expect(
        adapter.verifyWebhook(malformedUtf8Bytes, validHmacForMalformedBytes),
      ).rejects.toThrow(ValidationError);

      await expect(
        adapter.verifyWebhook(malformedUtf8Bytes, validHmacForMalformedBytes),
      ).rejects.toThrow("Webhook body is not valid UTF-8");

      // If signature does not match, UnauthenticatedError is thrown BEFORE decoding is attempted
      await expect(
        adapter.verifyWebhook(malformedUtf8Bytes, "invalid_signature_hex"),
      ).rejects.toThrow(UnauthenticatedError);
    });

    it("rejects an invalid signature on a Buffer payload before JSON parsing", async () => {
      const invalidJsonBytes = Buffer.from("{malformed json content", "utf8");

      // Bad signature must fail as UnauthenticatedError, never as a parse/validation error
      await expect(
        adapter.verifyWebhook(invalidJsonBytes, "wrong_signature_deadbeef"),
      ).rejects.toThrow(UnauthenticatedError);
    });
  });
});

describe("RazorpayAdapter construction", () => {
  it("refuses to construct with no credentials at all", () => {
    expect(() => new RazorpayAdapter({ webhookSecret: "" })).toThrow(ValidationError);
  });

  it("refuses to verify a webhook when only the key pair is configured", async () => {
    const keysOnly = new RazorpayAdapter({ keyId: "rzp_test_x", keySecret: "s" });
    const body = JSON.stringify({ id: "evt_1", event: "payment.captured" });
    await expect(keysOnly.verifyWebhook(body, sign(body))).rejects.toThrow(ValidationError);
  });
});

describe("operations that need the key pair", () => {
  it("refuses to create an order without keys rather than calling out", async () => {
    await expect(
      adapter.createOrder({
        amount: { amountMinor: 499900, currency: "INR" },
        referenceId: "ref-1",
      }),
    ).rejects.toThrow(ValidationError);
  });

  it("refuses to fetch payment without keys", async () => {
    await expect(adapter.fetchPayment("pay_1")).rejects.toThrow(ValidationError);
  });

  it("refuses to fetch order without keys", async () => {
    await expect(adapter.fetchOrder("order_1")).rejects.toThrow(ValidationError);
  });

  it("refuses to fetch order payments without keys", async () => {
    await expect(adapter.fetchPaymentsForOrder("order_1")).rejects.toThrow(ValidationError);
  });
});
