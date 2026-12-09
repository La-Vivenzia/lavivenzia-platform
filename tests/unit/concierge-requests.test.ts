import { afterEach, describe, expect, it, vi } from "vitest";
import { createConciergeRequestRepository } from "@/adapters/persistence/prisma/concierge-request-repositories";
import type { PrismaClient } from "@/lib/db";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/errors";
import type {
  CancelConciergeRequestOutcome,
  ConciergeRequestRepository,
  CreateConciergeRequestData,
  CreateConciergeRequestOutcome,
  PersistedConciergeRequest,
} from "@/modules/concierge-requests/ports";
import { ConciergeRequestService } from "@/modules/concierge-requests/service";
import {
  CONCIERGE_REQUEST_STATUSES,
  CreateConciergeRequestInput,
  type ConciergeRequestStatus,
} from "@/modules/concierge-requests/types";
import type { DiscoveryRepository, ExperienceDetail } from "@/modules/discovery/ports";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";
const REQ_ID_1 = "33333333-3333-4333-8333-333333333333";

function makeExperience(overrides: Partial<ExperienceDetail> = {}): ExperienceDetail {
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    slug: "jazz-cellar-evening",
    title: "Jazz Cellar Evening",
    summary: null,
    city: "Pune",
    region: "MH",
    country: "IN",
    categoryKey: "nightlife",
    categoryName: "Nightlife",
    durationMinutes: 120,
    minGuests: 2,
    maxGuests: 6,
    basePriceMinor: 250000,
    currency: "INR",
    pricingUnit: "PER_PERSON",
    coverUrl: null,
    coverAlt: null,
    hostName: "Curated Venue",
    publishedAt: new Date("2026-12-01T00:00:00Z"),
    distanceMetres: null,
    description: null,
    addressLine: null,
    postalCode: null,
    latitude: null,
    longitude: null,
    languages: ["en"],
    inclusions: [],
    exclusions: [],
    guestNotes: null,
    images: [],
    host: {
      displayName: "Curated Venue",
      headline: null,
      about: null,
      city: "Pune",
      isVerified: true,
    },
    ...overrides,
  };
}

function createFakeDiscovery(experiences: readonly ExperienceDetail[]): DiscoveryRepository {
  const bySlug = new Map(experiences.map((exp) => [exp.slug, exp]));
  return {
    async listExperiences() {
      return { items: [], total: 0, page: 1, pageSize: 20, totalPages: 0 };
    },
    async findExperienceBySlug(slug: string) {
      return bySlug.get(slug) ?? null;
    },
    async featuredExperiences() {
      return [];
    },
    async listDestinations() {
      return [];
    },
    async findDestination() {
      return null;
    },
    async listCategories() {
      return [];
    },
  };
}

function createInMemoryConciergeRepo(
  initial: readonly PersistedConciergeRequest[] = [],
): ConciergeRequestRepository & { records: Map<string, PersistedConciergeRequest> } {
  const records = new Map<string, PersistedConciergeRequest>(initial.map((r) => [r.id, r]));
  let seq = 0;

  return {
    records,
    async create(data: CreateConciergeRequestData): Promise<CreateConciergeRequestOutcome> {
      for (const existing of records.values()) {
        if (existing.reference === data.reference) {
          return { outcome: "reference_conflict" };
        }
      }
      seq += 1;
      const now = new Date("2026-12-09T12:00:00Z");
      const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const record: PersistedConciergeRequest = {
        id,
        reference: data.reference,
        userId: data.userId,
        sourceType: data.sourceType,
        planShareCode: data.planShareCode,
        patronName: data.patronName,
        patronPhone: data.patronPhone,
        requestedDate: data.requestedDate,
        preferredWindow: data.preferredWindow,
        guestCount: data.guestCount,
        estimatedTotalMinor: data.estimatedTotalMinor,
        currency: data.currency,
        specialNotes: data.specialNotes,
        status: "REQUESTED",
        opsConfirmationRef: null,
        opsTableNote: null,
        confirmedAt: null,
        createdAt: now,
        updatedAt: now,
        stops: data.stops.map((s, idx) => ({
          id: `10000000-0000-4000-8000-${String(seq * 10 + idx + 1).padStart(12, "0")}`,
          ...s,
        })),
      };
      records.set(id, record);
      return { outcome: "created", request: record };
    },

    async listByUserId(userId: string): Promise<readonly PersistedConciergeRequest[]> {
      return [...records.values()]
        .filter((r) => r.userId === userId)
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    },

    async cancelIfCancellable(id: string, userId: string): Promise<CancelConciergeRequestOutcome> {
      const existing = records.get(id);
      if (!existing || existing.userId !== userId) {
        return { outcome: "not_found" };
      }
      if (existing.status !== "REQUESTED" && existing.status !== "CONFIRMING") {
        return { outcome: "conflict" };
      }
      const updated: PersistedConciergeRequest = {
        ...existing,
        status: "CANCELLED",
        updatedAt: new Date("2026-12-09T12:05:00Z"),
      };
      records.set(id, updated);
      return { outcome: "cancelled", request: updated };
    },
  };
}

