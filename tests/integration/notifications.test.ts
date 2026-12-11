import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { createNotificationRepository } from "@/adapters/persistence/prisma/notification-repositories";
import { SESSION_COOKIE } from "@/lib/auth-context";
import { prisma } from "@/lib/db";
import { env } from "@/lib/env";
import { issueSessionToken } from "@/modules/auth/session";
import { cleanupUsers, createTestUser, testDb } from "./helpers";

let activeSessionToken: string | null = null;

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === SESSION_COOKIE && activeSessionToken ? { value: activeSessionToken } : undefined,
  }),
  headers: async () => new Headers({ origin: env.APP_URL }),
}));

import { POST as postNotificationRead } from "@/app/api/v1/notifications/[id]/read/route";

/**
 * PostgreSQL integration tests for the LA-17 / LA-22 notification system.
 *
 * Exercises the real Prisma notification repository, PostgreSQL schema
 * constraints (ON DELETE CASCADE, skipDuplicates), and the Next.js API route
 * authenticated via a real persisted session.
 */

afterEach(async () => {
  activeSessionToken = null;
  await cleanupUsers();
});

afterAll(async () => {
  await Promise.all([testDb.$disconnect(), prisma.$disconnect()]);
});

describe("notifications PostgreSQL integration", () => {
  it("persists created notifications across separate repository instances", async () => {
    const user = await createTestUser();
    const writerRepo = createNotificationRepository(testDb);
    const readerRepo = createNotificationRepository(testDb);

    const created = await writerRepo.create({
      userId: user.id,
      type: "booking_confirmed",
      title: "Booking Confirmed: Effingut",
      body: "Your table is reserved for 8:00 PM.",
      actionUrl: "/bookings/test-booking",
    });

    const persisted = await readerRepo.listForUser(user.id);
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      id: created.id,
      userId: user.id,
      type: "booking_confirmed",
      title: "Booking Confirmed: Effingut",
      body: "Your table is reserved for 8:00 PM.",
      actionUrl: "/bookings/test-booking",
      readAt: null,
    });

    const unreadCount = await readerRepo.getUnreadCount(user.id);
    expect(unreadCount).toBe(1);
  });

  it("cascades notification deletion when the owning user is deleted", async () => {
    const user = await createTestUser();
    const repo = createNotificationRepository(testDb);

    await repo.create({
      userId: user.id,
      type: "system",
      title: "Welcome to the Patron Circle",
      body: "Membership active.",
    });

    expect(await testDb.notification.count({ where: { userId: user.id } })).toBe(1);

    await testDb.user.delete({ where: { id: user.id } });

    expect(await testDb.notification.count({ where: { userId: user.id } })).toBe(0);
  });

  it("handles concurrent seedForUser calls without duplicate-key failures", async () => {
    const user = await createTestUser();
    const repo = createNotificationRepository(testDb);

    await Promise.all(Array.from({ length: 8 }, () => repo.seedForUser(user.id)));

    const rows = await testDb.notification.findMany({
      where: { userId: user.id },
      orderBy: { id: "asc" },
    });

    const sanitizedUserId = user.id.replace(/[^a-z0-9]/gi, "");
    expect(rows).toHaveLength(4);
    expect(rows.map((row) => row.id)).toEqual([
      `seed-${sanitizedUserId}-0`,
      `seed-${sanitizedUserId}-1`,
      `seed-${sanitizedUserId}-2`,
      `seed-${sanitizedUserId}-3`,
    ]);
  });

  it("returns HTTP 404 when User B attempts to mark User A's notification as read", async () => {
    const userA = await createTestUser();
    const userB = await createTestUser();

    const repo = createNotificationRepository(testDb);
    const notification = await repo.create({
      userId: userA.id,
      type: "privilege_unlocked",
      title: "Private Lounge Access",
      body: "Reserved for User A only.",
    });

    const { token, tokenHash } = issueSessionToken();
    await testDb.session.create({
      data: {
        userId: userB.id,
        tokenHash,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    activeSessionToken = token;

    const response = await postNotificationRead(
      new Request(`${env.APP_URL}/api/v1/notifications/${notification.id}/read`, {
        method: "POST",
        headers: { origin: env.APP_URL },
      }),
      { params: Promise.resolve({ id: notification.id }) },
    );

    expect(response.status).toBe(404);

    const stored = await testDb.notification.findUniqueOrThrow({
      where: { id: notification.id },
    });
    expect(stored.readAt).toBeNull();
  });
});
