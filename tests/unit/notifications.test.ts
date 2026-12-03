import { beforeEach, describe, expect, it, vi } from "vitest";

import { createNotificationRepository } from "@/adapters/persistence/prisma/notification-repositories";
import type { PrismaClient } from "@/lib/db";
import { createInMemoryNotificationRepository } from "@/modules/notifications/repository";
import { NotificationService } from "@/modules/notifications/service";
import type { Notification } from "@/modules/notifications/types";

const USER_A = "11111111-1111-4111-8111-111111111111";
const USER_B = "22222222-2222-4222-8222-222222222222";

let store: Map<string, Notification>;
let repo: ReturnType<typeof createInMemoryNotificationRepository>;
let service: NotificationService;

beforeEach(() => {
  store = new Map<string, Notification>();
  repo = createInMemoryNotificationRepository(store);
  service = new NotificationService({ repository: repo });
});

// ── Repository ──────────────────────────────────────────────────────────────

describe("in-memory NotificationRepository", () => {
  it("persists a notification with a generated id and null readAt", async () => {
    const n = await repo.create({
      userId: USER_A,
      type: "system",
      title: "Hello",
      body: "World",
    });

    expect(n.id).toBeTruthy();
    expect(n.userId).toBe(USER_A);
    expect(n.type).toBe("system");
    expect(n.readAt).toBeNull();
    expect(typeof n.createdAt).toBe("string");
  });

  it("stores an optional actionUrl when provided and omits it when absent", async () => {
    const withUrl = await repo.create({
      userId: USER_A,
      type: "booking_confirmed",
      title: "Confirmed",
      body: "Your booking is live.",
      actionUrl: "/experiences/effingut",
    });
    const withoutUrl = await repo.create({
      userId: USER_A,
      type: "system",
      title: "Hi",
      body: "No link.",
    });

    expect(withUrl.actionUrl).toBe("/experiences/effingut");
    expect(withoutUrl.actionUrl).toBeUndefined();
  });

  it("returns notifications for the requested user only, newest first", async () => {
    await repo.create({ userId: USER_A, type: "system", title: "A1", body: "b" });
    await repo.create({ userId: USER_B, type: "system", title: "B1", body: "b" });
    await repo.create({ userId: USER_A, type: "system", title: "A2", body: "b" });

    const result = await repo.listForUser(USER_A);
    expect(result).toHaveLength(2);
    expect(result.every((n) => n.userId === USER_A)).toBe(true);
    expect(result[0]!.createdAt >= result[1]!.createdAt).toBe(true);
  });

  it("counts only unread notifications for the given user", async () => {
    const n1 = await repo.create({ userId: USER_A, type: "system", title: "1", body: "" });
    await repo.create({ userId: USER_A, type: "system", title: "2", body: "" });
    await repo.create({ userId: USER_B, type: "system", title: "3", body: "" });

    await repo.markAsRead(n1.id, USER_A);

    expect(await repo.getUnreadCount(USER_A)).toBe(1);
    expect(await repo.getUnreadCount(USER_B)).toBe(1);
  });

  it("stamps readAt, enforces ownership, and is idempotent on markAsRead", async () => {
    const n = await repo.create({ userId: USER_A, type: "system", title: "T", body: "" });
    expect(await repo.markAsRead("no-such-id", USER_A)).toBeNull();
    expect(await repo.markAsRead(n.id, USER_B)).toBeNull();

    const first = await repo.markAsRead(n.id, USER_A);
    const second = await repo.markAsRead(n.id, USER_A);
    expect(first).not.toBeNull();
    expect(first!.readAt).not.toBeNull();
    expect(second!.readAt).toBe(first!.readAt);
  });

  it("stamps all unread notifications for the user without touching others", async () => {
    await repo.create({ userId: USER_A, type: "system", title: "1", body: "" });
    await repo.create({ userId: USER_A, type: "system", title: "2", body: "" });
    await repo.create({ userId: USER_B, type: "system", title: "3", body: "" });

    await repo.markAllAsRead(USER_A);

    expect(await repo.getUnreadCount(USER_A)).toBe(0);
    expect(await repo.getUnreadCount(USER_B)).toBe(1);
  });

  it("seeds welcome notifications idempotently", async () => {
    await repo.seedForUser(USER_A);
    const firstList = await repo.listForUser(USER_A);
    expect(firstList.length).toBeGreaterThan(0);
    expect(firstList.some((n) => n.title.toLowerCase().includes("patron circle"))).toBe(true);

    await repo.seedForUser(USER_A);
    const secondList = await repo.listForUser(USER_A);
    expect(secondList).toHaveLength(firstList.length);
  });

  it("persists notifications and read states across separate repository instances", async () => {
    const instance1 = createInMemoryNotificationRepository(store);
    const instance2 = createInMemoryNotificationRepository(store);

    const created = await instance1.create({
      userId: USER_A,
      type: "journey_pass",
      title: "Pass Issued",
      body: "Ready",
      actionUrl: "/journeys/test",
    });

    const listedOnInstance2 = await instance2.listForUser(USER_A);
    expect(listedOnInstance2.map((n) => n.id)).toContain(created.id);

    await instance2.markAsRead(created.id, USER_A);
    expect(await instance1.getUnreadCount(USER_A)).toBe(0);
  });
});

