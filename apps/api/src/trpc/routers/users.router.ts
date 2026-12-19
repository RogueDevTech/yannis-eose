import { z } from 'zod';
import { router, authedProcedure, permissionProcedure } from '../trpc';
import {
  createStaffSchema,
  updateStaffSchema,
  lastWorkingDaySchema,
  listUsersSchema,
  usersRosterSummarySchema,
  searchUsersForPushTargetSchema,
  resetPasswordSchema,
  processEmailChangeSchema,
  updateMyAppThemeSchema,
  updateMyFontScaleSchema,
  updateMyNotificationPreferencesSchema,
  getRelevantNotificationTypesForRole,
  NOTIFICATION_TYPE_META,
  MANDATORY_EMAIL_TYPES,
} from '@yannis/shared';
import { isAdminLevel } from '../../common/authz';
import type { UsersService } from '../../users/users.service';
import type { SessionStoreService } from '../../auth/session-store.service';
import { CacheService } from '../../common/cache/cache.service';

/**
 * Factory pattern: NestJS injects the service, tRPC router consumes it.
 * This bridges NestJS DI with tRPC's static router definitions.
 */
let usersServiceInstance: UsersService | null = null;
let sessionStoreInstance: SessionStoreService | null = null;
let usersCacheService: CacheService | null = null;

export function setUsersService(service: UsersService) {
  usersServiceInstance = service;
}

export function setUsersSessionStore(store: SessionStoreService) {
  sessionStoreInstance = store;
}

export function setUsersCacheService(service: CacheService) {
  usersCacheService = service;
}

async function invalidatePermissionsUserMatrixCache(): Promise<void> {
  if (!usersCacheService) return;
  await usersCacheService.delPattern('cache:permissions:userMatrix:*').catch(() => {});
}

async function invalidateMyNotificationPreferencesCache(userId: string): Promise<void> {
  if (!usersCacheService) return;
  await usersCacheService.del(`cache:users:notificationPrefs:${userId}`).catch(() => {});
}

/**
 * Per-user notification preferences TTL — preferences change only when the user
 * toggles a switch on Settings → Notifications. 5 minutes is a comfortable upper
 * bound; the mutation also invalidates the key explicitly so the next read after
 * a toggle is always fresh.
 */
const MY_NOTIFICATION_PREFS_TTL_SECONDS = 300;

/** Exported for cross-router lookups (e.g. HR payout preview access gate). */
export function getUsersService(): UsersService {
  if (!usersServiceInstance) {
    throw new Error('UsersService not initialized. Call setUsersService() first.');
  }
  return usersServiceInstance;
}

function getSessionStore(): SessionStoreService {
  if (!sessionStoreInstance) {
    throw new Error('Users SessionStore not initialized. Call setUsersSessionStore() first.');
  }
  return sessionStoreInstance;
}

