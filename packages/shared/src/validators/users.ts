import { z } from 'zod';
import { AFRICAN_COUNTRY_CURRENCIES, phoneRuleForCountry } from '../currency/african-countries';

/**
 * Currency codes we have ever operated in, as of the multi-country rollout.
 * Used to bound the staff-phone union: validating against all 50+ African
 * numbering plans is so permissive that a typo'd Nigerian number can match a
 * distant country's plan (Congo-Brazzaville's national numbers start '0', so
 * '01031234567' would pass as Congolese). Keeping the union to live markets
 * makes the check meaningfully strict.
 *
 * Widen this when a market opens. It is intentionally a static list rather than
 * a DB read: validators are pure and are used on both sides of the wire.
 */
const OPERATING_CURRENCY_CODES = ['NGN', 'GHS', 'KES', 'TZS', 'ZMW'] as const;

/**
 * Staff phone — accepted for ANY country we operate in, not just Nigeria.
 *
 * This used to be `/^(?:0[789]\d{9}|\+234[789]\d{9})$/`, which HARD-REJECTED
 * every non-Nigerian number. Staff were being assigned to Kenya and Zambia
 * while it was impossible to store their phone number: on prod, 240 staff
 * phones were Nigerian and zero were anything else.
 *
 * Built by unioning the per-country patterns in `COUNTRY_PHONE_RULES`, which are
 * themselves derived from one `COUNTRY_NUMBER_SPECS` row per country. Adding a
 * market needs no change here.
 *
 * Deliberately NOT country-pinned per user: a staff member's phone need not
 * belong to the country they are assigned to (a regional manager keeps their
 * home number), so this validates "is a plausible number in a market we know"
 * rather than "matches this user's country". The client form still nudges toward
 * the selected country's format.
 */
const STAFF_PHONE_PATTERN = (() => {
  const countries = AFRICAN_COUNTRY_CURRENCIES.filter((c) =>
    (OPERATING_CURRENCY_CODES as ReadonlyArray<string>).includes(c.code),
  ).map((c) => c.country);
  const patterns = [...new Set(countries.map((c) => phoneRuleForCountry(c).pattern))];
  return new RegExp(`^(?:${patterns.join('|')})$`);
})();

const STAFF_PHONE_MESSAGE =
  'Enter a valid phone number for one of your operating countries (e.g. 08031234567 for Nigeria, 0241234567 for Ghana)';

/** Shared so create and update cannot drift apart. */
export const staffPhoneSchema = z.string().regex(STAFF_PHONE_PATTERN, STAFF_PHONE_MESSAGE);

/**
 * Exported for CLIENT-side pre-validation (the bulk-import preview), so the
 * browser flags the same numbers the server would reject. Previously the import
 * screens each carried their own copy of a Nigeria-only regex, so they diverged
 * from the API and from each other.
 */
export const STAFF_PHONE_REGEX = STAFF_PHONE_PATTERN;
export const STAFF_PHONE_ERROR = STAFF_PHONE_MESSAGE;

// ============================================
// User Role Enum (matches DB enum)
// ============================================

/** Roles that may be assigned on staff create/update. TPL_RIDER is excluded (deprecated). */
export const assignableUserRoleSchema = z.enum([
  'SUPER_ADMIN',
  'ADMIN',
  'BRANCH_ADMIN',
  'HEAD_OF_MARKETING',
  'MEDIA_BUYER',
  'HEAD_OF_CS',
  'CS_CLOSER',
  'FINANCE_OFFICER',
  'ACCOUNTANT',
  'HEAD_OF_LOGISTICS',
  'STOCK_MANAGER',
  'TPL_MANAGER',
  'HR_MANAGER',
  'SUPPORT',
  'AUDITOR',
]);

/** Includes legacy TPL_RIDER for list/filter reads of existing accounts. */
export const userRoleSchema = z.enum([
  ...assignableUserRoleSchema.options,
  'TPL_RIDER',
]);

/**
 * Roles that MAY be branch-scoped. When a member of one of these roles is
 * assigned to a branch, their data visibility (orders, staff, payroll, etc.)
 * is filtered to that branch — when unassigned, they stay org-wide. Every
 * other non-SuperAdmin role (Stock Manager, Finance, org-wide Heads, TPL,
 * etc.) is company-wide and is not assigned to branches.
 *
 * Migration 0136 — CEO directive 2026-05-10 (original branch list).
 * HR_MANAGER added per CEO 2026-05-19 — HR keeps existing permissions but
 * sees only their branch's staff when a branch is assigned.
 */
