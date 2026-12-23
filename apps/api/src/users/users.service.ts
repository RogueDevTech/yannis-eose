import { Injectable, Inject, Logger, forwardRef } from '@nestjs/common';
import { TRPCError } from '@trpc/server';
import * as bcrypt from 'bcrypt';
import { randomBytes, randomUUID } from 'crypto';
import { eq, and, desc, asc, ilike, or, count, countDistinct, ne, inArray, notInArray, sql, isNull, type SQL } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { db as schema, LEAVER_STATUSES, SYSTEM_ACTOR_ID } from '@yannis/shared';
import type {
  SetupSuperAdminInput,
  CreateStaffInput,
  UpdateStaffInput,
  ListUsersInput,
  ListUsersRosterSummaryInput,
  ResetPasswordInput,
} from '@yannis/shared';
import {
  canonicalPermissionCode,
  mergePermissionSnapshot,
} from '@yannis/shared';
import { DRIZZLE } from '../database/database.module';
import { AuthService } from '../auth/auth.service';
import { UserBundleCacheService } from '../auth/user-bundle-cache.service';
import { withActor } from '../common/db/with-actor';
import { nigeriaToday } from '../common/utils/date-range';
import { lastWorkingDayError } from './exit-date';
import { removeLeaverFromOpenPayrolls } from '../hr/payroll-leavers';
import { NotificationsService } from '../notifications/notifications.service';
import { PermissionsService } from '../permissions/permissions.service';
import { EventsService } from '../events/events.service';
import { resolveRoleTemplateBaselineCodes } from '../permissions/role-template-baseline';
import type { SessionUser } from '../common/decorators/current-user.decorator';
import { ADMIN_LEVEL_ROLES, canAccessStaffHrUserDetail, canEditUser, isAdminLevelRole, isOrgWideDepartmentHead } from '../common/authz';
import { hasFinanceAccess } from '../common/utils/strip-finance-fields';
import { BranchTeamsService } from '../branches/branch-teams.service';
import { CacheService } from '../common/cache/cache.service';
import { permissionRequestTypeTextEq } from '../common/db/permission-request-type-sql';

type DbTx = Parameters<Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]>[0];

/** A CS closer the Assign lists hide in a branch: see `listCloserCountryGaps`. */
export type CloserCountryGap = {
  userId: string;
  userName: string;
  branchId: string;
  branchName: string;
  companyId: string;
  companyName: string;
  currencyCode: string;
  orders30d: number;
};

/** Strip ILIKE metacharacters so user input cannot widen patterns (aligned with searchForPushTarget). */
function sanitizeListUsersSearch(raw: string): string {
  return raw.replace(/[%_\\]/g, ' ').trim();
}

/** Normalize a staff name for duplicate detection: lowercased, trimmed, single-spaced. */
function normalizeStaffName(raw: string): string {
  return raw.toLowerCase().trim().replace(/\s+/g, ' ');
}

/** Levenshtein edit distance — used to flag typo-level name duplicates. */
function nameEditDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev: number[] = [];
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    let prevDiag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = prev[j]!;
      const cost = a.charAt(i - 1) === b.charAt(j - 1) ? 0 : 1;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, prevDiag + cost);
      prevDiag = tmp;
    }
  }
  return prev[n]!;
}

/**
 * True when two staff names are close enough to be the same person — exact
 * after normalization, or within a small edit distance (a typo like
 * "Temidayo" vs "Timidayo"). The distance check is gated on length so short
 * names don't false-positive against each other.
 */
function staffNamesLikelyDuplicate(a: string, b: string): boolean {
  const na = normalizeStaffName(a);
  const nb = normalizeStaffName(b);
  if (na.length === 0 || nb.length === 0) return false;
  if (na === nb) return true;
  if (Math.min(na.length, nb.length) < 6) return false;
  return nameEditDistance(na, nb) <= 2;
}

const BRANCH_ELIGIBLE_ROLES = new Set([
  'MEDIA_BUYER',
  'HEAD_OF_MARKETING',
  'CS_CLOSER',
  'HEAD_OF_CS',
  'BRANCH_ADMIN',
  // HR_MANAGER added 2026-05-19: HR keeps current permissions but data
  // visibility (staff, payroll, onboarding) is scoped to assigned branch.
  'HR_MANAGER',
]);

/**
 * A leaver's exit date when HR did not give a last working day: the one already
 * on file, else today in Lagos. Payroll + attendance only keep a non-ACTIVE
 * person for periods up to it (owner ticket 2026-12-07). HR should give the real
 * last working day (see ./exit-date.ts, ticket 2026-12-14).
 */