describe("ConciergeRequestService (LA-26 Phase 2)", () => {
  it("supports all six ConciergeRequestStatus values", () => {
    expect(CONCIERGE_REQUEST_STATUSES).toEqual([
      "REQUESTED",
      "CONFIRMING",
      "CONFIRMED_AT_VENUE",
      "DECLINED",
      "CANCELLED",
      "COMPLETED",
    ]);
  });

  it("validates sourceType, stop counts, and duplicate experience slugs", () => {
    expect(() =>
      CreateConciergeRequestInput.parse({
        sourceType: "single_experience",
        patronName: "Aarav",
        requestedDate: "2026-12-20",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening", "rooftop-tasting"],
      }),
    ).toThrow();

    expect(() =>
      CreateConciergeRequestInput.parse({
        sourceType: "evening_plan",
        patronName: "Aarav",
        requestedDate: "2026-12-20",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening", "jazz-cellar-evening"],
      }),
    ).toThrow();

    const oneStopPlan = CreateConciergeRequestInput.parse({
      sourceType: "evening_plan",
      patronName: "Aarav",
      requestedDate: "2026-12-20",
      preferredWindow: "19:00-22:00",
      guestCount: 2,
      experienceSlugs: ["jazz-cellar-evening"],
    });
    expect(oneStopPlan.experienceSlugs).toHaveLength(1);
  });

  it("rejects invalid calendar dates such as 2026-02-30 and converts valid YYYY-MM-DD to UTC Date", async () => {
    expect(() =>
      CreateConciergeRequestInput.parse({
        sourceType: "single_experience",
        patronName: "Aarav",
        requestedDate: "2026-02-30",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening"],
      }),
    ).toThrow();

    expect(() =>
      CreateConciergeRequestInput.parse({
        sourceType: "single_experience",
        patronName: "Aarav",
        requestedDate: "2026-12-20T19:00:00Z",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening"],
      }),
    ).toThrow();

    const repo = createInMemoryConciergeRepo();
    const service = new ConciergeRequestService({
      repository: repo,
      discovery: createFakeDiscovery([makeExperience()]),
    });

    const created = await service.createRequest(
      USER_A,
      CreateConciergeRequestInput.parse({
        sourceType: "single_experience",
        patronName: "Aarav",
        requestedDate: "2026-12-20",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening"],
      }),
    );

    expect(created.request.requestedDate).toBe("2026-12-20");
    expect(created.request.reference).toMatch(/^LV-CR-[A-Z0-9]{6}$/);
  });

  it("enforces guest-count boundaries, published-only lookup, and rejects unpriced experiences", async () => {
    const exp = makeExperience({ minGuests: 2, maxGuests: 4 });
    const unpriced = makeExperience({
      id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      slug: "bespoke-yacht",
      basePriceMinor: null,
    });
    const service = new ConciergeRequestService({
      repository: createInMemoryConciergeRepo(),
      discovery: createFakeDiscovery([exp, unpriced]),
    });

    await expect(
      service.createRequest(
        USER_A,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 1,
          experienceSlugs: ["jazz-cellar-evening"],
        }),
      ),
    ).rejects.toThrow(ValidationError);

    await expect(
      service.createRequest(
        USER_A,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 5,
          experienceSlugs: ["jazz-cellar-evening"],
        }),
      ),
    ).rejects.toThrow(ValidationError);

    await expect(
      service.createRequest(
        USER_A,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          experienceSlugs: ["unpublished-draft"],
        }),
      ),
    ).rejects.toThrow(NotFoundError);

    await expect(
      service.createRequest(
        USER_A,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          experienceSlugs: ["bespoke-yacht"],
        }),
      ),
    ).rejects.toThrow(ValidationError);
  });

  it("computes server-authoritative PER_PERSON and PER_GROUP totals for two-act evenings", async () => {
    const act1 = makeExperience({
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      slug: "jazz-cellar-evening",
      title: "Jazz Cellar Evening",
      basePriceMinor: 250000,
      pricingUnit: "PER_PERSON",
    });
    const act2 = makeExperience({
      id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      slug: "private-chef-table",
      title: "Private Chef Table",
      basePriceMinor: 800000,
      pricingUnit: "PER_GROUP",
    });
    const service = new ConciergeRequestService({
      repository: createInMemoryConciergeRepo(),
      discovery: createFakeDiscovery([act1, act2]),
    });

    const created = await service.createRequest(
      USER_A,
      CreateConciergeRequestInput.parse({
        sourceType: "evening_plan",
        planShareCode: "k9m2x7pq",
        patronName: "Meera",
        requestedDate: "2026-12-24",
        preferredWindow: "20:00-23:30",
        guestCount: 3,
        experienceSlugs: ["jazz-cellar-evening", "private-chef-table"],
      }),
    );

    // 3 * 250000 + 1 * 800000 = 1550000 minor units
    expect(created.request.estimatedTotalMinor).toBe(1550000);
    expect(created.request.currency).toBe("INR");
    expect(created.request.planShareCode).toBe("k9m2x7pq");
    expect(created.request.stops).toHaveLength(2);
    expect(created.request.stops[0]?.stepOrder).toBe(1);
    expect(created.request.stops[1]?.stepOrder).toBe(2);
  });

  it("retries reference collisions via domain outcome and throws ConflictError when exhausted", async () => {
    const repo = createInMemoryConciergeRepo();
    const refs = ["LV-CR-DUP111", "LV-CR-NEW222"];
    let idx = 0;
    const service = new ConciergeRequestService({
      repository: repo,
      discovery: createFakeDiscovery([makeExperience()]),
      generateReference: () => refs[idx++] ?? "LV-CR-FALL99",
    });

    // Seed LV-CR-DUP111 collision
    await repo.create({
      reference: "LV-CR-DUP111",
      userId: USER_B,
      sourceType: "single_experience",
      planShareCode: null,
      patronName: "Other",
      patronPhone: null,
      requestedDate: new Date("2026-12-20T00:00:00Z"),
      preferredWindow: "19:00-21:00",
      guestCount: 2,
      estimatedTotalMinor: 500000,
      currency: "INR",
      specialNotes: null,
      stops: [],
    });

    const created = await service.createRequest(
      USER_A,
      CreateConciergeRequestInput.parse({
        sourceType: "single_experience",
        patronName: "Aarav",
        requestedDate: "2026-12-20",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening"],
      }),
    );
    expect(created.request.reference).toBe("LV-CR-NEW222");

    const alwaysCollide = new ConciergeRequestService({
      repository: repo,
      discovery: createFakeDiscovery([makeExperience()]),
      generateReference: () => "LV-CR-DUP111",
    });
    await expect(
      alwaysCollide.createRequest(
        USER_A,
        CreateConciergeRequestInput.parse({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          experienceSlugs: ["jazz-cellar-evening"],
        }),
      ),
    ).rejects.toThrow(ConflictError);
  });

  it("lists requests scoped to user and enforces ownership, state, and concurrent cancellation", async () => {
    const makePersisted = (
      id: string,
      userId: string,
      status: ConciergeRequestStatus,
    ): PersistedConciergeRequest => ({
      id,
      reference: `LV-CR-${id.slice(0, 6).toUpperCase()}`,
      userId,
      sourceType: "single_experience",
      planShareCode: null,
      patronName: "Aarav",
      patronPhone: null,
      requestedDate: new Date("2026-12-20T00:00:00Z"),
      preferredWindow: "19:00-22:00",
      guestCount: 2,
      estimatedTotalMinor: 500000,
      currency: "INR",
      specialNotes: null,
      status,
      opsConfirmationRef: null,
      opsTableNote: null,
      confirmedAt: null,
      createdAt: new Date("2026-12-09T12:00:00Z"),
      updatedAt: new Date("2026-12-09T12:00:00Z"),
      stops: [],
    });

    const repo = createInMemoryConciergeRepo([
      makePersisted(REQ_ID_1, USER_A, "CONFIRMING"),
      makePersisted("44444444-4444-4444-8444-444444444444", USER_A, "CONFIRMED_AT_VENUE"),
      makePersisted("55555555-5555-4555-8555-555555555555", USER_B, "REQUESTED"),
    ]);
    const service = new ConciergeRequestService({
      repository: repo,
      discovery: createFakeDiscovery([makeExperience()]),
    });

    const listed = await service.listUserRequests(USER_A);
    expect(listed.requests).toHaveLength(2);
    expect(listed.requests.every((r) => r.reference !== "LV-CR-555555")).toBe(true);

    // Other user's request -> NotFoundError
    await expect(
      service.cancelUserRequest(USER_A, "55555555-5555-4555-8555-555555555555"),
    ).rejects.toThrow(NotFoundError);

    // Finalized request -> ConflictError
    await expect(
      service.cancelUserRequest(USER_A, "44444444-4444-4444-8444-444444444444"),
    ).rejects.toThrow(ConflictError);

    // Concurrent cancellation -> 1 succeeds, 1 throws ConflictError
    const settled = await Promise.allSettled([
      service.cancelUserRequest(USER_A, REQ_ID_1),
      service.cancelUserRequest(USER_A, REQ_ID_1),
    ]);
    const fulfilled = settled.filter((s) => s.status === "fulfilled");
    const rejected = settled.filter((s) => s.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.status === "rejected") {
      expect(rejected[0].reason).toBeInstanceOf(ConflictError);
    }
  });

  it("validates leap dates, zero-price rejection, currency mismatch, and unknown key stripping", async () => {
    expect(() =>
      CreateConciergeRequestInput.parse({
        sourceType: "single_experience",
        patronName: "Aarav",
        requestedDate: "2024-02-29",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening"],
      }),
    ).not.toThrow();

    expect(() =>
      CreateConciergeRequestInput.parse({
        sourceType: "single_experience",
        patronName: "Aarav",
        requestedDate: "2025-02-29",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening"],
      }),
    ).toThrow();

    const parsed = CreateConciergeRequestInput.parse({
      sourceType: "single_experience",
      patronName: "Aarav",
      requestedDate: "2026-12-31",
      preferredWindow: "19:00-22:00",
      guestCount: 2,
      experienceSlugs: ["jazz-cellar-evening"],
      userId: "forged-user",
      estimatedTotalMinor: 1,
      status: "CONFIRMED_AT_VENUE",
    });
    expect("userId" in parsed).toBe(false);
    expect("estimatedTotalMinor" in parsed).toBe(false);
    expect("status" in parsed).toBe(false);

    const zeroPrice = makeExperience({ slug: "free-walk", basePriceMinor: 0 });
    const usdExp = makeExperience({
      id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      slug: "usd-yacht",
      currency: "USD",
    });
    const service = new ConciergeRequestService({
      repository: createInMemoryConciergeRepo(),
      discovery: createFakeDiscovery([makeExperience(), zeroPrice, usdExp]),
    });

    await expect(
      service.createRequest(USER_A, {
        sourceType: "single_experience",
        patronName: "Aarav",
        requestedDate: "2026-12-20",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["free-walk"],
      }),
    ).rejects.toThrow(ValidationError);

    await expect(
      service.createRequest(USER_A, {
        sourceType: "evening_plan",
        patronName: "Aarav",
        requestedDate: "2026-12-20",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening", "usd-yacht"],
      }),
    ).rejects.toThrow(ValidationError);
  });
});