export const BRANCH_ELIGIBLE_ROLES = new Set([
  'MEDIA_BUYER',
  'HEAD_OF_MARKETING',
  'CS_CLOSER',
  'HEAD_OF_CS',
  'BRANCH_ADMIN',
  'HR_MANAGER',
]);

// ============================================
// Order Status values (for visible tabs)
// ============================================

export const visibleOrderStatusSchema = z.enum([
  'UNPROCESSED',
  'CS_ASSIGNED',
  'CS_ENGAGED',
  'CONFIRMED',
  'CANCELLED',
  // Renamed from ALLOCATED — CEO directive 2026-05-04, migration 0110.
  'AGENT_ASSIGNED',
  'DISPATCHED',
  'IN_TRANSIT',
  'DELIVERED',
  'PARTIALLY_DELIVERED',
  'RETURNED',
  'RESTOCKED',
  'WRITTEN_OFF',
  // Renamed from COMPLETED — CEO directive 2026-05-04, migration 0110.
  'REMITTED',
]);

// ============================================
// Setup — One-time SuperAdmin creation
// ============================================

export const setupSuperAdminSchema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters'),
  email: z.string().email('Invalid email address'),
  password: z.string().min(8, 'Password must be at least 8 characters'),
});

export type SetupSuperAdminInput = z.infer<typeof setupSuperAdminSchema>;

// ============================================
// Compensation — inline commission plan data
// ============================================

export const userCompensationSchema = z.object({
  fixedSalary: z.number().min(0).optional(),
  bonus: z.number().min(0).optional(),
  commissionType: z.enum(['FLAT', 'PERCENTAGE']).optional(),
  commissionValue: z.number().min(0).optional(),
  upsellCommissionType: z.enum(['FLAT', 'PERCENTAGE']).optional(),
  upsellCommissionValue: z.number().min(0).optional(),
  salesTargetEnabled: z.boolean().optional(),
  salesTargetPercentage: z.number().min(0).max(100).optional(),
});

export type UserCompensationInput = z.infer<typeof userCompensationSchema>;

// ============================================
// Create Staff — SuperAdmin invites a new user
// ============================================

export const createStaffSchema = z.object({
  // Account details
  name: z.string().min(2, 'Name must be at least 2 characters'),
  email: z.string().email('Invalid email address'),
  role: assignableUserRoleSchema,
  status: z.enum(['PENDING', 'ACTIVE']).default('PENDING'),

  /**
   * Optional explicit permission template selection. When omitted, the server assigns the SYSTEM
   * template mapped to `role` (if present).
   */
  roleTemplateId: z.string().uuid().optional(),
  /**
   * Fine-grained grants/revokes applied after template grants.
   * `true` = grant, `false` = revoke (even if the template grants it).
   */
  permissionOverrides: z.record(z.boolean()).optional(),
  scopeGlobal: z.boolean().optional(),
  scopeOrgWideHead: z.boolean().optional(),
  scopeTeamSupervisor: z.boolean().optional(),

  // Role-specific settings
  capacity: z.number().int().min(1).max(100).optional(),
  logisticsLocationId: z.string().uuid().optional(),
  // Joining/resumption date. Drives when the user enters the attendance roster.
  // When omitted, the server defaults it to today (WAT) so new staff are tracked
  // from day one rather than silently absent from attendance. Format: YYYY-MM-DD.
  dateOfJoining: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD')
    .optional(),
  visibleOrderStatuses: z.array(visibleOrderStatusSchema).optional(),
  productIds: z.array(z.string().uuid()).optional(),
  restrictProductAccess: z.boolean().optional(),

  // Compensation
  commissionPlanId: z.string().uuid().optional(),
  compensation: userCompensationSchema.optional(),

  // Branch assignment
  branchIds: z.array(z.string().uuid()).optional(),
  primaryBranchId: z.string().uuid().optional(),
  // Multi-country: which countries/currencies this user may see. Ignored for
  // MB / admin / countries.view_all holders (they see all). Empty/omitted for a
  // scoped user → base country (NGN) only. See user_countries.
  currencyCodes: z.array(z.string().trim().min(2).max(5)).optional(),
  // Per-company primary: { groupId → branchId }. When a user spans multiple
  // company groups, each group gets its own primary branch. Falls back to
  // the single `primaryBranchId` when absent.
  primaryBranchByGroup: z.record(z.string().uuid(), z.string().uuid()).optional(),

  // Contact — Nigerian phone: 0XXXXXXXXXX or +234XXXXXXXXXX.
  // Required on create (CEO directive 2026-04-24) — every staff member must have a reachable
  // number and it must be unique across the org. Existing users without a phone can still be
  // edited; the update validator keeps this optional for back-compat.
  phone: staffPhoneSchema,

  // Soft duplicate-name guard acknowledgement. When the create form submits a
  // name that closely matches an existing staff member, the server returns
  // `requiresDuplicateConfirmation` instead of creating the account; the admin
  // confirms in a modal and the form resubmits with this flag set so the
  // create proceeds. See `UsersService.createStaff`.
  confirmDuplicateName: z.boolean().optional(),
}).superRefine((data, ctx) => {
  // Only branch-eligible roles must carry a branch + primary branch. Company-wide
  // roles (Stock Manager, Finance, HR, org-wide Heads, TPL) are not branch-scoped.
  const roleNeedsBranch = BRANCH_ELIGIBLE_ROLES.has(data.role);
  if (roleNeedsBranch && (!data.branchIds || data.branchIds.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['branchIds'],
      message: 'At least one branch is required for this role',
    });
  }
  if (roleNeedsBranch && !data.primaryBranchId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['primaryBranchId'],
      message: 'Primary branch is required for this role',
    });
  }
  // For branch-eligible roles the primary must be one of the assigned branches.
  // Org-wide roles carry no branch memberships: their primaryBranchId is a
  // reporting office (attendance/payroll home), so it need not appear in branchIds.
  if (
    roleNeedsBranch &&
    data.primaryBranchId &&
    data.branchIds &&
    !data.branchIds.includes(data.primaryBranchId)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['primaryBranchId'],
      message: 'Primary branch must be one of the selected branches',
    });
  }
});