// ── Prisma Adapter ──────────────────────────────────────────────────────────

describe("Prisma NotificationRepository", () => {
  it("seeds with skipDuplicates and persists across separate repository instances", async () => {
    const rows = new Map<
      string,
      {
        id: string;
        userId: string;
        type: string;
        title: string;
        body: string;
        actionUrl: string | null;
        readAt: Date | null;
        createdAt: Date;
      }
    >();

    const mockPrisma = {
      notification: {
        count: vi.fn(async ({ where }: { where: { userId: string; readAt?: null } }) => {
          return [...rows.values()].filter(
            (r) => r.userId === where.userId && (where.readAt === undefined || r.readAt === null),
          ).length;
        }),
        createMany: vi.fn(
          async ({
            data,
            skipDuplicates,
          }: {
            data: Array<{
              id: string;
              userId: string;
              type: string;
              title: string;
              body: string;
              actionUrl: string | null;
              readAt: Date | null;
              createdAt: Date;
            }>;
            skipDuplicates?: boolean;
          }) => {
            let count = 0;
            for (const item of data) {
              if (rows.has(item.id) && skipDuplicates) continue;
              rows.set(item.id, { ...item });
              count += 1;
            }
            return { count };
          },
        ),
        findMany: vi.fn(async ({ where }: { where: { userId: string } }) => {
          return [...rows.values()]
            .filter((r) => r.userId === where.userId)
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        }),
        updateMany: vi.fn(
          async ({
            where,
            data,
          }: {
            where: { id?: string; userId: string; readAt: null };
            data: { readAt: Date };
          }) => {
            let count = 0;
            for (const row of rows.values()) {
              if (
                row.userId === where.userId &&
                row.readAt === null &&
                (where.id === undefined || row.id === where.id)
              ) {
                row.readAt = data.readAt;
                count += 1;
              }
            }
            return { count };
          },
        ),
        findFirst: vi.fn(async ({ where }: { where: { id: string; userId: string } }) => {
          const row = rows.get(where.id);
          return row && row.userId === where.userId ? row : null;
        }),
        create: vi.fn(
          async ({
            data,
          }: {
            data: {
              id: string;
              userId: string;
              type: string;
              title: string;
              body: string;
              actionUrl: string | null;
              readAt: Date | null;
            };
          }) => {
            const row = { ...data, createdAt: new Date() };
            rows.set(row.id, row);
            return row;
          },
        ),
      },
    } as unknown as PrismaClient;

    const repoA = createNotificationRepository(mockPrisma);
    const repoB = createNotificationRepository(mockPrisma);

    await Promise.all([repoA.seedForUser(USER_A), repoB.seedForUser(USER_A)]);
    expect(mockPrisma.notification.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true }),
    );
    expect((await repoB.listForUser(USER_A)).length).toBe(4);

    const emitted = await repoA.create({
      userId: USER_A,
      type: "journey_pass",
      title: "Digital VIP Pass Issued",
      body: "Pass ready.",
      actionUrl: "/journeys/starlit-romance",
    });

    const fromRepoB = await repoB.listForUser(USER_A);
    expect(fromRepoB.some((n) => n.id === emitted.id)).toBe(true);

    // Ownership check via repoB
    expect(await repoB.markAsRead(emitted.id, USER_B)).toBeNull();
    const read = await repoB.markAsRead(emitted.id, USER_A);
    expect(read?.readAt).not.toBeNull();
  });

  it("includes an onboarding journey pass in the seed", async () => {
    await repo.seedForUser(USER_A);
    const pass = (await repo.listForUser(USER_A)).find(
      (n) => n.type === "journey_pass" && n.title.toLowerCase().includes("journey pass"),
    );
    expect(pass).toBeDefined();
    expect(pass?.actionUrl).toContain("/journeys");
  });
});

// ── Service façade ───────────────────────────────────────────────────────────

describe("NotificationService", () => {
  it("creates the four onboarding and welcome notifications idempotently", async () => {
    await service.ensureOnboardingNotifications(USER_A);
    const first = await repo.listForUser(USER_A);
    expect(first).toHaveLength(4);
    expect(first.some((n) => n.title.includes("Welcome"))).toBe(true);
    expect(first.some((n) => n.type === "journey_pass")).toBe(true);

    await service.ensureOnboardingNotifications(USER_A);
    const second = await repo.listForUser(USER_A);
    expect(second).toHaveLength(4);
  });

  it("seeds on first read and returns matching unreadCount", async () => {
    const { notifications, unreadCount } = await service.getNotificationsForUser(USER_A);
    expect(notifications.length).toBeGreaterThan(0);
    expect(unreadCount).toBe(notifications.filter((n) => n.readAt === null).length);
  });

  it("supports all five notification types", async () => {
    const types = [
      "booking_confirmed",
      "journey_pass",
      "privilege_unlocked",
      "concierge_update",
      "system",
    ] as const;

    for (const type of types) {
      const created = await service.emitNotification({
        userId: USER_A,
        type,
        title: type,
        body: "",
      });
      expect(created.type).toBe(type);
    }
  });
});

