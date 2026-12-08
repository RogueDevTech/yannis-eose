import { Injectable, Inject, Logger } from '@nestjs/common';
import { TRPCError } from '@trpc/server';
import { Cron } from '@nestjs/schedule';
import { eq, and, desc, count, inArray, isNull, or, gte, lte, lt, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import sgMail from '@sendgrid/mail';
import { db as schema, SYSTEM_ACTOR_ID } from '@yannis/shared';
import type {
  ListNotificationsInput,
  MarkNotificationsReadInput,
  CreateNotificationInput,
  SavePushSubscriptionInput,
  RemovePushSubscriptionInput,
  BroadcastPushInput,
  GetPushDeliveryLogInput,
  UpdateAutomationRuleInput,
  CreateAutomationRuleInput,
} from '@yannis/shared';
import {
  MANDATORY_EMAIL_TYPES,
  CONFIGURABLE_EMAIL_TYPES,
  NOTIFICATION_EMAIL_CONFIG_KEY,
} from '@yannis/shared';
import type { NotificationPreferences } from '@yannis/shared';
import { DRIZZLE } from '../database/database.module';
import { withActor } from '../common/db/with-actor';
import { EventsService } from '../events/events.service';
import { SettingsService } from '../settings/settings.service';
import { CacheService } from '../common/cache/cache.service';
import type webPushType from 'web-push';
import { Exclusive } from '../common/jobs/run-exclusive';

// Lazy-loaded web-push — avoids CJS interop issues at startup
let webpush: typeof webPushType | null = null;

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly sendgridConfigured: boolean;
  /** Lazily resolves when web-push is loaded and VAPID is applied (or false if disabled / failed). */
  private webPushReady: Promise<boolean> | null = null;

  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    private readonly events: EventsService,
    private readonly settings: SettingsService,
    private readonly cache: CacheService,
  ) {
    const apiKey = process.env['SENDGRID_API_KEY'];
    if (apiKey) {
      sgMail.setApiKey(apiKey);
      this.sendgridConfigured = true;
      this.logger.log('SendGrid configured');
    } else {
      this.sendgridConfigured = false;
      this.logger.warn('SENDGRID_API_KEY not set — email sending disabled');
    }

    const vapidPublic = process.env['VAPID_PUBLIC_KEY']?.trim();
    const vapidPrivate = process.env['VAPID_PRIVATE_KEY']?.trim();
    if (!vapidPublic || !vapidPrivate) {
      this.logger.warn(
        '════════════════════════════════════════════════════════════════\n' +
          '  WEB PUSH DISABLED — VAPID keys not set\n' +
          '  VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY are missing from the API env.\n' +
          '  In-app notifications still work; PWA push delivery does not.\n' +
          '  Generate keys: `npx web-push generate-vapid-keys` (run once, share with web app).\n' +
          '════════════════════════════════════════════════════════════════',
      );
    } else {
      // Cheap format sanity check — catches typos / truncated keys at boot
      // instead of waiting for the first sendNotification to throw. VAPID
      // public keys are exactly 65 bytes base64url-encoded (≈87 chars);
      // private keys are 32 bytes (≈43 chars). We only warn here so a
      // mis-formatted key still goes through web-push's own validation in
      // getWebPushReady() — but the warning gives operators an obvious
      // pointer when the eager init below logs a setVapidDetails error.
      const looksLikePublic = vapidPublic.length >= 80 && vapidPublic.length <= 100;
      const looksLikePrivate = vapidPrivate.length >= 40 && vapidPrivate.length <= 50;
      if (!looksLikePublic || !looksLikePrivate) {
        this.logger.warn(
          `VAPID keys present but length looks off (public=${vapidPublic.length}, private=${vapidPrivate.length}). ` +
            'Expected public ~87 chars / private ~43 chars (base64url). Web-push may reject at runtime.',
        );
      }
      // Eager-init so any setVapidDetails error from web-push surfaces at
      // boot rather than on the first user's first push. Fire-and-forget —
      // getWebPushReady() caches the promise + logs on success / failure.
      void this.getWebPushReady();
    }
  }

  /**
   * Ensures web-push is loaded and VAPID configured. Safe to call from every sendPush — deduped.
   */
  private getWebPushReady(): Promise<boolean> {
    if (this.webPushReady) {
      return this.webPushReady;
    }

    const vapidPublic = process.env['VAPID_PUBLIC_KEY'];
    const vapidPrivate = process.env['VAPID_PRIVATE_KEY'];
    const vapidSubject = process.env['VAPID_SUBJECT'] ?? 'mailto:admin@yannis.com';

    if (!vapidPublic || !vapidPrivate) {
      this.webPushReady = Promise.resolve(false);
      return this.webPushReady;
    }

    this.webPushReady = import('web-push')
      .then((mod) => {
        webpush = (mod.default ?? mod) as typeof webPushType;
        webpush.setVapidDetails(vapidSubject, vapidPublic, vapidPrivate);
        this.logger.log('web-push VAPID configured');
        return true;
      })
      .catch((err) => {
        this.logger.warn(`web-push failed to load — push notifications disabled: ${err}`);
        return false;
      });

    return this.webPushReady;
  }

  // ============================================================
  // EMAIL METHODS (UNCHANGED)
  // ============================================================

  /**
   * Send an email via SendGrid.
   * Non-blocking — logs errors but doesn't throw (email is best-effort).
   */
  async sendEmail(opts: {
    to: string;
    subject: string;
    html: string;
    text?: string;
  }): Promise<boolean> {
    if (!this.sendgridConfigured) {
      this.logger.warn(`Email not sent (SendGrid not configured): ${opts.subject} → ${opts.to}`);
      return false;
    }

    try {
      // Outbound-only: force replies to an unmonitored no-reply address so staff
      // replies never land in the real "from" inbox. Hardcoded (not env) so the
      // reply-to is guaranteed regardless of deployment config. The Bricklage
      // SendGrid identity must never surface to users — the display name stays
      // "Yannis". Auto-Submitted is the RFC 3834 signal that this is a
      // machine-generated message and should not be auto-replied to.
      await sgMail.send({
        to: opts.to,
        from: {
          email: process.env['SENDGRID_FROM_EMAIL'] ?? 'noreply@yannis.com',
          name: 'Yannis',
        },
        replyTo: {
          email: 'noreply@bricklage.com',
          name: 'Yannis',
        },
        subject: opts.subject,
        html: opts.html,
        text: opts.text,
        headers: {
          'Auto-Submitted': 'auto-generated',
          'X-Auto-Response-Suppress': 'All',
        },
      });
      this.logger.log(`Email sent: ${opts.subject} → ${opts.to}`);
      return true;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const hint =
        msg.includes('ENOTFOUND') || msg.includes('getaddrinfo')
          ? ' (DNS could not resolve api.sendgrid.com — check network/VPN/DNS; axios respects HTTPS_PROXY if set)'
          : '';
      this.logger.error(`Failed to send email to ${opts.to}: ${error}${hint}`);
      return false;
    }
  }

  /**
   * Send a staff invite email with login credentials.
   */
  async sendInviteEmail(opts: {
    to: string;
    name: string;
    role: string;
    password: string;
    loginUrl: string;
  }): Promise<boolean> {
    const roleName = opts.role
      .split('_')
      .map((w) => w.charAt(0) + w.slice(1).toLowerCase())
      .join(' ');

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 32px 0;">
        <div style="background: #1565C0; padding: 24px 32px; border-radius: 12px 12px 0 0;">
          <h1 style="color: #fff; margin: 0; font-size: 22px;">Welcome to Yannis EOSE</h1>
        </div>
        <div style="background: #ffffff; padding: 32px; border: 1px solid #e5e7eb; border-top: none; border-radius: 0 0 12px 12px;">
          <p style="color: #374151; font-size: 15px; line-height: 1.6; margin: 0 0 16px;">
            Hi <strong>${opts.name}</strong>,
          </p>
          <p style="color: #374151; font-size: 15px; line-height: 1.6; margin: 0 0 24px;">
            You've been added to Yannis EOSE as <strong>${roleName}</strong>. Use the credentials below to sign in:
          </p>
          <div style="background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 20px; margin: 0 0 24px;">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="color: #6b7280; font-size: 13px; padding: 4px 0;">Email</td>
                <td style="color: #111827; font-size: 14px; font-weight: 600; padding: 4px 0; text-align: right;">${opts.to}</td>
              </tr>
              <tr>
                <td style="color: #6b7280; font-size: 13px; padding: 4px 0;">Password</td>
                <td style="color: #111827; font-size: 14px; font-weight: 600; padding: 4px 0; text-align: right; font-family: monospace;">${opts.password}</td>
              </tr>
            </table>
          </div>
          <a href="${opts.loginUrl}" style="display: block; text-align: center; background: #1565C0; color: #fff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 600;">
            Sign In Now
          </a>
          <p style="color: #9ca3af; font-size: 12px; line-height: 1.5; margin: 24px 0 0; text-align: center;">
            Please change your password after your first login.
          </p>
        </div>
      </div>
    `;

    const text = `Welcome to Yannis EOSE!\n\nHi ${opts.name},\n\nYou've been added as ${roleName}.\n\nEmail: ${opts.to}\nPassword: ${opts.password}\n\nSign in at: ${opts.loginUrl}\n\nPlease change your password after your first login.`;

    return this.sendEmail({
      to: opts.to,
      subject: `You're invited to Yannis EOSE — Your login credentials`,
      html,
      text,
    });
  }

  /**
   * Create notifications for all ACTIVE users with a given role.
   * Fan-out runs in parallel per user. Prefer `enqueueCreateForRole` on request paths so HTTP latency
   * is not tied to DB insert + push for every recipient.
   *
   * When `groupId` is provided, only users with a branch membership in that
   * company group receive the notification, and `groupId` is auto-stamped into
   * the notification data so the list filter can isolate per-company.
   */
  async createForRole(
    role: (typeof schema.users.$inferSelect)['role'],
    input: Omit<CreateNotificationInput, 'userId'>,
    groupId?: string | null,
  ): Promise<void> {
    // SUPPORT users receive every notification that SUPER_ADMIN gets —
    // they need full visibility for support operations.
    const roles = role === 'SUPER_ADMIN'
      ? [role, 'SUPPORT' as typeof role]
      : [role];

    // BRANCH-LEVEL SCOPE — a user is notified about the branches they are
    // assigned to, not about every branch of a company they happen to hold one
    // branch in. Company-level scoping was too coarse: a user with a single
    // branch in a company received that company's entire order flow.
    //
    // Users legitimately span companies (deliberate, per the CEO), so company
    // membership cannot be the unit of scope — the branch must be.
    const notificationBranchId = await this.resolveBranchId(
      (input.data as Record<string, unknown> | null | undefined) ?? null,
    );
    if (notificationBranchId) {
      const branchRows = await this.db
        .selectDistinct({ id: schema.users.id })
        .from(schema.users)
        .innerJoin(schema.userBranches, eq(schema.userBranches.userId, schema.users.id))
        .where(
          and(
            inArray(schema.users.role, roles),
            eq(schema.users.status, 'ACTIVE'),
            eq(schema.userBranches.branchId, notificationBranchId),
          ),
        );

      // Stamp the company too, so the list filter still isolates per-company.
      const [bRow] = await this.db
        .select({ groupId: schema.branches.groupId })
        .from(schema.branches)
        .where(eq(schema.branches.id, notificationBranchId))
        .limit(1);
      const stampGroupId = groupId ?? bRow?.groupId ?? null;

      const branchScopedInput = stampGroupId
        ? { ...input, data: { ...(input.data as Record<string, unknown> ?? {}), groupId: stampGroupId } }
        : input;

      await Promise.all(
        branchRows.map(async (row) => {
          try {
            await this.create({ ...branchScopedInput, userId: row.id });
          } catch (err) {
            this.logger.warn(`Failed to create notification for user ${row.id}: ${err}`);
          }
        }),
      );
      return;
    }

    let rows: { id: string }[];

    if (groupId) {
      // Scope to users who have at least one branch in this company group.
      rows = await this.db
        .selectDistinct({ id: schema.users.id })
        .from(schema.users)
        .innerJoin(schema.userBranches, eq(schema.userBranches.userId, schema.users.id))
        .innerJoin(schema.branches, eq(schema.branches.id, schema.userBranches.branchId))
        .where(
          and(
            inArray(schema.users.role, roles),
            eq(schema.users.status, 'ACTIVE'),
            eq(schema.branches.groupId, groupId),
          ),
        );
    } else {
      // No explicit groupId — derive the company from the payload rather than
      // fanning out org-wide. 29 of 31 call sites omit the argument, so an
      // unscoped fan-out here notified EVERY holder of a role in EVERY company:
      // a Head of CS in one company was pushed every new order from all of them.
      //
      // The read-side filter does not save us. Socket emit and web push both
      // fire inside create(), before any list filter runs, so the wrong
      // company's phone buzzes regardless of what the in-app list later hides.
      const derivedGroupId = await this.resolveGroupId(
        (input.data as Record<string, unknown> | null | undefined) ?? null,
      );

      if (derivedGroupId) {
        rows = await this.db
          .selectDistinct({ id: schema.users.id })
          .from(schema.users)
          .innerJoin(schema.userBranches, eq(schema.userBranches.userId, schema.users.id))
          .innerJoin(schema.branches, eq(schema.branches.id, schema.userBranches.branchId))
          .where(
            and(
              inArray(schema.users.role, roles),
              eq(schema.users.status, 'ACTIVE'),
              eq(schema.branches.groupId, derivedGroupId),
            ),
          );
        // Stamp it so the list filter isolates this row too.
        groupId = derivedGroupId;
      } else {
        // Genuinely company-less (account/security alerts, system notices).
        // These stay org-wide by design.
        rows = await this.db
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(
            and(
              inArray(schema.users.role, roles),
              eq(schema.users.status, 'ACTIVE'),
            ),
          );
      }
    }

    // Auto-stamp groupId into notification data so the list filter can isolate.
    const enrichedInput = groupId
      ? { ...input, data: { ...(input.data as Record<string, unknown> ?? {}), groupId } }
      : input;

    await Promise.all(
      rows.map(async (row) => {
        try {
          await this.create({ ...enrichedInput, userId: row.id });
        } catch (err) {
          this.logger.warn(`Failed to create notification for user ${row.id}: ${err}`);
        }
      }),
    );
  }

  /**
   * Create notifications for ACTIVE users at a specific logistics location
   * (TPL_MANAGER, TPL_RIDER with that logisticsLocationId).
   */
  async createForLocation(
    locationId: string,
    input: Omit<CreateNotificationInput, 'userId'>,
  ): Promise<void> {
    const rows = await this.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(
        and(
          eq(schema.users.logisticsLocationId, locationId),
          eq(schema.users.status, 'ACTIVE'),
        ),
      );

    await Promise.all(
      rows.map(async (row) => {
        try {
          await this.create({ ...input, userId: row.id });
        } catch (err) {
          this.logger.warn(`Failed to create notification for user ${row.id}: ${err}`);
        }
      }),
    );
  }

  /**
   * Single-recipient in-app (+ push) notification without blocking the caller.
   */
  enqueueCreate(input: CreateNotificationInput): void {
    void this.create(input).catch((err: unknown) => {
      this.logger.warn(
        `enqueueCreate failed user=${input.userId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /**
   * Fire-and-forget role fan-out (`createForRole`). Use from orders / inventory / cart / payment code paths
   * so request latency is not tied to N sequential `create()` calls. Errors are logged only.
   *
   * Pass `groupId` to scope recipients to a single company group and auto-stamp
   * the notification for per-company isolation.
   */
  enqueueCreateForRole(
    role: (typeof schema.users.$inferSelect)['role'],
    input: Omit<CreateNotificationInput, 'userId'>,
    groupId?: string | null,
  ): void {
    void this.createForRole(role, input, groupId).catch((err: unknown) => {
      this.logger.warn(
        `createForRole(${role}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /**
   * Fire-and-forget location fan-out (`createForLocation`). Same rationale as `enqueueCreateForRole`.
   */
  enqueueCreateForLocation(locationId: string, input: Omit<CreateNotificationInput, 'userId'>): void {
    void this.createForLocation(locationId, input).catch((err: unknown) => {
      this.logger.warn(
        `createForLocation(${locationId}) failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /**
   * Check if email should be sent for this notification type.
   * Mandatory types always return true; configurable types check settings.
   */
  private async shouldSendEmailForType(type: string): Promise<boolean> {
    if ((MANDATORY_EMAIL_TYPES as readonly string[]).includes(type)) {
      return true;
    }
    if (!(CONFIGURABLE_EMAIL_TYPES as readonly string[]).includes(type)) {
      return false;
    }
    const config = await this.settings.get(NOTIFICATION_EMAIL_CONFIG_KEY);
    const enabledTypes = config?.['enabledTypes'] as Record<string, boolean> | undefined;
    return enabledTypes?.[type] === true;
  }

  /**
   * Send notification email to user. Non-blocking — best-effort.
   */
  private async sendNotificationEmail(
    userId: string,
    type: string,
    title: string,
    body: string | null,
    data: Record<string, unknown> | null,
  ): Promise<void> {
    const userRows = await this.db
      .select({ email: schema.users.email, name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);

    const user = userRows[0];
    if (!user?.email) return;

    const appUrl = process.env['APP_URL'] ?? 'http://localhost:4001';
    const linkPath = this.getLinkPathForType(type, data);
    const link = linkPath ? `${appUrl}${linkPath}` : appUrl;

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 520px; margin: 0 auto; padding: 32px 0;">
        <div style="background: #1565C0; padding: 24px 32px; border-radius: 12px 12px 0 0;">
          <h1 style="color: #fff; margin: 0; font-size: 22px;">Yannis EOSE</h1>
        </div>
        <div style="background: #ffffff; padding: 32px; border: 1px solid #e5e7eb; border-top: none; border-radius: 0 0 12px 12px;">
          <p style="color: #374151; font-size: 15px; line-height: 1.6; margin: 0 0 16px;">
            Hi${user.name ? ` ${user.name}` : ''},
          </p>
          <p style="color: #374151; font-size: 15px; line-height: 1.6; margin: 0 0 16px;">
            <strong>${title}</strong>
          </p>
          ${body ? `<p style="color: #6b7280; font-size: 14px; line-height: 1.6; margin: 0 0 24px;">${body}</p>` : ''}
          <a href="${link}" style="display: inline-block; background: #1565C0; color: #fff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-size: 14px; font-weight: 600;">
            View in Dashboard
          </a>
        </div>
      </div>
    `;

    const text = `${title}\n\n${body ?? ''}\n\nView: ${link}`;

    await this.sendEmail({
      to: user.email,
      subject: `Yannis EOSE — ${title}`,
      html,
      text,
    });
  }

  /** Map notification type + data to deep link path */
  private getLinkPathForType(type: string, data: Record<string, unknown> | null): string | null {
    // Account alerts: open notification center (role-agnostic hub)
    if (type === 'account:updated' || type === 'account:security') {
      return '/admin/notifications';
    }
    if (!data) return '/admin';
    if (data['permissionRequestKind'] === 'order_line_price') return '/admin/permission-requests';
    if (data['permissionRequestKind'] === 'order_deletion') return '/admin/permission-requests';
    if (data['orderId']) return `/admin/orders/${data['orderId']}`;
    if (data['requestId'] && type === 'approval:email_change') {
      return data['userId'] ? `/hr/users/${data['userId']}` : '/hr/users';
    }
    if (data['fundingId'] || (data['requesterId'] && type === 'funding:request')) return '/admin/marketing/funding';
    if (data['requestId'] && (type === 'funding:approved' || type === 'funding:rejected')) return '/admin/marketing/funding';
    if (type.startsWith('mb_fund_transfer:')) {
      return type === 'mb_fund_transfer:pending'
        ? '/admin/marketing/funding?section=peer&direction=pending_approval'
        : '/admin/marketing/funding?section=peer';
    }
    if (data['transferId']) {
      // Approval-flow types (pending / approved / rejected) live on the dedicated
      // transfers page where the action buttons render. Legacy / verify / shrinkage
      // types still land on the inventory page.
      if (
        type === 'inventory:transfer_pending_approval' ||
        type === 'inventory:transfer_approved' ||
        type === 'inventory:transfer_rejected'
      ) {
        return `/admin/transfers?status=PENDING&transferId=${String(data['transferId'])}`;
      }
      return '/admin/inventory';
    }
    if (data['payoutId']) return '/admin/hr';
    if (data['batchId'] && type.startsWith('hr:batch_')) return `/hr/payroll?batchId=${data['batchId']}`;
    if (type === 'hr:onboarding_changes_requested' || type === 'hr:onboarding_approved') {
      return '/admin/onboarding';
    }
    if (type === 'hr:onboarding_submitted' && data['userId']) {
      return `/hr/users/${data['userId']}/onboarding`;
    }
    return '/admin';
  }

  /**
   * Check if the recipient has opted out of this notification type.
   * Mandatory (action-required) types ignore the user preference. Missing key /
   * empty map = enabled. Returns true when delivery should be skipped entirely.
   */
  private async isUserOptedOut(userId: string, type: string): Promise<boolean> {
    if ((MANDATORY_EMAIL_TYPES as readonly string[]).includes(type)) {
      return false;
    }
    const [row] = await this.db
      .select({ prefs: schema.users.notificationPreferences })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    const prefs = (row?.prefs as NotificationPreferences | null) ?? null;
    return prefs?.[type] === false;
  }

  /**
   * Create a notification and push it via Socket.io in real-time.
   * Sends email if configured for this notification type.
   * Also fires a web push notification (non-blocking, fire-and-forget).
   *
   * Per-user opt-out: if the recipient has set
   * `users.notification_preferences[type] = false`, the entire fan-out is skipped
   * (no DB row, no socket emit, no push, no email). Mandatory types ignore this.
   */
  async create(input: CreateNotificationInput) {
    if (await this.isUserOptedOut(input.userId, input.type)) {
      // Silent drops here are how "I should have 40 notifications, I see 2" happens
      // in practice: a user toggled a type off in Settings → Notifications, then every
      // future notification of that type is skipped (no DB row, no socket, no push, no
      // email). Mandatory types bypass opt-out, so this only fires for opted-out types.
      // Log it (warn-level) so operators have a paper trail without grepping the prefs.
      this.logger.warn(
        `notification:dropped (user opted out) — userId=${input.userId} type=${input.type} title="${input.title}"`,
      );
      return null;
    }

    // Recurring reminders: skip when an identical one already exists for this
    // user. The ad-spend sweep re-fires every 10 minutes for four hours, so
    // without this it wrote 30 duplicate rows per media buyer per night.
    if (input.dedupeKey) {
      const [dupe] = await this.db
        .select({ id: schema.notifications.id })
        .from(schema.notifications)
        .where(
          and(
            eq(schema.notifications.userId, input.userId),
            eq(schema.notifications.type, input.type),
            sql`${schema.notifications.data}->>'dedupeKey' = ${input.dedupeKey}`,
          ),
        )
        .limit(1);
      if (dupe) return null;
    }

    // Auto-resolve branch_id for company scoping
    const branchId = await this.resolveBranchId(
      (input.data as Record<string, unknown> | null | undefined) ?? null,
    );

    // Persist the key alongside the payload so the check above can see it.
    const dataWithKey = input.dedupeKey
      ? { ...(input.data as Record<string, unknown> ?? {}), dedupeKey: input.dedupeKey }
      : input.data ?? null;

    const rows = await this.db
      .insert(schema.notifications)
      .values({
        userId: input.userId,
        type: input.type,
        title: input.title,
        body: input.body ?? null,
        data: dataWithKey,
        branchId,
      })
      .returning();

    const notification = rows[0];
    if (notification) {
      // Push real-time notification to the user (serialize so client gets plain JSON, e.g. createdAt as string)
      const payload = {
        id: notification.id,
        userId: notification.userId,
        type: notification.type,
        title: notification.title,
        body: notification.body,
        data: notification.data,
        read: notification.read,
        createdAt:
          notification.createdAt instanceof Date
            ? notification.createdAt.toISOString()
            : String(notification.createdAt ?? ''),
      };
      this.events.emitToUser(input.userId, 'notification:new', payload);
      if (process.env['LOG_NOTIFICATIONS'] === '1') {
        this.logger.log(
          `notification:new emitted for user=${input.userId} orderId=${(notification.data as Record<string, unknown>)?.orderId ?? 'n/a'}`,
        );
      }

      // Send email if configured (mandatory types always; configurable per settings)
      this.shouldSendEmailForType(input.type)
        .then((send) => {
          if (send) {
            return this.sendNotificationEmail(
              input.userId,
              input.type,
              input.title,
              input.body ?? null,
              (input.data as Record<string, unknown>) ?? null,
            );
          }
        })
        .catch((err) => this.logger.warn(`Notification email check/send failed: ${err}`));

      // Fire web push (non-blocking — mirror trigger)
      const appUrl = process.env['APP_URL'] ?? 'http://localhost:4001';
      const linkPath = this.getLinkPathForType(
        input.type,
        (input.data as Record<string, unknown>) ?? null,
      );
      this.sendPush(
        input.userId,
        {
          title: input.title,
          body: input.body ?? '',
          url: linkPath ? `${appUrl}${linkPath}` : appUrl,
        },
        { triggerType: 'MIRROR' },
      ).catch((err) => this.logger.warn(`Mirror web push failed for user ${input.userId}: ${err}`));
    }

    // Invalidate this user's notification list cache so next request is fresh
    this.cache.delPattern(`cache:notif:${input.userId}:*`).catch(() => undefined);

    return notification;
  }

  /**
   * List notifications for a user with optional unread filter.
   */
  /** Cache key for a user's notification list page. */
  private notifListCacheKey(userId: string, input: ListNotificationsInput): string {
    return `cache:notif:${userId}:p${input.page}:l${input.limit}:u${input.unreadOnly ? '1' : '0'}`;
  }

  /**
   * Company-group isolation predicates for the notification feed.
   *
   * Uses the indexed `branch_id` column for efficient filtering. Notifications
   * with NULL branch_id are considered global (visible in all companies).
   *
   * Additionally checks `data->>'groupId'` for inventory/logistics alerts that
   * are stamped with a company group but no specific branch.
   */
  private groupIsolationClauses(
    effectiveBranchIds?: string[] | null,
    activeGroupId?: string | null,
  ): SQL[] {
    const clauses: SQL[] = [];
    if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      const inList = sql.join(effectiveBranchIds.map((id) => sql`${id}`), sql`, `);
      // Strict company isolation: only show notifications that belong to the
      // active company's branches. Exclude NULL-branched notifications (system
      // alerts, ad spend reminders) when a company filter is active — they are
      // cross-company and would inflate the badge count in the wrong company.
      clauses.push(
        sql`${schema.notifications.branchId} IN (${inList})`,
      );
    }
    if (activeGroupId) {
      clauses.push(
        sql`(${schema.notifications.data}->>'groupId' IS NULL OR ${schema.notifications.data}->>'groupId' = ${activeGroupId})`,
      );
    }
    return clauses;
  }

  /**
   * Resolve the company (branch_groups.id) a notification belongs to, from its
   * payload. Used to scope role fan-outs when the caller passed no groupId.
   *
   * Falls back through every company-bearing id a payload may carry: an
   * explicit groupId, the branch (own or via an order), then the actors that
   * carry company through their branch memberships (media buyer, user). That
   * last hop matters because marketing and inventory payloads carry no branch
   * at all, which is why ~127k notifications sat with a NULL branch_id and so
   * slipped past the branch-based list filter entirely.
   *
   * Returns null only when nothing in the payload identifies a company — a
   * genuinely global notice, which stays org-wide.
   */
  private async resolveGroupId(data: Record<string, unknown> | null | undefined): Promise<string | null> {
    if (!data) return null;

    const explicitGroup = data['groupId'];
    if (typeof explicitGroup === 'string' && explicitGroup.length > 0) return explicitGroup;

    try {
      // Branch (explicit, or resolved from an order) → its company.
      const branchId = await this.resolveBranchId(data);
      if (branchId) {
        const [row] = await this.db
          .select({ groupId: schema.branches.groupId })
          .from(schema.branches)
          .where(eq(schema.branches.id, branchId))
          .limit(1);
        if (row?.groupId) return row.groupId;
      }

      // No branch anywhere — fall back to a user in the payload and take the
      // company from their branch memberships. Covers ad-spend, funding, HR and
      // inventory payloads, which name a person but never a branch.
      for (const key of ['mediaBuyerId', 'userId', 'requesterId', 'actorId'] as const) {
        const uid = data[key];
        if (typeof uid !== 'string' || uid.length === 0) continue;
        const [row] = await this.db
          .selectDistinct({ groupId: schema.branches.groupId })
          .from(schema.userBranches)
          .innerJoin(schema.branches, eq(schema.branches.id, schema.userBranches.branchId))
          .where(eq(schema.userBranches.userId, uid))
          .limit(1);
        if (row?.groupId) return row.groupId;
      }
    } catch {
      // Best-effort — never break notification creation over scoping.
      return null;
    }

    return null;
  }

  /**
   * Resolve the branch_id for a notification from its data payload.
   * Priority: explicit data.branchId > order's servicing_branch_id > order's branch_id.
   * Returns null for global/system notifications (account alerts, etc.).
   */
  private async resolveBranchId(data: Record<string, unknown> | null | undefined): Promise<string | null> {
    if (!data) return null;

    // 1. Explicit branchId in data (already stamped by caller)
    const explicit = data['branchId'];
    if (typeof explicit === 'string' && explicit.length > 0) {
      return explicit;
    }

    // 2. Resolve from orderId → orders.servicing_branch_id (or branch_id)
    const orderId = data['orderId'];
    if (typeof orderId === 'string' && orderId.length > 0) {
      try {
        const [row] = await this.db
          .select({
            servicingBranchId: schema.orders.servicingBranchId,
            branchId: schema.orders.branchId,
          })
          .from(schema.orders)
          .where(eq(schema.orders.id, orderId))
          .limit(1);
        return row?.servicingBranchId ?? row?.branchId ?? null;
      } catch {
        // Best-effort; don't break notification creation
        return null;
      }
    }

    return null;
  }

  async list(userId: string, input: ListNotificationsInput, effectiveBranchIds?: string[] | null, activeGroupId?: string | null) {
    const eKey = effectiveBranchIds?.length ? effectiveBranchIds.sort().join(',') : null;
    const cacheKey = this.notifListCacheKey(userId, input) + (eKey ? `:g:${eKey}` : '') + (activeGroupId ? `:grp:${activeGroupId}` : '');
    const TTL = 15; // seconds

    return this.cache.getOrSet(cacheKey, TTL, async () => {
      // Company-group isolation clauses, shared by the list and unread-count
      // queries below so the visible rows and the "X unread" header agree.
      const isolation = this.groupIsolationClauses(effectiveBranchIds, activeGroupId);

      const conditions = [eq(schema.notifications.userId, userId)];

      if (input.unreadOnly) {
        conditions.push(eq(schema.notifications.read, false));
      }

      conditions.push(...isolation);

      const whereClause = and(...conditions);
      const offset = (input.page - 1) * input.limit;

      const [notifications, totalRows, unreadRows] = await Promise.all([
        this.db
          .select({
            id: schema.notifications.id,
            userId: schema.notifications.userId,
            type: schema.notifications.type,
            title: schema.notifications.title,
            body: schema.notifications.body,
            data: schema.notifications.data,
            read: schema.notifications.read,
            createdAt: schema.notifications.createdAt,
          })
          .from(schema.notifications)
          .where(whereClause)
          .orderBy(desc(schema.notifications.createdAt))
          .limit(input.limit)
          .offset(offset),
        this.db
          .select({ count: count() })
          .from(schema.notifications)
          .where(whereClause),
        this.db
          .select({ count: count() })
          .from(schema.notifications)
          .where(
            and(
              eq(schema.notifications.userId, userId),
              eq(schema.notifications.read, false),
              ...isolation,
            ),
          ),
      ]);

      const total = totalRows[0]?.count ?? 0;
      const unreadCount = unreadRows[0]?.count ?? 0;

      return {
        notifications,
        unreadCount,
        pagination: {
          page: input.page,
          limit: input.limit,
          total,
          totalPages: Math.ceil(total / input.limit),
        },
      };
    });
  }

  /**
   * Get unread count for a user.
   *
   * Cached: the notification bell calls this on every page load, so it's the
   * highest-frequency notification read. Shares the `cache:notif:{userId}:*`
   * namespace, so the existing invalidations in `create` / `markAsRead` /
   * `markAllAsRead` already cover it — no extra wiring needed.
   */
  async getUnreadCount(userId: string, effectiveBranchIds?: string[] | null, activeGroupId?: string | null) {
    const eKey = effectiveBranchIds?.length ? effectiveBranchIds.sort().join(',') : null;
    const cacheKey = `cache:notif:${userId}:unreadCount` + (eKey ? `:g:${eKey}` : '') + (activeGroupId ? `:grp:${activeGroupId}` : '');
    const TTL = 15; // seconds — matches the list cache
    return this.cache.getOrSet(cacheKey, TTL, async () => {
      const conditions = [
        eq(schema.notifications.userId, userId),
        eq(schema.notifications.read, false),
        ...this.groupIsolationClauses(effectiveBranchIds, activeGroupId),
      ];

      const rows = await this.db
        .select({ count: count() })
        .from(schema.notifications)
        .where(and(...conditions));

      return rows[0]?.count ?? 0;
    });
  }

  /**
   * Mark notifications as read.
   */
  async markAsRead(userId: string, input: MarkNotificationsReadInput) {
    await this.db
      .update(schema.notifications)
      .set({ read: true })
      .where(
        and(
          eq(schema.notifications.userId, userId),
          inArray(schema.notifications.id, input.notificationIds),
        ),
      );

    this.cache.delPattern(`cache:notif:${userId}:*`).catch(() => undefined);
    return { success: true };
  }

  /**
   * Mark ALL notifications as read for a user.
   */
  async markAllAsRead(userId: string) {
    await this.db
      .update(schema.notifications)
      .set({ read: true })
      .where(
        and(
          eq(schema.notifications.userId, userId),
          eq(schema.notifications.read, false),
        ),
      );

    this.cache.delPattern(`cache:notif:${userId}:*`).catch(() => undefined);
    return { success: true };
  }

  /**
   * Daily retention sweep — deletes:
   *   - Read notifications older than 30 days (the user already saw them)
   *   - Unread notifications older than 90 days (hard cap; ancient unread is
   *     unlikely to be acted on and the bell shouldn't surface stale items)
   *
   * Push delivery rows are NOT touched — they live on `push_delivery_log` for
   * its own retention. Audit / temporal data is unaffected.
   *
   * Runs at 03:15 server-local time. The 15-minute offset stays clear of the
   * top-of-hour cron rush (mat-view refresh + push automations).
   */
  @Cron('0 15 3 * * *')
  @Exclusive('notifications-cleanup')
  async cleanupOldNotifications(): Promise<void> {
    try {
      const now = Date.now();
      const READ_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
      const UNREAD_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
      const readCutoff = new Date(now - READ_RETENTION_MS);
      const unreadCutoff = new Date(now - UNREAD_RETENTION_MS);

      const readDeleted = await this.db
        .delete(schema.notifications)
        .where(
          and(
            eq(schema.notifications.read, true),
            lt(schema.notifications.createdAt, readCutoff),
          ),
        )
        .returning({ id: schema.notifications.id });

      const unreadDeleted = await this.db
        .delete(schema.notifications)
        .where(lt(schema.notifications.createdAt, unreadCutoff))
        .returning({ id: schema.notifications.id });

      this.logger.log(
        `Notification cleanup: removed ${readDeleted.length} read (>30d) + ${unreadDeleted.length} stale (>90d) notifications`,
      );

      // The unread-count cache is keyed per-user; invalidate broadly so any
      // affected users see fresh counts on next bell open. delPattern covers
      // every key matching `cache:notif:*`.
      await this.cache.delPattern('cache:notif:*').catch(() => undefined);
    } catch (err) {
      this.logger.error('Notification cleanup failed', err);
    }
  }

  // ============================================================
  // PUSH NOTIFICATION METHODS
  // ============================================================

  /**
   * Send a web push notification to all active subscriptions for a user.
   * Inserts a delivery log row per device before send so the payload can include `logId` for SW ack.
   * @returns Count of subscriptions that received a successful push (not "users").
   */
  async sendPush(
    userId: string,
    payload: { title: string; body: string; url?: string; tag?: string },
    meta: {
      triggerType: 'MIRROR' | 'BROADCAST' | 'AUTOMATION';
      broadcastId?: string;
      automationRuleId?: string;
    },
  ): Promise<number> {
    const vapidOk = await this.getWebPushReady();
    const wp = webpush;
    if (!vapidOk || !wp) {
      return 0;
    }

    const subscriptions = await this.db
      .select()
      .from(schema.pushSubscriptions)
      .where(eq(schema.pushSubscriptions.userId, userId));

    if (subscriptions.length === 0) {
      return 0;
    }

    const urlForClient = payload.url ?? '/admin';

    const results = await Promise.all(
      subscriptions.map(async (sub) => {
        let logId: string;

        try {
          const inserted = await this.db
            .insert(schema.pushDeliveryLog)
            .values({
              userId,
              broadcastId: meta.broadcastId ?? null,
              automationRuleId: meta.automationRuleId ?? null,
              title: payload.title,
              body: payload.body,
              triggerType: meta.triggerType,
              status: 'SENT',
              failureReason: null,
            })
            .returning({ id: schema.pushDeliveryLog.id });

          const id = inserted[0]?.id;
          if (!id) {
            return 0;
          }
          logId = id;
        } catch (logErr) {
          this.logger.warn(`Failed to write push delivery log: ${logErr}`);
          return 0;
        }

        const pushPayloadStr = JSON.stringify({
          title: payload.title,
          body: payload.body,
          data: { url: urlForClient, logId },
          tag: payload.tag,
        });

        try {
          await wp.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { auth: sub.auth, p256dh: sub.p256dh },
            },
            pushPayloadStr,
          );
          return 1;
        } catch (err: unknown) {
          const statusCode =
            err && typeof err === 'object' && 'statusCode' in err
              ? (err as { statusCode: number }).statusCode
              : null;

          const failureReason = err instanceof Error ? err.message : String(err);

          await this.db
            .update(schema.pushDeliveryLog)
            .set({ status: 'FAILED', failureReason })
            .where(eq(schema.pushDeliveryLog.id, logId))
            .catch((e) => this.logger.warn(`Failed to mark push log failed: ${e}`));

          if (statusCode === 410 || statusCode === 404) {
            await this.db
              .delete(schema.pushSubscriptions)
              .where(eq(schema.pushSubscriptions.endpoint, sub.endpoint))
              .catch((deleteErr) =>
                this.logger.warn(`Failed to delete stale push subscription: ${deleteErr}`),
              );
          }

          return 0;
        }
      }),
    );

    let delivered = 0;
    for (const n of results) {
      delivered += n;
    }
    return delivered;
  }

  /**
   * Save (upsert) a push subscription for a user.
   * If the endpoint already exists, updates auth/p256dh/userAgent.
   */
  async savePushSubscription(
    userId: string,
    input: SavePushSubscriptionInput,
  ): Promise<void> {
    const installMode = input.installMode ?? 'UNKNOWN';
    const installModeUpdatedAt = input.installMode ? new Date() : null;
    await this.db
      .insert(schema.pushSubscriptions)
      .values({
        userId,
        endpoint: input.endpoint,
        auth: input.auth,
        p256dh: input.p256dh,
        userAgent: input.userAgent ?? null,
        installMode,
        installModeUpdatedAt,
      })
      .onConflictDoUpdate({
        target: schema.pushSubscriptions.endpoint,
        set: {
          userId,
          auth: input.auth,
          p256dh: input.p256dh,
          userAgent: input.userAgent ?? null,
          installMode,
          installModeUpdatedAt,
        },
      });
  }

  /**
   * Remove this device's push subscription for the user. Idempotent if no row matches.
   */
  async removePushSubscription(
    userId: string,
    input: RemovePushSubscriptionInput,
  ): Promise<void> {
    await this.db
      .delete(schema.pushSubscriptions)
      .where(
        and(
          eq(schema.pushSubscriptions.userId, userId),
          eq(schema.pushSubscriptions.endpoint, input.endpoint),
        ),
      );
  }

  /**
   * Heartbeat: update the install_mode on an existing subscription by endpoint.
   * Called from the client on every app mount so the dashboard reflects the latest state
   * (e.g. user installed the PWA yesterday, removed it today). Idempotent; silently no-ops
   * if no row matches — that's fine, they'll subscribe fresh via savePushSubscription.
   */
  async updatePushInstallMode(
    userId: string,
    input: { endpoint: string; installMode: 'STANDALONE' | 'BROWSER' | 'UNKNOWN' },
  ): Promise<void> {
    await this.db
      .update(schema.pushSubscriptions)
      .set({
        installMode: input.installMode,
        installModeUpdatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.pushSubscriptions.userId, userId),
          eq(schema.pushSubscriptions.endpoint, input.endpoint),
        ),
      );
  }

  /**
   * Broadcast a push notification to a target audience.
   * Returns the number of users who were sent the notification.
   */
  async broadcastPush(
    actorId: string,
    branchId: string | null,
    input: BroadcastPushInput,
    effectiveBranchIds?: string[] | null,
  ): Promise<{ recipientCount: number; pushDeliveryCount: number }> {
    // Company-group isolation: when effectiveBranchIds is set (a group is
    // selected by a non-admin), ROLE/ALL targets are scoped to users who belong
    // to one of those branches. USER targets are explicit and not re-scoped.
    const restrictToBranches =
      effectiveBranchIds && effectiveBranchIds.length > 0 ? effectiveBranchIds : null;

    // Resolve target users
    let targetUserIds: string[] = [];

    if (input.targetType === 'USER' && input.targetUserId) {
      targetUserIds = [input.targetUserId];
    } else if (input.targetType === 'ROLE' && input.targetRole) {
      const roleRows = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(
          and(
            eq(schema.users.role, input.targetRole as (typeof schema.users.$inferSelect)['role']),
            eq(schema.users.status, 'ACTIVE'),
            restrictToBranches
              ? inArray(
                  schema.users.id,
                  this.db
                    .select({ userId: schema.userBranches.userId })
                    .from(schema.userBranches)
                    .where(inArray(schema.userBranches.branchId, restrictToBranches)),
                )
              : undefined,
          ),
        );
      targetUserIds = roleRows.map((r) => r.id);
    } else if (input.targetType === 'ALL') {
      const allRows = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(
          and(
            eq(schema.users.status, 'ACTIVE'),
            restrictToBranches
              ? inArray(
                  schema.users.id,
                  this.db
                    .select({ userId: schema.userBranches.userId })
                    .from(schema.userBranches)
                    .where(inArray(schema.userBranches.branchId, restrictToBranches)),
                )
              : undefined,
          ),
        );
      targetUserIds = allRows.map((r) => r.id);
    }

    if (targetUserIds.length === 0) {
      return { recipientCount: 0, pushDeliveryCount: 0 };
    }

    // Insert broadcast record
    const broadcastRows = await withActor(this.db, { id: actorId }, (tx) =>
      tx
        .insert(schema.pushBroadcasts)
        .values({
          createdBy: actorId,
          targetType: input.targetType,
          targetRole: input.targetRole ?? null,
          targetUserId: input.targetUserId ?? null,
          title: input.title,
          body: input.body,
          branchId: branchId ?? null,
        })
        .returning({ id: schema.pushBroadcasts.id }),
    );

    const broadcastId = broadcastRows[0]?.id;

    const perUserCounts = await Promise.all(
      targetUserIds.map((uid) =>
        this.sendPush(
          uid,
          { title: input.title, body: input.body },
          { triggerType: 'BROADCAST', broadcastId },
        ).catch((err) => {
          this.logger.warn(`Broadcast push failed for user ${uid}: ${err}`);
          return 0;
        }),
      ),
    );

    const pushDeliveryCount = perUserCounts.reduce((a, b) => a + b, 0);

    return { recipientCount: targetUserIds.length, pushDeliveryCount };
  }

  /**
   * Get paginated push delivery log with optional filters.
   */
  async getDeliveryLog(
    input: GetPushDeliveryLogInput,
    actorRole: string,
    actorId: string,
    effectiveBranchIds?: string[] | null,
  ) {
    const conditions: Parameters<typeof and>[0][] = [];

    // Non-admin users can only see their own logs
    if (actorRole !== 'SUPER_ADMIN' && actorRole !== 'ADMIN' && actorRole !== 'BRANCH_ADMIN') {
      conditions.push(eq(schema.pushDeliveryLog.userId, actorId));
    } else if (input.userId) {
      conditions.push(eq(schema.pushDeliveryLog.userId, input.userId));
    }

    // Company-group isolation: only show delivery logs for users in the active group's branches
    if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      const inList = sql.join(effectiveBranchIds.map(id => sql`${id}`), sql`, `);
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM user_branches ub
          WHERE ub.user_id = ${schema.pushDeliveryLog.userId}
            AND ub.branch_id IN (${inList})
        )`,
      );
    }

    if (input.status) {
      conditions.push(eq(schema.pushDeliveryLog.status, input.status));
    }
    if (input.triggerType) {
      conditions.push(eq(schema.pushDeliveryLog.triggerType, input.triggerType));
    }
    if (input.broadcastId) {
      conditions.push(eq(schema.pushDeliveryLog.broadcastId, input.broadcastId));
    }
    if (input.dateFrom) {
      conditions.push(gte(schema.pushDeliveryLog.sentAt, new Date(input.dateFrom)));
    }
    if (input.dateTo) {
      conditions.push(lte(schema.pushDeliveryLog.sentAt, new Date(input.dateTo)));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
    const offset = (input.page - 1) * input.limit;

    const [logs, totalRows] = await Promise.all([
      this.db
        .select({
          id: schema.pushDeliveryLog.id,
          userId: schema.pushDeliveryLog.userId,
          broadcastId: schema.pushDeliveryLog.broadcastId,
          automationRuleId: schema.pushDeliveryLog.automationRuleId,
          title: schema.pushDeliveryLog.title,
          body: schema.pushDeliveryLog.body,
          triggerType: schema.pushDeliveryLog.triggerType,
          status: schema.pushDeliveryLog.status,
          failureReason: schema.pushDeliveryLog.failureReason,
          sentAt: schema.pushDeliveryLog.sentAt,
          shownAt: schema.pushDeliveryLog.shownAt,
          clickedAt: schema.pushDeliveryLog.clickedAt,
          userName: schema.users.name,
        })
        .from(schema.pushDeliveryLog)
        .leftJoin(schema.users, eq(schema.pushDeliveryLog.userId, schema.users.id))
        .where(whereClause)
        .orderBy(desc(schema.pushDeliveryLog.sentAt))
        .limit(input.limit)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(schema.pushDeliveryLog)
        .where(whereClause),
    ]);

    const total = totalRows[0]?.count ?? 0;

    // Aggregate counts per status for this filter set (useful for dashboard)
    const aggregateRows = await this.db
      .select({ status: schema.pushDeliveryLog.status, count: count() })
      .from(schema.pushDeliveryLog)
      .where(whereClause)
      .groupBy(schema.pushDeliveryLog.status);

    const aggregates = Object.fromEntries(
      aggregateRows.map((r) => [r.status, r.count]),
    ) as Record<string, number>;

    return {
      logs,
      pagination: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.ceil(total / input.limit),
      },
      aggregates,
    };
  }

  /**
   * Resend a single push delivery — creates a new log row.
   */
  async resendPush(logId: string): Promise<void> {
    const rows = await this.db
      .select()
      .from(schema.pushDeliveryLog)
      .where(eq(schema.pushDeliveryLog.id, logId))
      .limit(1);

    const log = rows[0];
    if (!log) return;

    await this.sendPush(
      log.userId,
      { title: log.title, body: log.body },
      {
        triggerType: log.triggerType,
        broadcastId: log.broadcastId ?? undefined,
        automationRuleId: log.automationRuleId ?? undefined,
      },
    );
  }

  /**
   * Resend multiple push deliveries in bulk.
   */
  async bulkResendPush(logIds: string[]): Promise<{ sent: number; failed: number }> {
    let sent = 0;
    let failed = 0;

    await Promise.all(
      logIds.map(async (logId) => {
        try {
          await this.resendPush(logId);
          sent++;
        } catch {
          failed++;
        }
      }),
    );

    return { sent, failed };
  }

  /**
   * Acknowledge a push notification event (shown or clicked).
   * Updates the delivery log record.
   */
  async ackPush(logId: string, event: 'shown' | 'clicked'): Promise<void> {
    const now = new Date();
    if (event === 'shown') {
      await this.db
        .update(schema.pushDeliveryLog)
        .set({ shownAt: now, status: 'SHOWN' })
        .where(
          and(
            eq(schema.pushDeliveryLog.id, logId),
            // Only update if not already clicked (don't downgrade status)
            or(
              eq(schema.pushDeliveryLog.status, 'SENT'),
              eq(schema.pushDeliveryLog.status, 'SHOWN'),
            ),
          ),
        );
    } else {
      await this.db
        .update(schema.pushDeliveryLog)
        .set({ clickedAt: now, status: 'CLICKED' })
        .where(eq(schema.pushDeliveryLog.id, logId));
    }
  }

  // ============================================================
  // PUSH AUTOMATION RULE METHODS
  // ============================================================

  /** Drop every cached automation-rules page. Automation mutations are rare
   *  (admin config) so a broad pattern delete is cheap and avoids having to
   *  resolve a rule's branchId on update/toggle/delete. */
  private invalidateAutomationRulesCache(): void {
    this.cache.delPattern('cache:notif:automationRules:*').catch(() => undefined);
  }

  /**
   * Get all automation rules.
   * When branchId is null (SuperAdmin), returns all rules across all branches.
   *
   * Cached (5 min): read-mostly admin config; invalidated on every automation
   * rule mutation via `invalidateAutomationRulesCache`.
   */
  async getAutomationRules(branchId: string | null, effectiveBranchIds?: string[] | null) {
    const eKey = effectiveBranchIds?.length ? effectiveBranchIds.sort().join(',') : null;
    const cacheKey = `cache:notif:automationRules:${eKey ?? branchId ?? 'global'}`;
    const TTL = 300; // seconds
    return this.cache.getOrSet(cacheKey, TTL, async () => {
      // Company-group isolation: when effectiveBranchIds is set, scope to those branches
      // Org-wide rules (branch_id NULL, made by Super Admin / Admin) apply to every company,
      // so they are listed too. Without this a Super Admin with a company selected never
      // saw the rules they had just created.
      if (!branchId && effectiveBranchIds && effectiveBranchIds.length > 0) {
        return this.db
          .select()
          .from(schema.pushAutomationRules)
          .where(
            or(
              inArray(schema.pushAutomationRules.branchId, effectiveBranchIds),
              isNull(schema.pushAutomationRules.branchId),
            ),
          )
          .orderBy(desc(schema.pushAutomationRules.validFrom));
      }

      if (branchId === null) {
        return this.db
          .select()
          .from(schema.pushAutomationRules)
          .orderBy(desc(schema.pushAutomationRules.validFrom));
      }

      // Non-SuperAdmin sees only their branch's rules
      return this.db
        .select()
        .from(schema.pushAutomationRules)
        .where(eq(schema.pushAutomationRules.branchId, branchId))
        .orderBy(desc(schema.pushAutomationRules.validFrom));
    });
  }

  /**
   * Create a new push automation rule.
   */
  async createAutomationRule(
    actorId: string,
    branchId: string | null,
    input: CreateAutomationRuleInput,
  ) {
    const rows = await withActor(this.db, { id: actorId }, (tx) =>
      tx
        .insert(schema.pushAutomationRules)
        .values({
          name: input.name,
          triggerType: input.triggerType,
          cronExpr: input.cronExpr ?? null,
          eventKey: input.eventKey ?? null,
          targetType: input.targetType,
          targetRole: input.targetRole ?? null,
          targetUserId: input.targetUserId ?? null,
          titleTemplate: input.titleTemplate,
          bodyTemplate: input.bodyTemplate,
          isActive: input.isActive,
          branchId: branchId ?? null,
          createdBy: actorId,
        })
        .returning(),
    );

    this.invalidateAutomationRulesCache();
    return rows[0]!;
  }

  /**
   * Update an existing push automation rule.
   */

  /**
   * COMPANY BOUNDARY for push automation rule by-id writes.
   *
   * getAutomationRules(branchId, effectiveBranchIds) filters on the rule's
   * branch; update/toggle/delete took only an id. Combined with the unscoped
   * fan-out this was worse than a normal by-id write: rewriting another
   * company's bodyTemplate sent arbitrary push content to their staff.
   */
  private async assertAutomationRuleInCompany(
    ruleId: string,
    effectiveBranchIds?: string[] | null,
  ): Promise<void> {
    if (!effectiveBranchIds?.length) return;
    const [row] = await this.db
      .select({ branchId: schema.pushAutomationRules.branchId })
      .from(schema.pushAutomationRules)
      .where(eq(schema.pushAutomationRules.id, ruleId))
      .limit(1);
    if (row?.branchId && !effectiveBranchIds.includes(row.branchId)) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Automation rule not found' });
    }
  }

  async updateAutomationRule(actorId: string, input: UpdateAutomationRuleInput, effectiveBranchIds?: string[] | null) {
    await this.assertAutomationRuleInCompany(input.id, effectiveBranchIds);
    const { id, ...rest } = input;
    const updateData: Partial<typeof schema.pushAutomationRules.$inferInsert> = {};

    if (rest.name !== undefined) updateData.name = rest.name;
    if (rest.triggerType !== undefined) updateData.triggerType = rest.triggerType;
    if (rest.cronExpr !== undefined) updateData.cronExpr = rest.cronExpr;
    if (rest.eventKey !== undefined) updateData.eventKey = rest.eventKey;
    if (rest.targetType !== undefined) updateData.targetType = rest.targetType;
    if (rest.targetRole !== undefined) updateData.targetRole = rest.targetRole;
    if (rest.targetUserId !== undefined) updateData.targetUserId = rest.targetUserId;
    if (rest.titleTemplate !== undefined) updateData.titleTemplate = rest.titleTemplate;
    if (rest.bodyTemplate !== undefined) updateData.bodyTemplate = rest.bodyTemplate;
    if (rest.isActive !== undefined) updateData.isActive = rest.isActive;
    updateData.modifiedBy = actorId;

    const rows = await withActor(this.db, { id: actorId }, (tx) =>
      tx
        .update(schema.pushAutomationRules)
        .set(updateData)
        .where(eq(schema.pushAutomationRules.id, id))
        .returning(),
    );

    this.invalidateAutomationRulesCache();
    return rows[0]!;
  }

  /**
   * Toggle an automation rule active/inactive.
   */
  async toggleAutomationRule(
    id: string,
    isActive: boolean,
    effectiveBranchIds?: string[] | null,
    actor: { id: string } = { id: SYSTEM_ACTOR_ID },
  ) {
    await this.assertAutomationRuleInCompany(id, effectiveBranchIds);
    const rows = await withActor(this.db, actor, (tx) =>
      tx
        .update(schema.pushAutomationRules)
        .set({ isActive })
        .where(eq(schema.pushAutomationRules.id, id))
        .returning(),
    );

    this.invalidateAutomationRulesCache();
    return rows[0]!;
  }

  /**
   * Delete an automation rule permanently.
   */
  async deleteAutomationRule(
    id: string,
    effectiveBranchIds?: string[] | null,
    actor: { id: string } = { id: SYSTEM_ACTOR_ID },
  ): Promise<void> {
    await this.assertAutomationRuleInCompany(id, effectiveBranchIds);
    await withActor(this.db, actor, async (tx) => {
      await tx
        .delete(schema.pushAutomationRules)
        .where(eq(schema.pushAutomationRules.id, id));
    });
    this.invalidateAutomationRulesCache();
  }

  /**
   * Fire an automation rule — resolve placeholders and send push to target users.
   * Called by the cron scheduler or event dispatcher.
   */
  async fireAutomationRule(ruleId: string): Promise<void> {
    const ruleRows = await this.db
      .select()
      .from(schema.pushAutomationRules)
      .where(
        and(
          eq(schema.pushAutomationRules.id, ruleId),
          eq(schema.pushAutomationRules.isActive, true),
        ),
      )
      .limit(1);

    const rule = ruleRows[0];
    if (!rule) {
      this.logger.warn(`Automation rule ${ruleId} not found or inactive — skipping`);
      return;
    }

    // Resolve target users
    // COMPANY BOUNDARY — this runs from cron with no session, so scope comes
    // from the rule's OWN branch (stamped at creation). Without it, ROLE and
    // ALL targets resolved to every active user in every company, so one
    // company's push template was delivered to another company's staff
    // devices — automatically, on schedule, with no attacker action.
    //
    // broadcastPush already solves this with the same subquery; this is the
    // copy that never got the fix. A rule with no branch predates
    // multi-company and stays org-wide.
    const ruleBranchRestriction = rule.branchId
      ? inArray(
          schema.users.id,
          this.db
            .select({ userId: schema.userBranches.userId })
            .from(schema.userBranches)
            .where(eq(schema.userBranches.branchId, rule.branchId)),
        )
      : undefined;

    let targetUserIds: string[] = [];

    if (rule.targetType === 'USER' && rule.targetUserId) {
      targetUserIds = [rule.targetUserId];
    } else if (rule.targetType === 'ROLE' && rule.targetRole) {
      const roleRows = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(
          and(
            eq(schema.users.role, rule.targetRole as (typeof schema.users.$inferSelect)['role']),
            eq(schema.users.status, 'ACTIVE'),
            ruleBranchRestriction,
          ),
        );
      targetUserIds = roleRows.map((r) => r.id);
    } else if (rule.targetType === 'ALL') {
      const allRows = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(and(eq(schema.users.status, 'ACTIVE'), ruleBranchRestriction));
      targetUserIds = allRows.map((r) => r.id);
    }

    if (targetUserIds.length === 0) {
      this.logger.log(`Automation rule ${ruleId} fired but no target users found`);
      return;
    }

    // For each user, resolve placeholders and send push
    await Promise.all(
      targetUserIds.map(async (uid) => {
        try {
          // Fetch user context for placeholder resolution
          const userRows = await this.db
            .select({ name: schema.users.name })
            .from(schema.users)
            .where(eq(schema.users.id, uid))
            .limit(1);

          const userName = userRows[0]?.name ?? 'Team Member';

          // Fetch pending order count for this user (Sales closers context)
          const orderCountRows = await this.db
            .select({ count: count() })
            .from(schema.orders)
            .where(
              and(
                eq(schema.orders.assignedCsId, uid),
                inArray(schema.orders.status, ['UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED']),
              ),
            );
          const orderCount = orderCountRows[0]?.count ?? 0;

          const resolvedTitle = rule.titleTemplate
            .replace(/\{\{user_name\}\}/g, userName)
            .replace(/\{\{order_count\}\}/g, String(orderCount));

          const resolvedBody = rule.bodyTemplate
            .replace(/\{\{user_name\}\}/g, userName)
            .replace(/\{\{order_count\}\}/g, String(orderCount));

          await this.sendPush(
            uid,
            { title: resolvedTitle, body: resolvedBody },
            { triggerType: 'AUTOMATION', automationRuleId: ruleId },
          );
        } catch (err) {
          this.logger.warn(`Automation rule ${ruleId} push failed for user ${uid}: ${err}`);
        }
      }),
    );

    // Stamp lastFiredAt
    await withActor(this.db, { id: SYSTEM_ACTOR_ID }, async (tx) => {
      await tx
        .update(schema.pushAutomationRules)
        .set({ lastFiredAt: new Date() })
        .where(eq(schema.pushAutomationRules.id, ruleId));
    }).catch((err) => this.logger.warn(`Failed to update lastFiredAt for rule ${ruleId}: ${err}`));

    this.logger.log(
      `Automation rule ${ruleId} fired — sent to ${targetUserIds.length} user(s)`,
    );
  }

  /**
   * Get push notification status for a specific user (admin use).
   * Returns device subscription count, device list, and most recent push sent.
   */
  async getPushStatusForUser(userId: string): Promise<{
    subscribedDevices: number;
    devices: Array<{
      id: string;
      userAgent: string | null;
      createdAt: Date;
      installMode: 'STANDALONE' | 'BROWSER' | 'UNKNOWN';
      installModeUpdatedAt: Date | null;
    }>;
    installedDeviceCount: number;
    lastPushSentAt: Date | null;
    totalPushSent: number;
  }> {
    const [devices, lastLog] = await Promise.all([
      this.db
        .select({
          id: schema.pushSubscriptions.id,
          userAgent: schema.pushSubscriptions.userAgent,
          createdAt: schema.pushSubscriptions.createdAt,
          installMode: schema.pushSubscriptions.installMode,
          installModeUpdatedAt: schema.pushSubscriptions.installModeUpdatedAt,
        })
        .from(schema.pushSubscriptions)
        .where(eq(schema.pushSubscriptions.userId, userId))
        .orderBy(desc(schema.pushSubscriptions.createdAt)),
      this.db
        .select({
          sentAt: schema.pushDeliveryLog.sentAt,
          total: count(schema.pushDeliveryLog.id),
        })
        .from(schema.pushDeliveryLog)
        .where(eq(schema.pushDeliveryLog.userId, userId))
        .groupBy(schema.pushDeliveryLog.sentAt)
        .orderBy(desc(schema.pushDeliveryLog.sentAt))
        .limit(1),
    ]);

    const totalRes = await this.db
      .select({ total: count(schema.pushDeliveryLog.id) })
      .from(schema.pushDeliveryLog)
      .where(eq(schema.pushDeliveryLog.userId, userId));

    return {
      subscribedDevices: devices.length,
      devices,
      installedDeviceCount: devices.filter((d) => d.installMode === 'STANDALONE').length,
      lastPushSentAt: lastLog[0]?.sentAt ?? null,
      totalPushSent: Number(totalRes[0]?.total ?? 0),
    };
  }
}