export type CreateStaffInput = z.infer<typeof createStaffSchema>;

// ============================================
// Update Staff — modify user details
// ============================================

/**
 * A leaver's last working day (YYYY-MM-DD, Lagos), saved as users.exit_date.
 * Payroll pays up to it; attendance shows the person only for months up to it.
 */
export const lastWorkingDaySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Last working day must be YYYY-MM-DD');

export const updateStaffSchema = z.object({
  userId: z.string().uuid(),
  name: z.string().min(2).optional(),
  email: z.string().email().optional(),
  role: assignableUserRoleSchema.optional(),
  roleTemplateId: z.string().uuid().nullable().optional(),
  permissionOverrides: z.record(z.boolean()).optional(),
  scopeGlobal: z.boolean().optional(),
  scopeOrgWideHead: z.boolean().optional(),
  scopeTeamSupervisor: z.boolean().optional(),
  capacity: z.number().int().min(1).max(100).optional(),
  logisticsLocationId: z.string().uuid().nullable().optional(),
  status: z.enum(['PENDING', 'ACTIVE', 'INACTIVE', 'DEACTIVATED', 'ARCHIVED']).optional(),
  // Last working day (YYYY-MM-DD) when this edit takes an ACTIVE person off staff
  // (INACTIVE / DEACTIVATED / ARCHIVED). Saved as users.exit_date. Omitted = today.
  exitDate: lastWorkingDaySchema.optional(),
  phone: staffPhoneSchema.nullable().optional(),
  visibleOrderStatuses: z.array(visibleOrderStatusSchema).nullable().optional(),
  restrictProductAccess: z.boolean().optional(),
  productIds: z.array(z.string().uuid()).optional(),
  branchIds: z.array(z.string().uuid()).optional(),
  // Multi-country: reassign which countries/currencies this user may see. See user_countries.
  currencyCodes: z.array(z.string().trim().min(2).max(5)).optional(),
  // Nullable so an org-wide user's reporting office can be cleared (set to null),
  // not just changed. Branch-eligible roles still require a non-null primary,
  // enforced in the service layer.
  primaryBranchId: z.string().uuid().nullable().optional(),
  primaryBranchByGroup: z.record(z.string().uuid(), z.string().uuid()).optional(),
});

export type UpdateStaffInput = z.infer<typeof updateStaffSchema>;

// ============================================
// List Users — with filtering & pagination
// ============================================