// ── API Routes ───────────────────────────────────────────────────────────────

describe("Notification API routes", () => {
  it("awaits async service operations across GET, POST read, and POST read-all", async () => {
    vi.resetModules();

    const mockPrincipal = { userId: USER_A, email: "patron@lavivenzia.com", roles: ["TRAVELLER"] };
    const mockNotifications: Notification[] = [
      {
        id: "n-1",
        userId: USER_A,
        type: "journey_pass",
        title: "Pass",
        body: "Ready",
        actionUrl: "/journeys/starlit-romance",
        readAt: null,
        createdAt: new Date().toISOString(),
      },
    ];
    const mockService = {
      getNotificationsForUser: vi.fn(async () => ({
        notifications: mockNotifications,
        unreadCount: 1,
      })),
      markNotificationRead: vi.fn(async (id: string, userId: string) =>
        id === "n-1" && userId === USER_A
          ? { ...mockNotifications[0]!, readAt: new Date().toISOString() }
          : null,
      ),
      markAllNotificationsRead: vi.fn(async () => {}),
    };

    const assertSameOrigin = vi.fn(async () => {});
    vi.doMock("@/lib/env", () => ({
      env: { APP_URL: "http://localhost:3000" },
    }));
    vi.doMock("@/lib/logger", () => ({
      getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      withLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
    }));
    vi.doMock("@/lib/auth-context", () => ({
      assertSameOrigin,
      requirePrincipal: vi.fn(async () => mockPrincipal),
    }));
    vi.doMock("@/lib/container", () => ({
      getNotificationService: () => mockService,
    }));

    const { GET } = await import("@/app/api/v1/notifications/route");
    const { POST: postRead } = await import("@/app/api/v1/notifications/[id]/read/route");
    const { POST: postReadAll } = await import("@/app/api/v1/notifications/read-all/route");

    const listRes = await GET(new Request("http://localhost/api/v1/notifications"), undefined);
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({ notifications: mockNotifications, unreadCount: 1 });

    const readRes = await postRead(
      new Request("http://localhost/api/v1/notifications/n-1/read", { method: "POST" }),
      {
        params: Promise.resolve({ id: "n-1" }),
      },
    );
    expect(readRes.status).toBe(200);
    expect((await readRes.json()).notification.readAt).toBeTruthy();

    const missingRes = await postRead(
      new Request("http://localhost/api/v1/notifications/other/read", { method: "POST" }),
      {
        params: Promise.resolve({ id: "other" }),
      },
    );
    expect(missingRes.status).toBe(404);

    const readAllRes = await postReadAll(
      new Request("http://localhost/api/v1/notifications/read-all", { method: "POST" }),
      undefined,
    );
    expect(readAllRes.status).toBe(204);
    expect(mockService.markAllNotificationsRead).toHaveBeenCalledWith(USER_A);
    expect(assertSameOrigin).toHaveBeenCalledTimes(3);
  });

  it("rejects cross-origin POST read and read-all mutations before touching the database", async () => {
    vi.resetModules();

    const { ForbiddenError } = await import("@/lib/errors");
    const requirePrincipal = vi.fn();
    const markNotificationRead = vi.fn();
    const markAllNotificationsRead = vi.fn();

    vi.doMock("@/lib/env", () => ({
      env: { APP_URL: "http://localhost:3000" },
    }));
    vi.doMock("@/lib/logger", () => ({
      getLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
      withLogContext: (_ctx: unknown, fn: () => unknown) => fn(),
    }));
    vi.doMock("@/lib/auth-context", () => ({
      assertSameOrigin: vi.fn(async () => {
        throw new ForbiddenError("Cross-origin request rejected.");
      }),
      requirePrincipal,
    }));
    vi.doMock("@/lib/container", () => ({
      getNotificationService: () => ({ markNotificationRead, markAllNotificationsRead }),
    }));

    const { POST: postRead } = await import("@/app/api/v1/notifications/[id]/read/route");
    const { POST: postReadAll } = await import("@/app/api/v1/notifications/read-all/route");

    const readRes = await postRead(
      new Request("http://localhost/api/v1/notifications/n-1/read", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
      { params: Promise.resolve({ id: "n-1" }) },
    );
    expect(readRes.status).toBe(403);

    const readAllRes = await postReadAll(
      new Request("http://localhost/api/v1/notifications/read-all", {
        method: "POST",
        headers: { origin: "https://evil.example" },
      }),
      undefined,
    );
    expect(readAllRes.status).toBe(403);
    expect(requirePrincipal).not.toHaveBeenCalled();
    expect(markNotificationRead).not.toHaveBeenCalled();
    expect(markAllNotificationsRead).not.toHaveBeenCalled();
  });
});