const exitDateTodayUnlessSet = () =>
  sql`COALESCE(${schema.users.exitDate}, (now() AT TIME ZONE 'Africa/Lagos')::date)`;

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
    private readonly authService: AuthService,
    private readonly notificationsService: NotificationsService,
    private readonly permissionsService: PermissionsService,
    private readonly eventsService: EventsService,
    @Inject(forwardRef(() => UserBundleCacheService))
    private readonly userBundleCache: UserBundleCacheService,
    private readonly branchTeams: BranchTeamsService,
    private readonly cache: CacheService,
  ) {}

  /**
   * Drop the per-viewer `branches.list` cache after a staff create/update has
   * rewritten `user_branches`. That cache (15-min TTL) feeds the header branch
   * switcher; without this, an HR-side branch edit leaves the affected user's
   * header showing the stale branch set — and a multi-branch user can lose the
   * dropdown entirely. The branch router invalidates the same `cache:branches:list:*`
   * pattern from its own assignUser/removeUser mutations.
   */
  private invalidateBranchesListCache(): void {
    void this.cache.delPattern('cache:branches:list:*').catch(() => {});
  }

  private defaultScopeForRole(role: string): { scopeGlobal: boolean; scopeOrgWideHead: boolean } {
    if (isAdminLevelRole(role)) {
      return { scopeGlobal: true, scopeOrgWideHead: false };
    }
    if (role === 'HEAD_OF_CS' || role === 'HEAD_OF_LOGISTICS' || role === 'HEAD_OF_MARKETING') {
      return { scopeGlobal: false, scopeOrgWideHead: true };
    }
    return { scopeGlobal: false, scopeOrgWideHead: false };
  }

  private async resolveRoleTemplateIdForEnumRole(role: string): Promise<string | null> {
    const rows = await this.db
      .select({ id: schema.roleTemplates.id })
      .from(schema.roleTemplates)
      .where(
        and(
          eq(schema.roleTemplates.kind, 'SYSTEM'),
          eq(schema.roleTemplates.mappedRole, role as never),
          isNull(schema.roleTemplates.validTo),
        ),
      )
      .limit(1);
    return rows[0]?.id ?? null;
  }

  /** Duplicate `users.phone` lookup for create (no exclude) or update (exclude target user). */
  private async selectStaffPhoneConflictRows(
    phone: string,
    excludeUserId?: string,
  ): Promise<Array<{ name: string | null; email: string | null }>> {
    const whereClause =
      excludeUserId !== undefined
        ? and(eq(schema.users.phone, phone), ne(schema.users.id, excludeUserId))
        : eq(schema.users.phone, phone);
    return this.db
      .select({ name: schema.users.name, email: schema.users.email })
      .from(schema.users)
      .where(whereClause)
      .limit(1);
  }

  private throwIfStaffPhoneConflictRows(
    rows: ReadonlyArray<{ name: string | null; email: string | null }>,
  ): void {
    const hit = rows[0];
    if (!hit) return;
    throw new TRPCError({
      code: 'CONFLICT',
      message: `Phone number already in use by ${hit.name} (${hit.email}). Each user must have a unique number.`,
    });
  }

  private async selectPendingUserCreationRequestDuplicate(params: {
    email: string;
    phone: string;
  }): Promise<{ id: string } | undefined> {
    const normalizedEmail = params.email.trim().toLowerCase();
    const normalizedPhone = params.phone.trim();
    const [duplicate] = await this.db
      .select({ id: schema.permissionRequests.id })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'USER_CREATION'),
          or(
            sql`LOWER((${schema.permissionRequests.payload}->>'email')) = ${normalizedEmail}`,
            sql`(${schema.permissionRequests.payload}->>'phone') = ${normalizedPhone}`,
          ),
        ),
      )
      .limit(1);
    return duplicate;
  }

  private async selectPendingRoleChangeRequestDuplicate(
    targetUserId: string,
  ): Promise<{ id: string } | undefined> {
    const [duplicate] = await this.db
      .select({ id: schema.permissionRequests.id })
      .from(schema.permissionRequests)
      .where(
        and(
          eq(schema.permissionRequests.status, 'PENDING'),
          permissionRequestTypeTextEq(schema.permissionRequests.type, 'ROLE_CHANGE'),
          eq(schema.permissionRequests.targetUserId, targetUserId),
        ),
      )
      .limit(1);
    return duplicate;
  }

  /**
   * Stamp merged template ∪ overrides onto `user_permissions` (snapshot model).
   * Replaces all current rows for the user; runtime gates read only these rows (+ SuperAdmin catalog).
   */
  private async replaceUserPermissionSnapshot(
    tx: DbTx,
    params: {
      userId: string;
      roleTemplateId: string;
      role: string;
      overrides: Record<string, boolean>;
      actorId: string;
    },
  ): Promise<void> {
    const templateCodes = await resolveRoleTemplateBaselineCodes(tx, params.roleTemplateId, params.role);
    if (templateCodes.length === 0 && params.role !== 'SUPER_ADMIN') {
      this.logger.warn(
        `replaceUserPermissionSnapshot: empty baseline for user ${params.userId} (role=${params.role}, template=${params.roleTemplateId}). ` +
          'Check permission seed / role_template_permissions / role_permissions.',
      );
    }
    const { granted, revoked } = mergePermissionSnapshot(templateCodes, params.overrides);

    await tx
      .delete(schema.userPermissions)
      .where(and(eq(schema.userPermissions.userId, params.userId), isNull(schema.userPermissions.validTo)));

    const allCodes = [...new Set([...granted, ...revoked])];
    if (allCodes.length === 0) return;

    // Single-round-trip stamp. Replaces the prior 2-step "SELECT permissions WHERE
    // code IN (...)" + "INSERT VALUES" pattern, which spent an extra RTT just to
    // resolve permission_id. On Aiven (high latency to the DB region) this shaves
    // ~150-500ms off the create path. UUIDs are generated client-side to match
    // the `uuidv7Pk` schema default — `user_permissions.id` has no DB-level
    // `DEFAULT gen_random_uuid()`.
    const grantedSet = new Set(granted);
    const codeFlagPairs = allCodes.map((code) => ({
      // crypto.randomUUID() (v4) is fine here — the v7-ness in `uuidv7Pk` is for
      // insert locality, but stamps go in one batch so locality is irrelevant.
      // Avoids pulling the `uuidv7` package into apps/api.
      id: randomUUID(),
      code,
      granted: grantedSet.has(code),
    }));
    const valuesSql = sql.join(
      codeFlagPairs.map(
        (pair) => sql`(${pair.id}::uuid, ${pair.code}::text, ${pair.granted}::boolean)`,
      ),
      sql`, `,
    );
    const inserted = await tx.execute<{ id: string }>(sql`
      INSERT INTO user_permissions (id, user_id, permission_id, granted, granted_by)
      SELECT
        v.id,
        ${params.userId}::uuid,
        p.id,
        v.granted,
        ${params.actorId}::uuid
      FROM (VALUES ${valuesSql}) AS v(id, code, granted)
      INNER JOIN permissions p
        ON p.code = v.code
        AND p.valid_to IS NULL
      RETURNING id
    `);

    if (inserted.length !== codeFlagPairs.length) {
      // Some codes didn't resolve to a permission row — typically a stale catalog.
      // Identify the gap so the error names the bad codes (matches prior behaviour).
      const knownCodes = await tx
        .select({ code: schema.permissions.code })
        .from(schema.permissions)
        .where(inArray(schema.permissions.code, allCodes));
      const known = new Set(knownCodes.map((r) => canonicalPermissionCode(r.code)));
      const missing = allCodes.filter((c) => !known.has(c));
      if (missing.length > 0) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Unknown permission code(s): ${missing.join(', ')}`,
        });
      }
    }
  }

  /**
   * Generate a secure random password.
   */
  private generatePassword(length = 12): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789!@#$';
    const bytes = randomBytes(length);
    return Array.from(bytes, (b) => chars[b % chars.length]).join('');
  }

  /**
   * Mask a phone number for API responses.
   *
   * The Lead Fortress pillar (CLAUDE.md) protects **customer** phone numbers absolutely —
   * those never leave the server unmasked except via the VOIP bridge. This helper is for
   * **staff** phone numbers, where the policy is different: staff need to call/text each
   * other, so HR-class viewers, admins, and heads (viewing their direct reports) see the
   * raw value, while peers fall back to a masked display.
   *
   * 08031234567 → 0803****4567
   */
  private maskPhone(phone: string | null | undefined): string | null {
    if (!phone) return null;
    if (phone.length < 8) return '****';
    return phone.substring(0, 4) + '****' + phone.substring(phone.length - 4);
  }

  /**
   * Decide whether the actor should see the unmasked staff phone for `target`.
   *
   * Visible to: the user themselves, admin-class roles, HR managers, anyone with
   * `users.read` / `hr.read` permission, and heads viewing their direct-report role
   * scope. Other authenticated users see the masked form.
   *
   * Note: this gates the *staff* phone field on `users.phone`. Customer phone numbers
   * (on `orders`, `cart_submissions`, etc.) are governed by the column-level masking
   * + VOIP bridge rules and never reach this helper.
   */
  private canSeeStaffPhone(
    actor: { id: string; role: string; permissions?: string[] } | null | undefined,
    target: { id: string; role: string },
  ): boolean {
    if (!actor) return false;
    if (actor.id === target.id) return true;
    if (actor.role === 'SUPER_ADMIN') return true;

    const perms = actor.permissions ?? [];
    if (perms.includes('users.read') || perms.includes('hr.read') || perms.includes('hr.write'))
      return true;

    if ((perms.includes('cs.teamOverview') || perms.includes('team.supervise_cs')) && target.role === 'CS_CLOSER')
      return true;
    if (perms.includes('marketing.teamOverview') && target.role === 'MEDIA_BUYER') return true;
    if (
      perms.includes('team.supervise_logistics') &&
      ['LOGISTICS_MANAGER', 'TPL_MANAGER', 'STOCK_MANAGER'].includes(target.role)
    ) {
      return true;
    }
    return false;
  }

  /** Returns the raw phone when the actor is authorized; otherwise the masked form. */
  private resolveStaffPhone(
    actor: { id: string; role: string; permissions?: string[] } | null | undefined,
    target: { id: string; role: string; phone: string | null },
  ): string | null {
    return this.canSeeStaffPhone(actor, target) ? target.phone : this.maskPhone(target.phone);
  }

  private async getUserBranchMemberships(userIds: string[]): Promise<Map<string, Array<{
    branchId: string;
    branchName: string;
    branchCode: string;
    isPrimary: boolean;
    roleInBranch: string | null;
    groupId: string | null;
    groupName: string | null;
  }>>> {
    if (userIds.length === 0) return new Map();

    const rows = await this.db
      .select({
        userId: schema.userBranches.userId,
        branchId: schema.userBranches.branchId,
        branchName: schema.branches.name,
        branchCode: schema.branches.code,
        isPrimary: schema.userBranches.isPrimary,
        roleInBranch: schema.userBranches.roleInBranch,
        groupId: schema.branches.groupId,
        groupName: schema.branchGroups.name,
      })
      .from(schema.userBranches)
      .innerJoin(schema.branches, eq(schema.branches.id, schema.userBranches.branchId))
      .leftJoin(schema.branchGroups, eq(schema.branchGroups.id, schema.branches.groupId))
      .where(inArray(schema.userBranches.userId, userIds))
      .orderBy(desc(schema.userBranches.isPrimary), asc(schema.branches.name));

    const membershipsByUser = new Map<string, Array<{
      branchId: string;
      branchName: string;
      branchCode: string;
      isPrimary: boolean;
      roleInBranch: string | null;
      groupId: string | null;
      groupName: string | null;
    }>>();
    for (const row of rows) {
      const existing = membershipsByUser.get(row.userId) ?? [];
      existing.push({
        branchId: row.branchId,
        branchName: row.branchName,
        branchCode: row.branchCode,
        isPrimary: row.isPrimary,
        roleInBranch: row.roleInBranch ?? null,
        groupId: row.groupId ?? null,
        groupName: row.groupName ?? null,
      });
      membershipsByUser.set(row.userId, existing);
    }
    return membershipsByUser;
  }

  /**
   * One-time SuperAdmin setup.
   * Only works when no users exist in the database.
   */
  async setupSuperAdmin(input: SetupSuperAdminInput) {
    const existingRows = await this.db
      .select({ count: count() })
      .from(schema.users);

    const existingCount = existingRows[0]?.count ?? 0;
    if (existingCount > 0) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Setup has already been completed. A SuperAdmin already exists.',
      });
    }

    const passwordHash = await this.authService.hashPassword(input.password);

    // First-run setup: no user exists yet to act, so the system actor creates it.
    const rows = await withActor(this.db, { id: SYSTEM_ACTOR_ID }, (tx) =>
      tx
        .insert(schema.users)
        .values({
          name: input.name,
          email: input.email.toLowerCase(),
          passwordHash,
          role: 'SUPER_ADMIN',
          status: 'ACTIVE',
          capacity: 100,
        })
        .returning({
          id: schema.users.id,
          name: schema.users.name,
          email: schema.users.email,
          role: schema.users.role,
          status: schema.users.status,
          createdAt: schema.users.createdAt,
        }),
    );

    const user = rows[0];
    if (!user) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to create SuperAdmin',
      });
    }

    return user;
  }

  /**
   * Check if the system has been set up (any users exist).
   */
  async isSetupComplete(): Promise<boolean> {
    const rows = await this.db
      .select({ count: count() })
      .from(schema.users);

    return (rows[0]?.count ?? 0) > 0;
  }

  /**
   * Internal: Create user from payload. Used when SuperAdmin approves a USER_CREATION request.
   * Same logic as createStaff but bypasses HR scope checks.
   */
  async createStaffFromPayload(input: CreateStaffInput, actor: SessionUser) {
    // Approval replay — the name was already vetted when HR submitted the
    // request, so never re-trigger the interactive duplicate-name guard here.
    return this.createStaff({ ...input, confirmDuplicateName: true }, actor);
  }

  /** Existing staff whose name is close enough to be the same person (see `staffNamesLikelyDuplicate`). */
  private async findSimilarNamedUsers(
    name: string,
  ): Promise<Array<{ id: string; name: string; email: string; status: string }>> {
    const rows = await this.db
      .select({ id: schema.users.id, name: schema.users.name, email: schema.users.email, status: schema.users.status })
      .from(schema.users);
    return rows.filter((u) => staffNamesLikelyDuplicate(u.name, name)).slice(0, 5);
  }

  /** CONFLICT error for a taken email — points at reactivation when the existing account is deactivated. */
  private emailTakenError(status: string): TRPCError {
    const reactivatable = status !== 'ACTIVE' && status !== 'PENDING';
    return new TRPCError({
      code: 'CONFLICT',
      message: reactivatable
        ? 'An account with this email already exists but is deactivated. Reactivate that staff member instead of creating a new account.'
        : 'A user with this email already exists',
    });
  }

  /**
   * Create a new staff member with full settings.
   * Handles: product assignments, inline commission plan, phone masking.
   * If actor is HR (non-SuperAdmin) and role is sensitive, creates permission_request instead.
   */
  async createStaff(input: CreateStaffInput, actor: SessionUser) {
    // Preserve SuperAdmin singleton invariant: SUPER_ADMIN can ONLY be created via the public
    // /auth/setup flow (setupSuperAdmin), never via createStaff. Anyone attempting it is blocked.
    if (input.role === 'SUPER_ADMIN') {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message:
          'SUPER_ADMIN is a singleton and cannot be created via staff management. Use the initial setup flow.',
      });
    }

    // Soft duplicate-name guard. A near-identical name almost always means an
    // existing staff member is being re-created instead of reactivated — incl.
    // a typo'd name + email, which the exact-email check below can't catch.
    // The admin confirms past it in a modal (form resubmits with the flag);
    // `createStaffFromPayload` (approval replay) and bulk import set the flag
    // up front so they're never blocked.
    if (input.confirmDuplicateName !== true) {
      const nameDuplicates = await this.findSimilarNamedUsers(input.name);
      if (nameDuplicates.length > 0) {
        return {
          requiresDuplicateConfirmation: true as const,
          duplicates: nameDuplicates,
          message:
            'A staff member with a very similar name already exists. Reactivate their account instead of creating a duplicate, or confirm to continue.',
        };
      }
    }

    // Sensitive-role approval flow: anyone other than SuperAdmin attempting to create a sensitive
    // role (ADMIN, FINANCE_OFFICER, etc.) generates a permission_request the SuperAdmin must approve.
    // This covers: HR creating any sensitive role, AND ADMIN creating another ADMIN.
    const isSuperAdmin = actor.role === 'SUPER_ADMIN';
    if (!isSuperAdmin && this.permissionsService.isSensitiveRole(input.role)) {
      // Same identifiers SuperAdmin will enforce on approve — fail fast so the queue
      // never fills with payloads that cannot be applied (duplicate phone/email).
      if (!input.phone) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Phone number is required.',
        });
      }
      const [phoneConflictRows, existingEmailRows] = await Promise.all([
        this.selectStaffPhoneConflictRows(input.phone),
        this.db
          .select({ id: schema.users.id, status: schema.users.status })
          .from(schema.users)
          .where(eq(schema.users.email, input.email.toLowerCase()))
          .limit(1),
      ]);
      this.throwIfStaffPhoneConflictRows(phoneConflictRows);
      if (existingEmailRows[0]) {
        throw this.emailTakenError(existingEmailRows[0].status);
      }
      const duplicatePending = await this.selectPendingUserCreationRequestDuplicate({
        email: input.email,
        phone: input.phone,
      });
      if (duplicatePending) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'A pending user-creation approval request already exists for this email or phone number.',
        });
      }

      const [req] = await withActor(this.db, actor, async (tx) =>
        tx
          .insert(schema.permissionRequests)
          .values({
            type: 'USER_CREATION',
            status: 'PENDING',
            requesterId: actor.id,
            requestedRole: input.role,
            reason: `HR requested creation of user with role ${input.role}`,
            payload: input as unknown as Record<string, unknown>,
          })
          .returning({ id: schema.permissionRequests.id }),
      );

      if (req?.id) {
        this.notificationsService.enqueueCreateForRole('SUPER_ADMIN', {
          type: 'approval:permission_request',
          title: 'Permission request pending',
          body: `HR requested to create user "${input.name}" (${input.email}) with role ${input.role}.`,
          data: { requestId: req.id, type: 'USER_CREATION' },
        });

        return {
          requiresApproval: true,
          requestId: req.id,
          message: 'User creation request submitted. SuperAdmin will review.',
        };
      }
    }

    // Sensitive-permission self-escalation guard (mirrors update()). A
    // non-sensitive role can still carry sensitive `permissionOverrides` that
    // get stamped straight into the snapshot below — a non-SuperAdmin must not
    // be able to mint a puppet account with elevated codes they don't hold.
    if (input.permissionOverrides !== undefined && actor.role !== 'SUPER_ADMIN') {
      const actorCodes = new Set(
        (actor.permissions ?? []).map((c) => canonicalPermissionCode(c)),
      );
      const grantedSensitive = Object.entries(
        (input.permissionOverrides ?? {}) as Record<string, boolean>,
      )
        .filter(([, granted]) => granted === true)
        .map(([code]) => canonicalPermissionCode(code))
        .filter((code) => this.permissionsService.isSensitivePermission(code))
        .filter((code) => !actorCodes.has(code));
      if (grantedSensitive.length > 0) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: `Only SuperAdmin can grant these permissions: ${grantedSensitive.join(', ')}.`,
        });
      }
    }

    // Phone + branch payload are validated synchronously (no DB) so we can short-circuit
    // before the round-trip pre-flight queries below. This trims ~1 RTT off the timeout
    // budget when the user submits an obviously-invalid form.
    if (!input.phone) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Phone number is required.',
      });
    }
    const roleNeedsBranch = BRANCH_ELIGIBLE_ROLES.has(input.role);
    // Org-wide roles can still receive branch IDs for company-group scoping
    // (SuperAdmin assigns them to a group's branches). Accept them when provided.
    const requestedBranchIds = roleNeedsBranch
      ? [...new Set(input.branchIds ?? [])]
      : [...new Set(input.branchIds ?? [])].filter(Boolean);
    if (roleNeedsBranch && input.primaryBranchId && !requestedBranchIds.includes(input.primaryBranchId)) {
      requestedBranchIds.push(input.primaryBranchId);
    }
    if (roleNeedsBranch && requestedBranchIds.length === 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'At least one branch is required',
      });
    }
    if (roleNeedsBranch && !input.primaryBranchId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Primary branch is required',
      });
    }

    // Run the pre-flight DB checks in parallel — they're independent, and on
    // a high-latency Aiven link the sequential version cost extra RTTs
    // before the transaction even opened. Promise.all collapses to ~1 RTT total.
    //
    // CEO directive 2026-05-03: org-wide head roles (HEAD_OF_CS / HEAD_OF_MARKETING
    // / HEAD_OF_LOGISTICS) and company-wide HR_MANAGER are NO LONGER singletons.
    // Permissions gate capability; multiple holders are allowed (e.g. handover
    // periods, co-heads, regional heads). The DB unique indexes were dropped in
    // migration 0108. The frontend still surfaces a soft warning so admins can
    // see existing holders and confirm intent — see UserCreatePage / users.router.
    const [existingRows, phoneRows, activeBranchRows] = await Promise.all([
      this.db
        .select({
          id: schema.users.id,
          name: schema.users.name,
          email: schema.users.email,
          role: schema.users.role,
          status: schema.users.status,
          capacity: schema.users.capacity,
          logisticsLocationId: schema.users.logisticsLocationId,
          phone: schema.users.phone,
          createdAt: schema.users.createdAt,
        })
        .from(schema.users)
        .where(eq(schema.users.email, input.email.toLowerCase()))
        .limit(1),
      this.db
        .select({ id: schema.users.id, name: schema.users.name, email: schema.users.email })
        .from(schema.users)
        .where(eq(schema.users.phone, input.phone))
        .limit(1),
      requestedBranchIds.length > 0
        ? this.db
            .select({ id: schema.branches.id })
            .from(schema.branches)
            .where(
              and(
                inArray(schema.branches.id, requestedBranchIds),
                eq(schema.branches.status, 'ACTIVE'),
                sql`(${schema.branches.groupId} IS NULL OR ${schema.branches.groupId} IN (SELECT id FROM branch_groups WHERE status = 'ACTIVE'))`,
              ),
            )
        : Promise.resolve([] as Array<{ id: string }>),
    ]);

    // ── Cross-group invite: email exists but target group differs ──
    // Instead of blocking, add the existing user to the new company group's
    // branches. The creator sees it like a normal staff creation; the existing
    // user gains access to the new company seamlessly (notification + header
    // branch switcher). No new user record, no duplicate data.
    if (existingRows[0]) {
      const existingUser = existingRows[0];
      if (existingUser.status !== 'ACTIVE' && existingUser.status !== 'PENDING') {
        throw this.emailTakenError(existingUser.status);
      }

      // Resolve the target company group from the requested branches (branch-
      // eligible roles) or from the actor's active group context (org-wide roles
      // like FINANCE_OFFICER that don't have branch assignments).
      let targetGroupId: string | null = null;
      if (requestedBranchIds.length > 0) {
        const [bRow] = await this.db
          .select({ groupId: schema.branches.groupId })
          .from(schema.branches)
          .where(eq(schema.branches.id, requestedBranchIds[0]!))
          .limit(1);
        targetGroupId = bRow?.groupId ?? null;
      } else if (actor.activeGroupId) {
        targetGroupId = actor.activeGroupId;
      }

      // Resolve groups the existing user already belongs to
      const existingMemberships = await this.db
        .select({
          branchId: schema.userBranches.branchId,
          groupId: schema.branches.groupId,
        })
        .from(schema.userBranches)
        .innerJoin(schema.branches, eq(schema.userBranches.branchId, schema.branches.id))
        .where(eq(schema.userBranches.userId, existingUser.id));

      const existingGroupIds = new Set(
        existingMemberships.map((m) => m.groupId).filter(Boolean) as string[],
      );
      const currentBranchSet = new Set(existingMemberships.map((m) => m.branchId));

      // Different company group → invite path
      const isCrossGroupInvite = targetGroupId && !existingGroupIds.has(targetGroupId);

      if (isCrossGroupInvite && requestedBranchIds.length > 0) {
        // Validate requested branches
        if (activeBranchRows.length !== requestedBranchIds.length) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'One or more selected branches are missing or inactive',
          });
        }

        const newBranchIds = requestedBranchIds.filter((id) => !currentBranchSet.has(id));
        if (newBranchIds.length === 0) {
          throw this.emailTakenError(existingUser.status);
        }

        await withActor(this.db, actor, async (tx) => {
          await tx.insert(schema.userBranches).values(
            newBranchIds.map((branchId) => ({
              userId: existingUser.id,
              branchId,
              isPrimary: false,
              roleInBranch: null,
            })),
          );
        });

        void this.userBundleCache.invalidate(existingUser.id);
        this.invalidateBranchesListCache();

        this.notificationsService.enqueueCreate({
          userId: existingUser.id,
          type: 'account:updated',
          title: 'You have been added to a new company',
          body: `You now have access to ${newBranchIds.length} additional branch(es). Switch branches in the header to view them.`,
          data: { addedBranchIds: newBranchIds },
        });

        return {
          ...existingUser,
          phone: existingUser.phone,
          invited: true as const,
        };
      }

      if (isCrossGroupInvite && requestedBranchIds.length === 0) {
        // Org-wide role (no branch assignment) being invited to a different group.
        // The user already exists globally — just return success. They'll see the
        // new group's data when they switch context in the header.
        return {
          ...existingUser,
          phone: existingUser.phone,
          invited: true as const,
        };
      }

      // Same group or no group context → true duplicate
      throw this.emailTakenError(existingUser.status);
    }

    this.throwIfStaffPhoneConflictRows(phoneRows);

    if (activeBranchRows.length !== requestedBranchIds.length) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'One or more selected branches are missing or inactive',
      });
    }

    // Auto-generate a secure password for the new user
    const plainPassword = this.generatePassword();
    const passwordHash = await this.authService.hashPassword(plainPassword);

    const defaults = this.defaultScopeForRole(input.role);
    const roleTemplateId =
      input.roleTemplateId ?? (await this.resolveRoleTemplateIdForEnumRole(input.role));
    if (!roleTemplateId) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'Role templates are not initialized for this environment. Run migrations and restart the API so the permission catalog can sync.',
      });
    }

    const scopeGlobal = input.scopeGlobal ?? defaults.scopeGlobal;
    const scopeOrgWideHead = input.scopeOrgWideHead ?? defaults.scopeOrgWideHead;
    const scopeTeamSupervisor = input.scopeTeamSupervisor ?? false;

    const user = await withActor(this.db, actor, async (tx) => {

      // If inline compensation provided, create a commission plan first
      let commissionPlanId = input.commissionPlanId ?? null;
      if (input.compensation && !commissionPlanId) {
        const comp = input.compensation;
        const hasAnyCompensation =
          (comp.fixedSalary && comp.fixedSalary > 0) ||
          (comp.bonus && comp.bonus > 0) ||
          (comp.commissionValue && comp.commissionValue > 0) ||
          (comp.upsellCommissionValue && comp.upsellCommissionValue > 0);

        if (hasAnyCompensation) {
          const planRows = await tx
            .insert(schema.commissionPlans)
            .values({
              role: input.role,
              planName: `${input.name} - ${input.role} Plan`,
              rules: {
                baseSalary: comp.fixedSalary ?? 0,
                bonus: comp.bonus ?? 0,
                perOrderRate: comp.commissionType === 'PERCENTAGE' ? 0 : (comp.commissionValue ?? 0),
                perOrderPercentage: comp.commissionType === 'PERCENTAGE' ? (comp.commissionValue ?? 0) : 0,
                commissionType: comp.commissionType ?? 'FLAT',
                upsellCommissionType: comp.upsellCommissionType ?? 'FLAT',
                upsellCommissionValue: comp.upsellCommissionValue ?? 0,
                salesTargetEnabled: comp.salesTargetEnabled ?? false,
                salesTargetPercentage: comp.salesTargetPercentage ?? 0,
              },
              effectiveFrom: new Date(),
              createdBy: actor.id,
            })
            .returning({ id: schema.commissionPlans.id });

          commissionPlanId = planRows[0]?.id ?? null;
        }
      }

      // Insert user with all fields
      const rows = await tx
        .insert(schema.users)
        .values({
          name: input.name,
          email: input.email.toLowerCase(),
          passwordHash,
          role: input.role,
          roleTemplateId,
          scopeGlobal,
          scopeOrgWideHead,
          scopeTeamSupervisor,
          status: 'PENDING', // New users stay PENDING until first login (then auth sets ACTIVE)
          capacity: input.capacity ?? 10,
          logisticsLocationId: input.logisticsLocationId ?? null,
          primaryBranchId: input.primaryBranchId ?? null,
          // Default joining date to today (WAT) so new staff enter the attendance
          // roster from day one instead of being silently absent from attendance.
          dateOfJoining: input.dateOfJoining ?? nigeriaToday(),
          phone: input.phone ?? null,
          visibleOrderStatuses: input.visibleOrderStatuses ?? null,
          restrictProductAccess: input.restrictProductAccess ?? false,
          commissionPlanId,
          // Branch Admins don't mark their own attendance — exclude by default.
          attendanceExcluded: input.role === 'BRANCH_ADMIN',
        })
        .returning({
          id: schema.users.id,
          name: schema.users.name,
          email: schema.users.email,
          role: schema.users.role,
          status: schema.users.status,
          capacity: schema.users.capacity,
          logisticsLocationId: schema.users.logisticsLocationId,
          phone: schema.users.phone,
          createdAt: schema.users.createdAt,
        });

      const createdUser = rows[0];
      if (!createdUser) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create user',
        });
      }

      if (requestedBranchIds.length > 0) {
        // Per-company primary: when primaryBranchByGroup is provided, each group
        // gets its own primary branch. Otherwise fall back to single primaryBranchId.
        const primaryBranchIdSet = new Set(
          input.primaryBranchByGroup
            ? Object.values(input.primaryBranchByGroup)
            : input.primaryBranchId ? [input.primaryBranchId] : [],
        );
        await tx.insert(schema.userBranches).values(
          requestedBranchIds.map((branchId) => ({
            userId: createdUser.id,
            branchId,
            isPrimary: primaryBranchIdSet.has(branchId),
            roleInBranch: null,
          })),
        );
      } else {
        // Non-branch-eligible roles (Stock Manager, Finance Officer, etc.)
        // still need company-group isolation. Auto-assign them to all branches
        // in the creator's active group so existing branch-scoped queries
        // (effectiveBranchIds, user_branches joins) scope correctly.
        let groupId = actor.activeGroupId ?? null;
        // Fallback: if the creator has no activeGroupId (e.g. legacy session),
        // resolve from the first active company group so org-wide users always
        // get branches assigned.
        if (!groupId) {
          const [fallbackGroup] = await tx
            .select({ id: schema.branchGroups.id })
            .from(schema.branchGroups)
            .where(eq(schema.branchGroups.status, 'ACTIVE'))
            .orderBy(asc(schema.branchGroups.createdAt))
            .limit(1);
          groupId = fallbackGroup?.id ?? null;
        }
        if (groupId) {
          const groupBranches = await tx
            .select({ id: schema.branches.id })
            .from(schema.branches)
            .where(and(
              eq(schema.branches.groupId, groupId),
              eq(schema.branches.status, 'ACTIVE'),
            ));
          if (groupBranches.length > 0) {
            await tx.insert(schema.userBranches).values(
              groupBranches.map((b, i) => ({
                userId: createdUser.id,
                branchId: b.id,
                isPrimary: i === 0,
                roleInBranch: null,
              })),
            );
          }
        }
      }

      // Multi-country: assign the user's country/currency scope. When none is
      // supplied, default to base country (NGN) so a new user is never created
      // "dark" (mirrors the migration backfill). MB / admin / view_all ignore
      // this at read time, but we still stamp NGN for consistency.
      {
        const codes = [
          ...new Set(
            (input.currencyCodes && input.currencyCodes.length > 0
              ? input.currencyCodes
              : ['NGN']
            ).map((c) => c.trim().toUpperCase()).filter(Boolean),
          ),
        ];
        // Stamp the creating company — country access is per company (0342).
        const createCountryGroupId = actor.activeGroupId ?? null;
        if (codes.length > 0 && createCountryGroupId) {
          await tx.insert(schema.userCountries).values(
            codes.map((currencyCode) => ({
              userId: createdUser.id,
              groupId: createCountryGroupId,
              currencyCode,
            })),
          );
        }
      }

      if (input.productIds && input.productIds.length > 0) {
        await tx.insert(schema.userProductAssignments).values(
          input.productIds.map((productId) => ({
            userId: createdUser.id,
            productId,
          })),
        );
      }

      if (input.role !== 'SUPER_ADMIN') {
        await this.replaceUserPermissionSnapshot(tx, {
          userId: createdUser.id,
          roleTemplateId,
          role: input.role,
          overrides: input.permissionOverrides ?? {},
          actorId: actor.id,
        });
      }

      return createdUser;
    });

    // Drop the cached user bundle (perms + role/scope/template) so the next
    // tRPC call by this user picks up the freshly stamped permissions
    // immediately instead of waiting up to the 60s TTL.
    void this.userBundleCache.invalidate(user.id);

    // New user with branch memberships — refresh the header branch switcher cache.
    if (requestedBranchIds.length > 0) {
      this.invalidateBranchesListCache();
    }

    // Send invite email with login credentials (non-blocking)
    const loginUrl = process.env['APP_URL'] ?? 'http://localhost:4001';
    this.notificationsService
      .sendInviteEmail({
        to: input.email.toLowerCase(),
        name: input.name,
        role: input.role,
        password: plainPassword,
        loginUrl: `${loginUrl}/auth`,
      })
      .then((sent) => {
        if (sent) {
          this.logger.log(`Invite email sent to ${input.email}`);
        } else {
          this.logger.warn(`Invite email not sent to ${input.email} (SendGrid may not be configured)`);
        }
      })
      .catch((err) => {
        this.logger.error(`Failed to send invite email to ${input.email}: ${err}`);
      });

    if (input.productIds && input.productIds.length > 0) {
      this.notificationsService.enqueueCreate({
        userId: user.id,
        type: 'account:updated',
        title: 'Your account was updated',
        body: `Product access: ${input.productIds.length} product(s) assigned to your account. Sign in to use the catalog.`,
        data: {
          userId: user.id,
          changedKeys: ['productIds'],
          productCount: input.productIds.length,
        },
      });
    }

    return {
      ...user,
      // Caller is the creator (passed `users.create` gate) — they always see the raw phone
      // for the staff record they just created. Customer phones never flow through this path.
      phone: user.phone,
    };
  }

  /**
   * Get a single user by ID.
   * Never returns passwordHash. Staff phone is unmasked for authorized viewers
   * (self, admins, HR, heads viewing direct reports); masked for everyone else.
   */
  async getById(
    userId: string,
    actor: { id: string; role: string; permissions?: string[] } | null = null,
    effectiveBranchIds?: string[],
    /**
     * The EDIT FORM needs every membership, not just the active company's.
     * It renders a checkbox per company group and ticks one only when all of
     * that group's branches are selected, so filtering the memberships makes
     * another company's group render UNCHECKED even though the membership
     * exists — and saving then submits that as the truth. Callers that only
     * display a user (lists, detail pages) keep the company-isolated default.
     */
    includeAllBranchMemberships = false,
  ) {
    const rows = await this.db
      .select({
        id: schema.users.id,
        name: schema.users.name,
        email: schema.users.email,
        role: schema.users.role,
        status: schema.users.status,
        capacity: schema.users.capacity,
        logisticsLocationId: schema.users.logisticsLocationId,
        phone: schema.users.phone,
        visibleOrderStatuses: schema.users.visibleOrderStatuses,
        restrictProductAccess: schema.users.restrictProductAccess,
        commissionPlanId: schema.users.commissionPlanId,
        payRoleId: schema.users.payRoleId,
        employmentType: schema.users.employmentType,
        salaryBasis: schema.users.salaryBasis,
        taxStatus: schema.users.taxStatus,
        flatMonthlyAmount: schema.users.flatMonthlyAmount,
        annualRent: schema.users.annualRent,
        tin: schema.users.tin,
        reportsToUserId: schema.users.reportsToUserId,
        crmLinked: schema.users.crmLinked,
        onboardingPayrollStatus: schema.users.onboardingPayrollStatus,
        primaryBranchId: schema.users.primaryBranchId,
        roleTemplateId: schema.users.roleTemplateId,
        scopeGlobal: schema.users.scopeGlobal,
        scopeOrgWideHead: schema.users.scopeOrgWideHead,
        scopeTeamSupervisor: schema.users.scopeTeamSupervisor,
        loginCount: schema.users.loginCount,
        lastLoginAt: schema.users.lastLoginAt,
        isTeamSupervisor: schema.users.isTeamSupervisor,
        createdAt: schema.users.createdAt,
        updatedAt: schema.users.updatedAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);

    const user = rows[0];
    if (!user) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
    }

    const membershipsByUser = await this.getUserBranchMemberships([user.id]);
    const allMemberships = membershipsByUser.get(user.id) ?? [];

    // Authorize before returning staff PII (email, role, branches). Self always allowed.
    if (actor && actor.id !== user.id) {
      const allowed = canAccessStaffHrUserDetail(
        {
          id: actor.id,
          role: actor.role,
          permissions: actor.permissions,
          branchIds: (actor as { branchIds?: string[] }).branchIds,
          currentBranchId: (actor as { currentBranchId?: string | null }).currentBranchId ?? null,
        },
        {
          id: user.id,
          role: user.role,
          branchIds: allMemberships.map((m) => m.branchId),
        },
      );
      if (!allowed) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'You cannot view this user.' });
      }
    }

    // Company boundary: when `effectiveBranchIds` is set (active company in session),
    // only return memberships in that company — including for SuperAdmin/Admin.
    // When null (cross-company / org-wide view), return every membership.
    // Empty array = company selected but no branches resolved → return none
    // (same isolation rule as `buildUsersListConditions`).
    const branchMemberships =
      effectiveBranchIds != null && !includeAllBranchMemberships
        ? allMemberships.filter((m) => effectiveBranchIds.includes(m.branchId))
        : allMemberships;

    const assignmentRows = await this.db
      .select({ productId: schema.userProductAssignments.productId })
      .from(schema.userProductAssignments)
      .where(eq(schema.userProductAssignments.userId, user.id));

    const assignedProductIds = [...new Set(assignmentRows.map((r) => r.productId))];

    // Multi-country: the user's assigned country/currency codes, so the edit form
    // can pre-populate the country picker.
    //
    // Scoped to the VIEWING company (0342): country access is per company, and
    // `update()` replaces only the acting company's grants. Returning every
    // company's codes here would make the form show grants it cannot save,
    // and unticking one would appear to do nothing.
    const viewingGroupIds = effectiveBranchIds?.length
      ? await this.db
          .selectDistinct({ groupId: schema.branches.groupId })
          .from(schema.branches)
          .where(inArray(schema.branches.id, effectiveBranchIds))
          .then((rows) => rows.map((r) => r.groupId).filter(Boolean) as string[])
      : [];
    const countryRows = await this.db
      .select({ currencyCode: schema.userCountries.currencyCode })
      .from(schema.userCountries)
      .where(
        viewingGroupIds.length > 0
          ? and(
              eq(schema.userCountries.userId, user.id),
              inArray(schema.userCountries.groupId, viewingGroupIds),
            )
          : eq(schema.userCountries.userId, user.id),
      );
    const assignedCurrencyCodes = [...new Set(countryRows.map((r) => r.currencyCode))];

    return {
      ...user,
      phone: this.resolveStaffPhone(actor, { id: user.id, role: user.role, phone: user.phone }),
      branchMemberships,
      assignedProductIds,
      assignedCurrencyCodes,
    };
  }

  /**
   * Same actor gate as Remix `requireStaffAccountsAccess` — company-wide staff roster (`/hr/users`).
   * Used to honor `companyWideUserList` without widening `users.list` for arbitrary `users.read` callers.
   *
   * HR_MANAGER is org-wide ONLY when unassigned to a branch (CEO 2026-05-19);
   * when an HR member has a `currentBranchId`, this returns false so the
   * roster filter narrows to that branch — same pattern as HoCS / HoM.
   */
  private actorMayListCompanyWideUserRoster(
    actor: { id: string; role: string; permissions?: string[] } | null,
    currentBranchId: string | null = null,
  ): boolean {
    if (!actor) return false;
    if (actor.role === 'SUPER_ADMIN' || isAdminLevelRole(actor.role)) return true;
    // Branch Admin is a branch-scoped role: they see ONLY their branch's staff,
    // never the company-wide roster (which would surface unbranched org users like
    // Accountant / Auditor / Finance Officer). Their `users.read` grant is meant
    // to be auto-scoped by effectiveBranchIds — so force branch scoping here even
    // though they hold a users.staff view permission. (CEO 2026-08-13 slim role.)
    if (actor.role === 'BRANCH_ADMIN') return false;
    // HR_MANAGER is org-wide only when no branch is selected (CEO 2026-05-19).
    if (actor.role === 'HR_MANAGER') return !currentBranchId;
    if (actor.role === 'FINANCE_OFFICER') return true;
    const perms = new Set((actor.permissions ?? []).map((p) => canonicalPermissionCode(p)));
    return (
      perms.has(canonicalPermissionCode('users.staff.view')) ||
      perms.has(canonicalPermissionCode('users.staff.create')) ||
      perms.has(canonicalPermissionCode('users.staff.update')) ||
      perms.has(canonicalPermissionCode('users.staff.deactivate'))
    );
  }

  /**
   * Shared WHERE fragments for `list` vs HR roster KPI aggregates (`rosterSummary`).
   * `rosterBreakdown` ignores the list's status equality filter so tiles stay meaningful when
   * the table is filtered to one status; DEACTIVATED handling matches product rules in the plan.
   */
  private buildUsersListConditions(
    input: Pick<
      ListUsersInput,
      | 'search'
      | 'role'
      | 'status'
      | 'excludeLeavers'
      | 'branchId'
      | 'userIds'
      | 'allBranches'
      | 'companyWideUserList'
      | 'supervisorOnly'
      | 'orgWideOnly'
    >,
    actor:
      | { id: string; role: string; permissions?: string[]; branchIds?: string[]; scopeOrgWideHead?: boolean }
      | null,
    currentBranchId: string | null,
    mode: 'list' | 'rosterBreakdown',
    effectiveBranchIds?: string[] | null,
    _activeGroupId?: string | null,
  ): SQL[] {
    // The "System" actor row (migration 0367) exists only so automated writes
    // satisfy actor FKs. It is never a person on the roster.
    const conditions: SQL[] = [ne(schema.users.id, SYSTEM_ACTOR_ID)];

    // Org-wide admin-class users (scope_global = ADMIN / SUPER_ADMIN / SUPPORT)
    // are UNBRANCHED: no user_branches rows and NULL primary_branch_id. Every
    // branch/company-scoped path below matches users by branch IDs, which would
    // silently drop these users from the roster. Each scoped path therefore adds
    // `OR users.scope_global = true` so admins always appear. SUPER_ADMIN is
    // additionally hidden from HR_MANAGER by a dedicated guard below, applied via
    // the outer and(), so widening here does not re-expose it to HR.
    // (CEO 2026-08-05: SUPER_ADMIN/SUPPORT cross every boundary; ADMIN is org-wide
    // and, absent a companies table, also unbranched — so scope_global is the
    // correct, working predicate today.)

    if (mode === 'list') {
      if (input.userIds && input.userIds.length > 0) {
        conditions.push(inArray(schema.users.id, input.userIds));
      } else if (!input.status) {
        conditions.push(ne(schema.users.status, 'DEACTIVATED'));
      }
      if (input.excludeLeavers) {
        conditions.push(notInArray(schema.users.status, [...LEAVER_STATUSES]));
      }
      if (input.role) {
        conditions.push(eq(schema.users.role, input.role));
      }
      if (input.status) {
        conditions.push(eq(schema.users.status, input.status));
      }
    } else {
      if (input.userIds && input.userIds.length > 0) {
        conditions.push(inArray(schema.users.id, input.userIds));
      } else if (input.status === 'DEACTIVATED') {
        conditions.push(eq(schema.users.status, 'DEACTIVATED'));
      } else {
        conditions.push(ne(schema.users.status, 'DEACTIVATED'));
      }
      if (input.role) {
        conditions.push(eq(schema.users.role, input.role));
      }
    }

    // SUPER_ADMIN (the system owner) is hidden from HR_MANAGER in every user list.
    // HR manages staff — ADMIN, SUPPORT, and all other roles stay visible; only the
    // system owner is suppressed. Applied in both modes so the roster table and the
    // KPI-strip counts stay in lockstep. Admins/SuperAdmin/other viewers are
    // unaffected. Combined via and(...), so an HR user URL-forcing role=SUPER_ADMIN
    // yields role=SUPER_ADMIN AND role!=SUPER_ADMIN → empty, which is intended.
    if (actor?.role === 'HR_MANAGER') {
      conditions.push(ne(schema.users.role, 'SUPER_ADMIN'));
    }

    if (input.supervisorOnly === true) {
      conditions.push(eq(schema.users.isTeamSupervisor, true));
    }

    const actorPerms = (actor?.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const canViewAllBranches =
      !!actor && (
        actor.role === 'SUPER_ADMIN' ||
        actorPerms.includes(canonicalPermissionCode('branches.manage')) ||
        actorPerms.includes(canonicalPermissionCode('cs.scope.global')) ||
        actorPerms.includes(canonicalPermissionCode('marketing.scope.global')) ||
        actorPerms.includes(canonicalPermissionCode('logistics.scope.global'))
      );
    const skipBranchScope =
      (input.userIds && input.userIds.length > 0) ||
      (input.allBranches === true && canViewAllBranches) ||
      (input.companyWideUserList === true && this.actorMayListCompanyWideUserRoster(actor, currentBranchId));
    // Even when branch scope is skipped (company-wide list), still apply group
    // isolation via effectiveBranchIds — "company-wide" means within the active
    // company group, not across all groups. CEO directive 2026-06-10.
    const skipBranchScopeButGroupScoped =
      skipBranchScope && !input.branchId && effectiveBranchIds != null && effectiveBranchIds.length > 0;
    // Empty effectiveBranchIds = company selected but no branches resolved yet
    // (stale session, new company). Return zero results to prevent cross-company leak.
    const emptyGroupScope =
      skipBranchScope && !input.branchId && effectiveBranchIds != null && effectiveBranchIds.length === 0;
    const branchFilter = skipBranchScope
      ? input.branchId
      : (input.branchId ?? currentBranchId ?? undefined);

    // Mutually exclusive: when the caller asks for org-wide hats (no branch
    // memberships) we ignore any specific branchId — selecting both would be
    // a contradiction. orgWideOnly is only honoured for callers that may see
    // the company-wide roster; for branch-scoped staff it's a no-op so a
    // hand-crafted URL can't widen their view.
    const orgWideOnlyAllowed =
      input.orgWideOnly === true && this.actorMayListCompanyWideUserRoster(actor, currentBranchId);
    if (emptyGroupScope) {
      // Company selected but no branches resolved (stale session / new company).
      // Return no branch-scoped users to prevent a cross-company leak, but still
      // surface org-wide admin-class users (scope_global) — they belong to no
      // branch, so hiding them here is what zeroed out the HR roster entirely.
      conditions.push(eq(schema.users.scopeGlobal, true));
    } else if (orgWideOnlyAllowed) {
      conditions.push(
        sql<boolean>`NOT EXISTS (
          SELECT 1
          FROM user_branches ub
          WHERE ub.user_id = ${schema.users.id}
        )`,
      );
    } else if (skipBranchScopeButGroupScoped) {
      // Company-wide list but group-scoped: users in the active company via
      // user_branches OR primary_branch_id. Primary-only memberships used to be
      // dropped when user_branches rows were missing, under-counting CS Closers.
      // Org-wide admin-class users (scope_global) are UNBRANCHED — no
      // user_branches rows and NULL primary_branch_id — so they can't be matched
      // by branch IDs and would vanish from a company-scoped roster. Include them
      // explicitly (this is what makes ADMIN visible to HR). SUPER_ADMIN/SUPPORT
      // are covered by scope_global too; the SUPER_ADMIN-hidden-from-HR guard
      // above still removes SUPER_ADMIN for HR via the outer and().
      conditions.push(
        or(
          inArray(
            schema.users.id,
            this.db
              .select({ userId: schema.userBranches.userId })
              .from(schema.userBranches)
              .where(inArray(schema.userBranches.branchId, effectiveBranchIds!)),
          ),
          inArray(schema.users.primaryBranchId, effectiveBranchIds!),
          eq(schema.users.scopeGlobal, true),
        )!,
      );
    } else if (branchFilter) {
      // A specific branch is selected (a within-company narrowing). Org-wide
      // admin-class users are unbranched, so they stay visible when a branch is
      // selected: scope_global covers ADMIN (visible within its own company) as
      // well as SUPER_ADMIN/SUPPORT. Company crossing is handled by the
      // group-scoped paths above, which stay SUPER_ADMIN/SUPPORT-only.
      // EXCEPTION: Branch Admin sees ONLY users with an actual branch MEMBERSHIP
      // (a user_branches row) in their branch — NOT primary_branch_id-only
      // attachments and NOT scope_global org users. Org roles (Accountant/Auditor/
      // Finance/Head Logistics, all scope_global) are HR-only and must not appear
      // on a BA's roster, even when seeded with a primary_branch_id (CEO 2026-08-13).
      const membershipClause = sql<boolean>`EXISTS (
            SELECT 1
            FROM user_branches ub
            WHERE ub.user_id = ${schema.users.id}
              AND ub.branch_id = ${branchFilter}
          )`;
      if (actor?.role === 'BRANCH_ADMIN') {
        conditions.push(membershipClause);
      } else {
        conditions.push(
          or(membershipClause, eq(schema.users.primaryBranchId, branchFilter), eq(schema.users.scopeGlobal, true))!,
        );
      }
    } else if (
      !skipBranchScope &&
      !currentBranchId &&
      effectiveBranchIds &&
      effectiveBranchIds.length > 0
    ) {
      // Company-group isolation: user has no specific branch selected but is
      // scoped to a set of branches via effectiveBranchIds. Include primary
      // branch as well as user_branches membership. Org-wide admin-class users
      // (scope_global) are unbranched and can't be matched by branch IDs, so
      // include them explicitly or they vanish from the company roster. Branch
      // Admin is the exception: MEMBERSHIP only — no primary-branch-only matches
      // and no scope_global org users (those are HR-only).
      const membershipInScope = inArray(
        schema.users.id,
        this.db
          .select({ userId: schema.userBranches.userId })
          .from(schema.userBranches)
          .where(inArray(schema.userBranches.branchId, effectiveBranchIds)),
      );
      if (actor?.role === 'BRANCH_ADMIN') {
        conditions.push(membershipInScope);
      } else {
        conditions.push(
          or(
            membershipInScope,
            inArray(schema.users.primaryBranchId, effectiveBranchIds),
            eq(schema.users.scopeGlobal, true),
          )!,
        );
      }
    } else if (
      !skipBranchScope &&
      actor &&
      isOrgWideDepartmentHead({ role: actor.role, scopeOrgWideHead: actor.scopeOrgWideHead }) &&
      (actor.branchIds?.length ?? 0) > 0
    ) {
      // Org-wide department head on "All branches": limit the roster to the
      // union of branches they actually belong to — NOT the whole company. A
      // HoM/HoCS without an explicit `*.scope.global` permission only ever
      // sees staff in their own branches. Include org-wide users too.
      conditions.push(
        or(
          inArray(
            schema.users.id,
            this.db
              .select({ userId: schema.userBranches.userId })
              .from(schema.userBranches)
              .where(inArray(schema.userBranches.branchId, actor.branchIds!)),
          ),
          sql<boolean>`NOT EXISTS (
            SELECT 1 FROM user_branches ub WHERE ub.user_id = ${schema.users.id}
          )`,
        )!,
      );
    }

    const searchForDb = input.search ? sanitizeListUsersSearch(input.search) : '';
    if (searchForDb.length > 0) {
      const searchOr = or(
        ilike(schema.users.name, `%${searchForDb}%`),
        ilike(schema.users.email, `%${searchForDb}%`),
        ilike(schema.users.phone, `%${searchForDb}%`),
      );
      if (searchOr) conditions.push(searchOr);
    }

    return conditions;
  }

  /**
   * List users with filtering, search, and pagination.
   *
   * Staff phone is unmasked for callers who pass `canSeeStaffPhone`. The router gates the
   * procedure on `users.read` so any direct caller already qualifies, but the per-row check
   * still runs so a future caller without that permission falls back to the masked form.
   */
  /**
   * Picklist helper: resolve a small, caller-known set of user IDs to
   * `{id, name}` rows. Bypasses the broad scope checks in `list()` because the
   * caller has already proven the IDs belong to a constrained set (typically
   * a marketing supervisor's supervised MBs, derived server-side). Returns
   * empty array on empty input.
   */
  async listByIds(ids: readonly string[]): Promise<Array<{ id: string; name: string }>> {
    if (ids.length === 0) return [];
    const rows = await this.db
      .select({ id: schema.users.id, name: schema.users.name })
      .from(schema.users)
      .where(inArray(schema.users.id, ids as string[]));
    return rows;
  }

  async list(
    input: ListUsersInput,
    actor: { id: string; role: string; permissions?: string[] } | null = null,
    currentBranchId: string | null = null,
    effectiveBranchIds?: string[] | null,
    activeGroupId?: string | null,
  ) {
    const conditions = this.buildUsersListConditions(input, actor, currentBranchId, 'list', effectiveBranchIds, activeGroupId);
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const orderByColumn = {
      name: schema.users.name,
      email: schema.users.email,
      role: schema.users.role,
      createdAt: schema.users.createdAt,
    }[input.sortBy];

    const orderDirection = input.sortOrder === 'asc' ? asc : desc;
    const offset = (input.page - 1) * input.limit;
    const perms = (actor?.permissions ?? []).map((p) => canonicalPermissionCode(p));
    const includePayoutFields =
      !!actor &&
      (hasFinanceAccess(actor) || perms.includes(canonicalPermissionCode('finance.read')));

    const [users, totalRows] = await Promise.all([
      this.db
        .select({
          id: schema.users.id,
          name: schema.users.name,
          email: schema.users.email,
          role: schema.users.role,
          status: schema.users.status,
          capacity: schema.users.capacity,
          logisticsLocationId: schema.users.logisticsLocationId,
          phone: schema.users.phone,
          createdAt: schema.users.createdAt,
          payoutBankName: schema.users.payoutBankName,
          payoutAccountName: schema.users.payoutAccountName,
          payoutAccountNumber: schema.users.payoutAccountNumber,
          payoutBankCode: schema.users.payoutBankCode,
          isTeamSupervisor: schema.users.isTeamSupervisor,
          userNumber: schema.users.userNumber,
          payRoleId: schema.users.payRoleId,
        })
        .from(schema.users)
        .where(whereClause)
        .orderBy(orderDirection(orderByColumn))
        .limit(input.limit)
        .offset(offset),
      this.db
        .select({ count: count() })
        .from(schema.users)
        .where(whereClause),
    ]);

    const total = totalRows[0]?.count ?? 0;
    // Filter-dropdown callers (Marketing orders' Media-buyer picker, etc.) opt out of
    // the per-row branch-memberships join via `includeBranchMemberships: false` to drop
    // one DB round-trip — they only consume `id + name + role` from this endpoint.
    const includeBranchMemberships = input.includeBranchMemberships !== false;
    const membershipsByUser = includeBranchMemberships
      ? await this.getUserBranchMemberships(users.map((u) => u.id))
      : new Map<string, Array<{
          branchId: string;
          branchName: string;
          branchCode: string;
          isPrimary: boolean;
          roleInBranch: string | null;
        }>>();

    return {
      users: users.map((u) => {
        const { payoutBankName, payoutAccountName, payoutAccountNumber, payoutBankCode, ...rest } = u;
        const allMemberships = membershipsByUser.get(u.id) ?? [];
        // Mirror getById: when a company is active, only surface memberships in that company.
        const branchMemberships =
          effectiveBranchIds != null
            ? allMemberships.filter((m) => effectiveBranchIds.includes(m.branchId))
            : allMemberships;
        return {
          ...rest,
          phone: this.resolveStaffPhone(actor, { id: u.id, role: u.role, phone: u.phone }),
          branchMemberships,
          ...(includePayoutFields
            ? {
                payoutBankName: payoutBankName ?? null,
                payoutAccountName: payoutAccountName ?? null,
                payoutAccountNumber: payoutAccountNumber ?? null,
                payoutBankCode: payoutBankCode ?? null,
              }
            : {}),
        };
      }),
      pagination: {
        page: input.page,
        limit: input.limit,
        total,
        totalPages: Math.ceil(total / input.limit),
      },
    };
  }

  /**
   * Full-roster aggregates for the HR Users KPI strip — same search/role/probation
   * scope as `list` (including `companyWideUserList` for `/hr/users`), but status
   * breakdown ignores the list status filter (except DEACTIVATED).
   */
  async rosterSummary(
    input: ListUsersRosterSummaryInput,
    actor: { id: string; role: string; permissions?: string[] } | null = null,
    currentBranchId: string | null = null,
    effectiveBranchIds?: string[] | null,
    activeGroupId?: string | null,
  ): Promise<{
    active: number;
    pending: number;
    inactiveArchived: number;
    distinctRoles: number;
  }> {
    const conditions = this.buildUsersListConditions(input, actor, currentBranchId, 'rosterBreakdown', effectiveBranchIds, activeGroupId);
    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [statusRows, roleRows] = await Promise.all([
      this.db
        .select({ status: schema.users.status, c: count() })
        .from(schema.users)
        .where(whereClause)
        .groupBy(schema.users.status),
      this.db
        .select({ distinctRoles: countDistinct(schema.users.role) })
        .from(schema.users)
        .where(whereClause),
    ]);

    let active = 0;
    let pending = 0;
    let inactiveArchived = 0;
    for (const row of statusRows) {
      const n = Number(row.c);
      if (row.status === 'ACTIVE') active += n;
      else if (row.status === 'PENDING') pending += n;
      else if (row.status === 'INACTIVE' || row.status === 'ARCHIVED') inactiveArchived += n;
    }

    const distinctRoles = Number(roleRows[0]?.distinctRoles ?? 0);

    return { active, pending, inactiveArchived, distinctRoles };
  }

  /**
   * Minimal active-user search for push broadcast recipient picker.
   * Router gates with notifications.broadcast | users.read.
   */
  async searchForPushTarget(
    rawQuery: string,
    limit: number,
    offset: number,
    effectiveBranchIds?: string[] | null,
  ): Promise<Array<{ id: string; name: string; email: string; role: string; hasPushSubscription: boolean }>> {
    const q = rawQuery.replace(/[%_\\]/g, ' ').trim();
    const cap = Math.min(25, Math.max(1, limit));
    const skip = Math.max(0, offset);

    const conditions: SQL[] = [eq(schema.users.status, 'ACTIVE')];
    if (q.length > 0) {
      conditions.push(or(ilike(schema.users.name, `%${q}%`), ilike(schema.users.email, `%${q}%`))!);
    }

    // Company-group isolation: only show users who belong to branches in the active group
    if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM user_branches ub
          WHERE ub.user_id = ${schema.users.id}
            AND ub.branch_id IN (${sql.join(effectiveBranchIds.map(id => sql`${id}`), sql`, `)})
        )`,
      );
    }

    const where = and(...conditions);

    const rows = await this.db
      .select({
        id: schema.users.id,
        name: schema.users.name,
        email: schema.users.email,
        role: schema.users.role,
        hasPushSubscription: sql<boolean>`EXISTS (
          SELECT 1 FROM push_subscriptions ps WHERE ps.user_id = "users"."id"
        )`,
      })
      .from(schema.users)
      .where(where)
      .orderBy(asc(schema.users.name))
      .limit(cap)
      .offset(skip);

    return rows;
  }

  /**
   * CS closers who sit in a country branch but hold no grant for that country
   * in the branch's company, so every Assign list hides them there
   * (`closerInCountriesCondition`). Nov 2026: Felicia (Ghana) and Faith
   * (Kenya) vanished from Assign this way after the country filter shipped.
   *
   * A branch's country = the currency most of its serviced orders used in the
   * last 30 days (branches carry no currency of their own). Same access rule
   * as the Assign filter: `countries.view_all`, a `user_countries` row for
   * that company + currency, or no grant at all in that company and NGN.
   */
  async listCloserCountryGaps(
    effectiveBranchIds?: string[] | null,
    only?: { userId: string; branchId: string },
  ): Promise<CloserCountryGap[]> {
    const branchScope =
      effectiveBranchIds && effectiveBranchIds.length > 0
        ? sql`AND o.servicing_branch_id IN (${sql.join(effectiveBranchIds.map((id) => sql`${id}::uuid`), sql`, `)})`
        : sql``;
    const onlyFilter = only
      ? sql`AND u.id = ${only.userId}::uuid AND b.id = ${only.branchId}::uuid`
      : sql``;
    const result = await this.db.execute(sql`
      WITH branch_country AS (
        SELECT DISTINCT ON (o.servicing_branch_id)
               o.servicing_branch_id AS branch_id,
               upper(coalesce(o.currency_code, 'NGN')) AS currency_code,
               count(*)::int AS orders
        FROM orders o
        WHERE o.created_at > now() - interval '30 days'
          AND o.deleted_at IS NULL
          AND o.status <> 'DELETED'
          AND o.servicing_branch_id IS NOT NULL
          ${branchScope}
        GROUP BY 1, 2
        ORDER BY 1, 3 DESC, 2
      )
      SELECT u.id AS user_id, u.name AS user_name,
             b.id AS branch_id, b.name AS branch_name,
             bg.id AS company_id, bg.name AS company_name,
             bc.currency_code, bc.orders
      FROM branch_country bc
      JOIN branches b ON b.id = bc.branch_id AND b.status = 'ACTIVE'
      JOIN branch_groups bg ON bg.id = b.group_id
      JOIN user_branches ub ON ub.branch_id = b.id
      JOIN users u ON u.id = ub.user_id AND u.role = 'CS_CLOSER' AND u.status = 'ACTIVE'
      WHERE NOT EXISTS (
          SELECT 1 FROM user_permissions up
          JOIN permissions p ON p.id = up.permission_id
          WHERE up.user_id = u.id AND up.granted AND p.code = 'countries.view_all'
        )
        AND NOT EXISTS (
          SELECT 1 FROM user_countries uc
          WHERE uc.user_id = u.id AND uc.group_id = bg.id
            AND upper(uc.currency_code) = bc.currency_code
        )
        AND NOT (
          bc.currency_code = 'NGN'
          AND NOT EXISTS (
            SELECT 1 FROM user_countries uc2
            WHERE uc2.user_id = u.id AND uc2.group_id = bg.id
          )
        )
        ${onlyFilter}
      ORDER BY bg.name, b.name, u.name
    `);
    type Row = {
      user_id: string; user_name: string; branch_id: string; branch_name: string;
      company_id: string; company_name: string; currency_code: string; orders: number;
    };
    const rows: Row[] = Array.isArray(result)
      ? (result as unknown as Row[])
      : ((result as unknown as { rows?: Row[] })?.rows ?? []);
    return rows.map((r) => ({
      userId: r.user_id,
      userName: r.user_name,
      branchId: r.branch_id,
      branchName: r.branch_name,
      companyId: r.company_id,
      companyName: r.company_name,
      currencyCode: r.currency_code,
      orders30d: Number(r.orders ?? 0),
    }));
  }

  /**
   * Fix one gap from `listCloserCountryGaps`: grant the closer the branch's
   * country in the branch's company. NGN is written too only when the closer
   * had no grant there and also sits in a Nigerian branch of that company;
   * otherwise a foreign closer would land in the Nigeria Assign lists.
   */
  async grantCloserCountryGap(
    input: { userId: string; branchId: string },
    actor: SessionUser,
    effectiveBranchIds?: string[] | null,
  ): Promise<{ userName: string; currencyCode: string; companyName: string }> {
    const [gap] = await this.listCloserCountryGaps(effectiveBranchIds, input);
    if (!gap) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'This closer already has access to that country, or the branch is outside your scope.',
      });
    }
    await withActor(this.db, actor, async (tx) => {
      const existing = await tx
        .select({ currencyCode: schema.userCountries.currencyCode })
        .from(schema.userCountries)
        .where(and(
          eq(schema.userCountries.userId, gap.userId),
          eq(schema.userCountries.groupId, gap.companyId),
        ));
      // Keep NGN only for a closer who also works a Nigerian branch of this
      // company. Writing it for everyone put East African closers into the
      // Nigeria Assign lists (Nov 2026 ticket).
      let keepNgn = false;
      if (existing.length === 0 && gap.currencyCode !== 'NGN') {
        const res = await tx.execute(sql`
          SELECT 1
          FROM user_branches ub
          JOIN branches b ON b.id = ub.branch_id AND b.status = 'ACTIVE'
          WHERE ub.user_id = ${gap.userId}::uuid
            AND b.group_id = ${gap.companyId}::uuid
            AND b.id <> ${gap.branchId}::uuid
            AND 'NGN' = (
              SELECT upper(coalesce(o.currency_code, 'NGN'))
              FROM orders o
              WHERE o.servicing_branch_id = b.id
                AND o.created_at > now() - interval '30 days'
                AND o.deleted_at IS NULL AND o.status <> 'DELETED'
              GROUP BY 1
              ORDER BY count(*) DESC, 1
              LIMIT 1
            )
          LIMIT 1
        `);
        const rows = Array.isArray(res) ? res : ((res as unknown as { rows?: unknown[] })?.rows ?? []);
        keepNgn = rows.length > 0;
      }
      const codes = keepNgn ? ['NGN', gap.currencyCode] : [gap.currencyCode];
      await tx
        .insert(schema.userCountries)
        .values(codes.map((currencyCode) => ({ userId: gap.userId, groupId: gap.companyId, currencyCode })))
        .onConflictDoNothing();
    });
    this.logger.log(
      `Country grant: ${gap.currencyCode} @ ${gap.companyName} for closer ${gap.userId} by ${actor.id}`,
    );
    return { userName: gap.userName, currencyCode: gap.currencyCode, companyName: gap.companyName };
  }

  /**
   * Set ONLY a user's country access ("Countries this user can access") in the
   * company selected in the header. Nothing else on the user changes. Used by
   * the user editor's "Save countries" for SUPPORT (read-only for everything
   * else; owner 2026-12-19) and safe for any users.update holder.
   *
   * - Needs one company in the header: grants are per company (0342).
   * - The target must work in that company (a branch membership there).
   * - Codes must be active currencies of that company. Empty = base (NGN) only,
   *   same as the full editor.
   * - Grants in other companies are never touched.
   */
  async setCountryAccess(
    input: { userId: string; currencyCodes: string[] },
    actor: SessionUser,
  ): Promise<{ companyName: string; currencyCodes: string[] }> {
    const groupId = actor.activeGroupId ?? null;
    if (!groupId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Select a company in the header first: country access is set per company.',
      });
    }
    const [company] = await this.db
      .select({ name: schema.branchGroups.name })
      .from(schema.branchGroups)
      .where(eq(schema.branchGroups.id, groupId))
      .limit(1);
    if (!company) throw new TRPCError({ code: 'NOT_FOUND', message: 'Company not found.' });

    const memberRes = await this.db.execute(sql`
      SELECT 1
      FROM user_branches ub
      JOIN branches b ON b.id = ub.branch_id
      WHERE ub.user_id = ${input.userId}::uuid AND b.group_id = ${groupId}::uuid
      LIMIT 1
    `);
    const memberRows = Array.isArray(memberRes) ? memberRes : ((memberRes as unknown as { rows?: unknown[] })?.rows ?? []);
    if (memberRows.length === 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `This user does not work in ${company.name}. Switch the header to their company.`,
      });
    }

    const active = await this.db
      .select({ code: schema.currencies.code })
      .from(schema.currencies)
      .where(and(eq(schema.currencies.groupId, groupId), eq(schema.currencies.active, true)));
    const activeCodes = new Set(active.map((c) => c.code.trim().toUpperCase()));
    const wanted = [...new Set(input.currencyCodes.map((c) => c.trim().toUpperCase()).filter(Boolean))];
    const unknown = wanted.filter((c) => !activeCodes.has(c));
    if (unknown.length > 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: `${company.name} does not sell in: ${unknown.join(', ')}.`,
      });
    }
    const codes = wanted.length > 0 ? wanted : ['NGN'];

    await withActor(this.db, actor, async (tx) => {
      await tx
        .delete(schema.userCountries)
        .where(and(eq(schema.userCountries.userId, input.userId), eq(schema.userCountries.groupId, groupId)));
      await tx
        .insert(schema.userCountries)
        .values(codes.map((currencyCode) => ({ userId: input.userId, groupId, currencyCode })));
    });
    void this.userBundleCache.invalidate(input.userId);
    this.logger.log(
      `Country access set: ${codes.join(',')} @ ${company.name} for ${input.userId} by ${actor.id} (${actor.role})`,
    );
    return { companyName: company.name, currencyCodes: codes };
  }

  /**
   * List Sales team members (HEAD_OF_CS + CS_CLOSER) for Team page.
   * Gated by cs.teamOverview; does not require users.read.
   */
  async listCSTeam(branchId?: string | null, effectiveBranchIds?: string[] | null): Promise<Array<{
    id: string;
    name: string;
    role: string;
    branchMemberships: Array<{
      branchId: string;
      branchName: string;
      branchCode: string;
      isPrimary: boolean;
      roleInBranch: string | null;
    }>;
  }>> {
    // Build a branch-aware CS role condition. The EXISTS subquery must scope
    // to CS teams *in the queried branch(es)* — without this, a user on a CS
    // team in branch B who also has a user_branches membership in branch A
    // would leak into branch A's team list.
    const csRoleCondition = (branchFilter?: SQL) =>
      and(
        eq(schema.users.status, 'ACTIVE'),
        or(
          eq(schema.users.role, 'CS_CLOSER'),
          eq(schema.users.role, 'HEAD_OF_CS'),
          branchFilter
            ? sql<boolean>`EXISTS (
                SELECT 1
                FROM branch_team_members btm
                INNER JOIN branch_teams bt ON bt.id = btm.team_id
                WHERE btm.user_id = ${schema.users.id}
                  AND bt.department = 'CS'
                  AND ${branchFilter}
              )`
            : sql<boolean>`EXISTS (
                SELECT 1
                FROM branch_team_members btm
                INNER JOIN branch_teams bt ON bt.id = btm.team_id
                WHERE btm.user_id = ${schema.users.id}
                  AND bt.department = 'CS'
              )`,
        ),
      );
    let rows: Array<{ id: string; name: string; role: string }>;
    if (branchId) {
      rows = await this.db
        .select({
          id: schema.users.id,
          name: schema.users.name,
          role: schema.users.role,
        })
        .from(schema.users)
        .innerJoin(
          schema.userBranches,
          and(
            eq(schema.userBranches.userId, schema.users.id),
            eq(schema.userBranches.branchId, branchId),
          ),
        )
        .where(csRoleCondition(sql`bt.branch_id = ${branchId}`))
        .orderBy(asc(schema.users.name));
    } else if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      rows = await this.db
        .select({
          id: schema.users.id,
          name: schema.users.name,
          role: schema.users.role,
        })
        .from(schema.users)
        .innerJoin(
          schema.userBranches,
          and(
            eq(schema.userBranches.userId, schema.users.id),
            inArray(schema.userBranches.branchId, effectiveBranchIds),
          ),
        )
        .where(csRoleCondition(sql`bt.branch_id IN (${sql.join(effectiveBranchIds.map((id) => sql`${id}`), sql`, `)})`))
        .orderBy(asc(schema.users.name));
      // Deduplicate users who may appear in multiple branches
      const seen = new Set<string>();
      rows = rows.filter((r) => {
        if (seen.has(r.id)) return false;
        seen.add(r.id);
        return true;
      });
    } else {
      rows = await this.db
        .select({
          id: schema.users.id,
          name: schema.users.name,
          role: schema.users.role,
        })
        .from(schema.users)
        .where(csRoleCondition())
        .orderBy(asc(schema.users.name));
    }

    const membershipsByUser = await this.getUserBranchMemberships(rows.map((r) => r.id));
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      role: r.role,
      branchMemberships: membershipsByUser.get(r.id) ?? [],
    }));
  }

  /**
   * List active users holding a HEAD_OF_* role or HR_MANAGER.
   *
   * CEO directive 2026-05-03: these roles are NO LONGER singletons. Permissions
   * gate capability and multiple holders are allowed (handovers, co-heads,
   * regional splits). This endpoint now powers the soft warning + confirm-to-
   * proceed flow on the user create/edit forms — admins still see existing
   * holders so the choice to add another is intentional, not accidental.
   */
  async listActiveHeads(effectiveBranchIds?: string[] | null): Promise<Array<{
    id: string;
    name: string;
    role: string;
    primaryBranchId: string | null;
    status: string;
  }>> {
    // Returns BOTH active and pending holders so admins can see invited-but-
    // not-yet-logged-in heads in the conflict warning too.
    const conditions: SQL[] = [
      inArray(schema.users.status, ['ACTIVE', 'PENDING']),
      or(
        inArray(schema.users.role, ['HEAD_OF_CS', 'HEAD_OF_MARKETING', 'HEAD_OF_LOGISTICS', 'HR_MANAGER']),
        eq(schema.users.scopeOrgWideHead, true),
      )!,
    ];

    // Company-group isolation: only show heads who belong to branches in the active group
    if (effectiveBranchIds && effectiveBranchIds.length > 0) {
      conditions.push(
        sql`EXISTS (
          SELECT 1 FROM user_branches ub
          WHERE ub.user_id = ${schema.users.id}
            AND ub.branch_id IN (${sql.join(effectiveBranchIds.map(id => sql`${id}`), sql`, `)})
        )`,
      );
    }

    return this.db
      .select({
        id: schema.users.id,
        name: schema.users.name,
        role: schema.users.role,
        primaryBranchId: schema.users.primaryBranchId,
        status: schema.users.status,
      })
      .from(schema.users)
      .where(and(...conditions))
      .orderBy(asc(schema.users.name));
  }

  /**
   * Update a staff member's details.
   * If actor is HR and requested role is sensitive, creates permission_request instead.
   */
  async update(
    input: UpdateStaffInput,
    actor: SessionUser,
    /**
     * The editor's active-company branch ids. The edit form can only show —
     * and therefore only send back — branches inside this scope, so any
     * membership OUTSIDE it must be preserved rather than deleted. Without
     * this, saving the user form silently revoked memberships in another
     * company that the admin never saw and never intended to touch.
     * `null`/undefined = org-wide editor, who legitimately sees everything.
     */
    effectiveBranchIds?: string[] | null,
  ) {
    if (input.userId === actor.id && input.role) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Cannot change your own role',
      });
    }

    const existingRows = await this.db
      .select({
        id: schema.users.id,
        status: schema.users.status,
        name: schema.users.name,
        email: schema.users.email,
        role: schema.users.role,
        roleTemplateId: schema.users.roleTemplateId,
        scopeGlobal: schema.users.scopeGlobal,
        scopeOrgWideHead: schema.users.scopeOrgWideHead,
        scopeTeamSupervisor: schema.users.scopeTeamSupervisor,
        capacity: schema.users.capacity,
        logisticsLocationId: schema.users.logisticsLocationId,
        phone: schema.users.phone,
        visibleOrderStatuses: schema.users.visibleOrderStatuses,
        restrictProductAccess: schema.users.restrictProductAccess,
        primaryBranchId: schema.users.primaryBranchId,
        dateOfJoining: schema.users.dateOfJoining,
      })
      .from(schema.users)
      .where(eq(schema.users.id, input.userId))
      .limit(1);

    if (!existingRows[0]) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
    }

    const beforeRow = existingRows[0];

    const editAccess = canEditUser(
      {
        id: actor.id,
        role: actor.role,
        permissions: actor.permissions,
        currentBranchId: actor.currentBranchId ?? null,
        scopeTeamSupervisor: actor.scopeTeamSupervisor,
      },
      {
        id: beforeRow.id,
        role: beforeRow.role,
        primaryBranchId: beforeRow.primaryBranchId,
      },
    );
    if (editAccess === 'none') {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You cannot edit this user.',
      });
    }

    const existingMembershipRows = await this.db
      // `isPrimary` is carried so an out-of-scope membership preserved below
      // keeps its own primary flag instead of being recomputed from the
      // editing company's picker.
      .select({ branchId: schema.userBranches.branchId, isPrimary: schema.userBranches.isPrimary })
      .from(schema.userBranches)
      .where(eq(schema.userBranches.userId, input.userId));
    const existingBranchIds = [...new Set(existingMembershipRows.map((r) => r.branchId))];
    // Org-wide roles carry NO branch memberships: their primaryBranchId is a
    // reporting office (attendance/payroll home), not an operational branch. So
    // it must NOT be folded into the membership list for these roles (mirrors the
    // `roleNeedsBranch` gate in `createStaff`). Branch-eligible roles keep the
    // old behaviour where the primary is always part of the assigned branches.
    const effectiveRoleForBranch = input.role ?? beforeRow.role;
    const roleNeedsBranchForMembership = BRANCH_ELIGIBLE_ROLES.has(effectiveRoleForBranch);
    const nextBranchIds =
      input.branchIds !== undefined ? [...new Set(input.branchIds)] : [...existingBranchIds];
    if (
      roleNeedsBranchForMembership &&
      input.primaryBranchId &&
      !nextBranchIds.includes(input.primaryBranchId)
    ) {
      nextBranchIds.push(input.primaryBranchId);
    }
    // Ensure per-group primaries are also in the branch list
    if (input.primaryBranchByGroup) {
      for (const bid of Object.values(input.primaryBranchByGroup)) {
        if (!nextBranchIds.includes(bid)) nextBranchIds.push(bid);
      }
    }
    const nextPrimaryBranchId = input.primaryBranchId ?? beforeRow.primaryBranchId ?? null;
    if (nextBranchIds.length > 0 && nextPrimaryBranchId && !nextBranchIds.includes(nextPrimaryBranchId)) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Primary branch must be one of the selected branches.',
      });
    }
    // Validate per-group primaries are all in the selected branches
    if (input.primaryBranchByGroup) {
      for (const [groupId, bid] of Object.entries(input.primaryBranchByGroup)) {
        if (!nextBranchIds.includes(bid)) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: `Primary branch for group ${groupId} must be one of the selected branches.`,
          });
        }
      }
    }

    const effectiveRole = input.role ?? beforeRow.role;
    // Only branch-eligible roles must carry a branch. Company-wide roles
    // (Stock Manager, Finance, HR, org-wide Heads, etc.) are not branch-scoped —
    // mirrors the `roleNeedsBranch` gate in `createStaff`.
    const roleNeedsBranch = BRANCH_ELIGIBLE_ROLES.has(effectiveRole);
    if (roleNeedsBranch && nextBranchIds.length === 0) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'At least one branch is required.',
      });
    }
    if (
      roleNeedsBranch &&
      (input.branchIds !== undefined || input.primaryBranchId !== undefined) &&
      !nextPrimaryBranchId &&
      !input.primaryBranchByGroup
    ) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Primary branch is required.',
      });
    }
    if (nextBranchIds.length > 0) {
      const activeBranchRows = await this.db
        .select({ id: schema.branches.id })
        .from(schema.branches)
        .where(
          and(
            inArray(schema.branches.id, nextBranchIds),
            eq(schema.branches.status, 'ACTIVE'),
            sql`(${schema.branches.groupId} IS NULL OR ${schema.branches.groupId} IN (SELECT id FROM branch_groups WHERE status = 'ACTIVE'))`,
          ),
        );
      if (activeBranchRows.length !== nextBranchIds.length) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'One or more selected branches are missing or inactive.',
        });
      }
    }

    const assignmentRowsBefore = await this.db
      .select({ productId: schema.userProductAssignments.productId })
      .from(schema.userProductAssignments)
      .where(eq(schema.userProductAssignments.userId, input.userId));
    const beforeProductIds = [...new Set(assignmentRowsBefore.map((r) => r.productId))].sort();

    // DEACTIVATED → only ACTIVE is allowed (same authority as `deactivate`).
    const currentStatus = beforeRow.status;
    if (currentStatus === 'DEACTIVATED' && input.status !== undefined && input.status !== 'DEACTIVATED') {
      if (input.status !== 'ACTIVE') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Deactivated accounts can only be restored to ACTIVE.',
        });
      }
      const permSet = new Set((actor.permissions ?? []).map((c) => canonicalPermissionCode(c)));
      const canReactivate =
        actor.role === 'SUPER_ADMIN' ||
        actor.role === 'HR_MANAGER' ||
        permSet.has(canonicalPermissionCode('users.deactivate')) ||
        permSet.has(canonicalPermissionCode('users.staff.deactivate'));
      if (!canReactivate) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Missing permission to reactivate users.',
        });
      }
      if (actor.role !== 'SUPER_ADMIN' && isAdminLevelRole(String(beforeRow.role))) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only SuperAdmin can reactivate admin-level accounts.',
        });
      }
    }

    // Scoped team-lead edits: anyone holding `users.staff.update_supervised` can narrow-edit
    // their direct reports (capacity, productIds, visibleOrderStatuses). The supervised role
    // resolution still uses the team-supervision codes (cs.teamOverview, team.supervise_cs, etc.)
    // so a CS-domain supervisor edits Sales Closers and a marketing-domain supervisor edits MBs.
    // Cannot change role, status, email, phone, name, logistics location, commission plan, etc.
    // Team-leads cannot edit each other or themselves — that stays admin territory.
    const p = (actor.permissions ?? []).map((c) => canonicalPermissionCode(c));
    const has = (code: string) => p.includes(canonicalPermissionCode(code));
    const supervisedScope = has('users.staff.update_supervised');
    const actorIsCsLead =
      supervisedScope &&
      (has('cs.teamOverview') || has('team.supervise_cs') || actor.scopeTeamSupervisor === true);
    const actorIsMarketingLead =
      supervisedScope &&
      (has('marketing.teamOverview') ||
        has('team.supervise_marketing') ||
        actor.scopeTeamSupervisor === true);

    const actorIsTeamLead = actorIsCsLead || actorIsMarketingLead;
    const targetFitsTeamLeadScope =
      (actorIsCsLead && beforeRow.role === 'CS_CLOSER') ||
      (actorIsMarketingLead && beforeRow.role === 'MEDIA_BUYER');
    const sameBranch =
      !!actor.currentBranchId &&
      beforeRow.primaryBranchId === actor.currentBranchId;

    // Admin-class viewers already get full edit via `canEditUser`; their permission snapshots
    // may still include supervise/update_supervised codes — do not treat them as branch team leads.
    const enforceLimitedEdit =
      editAccess === 'limited' || (actorIsTeamLead && !isAdminLevelRole(actor.role));
    if (enforceLimitedEdit) {
      if (!targetFitsTeamLeadScope) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: actorIsCsLead
            ? 'You can only edit Sales Closers on your team. Contact an administrator for anything else.'
            : actorIsMarketingLead
              ? 'You can only edit Media Buyers on your team. Contact an administrator for anything else.'
              : 'You can only edit direct reports on your team.',
        });
      }
      if (!sameBranch) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You can only edit team members in your own branch.',
        });
      }
      if (
        actorIsMarketingLead &&
        beforeRow.role === 'MEDIA_BUYER' &&
        has('team.supervise_marketing') &&
        !has('marketing.teamOverview')
      ) {
        const bid = actor.currentBranchId;
        if (!bid) {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch context required.' });
        }
        const ok = await this.branchTeams.isMarketingSupervisorOf(actor.id, input.userId, bid);
        if (!ok) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'You can only edit Media Buyers you supervise on this branch.',
          });
        }
      }
      if (input.userId === actor.id) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Cannot edit your own account here.' });
      }

      // Whitelist of fields a team-lead may change. Everything else must be undefined.
      const allowedByTeamLead = new Set<keyof UpdateStaffInput>([
        'userId', 'capacity', 'productIds', 'visibleOrderStatuses', 'restrictProductAccess',
      ]);
      for (const key of Object.keys(input) as Array<keyof UpdateStaffInput>) {
        if (!allowedByTeamLead.has(key) && input[key] !== undefined) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: `Team leads cannot change "${String(key)}". Contact an administrator.`,
          });
        }
      }
      // Fall through to the main update logic below; the field-level whitelist above means
      // downstream admin-only paths (role change, deactivation, email change, etc.) won't
      // trigger because their triggering fields are all undefined for team-lead callers.
    }

    // HR-edits-admin (CEO directive 2026-08-05, supersedes the 2026-05-11
    // approval-queue flow). HR_MANAGER may edit an admin-class account's PROFILE
    // fields directly (name, email, phone, capacity, status, branches, etc.), but
    // may NEVER touch role, permissions, or access scope on an admin — those are
    // hard-rejected here. SUPER_ADMIN is not editable by HR at all (and is hidden
    // from HR lists), so an admin-class target reaching this point is ADMIN/SUPPORT.
    if (actor.role === 'HR_MANAGER' && ADMIN_LEVEL_ROLES.has(beforeRow.role)) {
      if (input.userId === actor.id) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot edit your own account here.',
        });
      }
      if (beforeRow.role === 'SUPER_ADMIN') {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'HR cannot edit the SUPER_ADMIN account.',
        });
      }
      // Block every role / permission / access-scope field. HR keeps profile
      // edits but can never escalate an admin's access.
      const attemptsRoleChange = input.role !== undefined && input.role !== beforeRow.role;
      const attemptsPrivilegeChange =
        attemptsRoleChange ||
        input.roleTemplateId !== undefined ||
        input.permissionOverrides !== undefined ||
        input.scopeGlobal !== undefined ||
        input.scopeOrgWideHead !== undefined ||
        input.scopeTeamSupervisor !== undefined;
      if (attemptsPrivilegeChange) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message:
            'HR can edit an admin profile but cannot change their role, permissions, or access scope.',
        });
      }
      // Strip role/permission/scope from the payload so the downstream direct
      // update only ever writes profile fields, then fall through to apply it.
      input = {
        ...input,
        role: undefined,
        roleTemplateId: undefined,
        permissionOverrides: undefined,
        scopeGlobal: undefined,
        scopeOrgWideHead: undefined,
        scopeTeamSupervisor: undefined,
      };
    }

    // Sensitive-role approval flow on update — anyone other than SuperAdmin promoting someone to
    // a sensitive role (ADMIN, FINANCE_OFFICER, etc.) creates a permission_request for approval.
    const isSuperAdmin = actor.role === 'SUPER_ADMIN';
    // Additionally block non-SuperAdmins from promoting anyone to SUPER_ADMIN (singleton invariant).
    if (!isSuperAdmin && input.role === 'SUPER_ADMIN') {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only the current SuperAdmin can transfer the SUPER_ADMIN role.',
      });
    }
    if (
      !isSuperAdmin &&
      input.role &&
      this.permissionsService.isSensitiveRole(input.role)
    ) {
      // Self-grant prevention: HR cannot request role change for themselves
      if (input.userId === actor.id) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Cannot request sensitive role for yourself',
        });
      }

      if (input.phone) {
        const phoneConflictRows = await this.selectStaffPhoneConflictRows(input.phone, input.userId);
        this.throwIfStaffPhoneConflictRows(phoneConflictRows);
      }
      const duplicatePending = await this.selectPendingRoleChangeRequestDuplicate(input.userId);
      if (duplicatePending) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'A pending role-change approval request already exists for this user.',
        });
      }

      const [req] = await withActor(this.db, actor, async (tx) =>
        tx
          .insert(schema.permissionRequests)
          .values({
            type: 'ROLE_CHANGE',
            status: 'PENDING',
            requesterId: actor.id,
            targetUserId: input.userId,
            requestedRole: input.role,
            reason: `HR requested role change to ${input.role}`,
            payload: input as unknown as Record<string, unknown>,
          })
          .returning({ id: schema.permissionRequests.id }),
      );

      if (req?.id) {
        this.notificationsService.enqueueCreateForRole('SUPER_ADMIN', {
          type: 'approval:permission_request',
          title: 'Permission request pending',
          body: `HR requested to change user role to ${input.role}.`,
          data: { requestId: req.id, type: 'ROLE_CHANGE', targetUserId: input.userId },
        });

        return {
          requiresApproval: true,
          requestId: req.id,
          message: 'Role change request submitted. SuperAdmin will review.',
        };
      }
    }

    // CEO directive 2026-05-03: org-wide head roles and company-wide HR_MANAGER
    // are no longer singletons — multiple holders are allowed. The previous
    // CONFLICT throws on this update path are removed alongside the matching
    // create-path check + the DB indexes (migration 0108). The frontend
    // surfaces a soft warning (existing holders shown to the admin) so role
    // collisions stay visible without blocking the save.

    let emailChangePending = false;

    // Email changes: admin-level roles and HR_MANAGER apply directly; everyone else
    // goes through a pending-approval flow that SuperAdmin signs off on.
    const canDirectlyChangeEmail =
      isAdminLevelRole(actor.role) || actor.role === 'HR_MANAGER';
    if (input.email && !canDirectlyChangeEmail) {
      const newEmail = input.email.toLowerCase();
      const emailRows = await this.db
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(eq(schema.users.email, newEmail))
        .limit(1);

      if (emailRows[0] && emailRows[0].id !== input.userId) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'A user with this email already exists',
        });
      }

      const requestId = await withActor(this.db, actor, async (tx) => {
        await tx
          .update(schema.emailChangeRequests)
          .set({ status: 'REJECTED', updatedAt: new Date(), approvalReason: 'Superseded by new request' })
          .where(
            and(
              eq(schema.emailChangeRequests.userId, input.userId),
              eq(schema.emailChangeRequests.status, 'PENDING'),
            ),
          );

        const requestRows = await tx
          .insert(schema.emailChangeRequests)
          .values({
            userId: input.userId,
            requestedNewEmail: newEmail,
            requesterId: actor.id,
            status: 'PENDING',
          })
          .returning({ id: schema.emailChangeRequests.id });

        return requestRows[0]?.id;
      });
      if (requestId) {
        this.notificationsService.enqueueCreateForRole('SUPER_ADMIN', {
          type: 'approval:email_change',
          title: 'Email change approval required',
          body: `A user has requested an email change. Approval needed.`,
          data: { requestId, userId: input.userId, requestedNewEmail: newEmail },
        });
      }

      emailChangePending = true;
      // Do NOT apply email in this update — it will be applied when SuperAdmin approves
      delete (input as { email?: string }).email;
    }

    const updateFields: Record<string, unknown> = { updatedAt: new Date() };
    if (input.name !== undefined) updateFields['name'] = input.name;
    if (input.email !== undefined) updateFields['email'] = input.email.toLowerCase();
    if (input.role !== undefined) updateFields['role'] = input.role;
    // Auto-exclude from attendance when a user BECOMES a Branch Admin (they mark
    // their branch's staff, not themselves). Only on transition IN — leaving the
    // role doesn't auto-re-include, so a manual include isn't clobbered.
    if (input.role === 'BRANCH_ADMIN' && beforeRow.role !== 'BRANCH_ADMIN') {
      updateFields['attendanceExcluded'] = true;
    }

    // Permission templates + explicit scope flags
    if (input.roleTemplateId !== undefined) {
      updateFields['roleTemplateId'] = input.roleTemplateId;
    } else if (input.role !== undefined) {
      const tplId = await this.resolveRoleTemplateIdForEnumRole(input.role);
      if (tplId) updateFields['roleTemplateId'] = tplId;
    }

    if (input.scopeGlobal !== undefined) updateFields['scopeGlobal'] = input.scopeGlobal;
    if (input.scopeOrgWideHead !== undefined) updateFields['scopeOrgWideHead'] = input.scopeOrgWideHead;
    if (input.scopeTeamSupervisor !== undefined) updateFields['scopeTeamSupervisor'] = input.scopeTeamSupervisor;

    if (input.role !== undefined) {
      const d = this.defaultScopeForRole(input.role);
      if (input.scopeGlobal === undefined) updateFields['scopeGlobal'] = d.scopeGlobal;
      if (input.scopeOrgWideHead === undefined) updateFields['scopeOrgWideHead'] = d.scopeOrgWideHead;
    }

    if (input.capacity !== undefined) updateFields['capacity'] = input.capacity;
    if (input.logisticsLocationId !== undefined) updateFields['logisticsLocationId'] = input.logisticsLocationId;
    if (input.status !== undefined) {
      updateFields['status'] = input.status;
      const leaving = input.status === 'INACTIVE' || input.status === 'ARCHIVED' || input.status === 'DEACTIVATED';
      if (leaving && currentStatus === 'ACTIVE') {
        // Leaving: record the last day worked so payroll prorates and attendance keeps the days worked.
        if (input.exitDate) {
          const err = lastWorkingDayError(input.exitDate, nigeriaToday(), beforeRow.dateOfJoining);
          if (err) throw new TRPCError({ code: 'BAD_REQUEST', message: err });
          updateFields['exitDate'] = input.exitDate;
        } else {
          updateFields['exitDate'] = exitDateTodayUnlessSet();
        }
      } else if (input.status === 'ACTIVE' && currentStatus !== 'ACTIVE') {
        // Back on staff: an old exit date would block attendance and drop them from payroll.
        updateFields['exitDate'] = null;
      }
    }
    if (input.phone !== undefined) {
      if (input.phone) {
        const phoneRows = await this.selectStaffPhoneConflictRows(input.phone, input.userId);
        this.throwIfStaffPhoneConflictRows(phoneRows);
      }
      updateFields['phone'] = input.phone;
    }
    if (input.visibleOrderStatuses !== undefined) updateFields['visibleOrderStatuses'] = input.visibleOrderStatuses;
    if (input.restrictProductAccess !== undefined) updateFields['restrictProductAccess'] = input.restrictProductAccess;
    if (input.primaryBranchId !== undefined) updateFields['primaryBranchId'] = input.primaryBranchId;

    let nextRoleTemplateIdForSnapshot: string | null = beforeRow.roleTemplateId ?? null;
    if (input.roleTemplateId !== undefined) {
      nextRoleTemplateIdForSnapshot = input.roleTemplateId;
    } else if (input.role !== undefined) {
      const resolvedTpl = await this.resolveRoleTemplateIdForEnumRole(input.role);
      if (resolvedTpl) nextRoleTemplateIdForSnapshot = resolvedTpl;
    }

    const overridesPayloadPresent = input.permissionOverrides !== undefined;

    // Sensitive-permission self-escalation guard. `permissionOverrides` flow
    // straight into the stamped snapshot with no queue (the sensitive-role queue
    // above fires only on `input.role`). Without this, a non-SuperAdmin holding
    // `users.update` could grant a puppet account (or, combined with the
    // resetPassword takeover, themselves) an elevated code like
    // `rbac.templates.manage` or `mirror.any.manage` and become effective admin.
    // Rule: only SuperAdmin may GRANT a sensitive permission, and only ones they
    // themselves hold. Revoking (override=false) and non-sensitive grants are
    // unaffected, so ordinary HR permission edits keep working.
    if (overridesPayloadPresent && actor.role !== 'SUPER_ADMIN') {
      const actorCodes = new Set(
        (actor.permissions ?? []).map((c) => canonicalPermissionCode(c)),
      );
      // The user's CURRENT effective permissions (live snapshot). We must only
      // block NEWLY-granted sensitive codes — a non-SuperAdmin editing a user
      // for an unrelated reason (e.g. adding a branch) re-submits the full
      // override set, including sensitive codes the user ALREADY holds. Blocking
      // those would wrongly reject the whole save. Preserving an existing grant
      // is not an escalation, so it's allowed; only a brand-new grant is gated.
      const currentPermRows = await this.db
        .select({ code: schema.permissions.code })
        .from(schema.userPermissions)
        .innerJoin(
          schema.permissions,
          eq(schema.userPermissions.permissionId, schema.permissions.id),
        )
        .where(
          and(
            eq(schema.userPermissions.userId, input.userId),
            eq(schema.userPermissions.granted, true),
            isNull(schema.userPermissions.validTo),
          ),
        );
      const alreadyHeld = new Set(
        currentPermRows.map((r) => canonicalPermissionCode(r.code)),
      );
      const grantedSensitive = Object.entries(
        (input.permissionOverrides ?? {}) as Record<string, boolean>,
      )
        .filter(([, granted]) => granted === true)
        .map(([code]) => canonicalPermissionCode(code))
        .filter((code) => this.permissionsService.isSensitivePermission(code))
        .filter((code) => !actorCodes.has(code))
        // Allow preserving a sensitive permission the user already has; only a
        // genuinely NEW grant by a non-holder is blocked.
        .filter((code) => !alreadyHeld.has(code));
      if (grantedSensitive.length > 0) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: `Only SuperAdmin can grant these permissions: ${grantedSensitive.join(', ')}.`,
        });
      }
    }

    const roleChanged = input.role !== undefined && input.role !== beforeRow.role;
    const templateDirectChanged =
      input.roleTemplateId !== undefined &&
      input.roleTemplateId !== (beforeRow.roleTemplateId ?? null);
    const shouldRematerializePermissions =
      beforeRow.role !== 'SUPER_ADMIN' &&
      (overridesPayloadPresent || roleChanged || templateDirectChanged);
    const overridesForSnapshot = overridesPayloadPresent ? (input.permissionOverrides ?? {}) : {};

    let permissionOverridesChanged = false;
    if (overridesPayloadPresent && beforeRow.role !== 'SUPER_ADMIN') {
      const priorSparse = await this.getSparsePermissionOverridesForUser(input.userId);
      permissionOverridesChanged =
        this.stableOverrideRecordJson(priorSparse) !==
        this.stableOverrideRecordJson(
          (input.permissionOverrides ?? {}) as Record<string, boolean>,
        );
    }

    const beforeMembershipBranchIds = [...existingBranchIds].sort((a, b) => a.localeCompare(b));
    const branchesOrPrimaryPayloadTouched =
      input.branchIds !== undefined || input.primaryBranchId !== undefined || input.primaryBranchByGroup !== undefined;
    // Memberships outside the editor's company survive the write (see the
    // preservation block below), so they must count as "after" too — otherwise
    // `removedBranchIds` treats them as dropped and deactivates another
    // company's campaigns and team rosters.
    const outOfScopeSurviving =
      effectiveBranchIds != null
        ? existingBranchIds.filter((id) => !effectiveBranchIds.includes(id))
        : [];
    const afterMembershipBranchIds = branchesOrPrimaryPayloadTouched
      ? [...new Set([...nextBranchIds, ...outOfScopeSurviving])].sort((a, b) => a.localeCompare(b))
      : beforeMembershipBranchIds;
    // Branches the user is dropping — drives campaign deactivation AND
    // team/department roster cleanup below. Computed here so the post-commit
    // supervisor-flag resync can see it too.
    const removedBranchIds = beforeMembershipBranchIds.filter(
      (b) => !afterMembershipBranchIds.includes(b),
    );

    const updatedRows = await withActor(this.db, actor, async (tx) => {
      const updatedRowsTx = await tx
        .update(schema.users)
        .set(updateFields)
        .where(eq(schema.users.id, input.userId))
        .returning({
          id: schema.users.id,
          name: schema.users.name,
          email: schema.users.email,
          role: schema.users.role,
          status: schema.users.status,
          capacity: schema.users.capacity,
          logisticsLocationId: schema.users.logisticsLocationId,
          phone: schema.users.phone,
          visibleOrderStatuses: schema.users.visibleOrderStatuses,
          restrictProductAccess: schema.users.restrictProductAccess,
          primaryBranchId: schema.users.primaryBranchId,
          roleTemplateId: schema.users.roleTemplateId,
          updatedAt: schema.users.updatedAt,
        });
      if (beforeRow.status === 'ACTIVE' && (LEAVER_STATUSES as readonly string[]).includes(input.status ?? '')) {
        await removeLeaverFromOpenPayrolls(tx, input.userId);
      }
      if (input.branchIds !== undefined || input.primaryBranchId !== undefined || input.primaryBranchByGroup !== undefined) {
        // Per-company primary: when primaryBranchByGroup is provided, each group
        // gets its own primary branch. Otherwise fall back to single primaryBranchId.
        const primaryBranchIdSet = new Set(
          input.primaryBranchByGroup
            ? Object.values(input.primaryBranchByGroup)
            : nextPrimaryBranchId ? [nextPrimaryBranchId] : [],
        );
        // Memberships OUTSIDE the editor's active company are invisible to the
        // edit form, so they can never appear in `nextBranchIds`. Carry them
        // through untouched — a delete-and-reinsert of only what the form could
        // see would silently revoke another company's access. Org-wide editors
        // (null scope) see everything, so nothing is preserved implicitly.
        const outOfScopeBranchIds =
          effectiveBranchIds != null
            ? existingBranchIds.filter((id) => !effectiveBranchIds.includes(id))
            : [];
        const branchIdsToWrite = [...new Set([...nextBranchIds, ...outOfScopeBranchIds])];
        // Preserve each carried-over membership's own primary flag rather than
        // recomputing it from this company's picker.
        const preservedPrimary = new Set(
          existingMembershipRows
            .filter((m) => m.isPrimary && outOfScopeBranchIds.includes(m.branchId))
            .map((m) => m.branchId),
        );
        await tx
          .delete(schema.userBranches)
          .where(eq(schema.userBranches.userId, input.userId));
        await tx.insert(schema.userBranches).values(
          branchIdsToWrite.map((branchId) => ({
            userId: input.userId,
            branchId,
            isPrimary: primaryBranchIdSet.has(branchId) || preservedPrimary.has(branchId),
            roleInBranch: null,
          })),
        );

        // When a user is removed from a branch, their campaigns (sales forms)
        // attributed to that branch are deactivated — a form must not stay live
        // in a branch its owner no longer belongs to. The parked DEACTIVATED
        // form resurfaces under the owner's new branch and re-stamps its
        // branch_id on reactivation (see MarketingService.updateCampaign).
        if (removedBranchIds.length > 0) {
          await tx
            .update(schema.campaigns)
            .set({ status: 'DEACTIVATED', updatedAt: new Date() })
            .where(
              and(
                eq(schema.campaigns.mediaBuyerId, input.userId),
                inArray(schema.campaigns.branchId, removedBranchIds),
                eq(schema.campaigns.status, 'ACTIVE'),
              ),
            );

          // ...and they must drop out of that branch's org chart entirely —
          // both the optional team squads (`branch_team_members`) and the
          // teamless department roster (`branch_department_members`). A user
          // who no longer belongs to a branch must not linger as a member —
          // or a stale supervisor — of any team in it.
          const removedTeamRows = await tx
            .select({ id: schema.branchTeams.id })
            .from(schema.branchTeams)
            .where(inArray(schema.branchTeams.branchId, removedBranchIds));
          if (removedTeamRows.length > 0) {
            await tx
              .delete(schema.branchTeamMembers)
              .where(
                and(
                  eq(schema.branchTeamMembers.userId, input.userId),
                  inArray(
                    schema.branchTeamMembers.teamId,
                    removedTeamRows.map((t) => t.id),
                  ),
                ),
              );
          }
          const removedDeptRows = await tx
            .select({ id: schema.branchDepartments.id })
            .from(schema.branchDepartments)
            .where(inArray(schema.branchDepartments.branchId, removedBranchIds));
          if (removedDeptRows.length > 0) {
            await tx
              .delete(schema.branchDepartmentMembers)
              .where(
                and(
                  eq(schema.branchDepartmentMembers.userId, input.userId),
                  inArray(
                    schema.branchDepartmentMembers.branchDepartmentId,
                    removedDeptRows.map((d) => d.id),
                  ),
                ),
              );
          }
        }
      }

      // Multi-country: replace the user's country/currency scope when explicitly
      // provided (independent of branch changes). Empty array → base country NGN
      // only, so a scoped user is never left with zero countries (which would
      // otherwise fall back to NGN at read time anyway, but we persist it for
      // clarity). Omitted → leave existing assignments untouched.
      if (input.currencyCodes !== undefined) {
        const codes = [
          ...new Set(
            (input.currencyCodes.length > 0 ? input.currencyCodes : ['NGN'])
              .map((c) => c.trim().toUpperCase())
              .filter(Boolean),
          ),
        ];
        // Country access is PER COMPANY (0342). Scope the replace to the acting
        // company: an unscoped delete would wipe this user's grants in EVERY
        // other company, which the editing admin can neither see nor intend.
        const countryGroupId = actor.activeGroupId ?? null;
        if (countryGroupId) {
          await tx
            .delete(schema.userCountries)
            .where(
              and(
                eq(schema.userCountries.userId, input.userId),
                eq(schema.userCountries.groupId, countryGroupId),
              ),
            );
          if (codes.length > 0) {
            await tx.insert(schema.userCountries).values(
              codes.map((currencyCode) => ({
                userId: input.userId,
                groupId: countryGroupId,
                currencyCode,
              })),
            );
          }
        }
      }

      if (shouldRematerializePermissions && nextRoleTemplateIdForSnapshot) {
        const snapshotRole = input.role !== undefined ? input.role : beforeRow.role;
        await this.replaceUserPermissionSnapshot(tx, {
          userId: input.userId,
          roleTemplateId: nextRoleTemplateIdForSnapshot,
          role: snapshotRole,
          overrides: overridesForSnapshot,
          actorId: actor.id,
        });
      }
      return updatedRowsTx;
    });

    const updated = updatedRows[0];
    if (!updated) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to update user',
      });
    }

    // Update product assignments if provided
    if (input.productIds !== undefined) {
      await withActor(this.db, actor, async (tx) => {
        // Delete existing assignments
        await tx
          .delete(schema.userProductAssignments)
          .where(eq(schema.userProductAssignments.userId, input.userId));

        // Insert new ones
        if (input.productIds && input.productIds.length > 0) {
          await tx.insert(schema.userProductAssignments).values(
            input.productIds.map((productId) => ({
              userId: input.userId,
              productId,
            })),
          );
        }
      });
    }

    // `branchIds` / `currentBranchId` live on the Redis session blob, captured
    // ONCE at login — they are NOT part of the 60s user-bundle cache, so a
    // branch edit otherwise never reaches the user's active session (a Media
    // Buyer removed from a branch keeps it in `ctx.user.branchIds` until they
    // next log in). Deactivation kills the sessions outright; a plain branch
    // change refreshes them in place so access updates without a forced logout.
    const statusWentInactive =
      input.status === 'INACTIVE' || input.status === 'ARCHIVED' || input.status === 'DEACTIVATED';
    const branchMembershipChanged =
      branchesOrPrimaryPayloadTouched &&
      (beforeMembershipBranchIds.length !== afterMembershipBranchIds.length ||
        beforeMembershipBranchIds.some((b, i) => b !== afterMembershipBranchIds[i]));
    if (statusWentInactive) {
      await this.authService.killUserSessions(input.userId);
    } else if (branchMembershipChanged) {
      await this.authService.refreshUserBranchSessions(input.userId);
    }

    // Role / template / scope / permission overrides may have changed — drop
    // the cached user bundle so the next tRPC call sees the latest snapshot.
    void this.userBundleCache.invalidate(input.userId);

    // `user_branches` was rewritten — refresh the `branches.list` cache so the
    // header branch switcher reflects the new memberships without waiting out
    // the 15-min TTL (this is the dropdown-not-showing fix).
    if (branchesOrPrimaryPayloadTouched) {
      this.invalidateBranchesListCache();
    }

    // Dropping a branch may have deleted supervisor team rows — resync the
    // denormalised `users.is_team_supervisor` flag (and its per-branch cache).
    if (removedBranchIds.length > 0) {
      void this.branchTeams.syncUserSupervisorFlag(input.userId, actor).catch(() => {});
    }

    const afterProductIds =
      input.productIds !== undefined
        ? [...new Set(input.productIds)].sort()
        : beforeProductIds;

    this.notifyTargetUserAfterStaffUpdate({
      targetUserId: input.userId,
      before: {
        name: beforeRow.name,
        email: beforeRow.email,
        role: beforeRow.role,
        capacity: beforeRow.capacity,
        logisticsLocationId: beforeRow.logisticsLocationId,
        status: beforeRow.status,
        phone: beforeRow.phone,
        visibleOrderStatuses: beforeRow.visibleOrderStatuses,
        restrictProductAccess: beforeRow.restrictProductAccess,
        primaryBranchId: beforeRow.primaryBranchId ?? null,
        roleTemplateId: beforeRow.roleTemplateId ?? null,
      },
      beforeProductIds,
      beforeBranchIds: beforeMembershipBranchIds,
      after: {
        name: updated.name,
        email: updated.email,
        role: updated.role,
        capacity: updated.capacity,
        logisticsLocationId: updated.logisticsLocationId,
        status: updated.status,
        phone: updated.phone,
        visibleOrderStatuses: updated.visibleOrderStatuses,
        restrictProductAccess: updated.restrictProductAccess,
        primaryBranchId: updated.primaryBranchId ?? null,
        roleTemplateId: updated.roleTemplateId ?? null,
      },
      afterProductIds,
      afterBranchIds: afterMembershipBranchIds,
      permissionOverridesChanged,
    });

    return {
      ...updated,
      // Caller passed the `users.update | cs.teamOverview | marketing.teamOverview` gate to
      // edit this staff record — they always see the raw phone for the user they just saved.
      phone: updated.phone,
      emailChangePending: emailChangePending || undefined,
    };
  }

  /**
   * Re-stamp `user_permissions` from the current template baseline plus any
   * existing per-user overrides. Idempotent — safe to call repeatedly.
   *
   * Use case: a user was created during a window when `role_template_permissions`
   * was empty (or before the snapshot model was active), so they have zero
   * `user_permissions` rows and every permission check fails. The stale-user
   * fix.
   *
   * Reads the user's CURRENT `role_template_id` and CURRENT sparse overrides
   * from `user_permissions`, then re-runs `replaceUserPermissionSnapshot` with
   * the same merge logic that `createStaff` and `update` use — so the
   * resulting set is consistent with the rest of the codebase.
   *
   * Returns counts of granted / revoked rows written so the caller can
   * surface a meaningful confirmation toast.
   */
  async restampPermissions(
    userId: string,
    actor: SessionUser,
    options?: { dropGrantedCodes?: readonly string[] },
  ): Promise<{ stampedGranted: number; stampedRevoked: number; templateBaselineCount: number }> {
    const result = await withActor(this.db, actor, async (tx) => {
      const [target] = await tx
        .select({
          id: schema.users.id,
          role: schema.users.role,
          roleTemplateId: schema.users.roleTemplateId,
        })
        .from(schema.users)
        .where(eq(schema.users.id, userId))
        .limit(1);

      if (!target) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      if ((target.role as string) === 'SUPER_ADMIN') {
        // SuperAdmin gets the full catalog at runtime via short-circuit; stamping
        // is meaningless and would be deleted on next call anyway.
        return { stampedGranted: 0, stampedRevoked: 0, templateBaselineCount: 0 };
      }

      // Resolve the template (fall back to the SYSTEM template for the role
      // when `role_template_id` is null — same logic createStaff uses).
      const roleTemplateId =
        target.roleTemplateId ?? (await this.resolveRoleTemplateIdForEnumRole(target.role as string));
      if (!roleTemplateId) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'No role template found for this user. Restart the API so the permission catalog can sync, then try again.',
        });
      }

      // Read existing sparse overrides from `user_permissions` so we preserve
      // any explicit per-user grants/revokes the admin set on this user before
      // re-stamping. This makes the re-stamp idempotent: if a user is already
      // properly stamped, the writes will be a no-op delta.
      const existingRows = await tx
        .select({
          code: schema.permissions.code,
          granted: schema.userPermissions.granted,
        })
        .from(schema.userPermissions)
        .innerJoin(schema.permissions, eq(schema.userPermissions.permissionId, schema.permissions.id))
        .where(
          and(eq(schema.userPermissions.userId, userId), isNull(schema.userPermissions.validTo)),
        );

      const templateCodes = await resolveRoleTemplateBaselineCodes(
        tx,
        roleTemplateId,
        target.role as string,
      );
      const templateSet = new Set(templateCodes.map((c) => canonicalPermissionCode(c)));
      const dropGrantedCodeSet = new Set(
        (options?.dropGrantedCodes ?? []).map((code) => canonicalPermissionCode(code)),
      );

      const overrides: Record<string, boolean> = {};
      for (const row of existingRows) {
        const code = canonicalPermissionCode(row.code);
        const inTpl = templateSet.has(code);
        if (row.granted) {
          if (dropGrantedCodeSet.has(code)) {
            // One-time backfills may need to strip legacy inherited grants that
            // now masquerade as per-user extras in the snapshot model.
            continue;
          }
          // explicit grant only when the code is NOT in the template (otherwise it's just inherited)
          if (!inTpl) overrides[code] = true;
        } else if (inTpl) {
          // explicit revoke of a template default
          overrides[code] = false;
        }
      }

      await this.replaceUserPermissionSnapshot(tx, {
        userId,
        roleTemplateId,
        role: target.role as string,
        overrides,
        actorId: actor.id,
      });

      // Re-read to count what landed (granted=true and granted=false rows).
      const stampedRows = await tx
        .select({ granted: schema.userPermissions.granted })
        .from(schema.userPermissions)
        .where(
          and(eq(schema.userPermissions.userId, userId), isNull(schema.userPermissions.validTo)),
        );
      let stampedGranted = 0;
      let stampedRevoked = 0;
      for (const row of stampedRows) {
        if (row.granted) stampedGranted++;
        else stampedRevoked++;
      }

      this.logger.log(
        `restampPermissions(${userId}) by ${actor.id}: template=${roleTemplateId} baseline=${templateCodes.length} → ${stampedGranted} granted, ${stampedRevoked} revoked`,
      );

      return {
        stampedGranted,
        stampedRevoked,
        templateBaselineCount: templateCodes.length,
      };
    });

    // Permissions snapshot was rewritten — drop the cached user bundle so the
    // next tRPC call sees the new snapshot.
    void this.userBundleCache.invalidate(userId);

    return result;
  }

  /**
   * Reset a user's permissions to the pure role-template baseline — strips ALL
   * per-user overrides (extra grants + explicit revokes). The user ends up with
   * exactly the permissions their role template provides, nothing more/less.
   */
  async resetPermissionsToDefaults(
    userId: string,
    actor: SessionUser,
  ): Promise<{ stampedGranted: number; stampedRevoked: number; templateBaselineCount: number }> {
    const result = await withActor(this.db, actor, async (tx) => {
      const [target] = await tx
        .select({
          id: schema.users.id,
          role: schema.users.role,
          roleTemplateId: schema.users.roleTemplateId,
        })
        .from(schema.users)
        .where(eq(schema.users.id, userId))
        .limit(1);

      if (!target) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      if ((target.role as string) === 'SUPER_ADMIN') {
        return { stampedGranted: 0, stampedRevoked: 0, templateBaselineCount: 0 };
      }

      const roleTemplateId =
        target.roleTemplateId ?? (await this.resolveRoleTemplateIdForEnumRole(target.role as string));
      if (!roleTemplateId) {
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message:
            'No role template found for this user. Restart the API so the permission catalog can sync, then try again.',
        });
      }

      // Empty overrides → pure template baseline, no per-user extras or revokes.
      await this.replaceUserPermissionSnapshot(tx, {
        userId,
        roleTemplateId,
        role: target.role as string,
        overrides: {},
        actorId: actor.id,
      });

      const stampedRows = await tx
        .select({ granted: schema.userPermissions.granted })
        .from(schema.userPermissions)
        .where(
          and(eq(schema.userPermissions.userId, userId), isNull(schema.userPermissions.validTo)),
        );
      let stampedGranted = 0;
      let stampedRevoked = 0;
      for (const row of stampedRows) {
        if (row.granted) stampedGranted++;
        else stampedRevoked++;
      }

      const templateCodes = await resolveRoleTemplateBaselineCodes(
        tx,
        roleTemplateId,
        target.role as string,
      );

      this.logger.log(
        `resetPermissionsToDefaults(${userId}) by ${actor.id}: template=${roleTemplateId} baseline=${templateCodes.length} → ${stampedGranted} granted, 0 overrides`,
      );

      return {
        stampedGranted,
        stampedRevoked,
        templateBaselineCount: templateCodes.length,
      };
    });

    void this.userBundleCache.invalidate(userId);

    return result;
  }

  /**
   * Deactivate a staff member (status DEACTIVATED, sessions killed).
   * Reactivation: `users.update` with `status: 'ACTIVE'` — same permission model as below.
   * - SuperAdmin may deactivate anyone (except themselves).
   * - Callers with `users.deactivate` may deactivate non-admin-level users only.
   * - Others: forbidden.
   */
  async deactivate(userId: string, actor: SessionUser, lastWorkingDay?: string) {
    const permSet = new Set((actor.permissions ?? []).map((c) => canonicalPermissionCode(c)));
    const can =
      actor.role === 'SUPER_ADMIN' ||
      actor.role === 'HR_MANAGER' ||
      permSet.has(canonicalPermissionCode('users.deactivate')) ||
      permSet.has(canonicalPermissionCode('users.staff.deactivate'));
    if (!can) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Missing users.deactivate permission.',
      });
    }
    if (userId === actor.id) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Cannot deactivate your own account',
      });
    }
    const [targetRoleRow] = await this.db
      .select({ role: schema.users.role, dateOfJoining: schema.users.dateOfJoining })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);

    if (lastWorkingDay) {
      const err = lastWorkingDayError(lastWorkingDay, nigeriaToday(), targetRoleRow?.dateOfJoining);
      if (err) throw new TRPCError({ code: 'BAD_REQUEST', message: err });
    }

    if (actor.role !== 'SUPER_ADMIN' && targetRoleRow && isAdminLevelRole(targetRoleRow.role as string)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only SuperAdmin can deactivate admin-level accounts.',
      });
    }

    const updated = await withActor(this.db, actor, async (tx) => {
      const rows = await tx
        .update(schema.users)
        // exit_date = the last working day HR chose (else the one on file, else
        // today): payroll prorates to it and attendance keeps the days before it.
        .set({
          status: 'DEACTIVATED',
          exitDate: lastWorkingDay ?? exitDateTodayUnlessSet(),
          updatedAt: new Date(),
        })
        .where(eq(schema.users.id, userId))
        .returning({
          id: schema.users.id,
          name: schema.users.name,
          status: schema.users.status,
        });

      const result = rows[0];
      if (!result) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      await removeLeaverFromOpenPayrolls(tx, userId);
      return result;
    });

    await this.authService.killUserSessions(userId);

    // Drop the cached user bundle so any in-flight tRPC call from a still-mounted
    // browser tab can't slip through with cached permissions before the session
    // gets force-cleared by the socket event below.
    void this.userBundleCache.invalidate(userId);

    // Tell any open browser tabs the user has to log out immediately. The
    // session is already revoked server-side (above) — Remix loaders + tRPC
    // mutations on the next call would 401, but the user can still click
    // around within their already-rendered UI without triggering a server
    // call. The socket event forces the browser to clear local state and
    // redirect to /auth even when the tab is idle.
    //
    // We deliberately do NOT create an in-app notification — the user can't
    // act on it (they're being logged out), it just clutters the bell + push
    // logs for an account that's no longer using the system.
    this.eventsService.emitToUser(userId, 'auth:session_revoked', {
      reason: 'deactivated',
    });

    return updated;
  }

  /**
   * Reset a user's password (admin action).
   */
  async resetPassword(input: ResetPasswordInput, actor: SessionUser) {
    // Target-role guard — mirrors deactivate()/deletePending(). Without this, any
    // holder of users.deactivate (HR_MANAGER by default) could reset a SUPER_ADMIN
    // password and hijack the account. A non-SuperAdmin may never reset an
    // admin-level account's password, and no one may reset their own here (use the
    // self-service change-password flow, which verifies the current password).
    if (input.userId === actor.id) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Use the change-password flow to reset your own password.',
      });
    }

    const [targetRoleRow] = await this.db
      .select({ role: schema.users.role })
      .from(schema.users)
      .where(eq(schema.users.id, input.userId))
      .limit(1);

    if (
      actor.role !== 'SUPER_ADMIN' &&
      targetRoleRow &&
      isAdminLevelRole(targetRoleRow.role as string)
    ) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only SuperAdmin can reset an admin-level account password.',
      });
    }

    const passwordHash = await this.authService.hashPassword(input.newPassword);

    await withActor(this.db, actor, async (tx) => {
      const updatedRows = await tx
        .update(schema.users)
        .set({ passwordHash, updatedAt: new Date() })
        .where(eq(schema.users.id, input.userId))
        .returning({ id: schema.users.id });

      if (!updatedRows[0]) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
    });

    await this.authService.killUserSessions(input.userId);

    this.notificationsService.enqueueCreate({
      userId: input.userId,
      type: 'account:security',
      title: 'Your password was reset',
      body: 'An administrator reset your password. Use the new credentials you were given. Contact support if you did not expect this.',
      data: { userId: input.userId, event: 'password_reset' },
    });

    return { success: true };
  }

  /**
   * Resend invite email for a PENDING user — generates a fresh password,
   * updates the hash, and re-sends the invite email with new credentials.
   */
  async resendInvite(userId: string, actor: SessionUser) {
    // Fetch the user and verify they are still PENDING
    const existing = await this.db
      .select({
        id: schema.users.id,
        name: schema.users.name,
        email: schema.users.email,
        role: schema.users.role,
        status: schema.users.status,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);

    const user = existing[0];
    if (!user) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
    }
    if (user.status !== 'PENDING') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Can only resend invite for users with PENDING status',
      });
    }

    // Generate a new password and update the hash
    const plainPassword = this.generatePassword();
    const passwordHash = await this.authService.hashPassword(plainPassword);

    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.users)
        .set({ passwordHash, updatedAt: new Date() })
        .where(eq(schema.users.id, userId));
    });

    // Send the invite email with the fresh credentials (non-blocking)
    const loginUrl = process.env['APP_URL'] ?? 'http://localhost:4001';
    this.notificationsService
      .sendInviteEmail({
        to: user.email,
        name: user.name,
        role: user.role,
        password: plainPassword,
        loginUrl: `${loginUrl}/auth`,
      })
      .then((sent) => {
        if (sent) {
          this.logger.log(`Invite email re-sent to ${user.email}`);
        } else {
          this.logger.warn(`Invite email not re-sent to ${user.email} (SendGrid may not be configured)`);
        }
      })
      .catch((err) => {
        this.logger.error(`Failed to re-send invite email to ${user.email}: ${err}`);
      });

    return { success: true };
  }

  /**
   * Permanently delete a PENDING invite (never logged in).
   * Removes invite-owned scaffolding, then the user row so the email can be re-invited.
   * If any non-scaffolding FK still references the user, aborts with a clear error.
   */
  async deletePending(userId: string, actor: SessionUser) {
    const permSet = new Set((actor.permissions ?? []).map((c) => canonicalPermissionCode(c)));
    const can =
      actor.role === 'SUPER_ADMIN' ||
      actor.role === 'HR_MANAGER' ||
      permSet.has(canonicalPermissionCode('users.create')) ||
      permSet.has(canonicalPermissionCode('users.staff.create'));
    if (!can) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Missing users.create permission.',
      });
    }
    if (userId === actor.id) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Cannot delete your own account',
      });
    }

    const existing = await this.db
      .select({
        id: schema.users.id,
        name: schema.users.name,
        email: schema.users.email,
        role: schema.users.role,
        status: schema.users.status,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);

    const user = existing[0];
    if (!user) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
    }
    if (user.status !== 'PENDING') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Only pending invites can be deleted. Deactivate the user instead.',
      });
    }
    if (actor.role !== 'SUPER_ADMIN' && isAdminLevelRole(user.role as string)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'Only SuperAdmin can delete admin-level pending invites.',
      });
    }

    try {
      await withActor(this.db, actor, async (tx) => {
        // Soft-null optional actor refs that would otherwise block the delete.
        await tx
          .update(schema.users)
          .set({ reportsToUserId: null, updatedAt: new Date() })
          .where(eq(schema.users.reportsToUserId, userId));
        await tx
          .update(schema.userPermissions)
          .set({ grantedBy: null })
          .where(eq(schema.userPermissions.grantedBy, userId));

        // Invite-owned scaffolding (safe for never-logged-in PENDING users).
        await tx.delete(schema.authSessions).where(eq(schema.authSessions.userId, userId));
        await tx.delete(schema.notifications).where(eq(schema.notifications.userId, userId));
        await tx
          .delete(schema.userFilterPreferences)
          .where(eq(schema.userFilterPreferences.userId, userId));
        await tx
          .delete(schema.pushSubscriptions)
          .where(eq(schema.pushSubscriptions.userId, userId));
        await tx
          .delete(schema.branchDepartmentMembers)
          .where(eq(schema.branchDepartmentMembers.userId, userId));
        await tx
          .delete(schema.branchTeamMembers)
          .where(eq(schema.branchTeamMembers.userId, userId));
        await tx
          .delete(schema.userProductAssignments)
          .where(eq(schema.userProductAssignments.userId, userId));
        await tx
          .delete(schema.userPermissions)
          .where(eq(schema.userPermissions.userId, userId));
        await tx.delete(schema.userBranches).where(eq(schema.userBranches.userId, userId));
        await tx.delete(schema.userCountries).where(eq(schema.userCountries.userId, userId));
        await tx
          .delete(schema.emailChangeRequests)
          .where(
            or(
              eq(schema.emailChangeRequests.userId, userId),
              eq(schema.emailChangeRequests.requesterId, userId),
            ),
          );
        await tx
          .delete(schema.permissionRequests)
          .where(
            or(
              eq(schema.permissionRequests.requesterId, userId),
              eq(schema.permissionRequests.targetUserId, userId),
            ),
          );
        await tx
          .delete(schema.staffOnboarding)
          .where(eq(schema.staffOnboarding.userId, userId));
        await tx.delete(schema.aiUserApiKeys).where(eq(schema.aiUserApiKeys.userId, userId));
        await tx.delete(schema.aiChatSessions).where(eq(schema.aiChatSessions.userId, userId));
        await tx
          .delete(schema.mirrorSessions)
          .where(
            or(
              eq(schema.mirrorSessions.actorId, userId),
              eq(schema.mirrorSessions.targetId, userId),
            ),
          );

        const deleted = await tx
          .delete(schema.users)
          .where(and(eq(schema.users.id, userId), eq(schema.users.status, 'PENDING')))
          .returning({ id: schema.users.id });

        if (!deleted[0]) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'User is no longer pending and cannot be deleted.',
          });
        }
      });
    } catch (err) {
      if (err instanceof TRPCError) throw err;
      const code =
        typeof err === 'object' && err && 'code' in err
          ? String((err as { code: unknown }).code)
          : '';
      if (code === '23503') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message:
            'This user cannot be deleted because they already have linked records. Deactivate instead.',
        });
      }
      throw err;
    }

    await this.authService.killUserSessions(userId).catch(() => {});
    void this.userBundleCache.invalidate(userId);

    this.logger.log(`Deleted pending invite ${user.email} (${userId}) by ${actor.id}`);
    return { success: true as const, id: userId, email: user.email, name: user.name };
  }

  /**
   * Get pending email change request for a user (SuperAdmin only).
   */
  async getPendingEmailChangeForUser(userId: string) {
    const rows = await this.db
      .select()
      .from(schema.emailChangeRequests)
      .where(
        and(
          eq(schema.emailChangeRequests.userId, userId),
          eq(schema.emailChangeRequests.status, 'PENDING'),
        ),
      )
      .orderBy(desc(schema.emailChangeRequests.createdAt))
      .limit(1);

    return rows[0] ?? null;
  }

  /**
   * Approve or reject an email change request (SuperAdmin only).
   */
  async processEmailChange(
    input: { requestId: string; action: 'APPROVED' | 'REJECTED'; reason: string },
    actor: SessionUser,
  ) {
    const req = await withActor(this.db, actor, async (tx) => {
      const rows = await tx
        .select()
        .from(schema.emailChangeRequests)
        .where(eq(schema.emailChangeRequests.id, input.requestId))
        .limit(1);

      const found = rows[0];
      if (!found) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Email change request not found' });
      }
      if (found.status !== 'PENDING') {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Request already processed' });
      }

      if (input.action === 'APPROVED') {
        // Check new email is not taken
        const existing = await tx
          .select({ id: schema.users.id })
          .from(schema.users)
          .where(eq(schema.users.email, found.requestedNewEmail))
          .limit(1);

        if (existing[0] && existing[0].id !== found.userId) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'A user with this email already exists',
          });
        }

        await tx
          .update(schema.users)
          .set({ email: found.requestedNewEmail, updatedAt: new Date() })
          .where(eq(schema.users.id, found.userId));
      }

      await tx
        .update(schema.emailChangeRequests)
        .set({
          status: input.action,
          approverId: actor.id,
          approvalReason: input.reason,
          approvedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(schema.emailChangeRequests.id, input.requestId));

      return found;
    });

    const body =
      input.action === 'APPROVED'
        ? `Your login email was updated to ${req.requestedNewEmail}. Use this address to sign in from now on.`
        : `Your email change request was not approved. Reason: ${input.reason}`;

    this.notificationsService.enqueueCreate({
      userId: req.userId,
      type: 'account:updated',
      title:
        input.action === 'APPROVED' ? 'Your email was updated' : 'Email change request declined',
      body,
      data: {
        userId: req.userId,
        changedKeys: input.action === 'APPROVED' ? ['email'] : [],
        emailChangeAction: input.action,
      },
    });

    return { success: true, action: input.action };
  }

  /** Canonical JSON for comparing permission-matrix payloads (sorted keys). */
  private stableOverrideRecordJson(record: Record<string, boolean>): string {
    const keys = Object.keys(record).sort((a, b) => a.localeCompare(b));
    const sorted: Record<string, boolean> = {};
    for (const key of keys) {
      sorted[key] = record[key]!;
    }
    return JSON.stringify(sorted);
  }

  /**
   * Sparse permission deltas vs template baseline — same shape as `permissions.getUserMatrix`
   * `userOverrides` (grants off-template + revokes on-template).
   */
  private async getSparsePermissionOverridesForUser(userId: string): Promise<Record<string, boolean>> {
    const [user] = await this.db
      .select({
        role: schema.users.role,
        roleTemplateId: schema.users.roleTemplateId,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);

    if (!user) return {};

    const overrideRows = await this.db
      .select({
        code: schema.permissions.code,
        granted: schema.userPermissions.granted,
      })
      .from(schema.userPermissions)
      .innerJoin(schema.permissions, eq(schema.userPermissions.permissionId, schema.permissions.id))
      .where(and(eq(schema.userPermissions.userId, userId), isNull(schema.userPermissions.validTo)));

    let templateId: string | null = user.roleTemplateId;
    if (!templateId && user.role) {
      const [fallback] = await this.db
        .select({ id: schema.roleTemplates.id })
        .from(schema.roleTemplates)
        .where(
          and(
            eq(schema.roleTemplates.mappedRole, user.role),
            eq(schema.roleTemplates.kind, 'SYSTEM'),
            isNull(schema.roleTemplates.validTo),
          ),
        )
        .limit(1);
      templateId = fallback?.id ?? null;
    }

    const templateCodesCanon = await resolveRoleTemplateBaselineCodes(
      this.db,
      templateId,
      user.role ?? '',
    );
    const templateSet = new Set(templateCodesCanon);

    const userOverrides: Record<string, boolean> = {};
    for (const row of overrideRows) {
      const code = canonicalPermissionCode(row.code);
      const inTpl = templateSet.has(code);
      if (row.granted) {
        if (!inTpl) userOverrides[code] = true;
      } else if (inTpl) {
        userOverrides[code] = false;
      }
    }

    return userOverrides;
  }

  /**
   * Notify the affected user after staff profile/access fields change (one notification per save).
   */
  private notifyTargetUserAfterStaffUpdate(params: {
    targetUserId: string;
    before: {
      name: string;
      email: string;
      role: string;
      capacity: number;
      logisticsLocationId: string | null;
      status: string;
      phone: string | null;
      visibleOrderStatuses: unknown;
      restrictProductAccess: boolean;
      primaryBranchId: string | null;
      roleTemplateId: string | null;
    };
    beforeProductIds: string[];
    beforeBranchIds: string[];
    after: {
      name: string;
      email: string;
      role: string;
      capacity: number;
      logisticsLocationId: string | null;
      status: string;
      phone: string | null;
      visibleOrderStatuses: unknown;
      restrictProductAccess: boolean;
      primaryBranchId: string | null;
      roleTemplateId: string | null;
    };
    afterProductIds: string[];
    afterBranchIds: string[];
    permissionOverridesChanged: boolean;
  }): void {
    const {
      targetUserId,
      before,
      after,
      beforeProductIds,
      afterProductIds,
      beforeBranchIds,
      afterBranchIds,
      permissionOverridesChanged,
    } = params;

    const normJson = (v: unknown) => JSON.stringify(v ?? null);
    const changedKeys: string[] = [];
    if (before.name !== after.name) changedKeys.push('name');
    if (before.email !== after.email) changedKeys.push('email');
    if (before.role !== after.role) changedKeys.push('role');
    if (before.capacity !== after.capacity) changedKeys.push('capacity');
    if (before.logisticsLocationId !== after.logisticsLocationId) {
      changedKeys.push('logisticsLocationId');
    }
    if (before.status !== after.status) changedKeys.push('status');
    if (before.phone !== after.phone) changedKeys.push('phone');
    if (normJson(before.visibleOrderStatuses) !== normJson(after.visibleOrderStatuses)) {
      changedKeys.push('visibleOrderStatuses');
    }
    if (before.restrictProductAccess !== after.restrictProductAccess) {
      changedKeys.push('restrictProductAccess');
    }
    if (before.primaryBranchId !== after.primaryBranchId) {
      changedKeys.push('primaryBranchId');
    }
    if ((before.roleTemplateId ?? null) !== (after.roleTemplateId ?? null)) {
      changedKeys.push('roleTemplateId');
    }
    if (beforeBranchIds.join('\0') !== afterBranchIds.join('\0')) {
      changedKeys.push('branchIds');
    }
    if (permissionOverridesChanged) {
      changedKeys.push('permissionOverrides');
    }
    const productsChanged = beforeProductIds.join('\0') !== afterProductIds.join('\0');
    if (productsChanged) changedKeys.push('productIds');

    if (changedKeys.length === 0) return;

    const lines: string[] = [];
    if (changedKeys.includes('name')) lines.push('Your display name was updated.');
    if (changedKeys.includes('email')) lines.push('Your login email was changed.');
    if (changedKeys.includes('role')) lines.push(`Your role was updated to ${after.role}.`);
    if (changedKeys.includes('capacity')) lines.push(`Your order capacity was set to ${after.capacity}.`);
    if (changedKeys.includes('logisticsLocationId')) {
      lines.push('Your logistics location assignment was updated.');
    }
    if (changedKeys.includes('status')) {
      lines.push(`Your account status is now ${after.status}.`);
    }
    if (changedKeys.includes('phone')) lines.push('Your phone number on file was updated.');
    if (changedKeys.includes('visibleOrderStatuses')) {
      lines.push('Your visible order statuses preference was updated.');
    }
    if (changedKeys.includes('restrictProductAccess')) {
      lines.push(
        after.restrictProductAccess
          ? 'Product access is now limited to assigned products only.'
          : 'Product access restriction was turned off.',
      );
    }
    if (changedKeys.includes('productIds')) {
      const n = afterProductIds.length;
      lines.push(
        n === 0
          ? 'Your product assignments were cleared; catalog access follows your role defaults.'
          : `Your product access was updated (${n} product(s) assigned).`,
      );
    }
    if (changedKeys.includes('branchIds')) {
      lines.push('Your branch memberships were updated.');
    }
    if (changedKeys.includes('primaryBranchId')) {
      lines.push('Your default (primary) branch was updated.');
    }
    if (changedKeys.includes('roleTemplateId')) {
      lines.push('Your permission template assignment was updated.');
    }
    if (changedKeys.includes('permissionOverrides')) {
      lines.push('Your individual permission overrides were updated.');
    }

    const becameDeactivated = before.status !== 'DEACTIVATED' && after.status === 'DEACTIVATED';

    // Deactivation is a "session revoke + browser-side logout" event, not a
    // notification. The user can't act on a notification while being signed
    // out, and it just clutters the bell of an account that's no longer
    // using the system. Force-log out their open tabs via socket + return.
    if (becameDeactivated) {
      this.eventsService.emitToUser(targetUserId, 'auth:session_revoked', {
        reason: 'deactivated',
      });
      return;
    }

    this.notificationsService.enqueueCreate({
      userId: targetUserId,
      type: 'account:updated',
      title: 'Your account was updated',
      body: lines.join(' '),
      data: { userId: targetUserId, changedKeys },
    });
  }

  /** Current saved theme preference from DB (null = org default). */
  async getAppThemePreference(userId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ appTheme: schema.users.appTheme })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    return row?.appTheme ?? null;
  }

  /**
   * Persists the current user's appearance theme. `null` = follow org default (`client_ui_config`).
   */
  async updateMyAppTheme(appTheme: string | null, actor: SessionUser): Promise<{ appTheme: string | null }> {
    const result = await withActor(this.db, actor, async (tx) => {
      const [row] = await tx
        .update(schema.users)
        .set({ appTheme, updatedAt: new Date() })
        .where(eq(schema.users.id, actor.id))
        .returning({ appTheme: schema.users.appTheme });

      if (!row) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }

      return { appTheme: row.appTheme ?? null };
    });

    // Theme is part of the cached bundle — drop it so /auth/me returns fresh.
    void this.userBundleCache.invalidate(actor.id);

    return result;
  }

  /** Current saved font scale preference from DB (null = base). */
  async getFontScalePreference(userId: string): Promise<string | null> {
    const [row] = await this.db
      .select({ fontScale: schema.users.fontScale })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    return row?.fontScale ?? null;
  }

  /**
   * Persists the current user's font scale. `null` = reset to base.
   */
  async updateMyFontScale(fontScale: string | null, actor: SessionUser): Promise<{ fontScale: string | null }> {
    const row = await withActor(this.db, actor, async (tx) => {
      const [r] = await tx
        .update(schema.users)
        .set({ fontScale, updatedAt: new Date() })
        .where(eq(schema.users.id, actor.id))
        .returning({ fontScale: schema.users.fontScale });

      if (!r) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      return r;
    });

    // Font scale is part of the cached bundle — drop it so /auth/me returns fresh.
    void this.userBundleCache.invalidate(actor.id);

    return { fontScale: row.fontScale ?? null };
  }

  /**
   * Read the calling user's notification preferences map.
   * Missing keys / empty map = all types enabled by default.
   */
  async getMyNotificationPreferences(
    userId: string,
  ): Promise<Record<string, boolean>> {
    const [row] = await this.db
      .select({ prefs: schema.users.notificationPreferences })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .limit(1);
    return (row?.prefs as Record<string, boolean>) ?? {};
  }

  /**
   * Persist the calling user's notification preferences. Map of type → enabled.
   * Only `false` entries are meaningful (they opt the user out); `true` entries are
   * stored but equivalent to the default. Wipes nothing — the caller is expected
   * to send the full intended map.
   */
  async updateMyNotificationPreferences(
    preferences: Record<string, boolean>,
    actor: SessionUser,
  ): Promise<{ preferences: Record<string, boolean> }> {
    return withActor(this.db, actor, async (tx) => {
      const [row] = await tx
        .update(schema.users)
        .set({ notificationPreferences: preferences, updatedAt: new Date() })
        .where(eq(schema.users.id, actor.id))
        .returning({ prefs: schema.users.notificationPreferences });

      if (!row) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      return { preferences: (row.prefs as Record<string, boolean>) ?? {} };
    });
  }

  /**
   * Update the calling user's display name. Self-edit on the Settings → Account tab.
   * Phone / role / branch are NOT editable here — those go through admin update.
   */
  async updateMyProfile(input: { name: string }, actor: SessionUser): Promise<{ id: string; name: string }> {
    const trimmed = input.name.trim();
    if (trimmed.length < 2) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Name must be at least 2 characters',
      });
    }
    const row = await withActor(this.db, actor, async (tx) => {
      const [updated] = await tx
        .update(schema.users)
        .set({ name: trimmed, updatedAt: new Date() })
        .where(eq(schema.users.id, actor.id))
        .returning({ id: schema.users.id, name: schema.users.name });

      if (!updated) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
      }
      return updated;
    });

    // Name is part of the cached /auth/me bundle — drop it so the header refreshes promptly.
    void this.userBundleCache.invalidate(actor.id);

    return row;
  }

  /**
   * Change the calling user's password. Verifies the current password first; the new hash is
   * written through `withActor` so the temporal-audit trigger records who changed it.
   */
  async changeMyPassword(
    input: { currentPassword: string; newPassword: string },
    actor: SessionUser,
  ): Promise<{ success: true }> {
    if (input.newPassword.length < 8) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'New password must be at least 8 characters',
      });
    }

    const [current] = await this.db
      .select({ passwordHash: schema.users.passwordHash })
      .from(schema.users)
      .where(eq(schema.users.id, actor.id))
      .limit(1);

    if (!current) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'User not found' });
    }

    const ok = await bcrypt.compare(input.currentPassword, current.passwordHash);
    if (!ok) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Current password is incorrect' });
    }

    const newHash = await this.authService.hashPassword(input.newPassword);
    await withActor(this.db, actor, async (tx) => {
      await tx
        .update(schema.users)
        .set({ passwordHash: newHash, updatedAt: new Date() })
        .where(eq(schema.users.id, actor.id));
    });

    this.notificationsService.enqueueCreate({
      userId: actor.id,
      type: 'account:security',
      title: 'Password changed',
      body: 'Your password was successfully changed. If this wasn’t you, contact your administrator immediately.',
      data: {},
    });

    return { success: true };
  }

}
