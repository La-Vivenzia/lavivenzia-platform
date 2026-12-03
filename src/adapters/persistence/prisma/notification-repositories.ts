import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@/lib/db";
import { buildSeedNotifications } from "@/modules/notifications/seeds";
import type {
  CreateNotificationParams,
  Notification,
  NotificationRepository,
  NotificationType,
} from "@/modules/notifications/types";

interface NotificationRow {
  readonly id: string;
  readonly userId: string;
  readonly type: string;
  readonly title: string;
  readonly body: string;
  readonly actionUrl: string | null;
  readonly readAt: Date | null;
  readonly createdAt: Date;
}

const NOTIFICATION_TYPE_MAP = new Map<string, NotificationType>([
  ["booking_confirmed", "booking_confirmed"],
  ["journey_pass", "journey_pass"],
  ["privilege_unlocked", "privilege_unlocked"],
  ["concierge_update", "concierge_update"],
  ["system", "system"],
]);

function parseNotificationType(value: string): NotificationType {
  return NOTIFICATION_TYPE_MAP.get(value) ?? "system";
}

function toDomain(row: NotificationRow): Notification {
  return {
    id: row.id,
    userId: row.userId,
    type: parseNotificationType(row.type),
    title: row.title,
    body: row.body,
    ...(row.actionUrl !== null ? { actionUrl: row.actionUrl } : {}),
    readAt: row.readAt ? row.readAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Prisma-backed notification repository.
 *
 * Persists notifications and read timestamps in PostgreSQL (`notifications` table)
 * so state survives server restarts and stays consistent across instances.
 */
export function createNotificationRepository(prisma: PrismaClient): NotificationRepository {
  return {
    async seedForUser(userId) {
      const existingCount = await prisma.notification.count({ where: { userId } });
      if (existingCount > 0) return;

      const seeds = buildSeedNotifications(userId);
      await prisma.notification.createMany({
        data: seeds.map((seed) => ({
          id: seed.id,
          userId: seed.userId,
          type: seed.type,
          title: seed.title,
          body: seed.body,
          actionUrl: seed.actionUrl ?? null,
          readAt: null,
          createdAt: new Date(seed.createdAt),
        })),
        skipDuplicates: true,
      });
    },

    async listForUser(userId) {
      const rows = await prisma.notification.findMany({
        where: { userId },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
      return rows.map(toDomain);
    },

    async getUnreadCount(userId) {
      return prisma.notification.count({
        where: { userId, readAt: null },
      });
    },

    async markAsRead(notificationId, userId) {
      await prisma.notification.updateMany({
        where: { id: notificationId, userId, readAt: null },
        data: { readAt: new Date() },
      });

      const row = await prisma.notification.findFirst({
        where: { id: notificationId, userId },
      });
      return row ? toDomain(row) : null;
    },

    async markAllAsRead(userId) {
      await prisma.notification.updateMany({
        where: { userId, readAt: null },
        data: { readAt: new Date() },
      });
    },

    async create(params: CreateNotificationParams) {
      const row = await prisma.notification.create({
        data: {
          id: randomUUID(),
          userId: params.userId,
          type: params.type,
          title: params.title,
          body: params.body,
          actionUrl: params.actionUrl ?? null,
          readAt: null,
        },
      });
      return toDomain(row);
    },
  };
}
