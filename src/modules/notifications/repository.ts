import { randomUUID } from "node:crypto";
import { buildSeedNotifications } from "./seeds";
import type { CreateNotificationParams, Notification, NotificationRepository } from "./types";

/**
 * In-memory notification repository.
 *
 * Used during unit tests and as an isolated fallback when no database is
 * wired. Production runtime uses the Prisma adapter in
 * `src/adapters/persistence/prisma/notification-repositories.ts`.
 */
export function createInMemoryNotificationRepository(
  backingStore: Map<string, Notification> = new Map<string, Notification>(),
): NotificationRepository {
  return {
    async seedForUser(userId) {
      const existing = [...backingStore.values()].filter((n) => n.userId === userId);
      if (existing.length > 0) return;

      for (const seed of buildSeedNotifications(userId)) {
        if (!backingStore.has(seed.id)) {
          backingStore.set(seed.id, seed);
        }
      }
    },

    async listForUser(userId) {
      return [...backingStore.values()]
        .filter((n) => n.userId === userId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },

    async getUnreadCount(userId) {
      return [...backingStore.values()].filter((n) => n.userId === userId && n.readAt === null)
        .length;
    },

    async markAsRead(notificationId, userId) {
      const existing = backingStore.get(notificationId);
      if (!existing || existing.userId !== userId) return null;
      if (existing.readAt !== null) return existing;

      const updated: Notification = { ...existing, readAt: new Date().toISOString() };
      backingStore.set(notificationId, updated);
      return updated;
    },

    async markAllAsRead(userId) {
      const now = new Date().toISOString();
      for (const [id, n] of backingStore.entries()) {
        if (n.userId === userId && n.readAt === null) {
          backingStore.set(id, { ...n, readAt: now });
        }
      }
    },

    async create(params: CreateNotificationParams) {
      const id = randomUUID();
      const notification: Notification = {
        id,
        userId: params.userId,
        type: params.type,
        title: params.title,
        body: params.body,
        ...(params.actionUrl !== undefined ? { actionUrl: params.actionUrl } : {}),
        readAt: null,
        createdAt: new Date().toISOString(),
      };
      backingStore.set(id, notification);
      return notification;
    },
  };
}