describe("Concierge Requests HTTP Route Handlers & Security (LA-26 Phase 5)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function setupRouteMocks(overrides?: {
    principal?: { userId: string } | null;
    assertSameOrigin?: () => Promise<void>;
    enforceIpRateLimit?: () => Promise<void>;
    service?: Partial<ConciergeRequestService>;
  }) {
    vi.resetModules();
    const errors = await import("@/lib/errors");
    const enforceIpRateLimit = vi.fn(overrides?.enforceIpRateLimit ?? (async () => {}));
    const assertSameOrigin = vi.fn(overrides?.assertSameOrigin ?? (async () => {}));
    const requirePrincipal = vi.fn(async () => {
      if (overrides?.principal === null) {
        throw new errors.UnauthenticatedError();
      }
      return overrides?.principal ?? { userId: USER_A };
    });

    vi.doMock("@/lib/logger", () => ({
      getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      withLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
    }));
    vi.doMock("@/lib/rate-limit", () => ({ enforceIpRateLimit }));
    vi.doMock("@/lib/auth-context", () => ({ assertSameOrigin, requirePrincipal }));
    vi.doMock("@/lib/container", () => ({
      env: { APP_URL: "http://localhost:3000" },
      getConciergeRequestService: () => overrides?.service ?? {},
    }));

    const { POST: createRoute } = await import("@/app/api/v1/requests/route");
    const { GET: listRoute } = await import("@/app/api/v1/user/requests/route");
    const { POST: cancelRoute } = await import("@/app/api/v1/user/requests/[id]/cancel/route");

    return {
      createRoute,
      listRoute,
      cancelRoute,
      requirePrincipal,
      assertSameOrigin,
      enforceIpRateLimit,
      errors,
    };
  }

  it("POST /api/v1/requests enforces auth (401), CSRF (403), rate limit (429), validation (400), and 201", async () => {
    const unauth = await setupRouteMocks({ principal: null });
    const r401 = await unauth.createRoute(
      new Request("http://localhost/api/v1/requests", { method: "POST", body: "{}" }),
      undefined,
    );
    expect(r401.status).toBe(401);

    const csrf = await setupRouteMocks({
      assertSameOrigin: async () => {
        const { ForbiddenError } = await import("@/lib/errors");
        throw new ForbiddenError("Cross-origin request rejected.");
      },
    });
    const r403 = await csrf.createRoute(
      new Request("http://localhost/api/v1/requests", { method: "POST", body: "{}" }),
      undefined,
    );
    expect(r403.status).toBe(403);

    const rateLimited = await setupRouteMocks({
      enforceIpRateLimit: async () => {
        const { RateLimitedError } = await import("@/lib/errors");
        throw new RateLimitedError("Too many requests.", { retryAfterSeconds: 60 });
      },
    });
    const r429 = await rateLimited.createRoute(
      new Request("http://localhost/api/v1/requests", { method: "POST", body: "{}" }),
      undefined,
    );
    expect(r429.status).toBe(429);

    const makeRequestView = (overrides: Record<string, unknown> = {}) => ({
      id: REQ_ID_1,
      reference: "LV-CR-ABC123",
      sourceType: "single_experience" as const,
      planShareCode: null,
      patronName: "Aarav",
      patronPhone: null,
      requestedDate: "2026-12-20",
      preferredWindow: "19:00-22:00",
      guestCount: 2,
      estimatedTotalMinor: 500000,
      currency: "INR",
      specialNotes: null,
      status: "REQUESTED" as const,
      opsConfirmationRef: null,
      opsTableNote: null,
      confirmedAt: null,
      createdAt: "2026-12-09T12:00:00.000Z",
      updatedAt: "2026-12-09T12:00:00.000Z",
      stops: [],
      ...overrides,
    });

    const createRequest = vi.fn(async () => ({
      request: makeRequestView(),
    }));
    const ok = await setupRouteMocks({
      principal: { userId: USER_A },
      service: { createRequest },
    });

    const r400 = await ok.createRoute(
      new Request("http://localhost/api/v1/requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad-json",
      }),
      undefined,
    );
    expect(r400.status).toBe(400);

    const r201 = await ok.createRoute(
      new Request("http://localhost/api/v1/requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sourceType: "single_experience",
          patronName: "Aarav",
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          experienceSlugs: ["jazz-cellar-evening"],
          userId: USER_B,
          estimatedTotalMinor: 1,
        }),
      }),
      undefined,
    );
    expect(r201.status).toBe(201);
    expect(createRequest).toHaveBeenCalledWith(
      USER_A,
      expect.not.objectContaining({ userId: USER_B, estimatedTotalMinor: 1 }),
    );
  });

  it("GET /api/v1/user/requests enforces auth (401), rate limit (429), 200 listing, and opaque 500", async () => {
    const unauth = await setupRouteMocks({ principal: null });
    const r401 = await unauth.listRoute(
      new Request("http://localhost/api/v1/user/requests"),
      undefined,
    );
    expect(r401.status).toBe(401);

    const listUserRequests = vi.fn(async () => ({ requests: [] }));
    const ok = await setupRouteMocks({
      principal: { userId: USER_A },
      service: { listUserRequests },
    });
    const r200 = await ok.listRoute(
      new Request("http://localhost/api/v1/user/requests"),
      undefined,
    );
    expect(r200.status).toBe(200);
    expect(listUserRequests).toHaveBeenCalledWith(USER_A);

    const failing = await setupRouteMocks({
      service: {
        listUserRequests: async () => {
          throw new Error("postgresql://secret_leak_should_not_surface");
        },
      },
    });
    const r500 = await failing.listRoute(
      new Request("http://localhost/api/v1/user/requests"),
      undefined,
    );
    expect(r500.status).toBe(500);
    const bodyText = await r500.text();
    expect(bodyText).not.toContain("secret_leak_should_not_surface");
  });

  it("POST /api/v1/user/requests/[id]/cancel enforces auth, CSRF, rate limit, 200, 400, 404, and 409", async () => {
    const unauth = await setupRouteMocks({ principal: null });
    const r401 = await unauth.cancelRoute(
      new Request(`http://localhost/api/v1/user/requests/${REQ_ID_1}/cancel`, { method: "POST" }),
      { params: Promise.resolve({ id: REQ_ID_1 }) },
    );
    expect(r401.status).toBe(401);

    const cancelUserRequest = vi.fn(async (_userId: string, id: string) => {
      const {
        ConflictError: CError,
        NotFoundError: NError,
        ValidationError: VError,
      } = await import("@/lib/errors");
      if (id === "not-a-uuid") throw new VError("Invalid concierge request ID format.");
      if (id === "44444444-4444-4444-8444-444444444444") {
        throw new NError("Concierge request not found.");
      }
      if (id === "55555555-5555-4555-8555-555555555555") {
        throw new CError("Already finalized.");
      }
      return {
        request: {
          id: REQ_ID_1,
          reference: "LV-CR-ABC123",
          sourceType: "single_experience" as const,
          planShareCode: null,
          patronName: "Aarav",
          patronPhone: null,
          requestedDate: "2026-12-20",
          preferredWindow: "19:00-22:00",
          guestCount: 2,
          estimatedTotalMinor: 500000,
          currency: "INR",
          specialNotes: null,
          status: "CANCELLED" as const,
          opsConfirmationRef: null,
          opsTableNote: null,
          confirmedAt: null,
          createdAt: "2026-12-09T12:00:00.000Z",
          updatedAt: "2026-12-09T12:05:00.000Z",
          stops: [],
        },
      };
    });

    const ok = await setupRouteMocks({
      principal: { userId: USER_A },
      service: { cancelUserRequest },
    });

    const ctx = { params: Promise.resolve({ id: REQ_ID_1 }) };
    const r200 = await ok.cancelRoute(
      new Request(`http://localhost/api/v1/user/requests/${REQ_ID_1}/cancel`, { method: "POST" }),
      ctx,
    );
    expect(r200.status).toBe(200);
    expect(cancelUserRequest).toHaveBeenCalledWith(USER_A, REQ_ID_1);

    const r400 = await ok.cancelRoute(
      new Request("http://localhost/api/v1/user/requests/not-a-uuid/cancel", { method: "POST" }),
      { params: Promise.resolve({ id: "not-a-uuid" }) },
    );
    expect(r400.status).toBe(400);

    const r404 = await ok.cancelRoute(
      new Request(
        "http://localhost/api/v1/user/requests/44444444-4444-4444-8444-444444444444/cancel",
        { method: "POST" },
      ),
      { params: Promise.resolve({ id: "44444444-4444-4444-8444-444444444444" }) },
    );
    expect(r404.status).toBe(404);

    const r409 = await ok.cancelRoute(
      new Request(
        "http://localhost/api/v1/user/requests/55555555-5555-4555-8555-555555555555/cancel",
        { method: "POST" },
      ),
      { params: Promise.resolve({ id: "55555555-5555-4555-8555-555555555555" }) },
    );
    expect(r409.status).toBe(409);
  });

  it("LA26-GAP-04: enforces explicit 429 on GET /api/v1/user/requests and 403/429 on cancel route", async () => {
    const rateLimited = await setupRouteMocks({
      enforceIpRateLimit: async () => {
        const { RateLimitedError } = await import("@/lib/errors");
        throw new RateLimitedError("Too many requests.", { retryAfterSeconds: 60 });
      },
    });
    const list429 = await rateLimited.listRoute(
      new Request("http://localhost/api/v1/user/requests"),
      undefined,
    );
    expect(list429.status).toBe(429);

    const cancel429 = await rateLimited.cancelRoute(
      new Request(`http://localhost/api/v1/user/requests/${REQ_ID_1}/cancel`, { method: "POST" }),
      { params: Promise.resolve({ id: REQ_ID_1 }) },
    );
    expect(cancel429.status).toBe(429);

    const csrf = await setupRouteMocks({
      assertSameOrigin: async () => {
        const { ForbiddenError } = await import("@/lib/errors");
        throw new ForbiddenError("Cross-origin request rejected.");
      },
    });
    const cancel403 = await csrf.cancelRoute(
      new Request(`http://localhost/api/v1/user/requests/${REQ_ID_1}/cancel`, { method: "POST" }),
      { params: Promise.resolve({ id: REQ_ID_1 }) },
    );
    expect(cancel403.status).toBe(403);
  });

  it("LA26-GAP-05: normalizes empty and whitespace-only optional fields to undefined without weakening validation", () => {
    const normalized = CreateConciergeRequestInput.parse({
      sourceType: "single_experience",
      patronName: "Aarav",
      patronPhone: "   ",
      planShareCode: "   ",
      specialNotes: "   ",
      requestedDate: "2026-12-20",
      preferredWindow: "19:00-22:00",
      guestCount: 2,
      experienceSlugs: ["jazz-cellar-evening"],
    });
    expect(normalized.patronPhone).toBeUndefined();
    expect(normalized.planShareCode).toBeUndefined();
    expect(normalized.specialNotes).toBeUndefined();

    const emptyStrings = CreateConciergeRequestInput.parse({
      sourceType: "single_experience",
      patronName: "Aarav",
      patronPhone: "",
      planShareCode: "",
      specialNotes: "",
      requestedDate: "2026-12-20",
      preferredWindow: "19:00-22:00",
      guestCount: 2,
      experienceSlugs: ["jazz-cellar-evening"],
    });
    expect(emptyStrings.patronPhone).toBeUndefined();
    expect(emptyStrings.planShareCode).toBeUndefined();
    expect(emptyStrings.specialNotes).toBeUndefined();

    expect(() =>
      CreateConciergeRequestInput.parse({
        sourceType: "single_experience",
        patronName: "Aarav",
        patronPhone: "123",
        requestedDate: "2026-12-20",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening"],
      }),
    ).toThrow();

    expect(() =>
      CreateConciergeRequestInput.parse({
        sourceType: "single_experience",
        patronName: "Aarav",
        planShareCode: "bad!",
        requestedDate: "2026-12-20",
        preferredWindow: "19:00-22:00",
        guestCount: 2,
        experienceSlugs: ["jazz-cellar-evening"],
      }),
    ).toThrow();
  });

  it("LA26-GAP-06: propagates unrelated P2002 errors instead of classifying them as reference collisions", async () => {
    const baseData: CreateConciergeRequestData = {
      reference: "LV-CR-ABC123",
      userId: USER_A,
      sourceType: "single_experience",
      planShareCode: null,
      patronName: "Aarav",
      patronPhone: null,
      requestedDate: new Date("2026-12-20T00:00:00Z"),
      preferredWindow: "19:00-22:00",
      guestCount: 2,
      estimatedTotalMinor: 500000,
      currency: "INR",
      specialNotes: null,
      stops: [],
    };

    const unrelatedWithoutTarget = {
      $transaction: vi.fn(async () => {
        throw Object.assign(new Error("Unique constraint failed on other reference column"), {
          code: "P2002",
        });
      }),
    } as unknown as PrismaClient;

    await expect(
      createConciergeRequestRepository(unrelatedWithoutTarget).create(baseData),
    ).rejects.toThrow("Unique constraint failed on other reference column");

    const actualRefByConstraint = {
      $transaction: vi.fn(async () => {
        throw Object.assign(
          new Error("Unique constraint failed on constraint concierge_requests_reference_key"),
          { code: "P2002" },
        );
      }),
    } as unknown as PrismaClient;

    await expect(
      createConciergeRequestRepository(actualRefByConstraint).create(baseData),
    ).resolves.toEqual({ outcome: "reference_conflict" });
  });
});
