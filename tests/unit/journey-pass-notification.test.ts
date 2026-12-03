import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JourneyPass } from "@/modules/booking/journey-pass-contract";
import type { CreateNotificationParams } from "@/modules/notifications/types";

const SAMPLE_PASS: JourneyPass = {
  simulated: true,
  mode: "demo",
  reference: "LV-7K2Q",
  secretKeyword: "VELVET LANTERN",
  holderName: "Aanya Sharma",
  partySize: 2,
  journey: {
    id: "starlit-romance",
    title: "Starlit Romance",
    mood: "intimate",
    tagline: "Three twilight acts across Pune",
  },
  acts: [],
  payment: {
    status: "SIMULATED",
    provider: "none",
    perPersonMinor: 450000,
    amountMinor: 900000,
    chargedMinor: 0,
    currency: "INR",
    paymentId: null,
  },
  qr: {
    payload: "lavivenzia:journey-pass:v1?ref=LV-7K2Q&sig=secret-signature",
    dataUri: "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
  },
  timeSavedMinutes: 45,
  issuedAt: "2026-11-29T14:00:00.000Z",
  notice: "Simulation only.",
};

describe("POST /api/v1/journeys/[id]/pass notification hook", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  function setupRouteMocks(options: {
    principal: { userId: string; email: string } | null;
    emitImpl?: (params: CreateNotificationParams) => Promise<unknown>;
  }) {
    const emitNotification = vi.fn(
      options.emitImpl ?? (async (_params: CreateNotificationParams) => ({ id: "notif-1" })),
    );
    const sendJourneyPassEmail = vi.fn(async () => ({ ok: true }));
    const warn = vi.fn();

    vi.doMock("@/lib/rate-limit", () => ({
      enforceIpRateLimit: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/auth-context", () => ({
      getPrincipal: vi.fn(async () => options.principal),
    }));
    vi.doMock("@/lib/logger", () => ({
      getLogger: () => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      withLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
    }));
    vi.doMock("@/lib/container", () => ({
      getJourneyPassService: () => ({
        issue: vi.fn(async () => SAMPLE_PASS),
      }),
      getNotificationService: () => ({ emitNotification }),
      sendJourneyPassEmail,
    }));

    return { emitNotification, sendJourneyPassEmail, warn };
  }

  it("emits a journey_pass notification for authenticated patrons without leaking secrets", async () => {
    const { emitNotification } = setupRouteMocks({
      principal: { userId: "user-123", email: "aanya@lavivenzia.com" },
    });

    const { POST } = await import("@/app/api/v1/journeys/[id]/pass/route");
    const response = await POST(
      new Request("http://localhost/api/v1/journeys/starlit-romance/pass", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ partySize: 2, holderName: "Aanya Sharma" }),
      }),
      { params: Promise.resolve({ id: "starlit-romance" }) },
    );

    expect(response.status).toBe(201);
    expect(emitNotification).toHaveBeenCalledTimes(1);

    const payload = emitNotification.mock.calls[0]?.[0] as {
      userId: string;
      type: string;
      title: string;
      body: string;
      actionUrl?: string;
    };
    expect(payload.userId).toBe("user-123");
    expect(payload.type).toBe("journey_pass");
    expect(payload.title).toContain(SAMPLE_PASS.journey.title);
    expect(payload.body).toContain(SAMPLE_PASS.reference);
    expect(payload.actionUrl).toBe("/journeys/starlit-romance");

    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(SAMPLE_PASS.secretKeyword);
    expect(serialized).not.toContain(SAMPLE_PASS.qr.payload);
    expect(serialized).not.toContain("secret-signature");
  });

  it("does not emit a notification for guest pass issuance", async () => {
    const { emitNotification, sendJourneyPassEmail } = setupRouteMocks({
      principal: null,
    });

    const { POST } = await import("@/app/api/v1/journeys/[id]/pass/route");
    const response = await POST(
      new Request("http://localhost/api/v1/journeys/starlit-romance/pass", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ partySize: 2 }),
      }),
      { params: Promise.resolve({ id: "starlit-romance" }) },
    );

    expect(response.status).toBe(201);
    expect(emitNotification).not.toHaveBeenCalled();
    expect(sendJourneyPassEmail).not.toHaveBeenCalled();
  });

  it("returns 201 even if notification emission fails", async () => {
    const { emitNotification, warn } = setupRouteMocks({
      principal: { userId: "user-123", email: "aanya@lavivenzia.com" },
      emitImpl: async () => {
        throw new Error("DB connection lost");
      },
    });

    const { POST } = await import("@/app/api/v1/journeys/[id]/pass/route");
    const response = await POST(
      new Request("http://localhost/api/v1/journeys/starlit-romance/pass", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ partySize: 2 }),
      }),
      { params: Promise.resolve({ id: "starlit-romance" }) },
    );

    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.reference).toBe(SAMPLE_PASS.reference);
    expect(emitNotification).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });
});
