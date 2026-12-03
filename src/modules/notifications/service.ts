/**
 * Notification service — the domain boundary.
 *
 * Route handlers and other services call `NotificationService` via the
 * composition root (`getNotificationService()`). Nothing outside the adapter
 * layer imports Prisma directly.
 */

import type { CreateNotificationParams, Notification, NotificationRepository } from "./types";

export type {
  Notification,
  CreateNotificationParams,
  NotificationRepository,
  NotificationType,
} from "./types";

export interface NotificationList {
  readonly notifications: readonly Notification[];
  readonly unreadCount: number;
}

export class NotificationService {
  readonly #repository: NotificationRepository;

  constructor(deps: { readonly repository: NotificationRepository }) {
    this.#repository = deps.repository;
  }

  /**
   * Return all notifications for a patron, seeding the inbox if it is empty.
   *
   * The seed is applied here rather than in a middleware or sign-in hook because
   * the first read is the natural moment to materialise it — it is lazy, and it
   * works whether the patron registered via OTP, password or OAuth.
   */
  async getNotificationsForUser(userId: string): Promise<NotificationList> {
    await this.#repository.seedForUser(userId);
    const [notifications, unreadCount] = await Promise.all([
      this.#repository.listForUser(userId),
      this.#repository.getUnreadCount(userId),
    ]);
    return { notifications, unreadCount };
  }

  /**
   * Automatically ensure welcome notification and onboarding/Journey Pass
   * experience are seeded for a patron on registration or sign-in (LA-22).
   */
  async ensureOnboardingNotifications(userId: string): Promise<void> {
    await this.#repository.seedForUser(userId);
  }

  async markNotificationRead(notificationId: string, userId: string): Promise<Notification | null> {
    return this.#repository.markAsRead(notificationId, userId);
  }

  async markAllNotificationsRead(userId: string): Promise<void> {
    await this.#repository.markAllAsRead(userId);
  }

  /**
   * Emit a notification from elsewhere in the domain (booking confirm, journey
   * pass issuance, privilege unlock, etc.).
   */
  async emitNotification(params: CreateNotificationParams): Promise<Notification> {
    return this.#repository.create(params);
  }
}
