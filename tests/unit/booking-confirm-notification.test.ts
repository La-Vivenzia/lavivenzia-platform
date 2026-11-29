import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateNotificationParams } from "@/modules/notifications/types";

const SAMPLE_CONFIRMATION = {
  reference: "LV-BK92",
  experience: {
    slug: "effingut-brewhouse-craft-tasting-seasons",
    title: "Effingut Craft Tasting",
    hostName: "Chef Aarav",
  },
};

describe("POST /api/v1/experiences/[slug]/checkout/confirm notification hook", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  function setupRouteMocks(emitImpl?: (params: CreateNotificationParams) => Promise<unknown>) {
    const emitNotification = vi.fn(
      emitImpl ?? (async (_params: CreateNotificationParams) => ({ id: "notif-1" })),
    );
    const confirm = vi.fn(async () => SAMPLE_CONFIRMATION);
    const warn = vi.fn();

    vi.doMock("@/lib/rate-limit", () => ({
      enforceIpRateLimit: vi.fn(async () => {}),
    }));
    vi.doMock("@/lib/auth-context", () => ({
      requirePrincipal: vi.fn(async () => ({
        userId: "user-456",
        email: "patron@lavivenzia.com",
      })),
    }));
    vi.doMock("@/lib/logger", () => ({
      getLogger: () => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      withLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
    }));
    vi.doMock("@/lib/container", () => ({
      getCheckoutService: () => ({ confirm }),
      getNotificationService: () => ({ emitNotification }),
      sendBookingConfirmationEmail: vi.fn(async () => ({ ok: true })),
      getCompanionService: () => ({
        autoDispatch: vi.fn(async () => ({})),
      }),
    }));

    return { emitNotification, confirm, warn };
  }

  it("awaits booking_confirmed notification emission with user and booking details", async () => {
    let settled = false;
    const { emitNotification } = setupRouteMocks(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      settled = true;
      return { id: "notif-1" };
    });

    const { POST } = await import("@/app/api/v1/experiences/[slug]/checkout/confirm/route");
    const response = await POST(
      new Request(
        "http://localhost/api/v1/experiences/effingut-brewhouse-craft-tasting-seasons/checkout/confirm",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ intent: "signed-intent-token" }),
        },
      ),
      { params: Promise.resolve({ slug: "effingut-brewhouse-craft-tasting-seasons" }) },
    );

    expect(settled).toBe(true);
    expect(response.status).toBe(200);
    expect(emitNotification).toHaveBeenCalledTimes(1);

    const payload = emitNotification.mock.calls[0]?.[0];
    expect(payload).toEqual({
      userId: "user-456",
      type: "booking_confirmed",
      title: `Booking Confirmed: ${SAMPLE_CONFIRMATION.experience.title}`,
      body: `Your reservation with ${SAMPLE_CONFIRMATION.experience.hostName} is confirmed. Reference: ${SAMPLE_CONFIRMATION.reference}.`,
      actionUrl: "/experiences/effingut-brewhouse-craft-tasting-seasons",
    });
  });

  it("logs a warning and still returns 200 if notification emission fails", async () => {
    const { emitNotification, warn } = setupRouteMocks(async () => {
      throw new Error("DB write timeout");
    });

    const { POST } = await import("@/app/api/v1/experiences/[slug]/checkout/confirm/route");
    const response = await POST(
      new Request(
        "http://localhost/api/v1/experiences/effingut-brewhouse-craft-tasting-seasons/checkout/confirm",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ intent: "signed-intent-token" }),
        },
      ),
      { params: Promise.resolve({ slug: "effingut-brewhouse-craft-tasting-seasons" }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(SAMPLE_CONFIRMATION);
    expect(emitNotification).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      { reference: SAMPLE_CONFIRMATION.reference, reason: "DB write timeout" },
      "booking confirmation notification was not emitted",
    );
  });
});