export const listUsersSchema = z.object({
  search: z.string().max(120).optional(),
  role: userRoleSchema.optional(),
  status: z.enum(['PENDING', 'ACTIVE', 'INACTIVE', 'DEACTIVATED', 'ARCHIVED']).optional(),
  branchId: z.string().uuid().optional(),
  /**
   * Leave out everyone who has left (INACTIVE, DEACTIVATED, ARCHIVED). For staff
   * pickers. Without it, no `status` hides DEACTIVATED only.
   */
  excludeLeavers: z.boolean().optional(),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(1000).default(20),
  sortBy: z.enum(['name', 'email', 'role', 'createdAt']).default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).default('desc'),
  /**
   * Resolve names for an exact set of user IDs, bypassing pagination and the default
   * "status != DEACTIVATED" filter. Used by feature pages (ad spend, orders) that need to
   * display the name behind a foreign key no matter the current active/inactive state.
   */
  userIds: z.array(z.string().uuid()).max(500).optional(),
  /**
   * Admin-class only: bypass auto-scoping by `ctx.currentBranchId`.
   * Used by `/admin/branches/:id` member picker where the admin needs to add staff
   * from any branch to a specific branch. Non-admin callers passing this flag are
   * silently still scoped to their active branch (the service ignores the opt-in).
   */
  allBranches: z.boolean().optional(),
  /**
   * HR / staff-accounts roster: list everyone with `users.read`, ignoring `ctx.currentBranchId`.
   * Only honored when the actor matches staff-accounts access (admin-level, HR_MANAGER,
   * FINANCE_OFFICER, or `users.staff.*` grants) — same gate as `/hr/users`.
   */
  companyWideUserList: z.boolean().optional(),
  /**
   * When `false`, skip the per-row branch-memberships join. Defaults to `true` for
   * backward compatibility (the User Admin page reads memberships per row).
   * Filter-dropdown callers (Marketing orders' Media-buyer picker, ad-spend buyer
   * resolver, etc.) that only need `id + name + role` should pass `false` to drop
   * one DB round-trip from the response.
   */
  includeBranchMemberships: z.boolean().optional(),
  /**
   * When true, only users marked as a team supervisor anywhere
   * (`users.is_team_supervisor`). HR users list URL: `supervisorOnly=1`.
   */
  supervisorOnly: z.boolean().optional(),
  /**
   * When true, only users with **no** `user_branches` membership rows — i.e.
   * the org-wide hats (SuperAdmin, Admin, Heads, HR Manager, Finance Officer).
   * Used by the HR Users + Finance Staff Accounts branch picker to surface the
   * "Org-wide (heads / finance / admin)" sentinel without leaking everyone
   * else. Mutually exclusive with `branchId` — when both are set the service
   * favours `orgWideOnly` (NOT EXISTS) and ignores the branchId filter.
   */
  orgWideOnly: z.boolean().optional(),
});

export type ListUsersInput = z.infer<typeof listUsersSchema>;

/** Same filters as `listUsersSchema` without pagination/sort — HR roster KPI strip (`users.rosterSummary`). */
export const usersRosterSummarySchema = listUsersSchema.pick({
  search: true,
  role: true,
  status: true,
  branchId: true,
  userIds: true,
  allBranches: true,
  companyWideUserList: true,
  supervisorOnly: true,
  orgWideOnly: true,
});

export type ListUsersRosterSummaryInput = z.infer<typeof usersRosterSummarySchema>;

/** Active-user name/email search for push broadcast recipient picker (narrow permission). */
export const searchUsersForPushTargetSchema = z.object({
  q: z.string().max(120).optional().default(''),
  limit: z.number().int().min(1).max(25).default(20),
  offset: z.number().int().min(0).default(0),
});

export type SearchUsersForPushTargetInput = z.infer<typeof searchUsersForPushTargetSchema>;

// ============================================
// Reset Password — admin resets a user's password
// ============================================

export const resetPasswordSchema = z.object({
  userId: z.string().uuid(),
  newPassword: z.string().min(8, 'Password must be at least 8 characters'),
});

export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

// ============================================
// Email Change Approval — SuperAdmin approves/rejects
// ============================================

export const processEmailChangeSchema = z.object({
  requestId: z.string().uuid(),
  action: z.enum(['APPROVED', 'REJECTED']),
  reason: z.string().min(10, 'Reason must be at least 10 characters'),
});

export type ProcessEmailChangeInput = z.infer<typeof processEmailChangeSchema>;