export const usersRouter = router({
  /**
   * List all users with filtering and pagination.
   * Accessible to SuperAdmin + department heads.
   */
  list: permissionProcedure('users.read')
    .input(listUsersSchema)
    .query(async ({ input, ctx }) => {
      return getUsersService().list(input, ctx.user, ctx.currentBranchId, ctx.effectiveBranchIds, ctx.activeGroupId);
    }),

  /** HR Users page KPI strip — full-roster status/role aggregates matching list filters (minus status equality). */
  rosterSummary: permissionProcedure('users.read')
    .input(usersRosterSummarySchema)
    .query(async ({ input, ctx }) => {
      return getUsersService().rosterSummary(input, ctx.user, ctx.currentBranchId, ctx.effectiveBranchIds, ctx.activeGroupId);
    }),

  /**
   * Search active users by name/email for push broadcast "one user" picker.
   * Also allowed for users.read (e.g. global search) without notifications.broadcast.
   */
  searchForPushTarget: permissionProcedure('notifications.broadcast', 'users.read')
    .input(searchUsersForPushTargetSchema)
    .query(async ({ input, ctx }) => {
      const users = await getUsersService().searchForPushTarget(input.q, input.limit, input.offset, ctx.effectiveBranchIds);
      return { users };
    }),

  /**
   * List Sales team (HEAD_OF_CS + CS_CLOSER) for Team page. Gated by cs.teamOverview.
   */
  listCSTeam: permissionProcedure('cs.teamOverview').query(async ({ ctx }) => {
    return getUsersService().listCSTeam(ctx.currentBranchId, ctx.effectiveBranchIds);
  }),

  /**
   * List active HEAD_OF_* users (with their primary branch) so the user
   * create/edit forms can warn about duplicate heads per branch.
   */
  listActiveHeads: permissionProcedure('users.read', 'users.create', 'users.update').query(async ({ ctx }) => {
    return getUsersService().listActiveHeads(ctx.effectiveBranchIds);
  }),

  /**
   * Get a single user by ID.
   */
  getById: authedProcedure
    .input(
      z.object({
        userId: z.string().uuid(),
        /**
         * Edit form only: return memberships in EVERY company, not just the
         * active one. The form shows a checkbox per company group and would
         * otherwise render another company's group unchecked, then submit that
         * as the truth. Admin-level only — they are the only role whose branch
         * picker spans companies (`branches.listAll`).
         */
        forEdit: z.boolean().optional(),
      }),
    )
    .query(async ({ input, ctx }) => {
      const includeAll = input.forEdit === true && isAdminLevel(ctx.user);
      return getUsersService().getById(
        input.userId,
        ctx.user,
        ctx.effectiveBranchIds ?? undefined,
        includeAll,
      );
    }),

  /**
   * Save appearance theme for the current user. `null` = follow org default.
   * Updates Redis session so the next request sees the new preference.
   */
  updateMyAppTheme: authedProcedure
    .input(updateMyAppThemeSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await getUsersService().updateMyAppTheme(input.appTheme, ctx.user);
      const sessionToken = ctx.sessionToken ?? undefined;
      if (sessionToken) {
        const store = getSessionStore();
        const current = await store.getSession(sessionToken);
        if (current) {
          const ttl = parseInt(process.env['SESSION_TTL_SECONDS'] ?? '86400', 10);
          await store.updateSession(
            sessionToken,
            { ...current, appTheme: result.appTheme },
            ttl,
          );
        }
      }
      return result;
    }),

  /**
   * Save font scale for the current user. `null` = reset to base.
   * Updates Redis session so the next request sees the new preference.
   */
  updateMyFontScale: authedProcedure
    .input(updateMyFontScaleSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await getUsersService().updateMyFontScale(input.fontScale, ctx.user);
      const sessionToken = ctx.sessionToken ?? undefined;
      if (sessionToken) {
        const store = getSessionStore();
        const current = await store.getSession(sessionToken);
        if (current) {
          const ttl = parseInt(process.env['SESSION_TTL_SECONDS'] ?? '86400', 10);
          await store.updateSession(
            sessionToken,
            { ...current, fontScale: result.fontScale },
            ttl,
          );
        }
      }
      return result;
    }),

  /**
   * Get the calling user's notification preferences along with the catalog of types
   * relevant to their role (used to render the Settings → Notifications toggles).
   * Mandatory types are filtered OUT — they cannot be toggled.
   *
   * Cached per-user for 5 minutes (invalidated on `updateMyNotificationPreferences`).
   */
  getMyNotificationPreferences: authedProcedure.query(async ({ ctx }) => {
    const fetch = async () => {
      const prefs = await getUsersService().getMyNotificationPreferences(ctx.user.id);
      const relevantTypes = getRelevantNotificationTypesForRole(ctx.user.role);
      const mandatory = new Set<string>(MANDATORY_EMAIL_TYPES);
      const items = relevantTypes
        .filter((t) => !mandatory.has(t))
        .map((t) => {
          const meta = NOTIFICATION_TYPE_META[t];
          const explicit = prefs[t];
          return {
            type: t,
            label: meta.label,
            description: meta.description,
            category: meta.category,
            enabled: explicit !== false, // default ON unless explicitly disabled
          };
        });
      return { items, preferences: prefs };
    };
    if (!usersCacheService) return fetch();
    return usersCacheService.getOrSet(
      `cache:users:notificationPrefs:${ctx.user.id}`,
      MY_NOTIFICATION_PREFS_TTL_SECONDS,
      fetch,
    );
  }),

  /**
   * Save the calling user's notification preferences. Map of type → enabled.
   * Only `false` entries actually change behavior (they opt the user out); the
   * notifications service treats missing keys as enabled.
   */
  updateMyNotificationPreferences: authedProcedure
    .input(updateMyNotificationPreferencesSchema)
    .mutation(async ({ input, ctx }) => {
      const result = await getUsersService().updateMyNotificationPreferences(input.preferences, ctx.user);
      await invalidateMyNotificationPreferencesCache(ctx.user.id);
      return result;
    }),

  /**
   * Self-edit on Settings → Account: update the caller's own display name.
   * Mirrors the cached session so the new name shows up immediately in the header.
   */
  updateMyProfile: authedProcedure
    .input(z.object({ name: z.string().min(2, 'Name must be at least 2 characters').max(120) }))
    .mutation(async ({ input, ctx }) => {
      const result = await getUsersService().updateMyProfile(input, ctx.user);
      const sessionToken = ctx.sessionToken ?? undefined;
      if (sessionToken) {
        const store = getSessionStore();
        const current = await store.getSession(sessionToken);
        if (current) {
          const ttl = parseInt(process.env['SESSION_TTL_SECONDS'] ?? '86400', 10);
          await store.updateSession(sessionToken, { ...current, name: result.name }, ttl);
        }
      }
      return result;
    }),

  /**
   * Self-edit on Settings → Security: change the caller's own password.
   * Verifies current password server-side; the service writes the new hash through `withActor`
   * so the audit trail captures who changed it.
   */
  changeMyPassword: authedProcedure
    .input(
      z.object({
        currentPassword: z.string().min(1, 'Current password is required'),
        newPassword: z.string().min(8, 'New password must be at least 8 characters').max(200),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      return getUsersService().changeMyPassword(input, ctx.user);
    }),

  /**
   * Create a new staff member (SuperAdmin only).
   */
  create: permissionProcedure('users.create')
    .meta({ branchScopedMutation: true })
    .input(z.intersection(createStaffSchema, z.object({ branchId: z.string().uuid().optional() })))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...createInput } = input;
      const res = await getUsersService().createStaff(createInput, ctx.user);
      await invalidatePermissionsUserMatrixCache();
      return res;
    }),

  /**
   * Update a staff member's details.
   *
   * Gate widened so HoCS / HoM can make a narrow, scoped edit on their direct
   * reports (capacity / productIds / visibleOrderStatuses — the "how they work"
   * fields). UsersService.update enforces both the target-role + same-branch
   * scope AND the field-level whitelist. Admin-level callers still go through
   * the full admin path unchanged.
   */
  update: permissionProcedure('users.update', 'cs.teamOverview', 'marketing.teamOverview')
    .meta({ branchScopedMutation: true })
    .input(updateStaffSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...updateInput } = input;
      // Pass the editor's company scope so memberships outside it are preserved
      // rather than silently revoked (the form cannot show them to begin with).
      const res = await getUsersService().update(
        updateInput,
        ctx.user,
        ctx.effectiveBranchIds ?? null,
      );
      await invalidatePermissionsUserMatrixCache();
      // Multi-country: if country scope changed, re-sync the target's active
      // sessions so the grant/revoke takes effect on their next request (not
      // only next login). Mirrors the branch-membership refresh.
      if (updateInput.currencyCodes !== undefined) {
        await getSessionStore()
          .refreshUserCountryMemberships(updateInput.userId)
          .catch(() => {});
      }
      return res;
    }),

  /**
   * Set only a user's country access in the header's company. `supportOk`:
   * SUPPORT accounts may run this one write (owner 2026-12-19: Support gives
   * media buyers their countries); every other write stays refused for them.
   * Mirror mode still refuses it.
   */
  setCountryAccess: permissionProcedure('users.update')
    .meta({ supportOk: true })
    .input(z.object({ userId: z.string().uuid(), currencyCodes: z.array(z.string().trim().min(2).max(5)).max(20) }))
    .mutation(async ({ input, ctx }) => {
      const res = await getUsersService().setCountryAccess(input, ctx.user);
      await invalidatePermissionsUserMatrixCache();
      await getSessionStore()
        .refreshUserCountryMemberships(input.userId)
        .catch(() => {});
      return res;
    }),

  /**
   * One-click fix for a "hidden from Assign" closer (Team Analysis warning):
   * grants the branch's country in the branch's company. The service re-checks
   * the gap inside the caller's company scope, so only a listed gap can be fixed.
   */
  grantCloserCountry: permissionProcedure('users.update')
    .input(z.object({ userId: z.string().uuid(), branchId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      const res = await getUsersService().grantCloserCountryGap(
        input,
        ctx.user,
        ctx.effectiveBranchIds ?? null,
      );
      await invalidatePermissionsUserMatrixCache();
      await getSessionStore()
        .refreshUserCountryMemberships(input.userId)
        .catch(() => {});
      return res;
    }),

  /**
   * Re-stamp the user's permission snapshot from the current template baseline.
   *
   * Use case: a user was created during a window when `role_template_permissions`
   * was empty (or before the snapshot model was wired up), so their
   * `user_permissions` table is empty and every permission check fails. This
   * mutation re-reads the current template baseline + any existing per-user
   * overrides and stamps fresh rows. Idempotent — safe to call repeatedly.
   *
   * Gated to staff-admin (`users.staff.update`) — same audience that can edit
   * permissions through the matrix. Honoured by SUPER_ADMIN bypass.
   */
  restampPermissions: permissionProcedure('users.staff.update', 'rbac.templates.manage')
    .input(z.object({ userId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      const res = await getUsersService().restampPermissions(input.userId, ctx.user);
      await invalidatePermissionsUserMatrixCache();
      return res;
    }),

  /**
   * Reset a user's permissions to the pure role-template defaults — strips ALL
   * per-user overrides. The user ends up with exactly the permissions their role
   * template provides.
   */
  resetPermissionsToDefaults: permissionProcedure('users.staff.update', 'rbac.templates.manage')
    .input(z.object({ userId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      const res = await getUsersService().resetPermissionsToDefaults(input.userId, ctx.user);
      await invalidatePermissionsUserMatrixCache();
      return { success: true, ...res };
    }),

  /**
   * Deactivate a staff member (sets DEACTIVATED, kills sessions).
   * Gated by `users.deactivate` (SuperAdmin always allowed in service).
   */
  deactivate: permissionProcedure('users.deactivate')
    .meta({ branchScopedMutation: true })
    .input(
      z.object({
        userId: z.string().uuid(),
        branchId: z.string().uuid().optional(),
        // Last working day (YYYY-MM-DD), saved as exit_date. Omitted = today.
        lastWorkingDay: lastWorkingDaySchema.optional(),
      }),
    )
    .mutation(async ({ input, ctx }) => {
      return getUsersService().deactivate(input.userId, ctx.user, input.lastWorkingDay);
    }),

  /**
   * Reset a user's password (SuperAdmin only).
   * Forces them to re-login with the new password.
   */
  resetPassword: permissionProcedure('users.deactivate')
    .meta({ branchScopedMutation: true })
    .input(resetPasswordSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...resetInput } = input;
      return getUsersService().resetPassword(resetInput, ctx.user);
    }),

  /**
   * Get pending email change request for a user (SuperAdmin only).
   */
  getPendingEmailChange: permissionProcedure('users.update')
    .input(z.object({ userId: z.string().uuid() }))
    .query(async ({ input }) => {
      return getUsersService().getPendingEmailChangeForUser(input.userId);
    }),

  /**
   * Approve or reject an email change request (SuperAdmin only).
   */
  processEmailChange: permissionProcedure('users.update')
    .meta({ branchScopedMutation: true })
    .input(processEmailChangeSchema.extend({ branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const { branchId: _branchId, ...processInput } = input;
      return getUsersService().processEmailChange(processInput, ctx.user);
    }),

  /**
   * Resend invite email for a PENDING user with fresh credentials.
   */
  resendInvite: permissionProcedure('users.create')
    .input(z.object({ userId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      return getUsersService().resendInvite(input.userId, ctx.user);
    }),

  /**
   * Permanently delete a PENDING invite (never logged in).
   * Same gate as create / resend invite.
   */
  deletePending: permissionProcedure('users.create')
    .meta({ branchScopedMutation: true })
    .input(z.object({ userId: z.string().uuid(), branchId: z.string().uuid().optional() }))
    .mutation(async ({ input, ctx }) => {
      const res = await getUsersService().deletePending(input.userId, ctx.user);
      await invalidatePermissionsUserMatrixCache();
      return res;
    }),

});
