import { useState, useEffect, useRef, useMemo } from 'react';
import { Form, useActionData, useNavigation, Link, useFetcher } from '@remix-run/react';
import { AmountInput } from '~/components/ui/amount-input';
import { Button } from '~/components/ui/button';
import { InlineNotification } from '~/components/ui/inline-notification';
import { Modal } from '~/components/ui/modal';
import { PageNotification } from '~/components/ui/page-notification';
import { Checkbox } from '~/components/ui/checkbox';
import { PageHeader } from '~/components/ui/page-header';
import { TextInput } from '~/components/ui/text-input';
import { FormSelect } from '~/components/ui/form-select';
import { SearchableSelect } from '~/components/ui/searchable-select';
import { RadioGroup } from '~/components/ui/radio-group';
import { LastWorkingDayField } from '~/components/ui/last-working-day-field';
import type {
  UserCreateLoaderData,
  UserCreateProduct,
  UserCreateLocation,
  UserCreateCommissionPlan,
  UserCreateBranch,
} from './types';
import { formatRole, ROLE_AVATAR_GRADIENTS } from './types';
import { useFetcherToast } from '~/components/ui/toast';
import {
  COUNTRY_NUMBER_SPECS,
  countryForCurrency,
  phoneRuleForCountry,
} from '@yannis/shared';
import { useCurrenciesCatalog, useHasMultipleCurrencies } from '~/contexts/currencies-catalog-context';
import { PermissionMatrix } from './PermissionMatrix';
import {
  PayrollUserProfileSection,
  type PayrollProfileValues,
} from '~/features/hr/PayrollUserProfileSection';

// HoCS / HoM / HoLogistics + HR_MANAGER: existing ACTIVE+PENDING holders shown
// as a soft warning only. Multiple holders are allowed; HR is company-wide too.
import { ORG_WIDE_DEPARTMENT_HEAD_ROLES } from '~/lib/rbac';

/** Statuses that take someone off staff: they need a last working day. */
const LEAVING_STATUSES = ['INACTIVE', 'DEACTIVATED', 'ARCHIVED'];
const HEAD_ROLES = ['HEAD_OF_CS', 'HEAD_OF_MARKETING', 'HEAD_OF_LOGISTICS', 'HR_MANAGER'];

/** Roles where Marketing/CS squad placement on create is optional (org-first staff). */
const COMPANY_WIDE_OPTIONAL_SQUAD_ROLES = new Set([
  'FINANCE_OFFICER',
  'HEAD_OF_LOGISTICS',
  'STOCK_MANAGER',
  'TPL_MANAGER',
  'LOGISTICS_MANAGER',
]);

/**
 * Roles that belong in the branching system. Mirrors the backend's
 * `BRANCH_ELIGIBLE_ROLES` set in `branches.router.ts::assignUser` (CEO directive
 * 2026-05-10): Marketing, CS, Branch Admin, and HR (added 2026-05-19) live in
 * branches. Every other role is org-wide — Finance, Stock Manager, Logistics
 * (which has its own location-scoping via `logistics_locations`), Admin, etc.
 * — and the Branch Memberships section hides for them entirely.
 *
 * Keep this list in lockstep with the backend; if the two diverge a tampered
 * client could submit branches the server rejects, or a legitimate role would
 * lose its UI section while still being branch-eligible on the server.
 */
const BRANCH_ELIGIBLE_ROLES = new Set([
  'MEDIA_BUYER',
  'HEAD_OF_MARKETING',
  'CS_CLOSER',
  'HEAD_OF_CS',
  'BRANCH_ADMIN',
  'HR_MANAGER',
]);

// ─── Constants ──────────────────────────────────────────

// SUPER_ADMIN is intentionally excluded — it's a singleton created only via /auth/setup.
// ADMIN + BRANCH_ADMIN are admin-class: if an HR user picks them, the backend will route the
// request through the SuperAdmin approval flow (permission_requests).
const ROLES = [
  {
    value: 'ADMIN',
    label: 'Admin',
    description:
      'Full platform access except managing other admins. Creating requires SuperAdmin approval.',
  },
  {
    value: 'BRANCH_ADMIN',
    label: 'Branch Admin',
    description: 'Admin scoped to a single branch — users, settings, reports for that branch.',
  },
  {
    value: 'HEAD_OF_MARKETING',
    label: 'Head of Marketing',
    description: 'Oversees all marketing campaigns and media buyers',
  },
  {
    value: 'MEDIA_BUYER',
    label: 'Media Buyer',
    description: 'Runs ad campaigns and manages ad spend',
  },
  {
    value: 'HEAD_OF_CS',
    label: 'Head of CS',
    description: 'Manages customer service team and order processing',
  },
  {
    value: 'CS_CLOSER',
    label: 'Sales Closer',
    description: 'Handles customer calls and order confirmation',
  },
  {
    value: 'FINANCE_OFFICER',
    label: 'Finance Officer',
    description: 'Manages financials, invoices, and payouts',
  },
  {
    value: 'ACCOUNTANT',
    label: 'Accountant',
    description: 'Chart of accounts, journals, and financial statements (no money movement)',
  },
  {
    value: 'HEAD_OF_LOGISTICS',
    label: 'Head of Logistics',
    description: 'Oversees logistics operations, logistics companies, 3PL partners, and transfers',
  },
  {
    value: 'STOCK_MANAGER',
    label: 'Stock Manager',
    description: 'Manages inventory and stock movements',
  },
  {
    value: 'TPL_MANAGER',
    label: '3PL Manager',
    description: 'Manages a third-party logistics location',
  },
  {
    value: 'HR_MANAGER',
    label: 'HR Manager',
    description: 'Manages payroll, commissions, and staff',
  },
  {
    value: 'SUPPORT',
    label: 'Support',
    description: 'Read-only tech support — full visibility, no mutations. For the dev/ops team.',
  },
  {
    value: 'AUDITOR',
    label: 'Auditor',
    description: 'Read-only finance-scoped role. Sees GL, journal entries, trial balance, reports, and audit trail.',
  },
];

// ─── Component ──────────────────────────────────────────

export interface EditingUser {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: string;
  status: string;
  capacity: number | null;
  logisticsLocationId: string | null;
  productIds: string[];
  restrictProductAccess: boolean;
  primaryBranchId: string | null;
  /** Per-company-group primary branch map: { groupId → branchId }. */
  primaryBranchByGroup?: Record<string, string>;
  branchIds: string[];
  /** Currency (country) codes this user can access. Empty = base country only. */
  currencyCodes?: string[];
  roleTemplateId: string | null;
  permissionOverrides: Record<string, boolean>;
  payRoleId?: string | null;
  employmentType?: string;
  salaryBasis?: string;
  taxStatus?: string;
  flatMonthlyAmount?: string;
  annualRent?: string;
  tin?: string;
  reportsToUserId?: string | null;
  crmLinked?: boolean;
}

/** Type guard — distinguishes a pre-resolved payload (clientLoader cache hit
 *  OR ad-hoc sync caller) from a Promise (first paint). */
function isResolvedUserPicklists<T>(v: T | Promise<T>): v is T {
  return typeof v === 'object' && v != null && !('then' in (v as object));
}

const EMPTY_USER_PICKLISTS: UserCreateLoaderData = {
  products: [],
  locations: [],
  plans: [],
  branches: [],
  activeHeads: [],
  roleTemplates: [],
  permissionCatalog: [],
  templatePermissionsById: {},
  defaultMembershipBranchId: null,
  payRoles: [],
};

/** Accordion-style branch membership picker, grouped by company, collapsed by default. */
function BranchMembershipAccordion({
  branchGroups,
  activeBranches,
  selectedBranchIds,
  toggleBranch,
  toggleGroupBranches,
  allBranchesSelected,
  toggleSelectAllBranches,
  selectAllBranchesRef,
  viewerRole,
}: {
  branchGroups: Array<{ id: string; name: string }> | undefined;
  activeBranches: UserCreateBranch[];
  selectedBranchIds: string[];
  toggleBranch: (id: string) => void;
  toggleGroupBranches: (groupBranches: UserCreateBranch[], allSelected: boolean) => void;
  allBranchesSelected: boolean;
  toggleSelectAllBranches: () => void;
  selectAllBranchesRef: React.RefObject<HTMLInputElement | null>;
  viewerRole?: string;
}) {
  const hasMultipleGroups = branchGroups && branchGroups.length > 1
    && (viewerRole === 'SUPER_ADMIN' || new Set(activeBranches.map((b) => b.groupId).filter(Boolean)).size > 1);

  // Expand every group by default so all branches are visible up front; the
  // chevron still lets the user collapse a group. (A blank initial set hid
  // every group's branches behind a collapsed header — easy to miss.)
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(
    () => new Set((branchGroups ?? []).map((g) => g.id)),
  );
  const toggleGroup = (groupId: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(groupId)) next.delete(groupId);
      else next.add(groupId);
      return next;
    });
  };

  return (
    <div className="border border-app-border rounded-lg overflow-hidden flex flex-col">
      {activeBranches.length > 0 && (
        <label className="flex items-center gap-3 px-3 py-2.5 bg-app-hover/70 border-b border-app-border hover:bg-app-hover cursor-pointer shrink-0">
          <Checkbox
            ref={selectAllBranchesRef}
            checked={allBranchesSelected}
            onChange={toggleSelectAllBranches}
            aria-label="Select all branches"
          />
          <span className="text-sm font-medium text-app-fg">Select all branches</span>
        </label>
      )}
      <div className="max-h-64 overflow-y-auto">
        {hasMultipleGroups ? (
          branchGroups!.map((group) => {
            const groupBranches = activeBranches.filter((b) => b.groupId === group.id);
            if (groupBranches.length === 0) return null;
            const isExpanded = expandedGroups.has(group.id);
            const selectedCount = groupBranches.filter((b) => selectedBranchIds.includes(b.id)).length;
            const allGroupSelected = selectedCount === groupBranches.length;
            return (
              <div key={group.id} className="border-b border-app-border last:border-b-0">
                <div className="flex items-center gap-2 px-3 py-2 bg-app-hover/40 hover:bg-app-hover/60 transition-colors">
                  <Checkbox
                    checked={allGroupSelected}
                    onChange={() => {
                      toggleGroupBranches(groupBranches, allGroupSelected);
                      if (!isExpanded) toggleGroup(group.id);
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => toggleGroup(group.id)}
                    className="flex items-center gap-2 flex-1 min-w-0 text-left"
                  >
                    <svg
                      className={`w-3.5 h-3.5 text-app-fg-muted shrink-0 transition-transform ${isExpanded ? 'rotate-90' : ''}`}
                      fill="none"
                      viewBox="0 0 24 24"
                      stroke="currentColor"
                      strokeWidth={2.5}
                    >
                      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                    </svg>
                    <span className="text-xs font-semibold text-app-fg-muted uppercase tracking-wide">{group.name}</span>
                    <span className="text-[10px] text-app-fg-muted ml-auto tabular-nums">
                      ({groupBranches.length}){selectedCount > 0 && <span className="text-brand-600 dark:text-brand-400 ml-1">{selectedCount} selected</span>}
                    </span>
                  </button>
                </div>
                {isExpanded && groupBranches.map((branch) => (
                  <label
                    key={branch.id}
                    className="flex items-center gap-3 px-3 pl-8 py-2 hover:bg-app-hover/50 cursor-pointer border-t border-app-border/50"
                  >
                    <Checkbox
                      checked={selectedBranchIds.includes(branch.id)}
                      onChange={() => toggleBranch(branch.id)}
                    />
                    <span className="text-sm text-app-fg">{branch.name}</span>
                    <span className="text-xs text-app-fg-muted ml-auto">{branch.code}</span>
                  </label>
                ))}
              </div>
            );
          })
        ) : (
          activeBranches.map((branch) => (
            <label
              key={branch.id}
              className="flex items-center gap-3 px-3 py-2 hover:bg-app-hover/50 cursor-pointer border-b border-app-border last:border-b-0"
            >
              <Checkbox
                checked={selectedBranchIds.includes(branch.id)}
                onChange={() => toggleBranch(branch.id)}
              />
              <span className="text-sm text-app-fg">{branch.name}</span>
              <span className="text-xs text-app-fg-muted ml-auto">{branch.code}</span>
            </label>
          ))
        )}
      </div>
    </div>
  );
}

/** Dial code of a saved staff phone (e.g. "233" for +233…), or '' for a local or unknown number. */
function staffPhoneDialCode(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  // Local numbers (0803…) carry no dial code; international ones start with + or are 12+ digits.
  if (!raw.trim().startsWith('+') && digits.length < 12) return '';
  const dials = [...new Set(Object.values(COUNTRY_NUMBER_SPECS).map((spec) => spec.dial))].sort(
    (a, b) => b.length - a.length,
  );
  return dials.find((d) => digits.startsWith(d)) ?? '';
}

export function UserCreatePage({
  picklistsPromise,
  usersBasePath = '/hr/users',
  editingUser,
}: {
  /**
   * Resolved picklists OR a Promise that resolves them. When a Promise, the
   * form chrome (name, email, phone, role, status, password notice, save
   * button, probation flag) renders instantly and only the picklist-driven
   * dropdowns/sections (branch matrix, role template, logistics location,
   * product restrictions, commission plan, permission overrides preview,
   * conflict warning) show "Loading…" until the data lands.
   */
  picklistsPromise: Promise<UserCreateLoaderData> | UserCreateLoaderData;
  usersBasePath?: string;
  editingUser?: EditingUser;
}) {
  // Bridge the deferred picklists to local state so the rest of the form
  // renders immediately with empty arrays (the dropdowns are inert + the
  // selects show "Loading…"). Once the promise resolves the dropdowns light up.
  const [picklists, setPicklists] = useState<UserCreateLoaderData | null>(
    isResolvedUserPicklists(picklistsPromise) ? picklistsPromise : null,
  );
  useEffect(() => {
    if (isResolvedUserPicklists(picklistsPromise)) {
      setPicklists(picklistsPromise);
      return;
    }
    let cancelled = false;
    Promise.resolve(picklistsPromise)
      .then((p) => {
        if (!cancelled) setPicklists(p);
      })
      .catch(() => {
        if (!cancelled) setPicklists(EMPTY_USER_PICKLISTS);
      });
    return () => {
      cancelled = true;
    };
  }, [picklistsPromise]);
  const picklistsLoading = picklists === null;
  const {
    products,
    locations,
    plans,
    branches,
    activeHeads,
    roleTemplates,
    permissionCatalog,
    templatePermissionsById,
    defaultMembershipBranchId,
    branchGroups,
    viewerRole,
    payRoles,
  } = picklists ?? EMPTY_USER_PICKLISTS;
  const isEditMode = !!editingUser;
  const [editStatus, setEditStatus] = useState<string>(editingUser?.status ?? 'PENDING');
  const actionData = useActionData<{
    error?: string;
    success?: boolean;
    requiresApproval?: boolean;
    message?: string;
    requiresDuplicateConfirmation?: boolean;
    duplicates?: Array<{ id: string; name: string; email?: string; status: string }>;
  }>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === 'submitting';
  const errorRef = useRef<HTMLDivElement>(null);
  const branchesAutoFilledRef = useRef(false);
  const [dismissedError, setDismissedError] = useState(false);

  useEffect(() => {
    if (actionData?.error) setDismissedError(false);
  }, [actionData?.error]);

  useEffect(() => {
    if (actionData?.error && errorRef.current) {
      errorRef.current.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }, [actionData?.error]);

  // Open the duplicate-name modal whenever the latest submission tripped the
  // server guard; close it on any other response (success / error).
  useEffect(() => {
    setDuplicateModalOpen(actionData?.requiresDuplicateConfirmation === true);
  }, [actionData]);

  const [selectedRole, setSelectedRole] = useState(editingUser?.role ?? '');
  const [accountName, setAccountName] = useState(editingUser?.name ?? '');
  // Per-company primary branch map: { groupId → branchId }.
  // When branches span multiple company groups, each group needs its own primary.
  const [primaryBranchByGroup, setPrimaryBranchByGroup] = useState<Record<string, string>>(() => {
    if (!editingUser) return {};
    // Use the per-group map from the server when available (multi-company users)
    if (editingUser.primaryBranchByGroup && Object.keys(editingUser.primaryBranchByGroup).length > 0) {
      return { ...editingUser.primaryBranchByGroup };
    }
    // Fall back: derive from single primaryBranchId
    const primaryId = editingUser.primaryBranchId;
    if (!primaryId) {
      // Legacy user: no primary set, try to derive from first branch's group
      const firstBranch = branches.find((b) => editingUser.branchIds.includes(b.id));
      if (firstBranch?.groupId) return { [firstBranch.groupId]: firstBranch.id };
      return {};
    }
    const primaryBranch = branches.find((b) => b.id === primaryId);
    if (primaryBranch?.groupId) return { [primaryBranch.groupId]: primaryId };
    return {};
  });
  // Derived: first primary from the map — used for backward-compat (conflict checks, hidden field).
  const selectedBranchId = useMemo(() => {
    const vals = Object.values(primaryBranchByGroup);
    return vals[0] ?? '';
  }, [primaryBranchByGroup]);
  const setSelectedBranchId = (id: string) => {
    if (!id) {
      setPrimaryBranchByGroup({});
      return;
    }
    const branch = branches.find((b) => b.id === id);
    if (branch?.groupId) {
      setPrimaryBranchByGroup((prev) => ({ ...prev, [branch.groupId!]: id }));
    }
  };
  const [selectedBranchIds, setSelectedBranchIds] = useState<string[]>(
    editingUser?.branchIds ?? [],
  );
  // Reporting office for org-wide roles. These roles operate company-wide but
  // still clock in at a physical office, so we tie them to a branch for
  // attendance/payroll purposes ONLY: it sets users.primary_branch_id without
  // creating a branch membership (the backend skips memberships for these roles).
  // Only seed from the existing primary when the user is ALREADY org-wide —
  // for a branch-eligible user, primaryBranchId is a membership primary, not a
  // reporting office, and must not pre-fill this field (it would mislead an
  // admin who switches the role to org-wide in this same form).
  const [reportingBranchId, setReportingBranchId] = useState<string>(
    editingUser && !BRANCH_ELIGIBLE_ROLES.has(editingUser.role)
      ? editingUser.primaryBranchId ?? ''
      : '',
  );
  /**
   * True only for roles that the backend's `branches.assignUser` accepts —
   * Marketing, CS, and Branch Admin. Org-wide roles (Finance, Stock Manager,
   * Logistics, HR, Admin, etc.) hide the Branch Memberships block entirely
   * and skip its validation/submit gating. Mirrors the server-side allowlist.
   */
  const roleNeedsBranch = !!selectedRole && BRANCH_ELIGIBLE_ROLES.has(selectedRole);

  // Compute which company groups have at least one selected branch.
  const groupsWithSelectedBranches = useMemo(() => {
    if (!branchGroups || branchGroups.length <= 1) return [];
    const selected = new Set(selectedBranchIds);
    return branchGroups.filter((g) =>
      branches.some((b) => b.groupId === g.id && selected.has(b.id)),
    );
  }, [branchGroups, branches, selectedBranchIds]);
  const hasMultiGroupSelection = groupsWithSelectedBranches.length > 1;

  // Validate: every group with selected branches must have a primary.
  const allGroupPrimariesSet = useMemo(() => {
    if (!hasMultiGroupSelection) return !!selectedBranchId;
    return groupsWithSelectedBranches.every((g) => !!primaryBranchByGroup[g.id]);
  }, [hasMultiGroupSelection, groupsWithSelectedBranches, primaryBranchByGroup, selectedBranchId]);

  // Auto-assign primaries for groups that don't have one yet (e.g. when toggling a new group on).
  useEffect(() => {
    if (!hasMultiGroupSelection) return;
    const selected = new Set(selectedBranchIds);
    let changed = false;
    const next = { ...primaryBranchByGroup };
    for (const g of groupsWithSelectedBranches) {
      const currentPrimary = next[g.id];
      if (currentPrimary && selected.has(currentPrimary)) continue;
      // Pick first selected branch in this group
      const fallback = branches.find((b) => b.groupId === g.id && selected.has(b.id));
      if (fallback) {
        next[g.id] = fallback.id;
        changed = true;
      }
    }
    // Remove primaries for groups that no longer have selected branches
    for (const gid of Object.keys(next)) {
      if (!groupsWithSelectedBranches.some((g) => g.id === gid)) {
        delete next[gid];
        changed = true;
      }
    }
    if (changed) setPrimaryBranchByGroup(next);
  }, [hasMultiGroupSelection, groupsWithSelectedBranches, selectedBranchIds, branches, primaryBranchByGroup]);

  useEffect(() => {
    // Skip auto-fill when editing — the user already has assigned branches we shouldn't override.
    if (isEditMode) return;
    if (branchesAutoFilledRef.current) return;
    if (!defaultMembershipBranchId) return;
    if (selectedBranchIds.length > 0) return;
    branchesAutoFilledRef.current = true;
    setSelectedBranchIds([defaultMembershipBranchId]);
    setSelectedBranchId(defaultMembershipBranchId);
  }, [defaultMembershipBranchId, selectedBranchIds.length, isEditMode]);

  // A changed name invalidates a prior duplicate-name confirmation — the next
  // submit re-runs the server guard against the new value.
  useEffect(() => {
    setConfirmedDuplicateName(false);
  }, [accountName]);
  const [selectedProductIds, setSelectedProductIds] = useState<string[]>(
    editingUser?.productIds ?? [],
  );
  // Multi-currency (dormant until the company has 2+ active currencies). When
  // active, the admin can scope this user to specific countries; empty = base
  // country only. Media Buyers and Admins always see all countries server-side.
  const currenciesCatalog = useCurrenciesCatalog();
  const activeCurrencies = useMemo(
    () => currenciesCatalog.filter((c) => c.active),
    [currenciesCatalog],
  );
  /**
   * Show the country picker whenever the company runs 2+ currencies OR the user
   * being edited already HAS country access (possibly granted from a different
   * company's view).
   *
   * Why the second clause: the catalog comes from `currencies.listActive`, which
   * is scoped to the EDITOR's active company. A Kenya CS closer edited while the
   * admin sat in a single-currency company rendered no picker at all, so their
   * KES access could neither be seen nor granted — the admin had no way to know
   * the control existed. Keeping the section visible whenever the user already
   * holds codes means their access is always at least visible.
   */
  const showCurrencyScope =
    useHasMultipleCurrencies() || (editingUser?.currencyCodes?.length ?? 0) > 0;
  const [selectedCurrencyCodes, setSelectedCurrencyCodes] = useState<string[]>(
    editingUser?.currencyCodes ?? [],
  );
  /**
   * The rows to render: the editor's company catalog PLUS any code this user
   * already holds that the catalog doesn't cover (a country granted under a
   * different company). Without this the checkbox for an existing grant simply
   * would not exist, so the admin could not see or revoke it, and a save would
   * silently drop it.
   */
  const currencyOptions = useMemo(() => {
    const known = new Set(activeCurrencies.map((c) => c.code));
    const extras = (editingUser?.currencyCodes ?? [])
      .filter((code) => !known.has(code))
      .map((code) => {
        const fromCatalog = currenciesCatalog.find((c) => c.code === code);
        return {
          code,
          countryName: fromCatalog?.countryName ?? code,
          /** Granted in another company: shown, but flagged so it reads as unusual. */
          foreign: true,
        };
      });
    return [
      ...activeCurrencies.map((c) => ({
        code: c.code,
        countryName: c.countryName || c.code,
        foreign: false,
      })),
      ...extras,
    ];
  }, [activeCurrencies, currenciesCatalog, editingUser?.currencyCodes]);
  const toggleCurrencyCode = (code: string) => {
    setSelectedCurrencyCodes((prev) =>
      prev.includes(code) ? prev.filter((c) => c !== code) : [...prev, code],
    );
  };
  const [compensationMode, setCompensationMode] = useState<'existing' | 'inline'>('inline');
  const [conflictModalOpen, setConflictModalOpen] = useState(false);
  // Soft duplicate-name guard. The server returns `requiresDuplicateConfirmation`
  // when the typed name closely matches an existing staff member; the modal
  // surfaces the matches so the admin can reactivate that account instead.
  // `confirmedDuplicateName` flips on "Create anyway" so the resubmit carries
  // the flag — reset whenever the name changes (a new name = re-check).
  const [duplicateModalOpen, setDuplicateModalOpen] = useState(false);
  const [confirmedDuplicateName, setConfirmedDuplicateName] = useState(false);
  // CEO directive 2026-05-03: head roles + HR Manager are no longer singletons.
  // The form still surfaces a conflict warning so admins see existing holders,
  // but they can confirm and proceed. `confirmedConflict` flips after the user
  // clicks Continue in the modal so the next form submission goes through
  // unblocked. Reset whenever the role / branch changes — different conflict
  // = re-confirm.
  const [confirmedConflict, setConfirmedConflict] = useState(false);
  const [logisticsLocationId, setLogisticsLocationId] = useState(
    editingUser?.logisticsLocationId ?? '',
  );
  const [commissionPlanId, setCommissionPlanId] = useState('');
  // Local 10-digit phone (the part after +234). Validated to start with 7/8/9
  // so we never submit a number outside the Nigerian mobile prefix range.
  // In edit mode: pre-fill with the user's current phone so the editor sees
  // the existing number and can edit in place (CEO-asked behaviour 2026-05).
  // The submission logic still only sends a phone update when the value is a
  // complete 10-digit number, so re-saving without changes is a no-op at the
  // API layer.
  const [phoneLocal, setPhoneLocal] = useState(() => {
    const raw = editingUser?.phone ?? '';
    if (!raw) return '';
    // Strip everything except digits, drop +234 prefix and any leading 0 the
    // way the input's onChange does, then cap at 10 digits.
    let digits = raw.replace(/\D/g, '');
    const dial = staffPhoneDialCode(raw);
    if (dial) digits = digits.slice(dial.length);
    if (digits.startsWith('0')) digits = digits.slice(1);
    return digits.slice(0, 10);
  });
  const [selectedTemplateId, setSelectedTemplateId] = useState(editingUser?.roleTemplateId ?? '');
  const [permissionOverrides, setPermissionOverrides] = useState<Record<string, boolean>>(
    editingUser?.permissionOverrides ?? {},
  );
  const [payrollProfile, setPayrollProfile] = useState<PayrollProfileValues>({
    payRoleId: editingUser?.payRoleId ?? null,
    employmentType: editingUser?.employmentType ?? 'STAFF',
    salaryBasis: editingUser?.salaryBasis ?? 'FORMULA_BASED',
    taxStatus: editingUser?.taxStatus ?? 'STANDARD_PAYE',
    flatMonthlyAmount: editingUser?.flatMonthlyAmount ?? '',
    annualRent: editingUser?.annualRent ?? '',
    tin: editingUser?.tin ?? '',
    reportsToUserId: editingUser?.reportsToUserId ?? null,
    crmLinked: editingUser?.crmLinked ?? true,
  });

  // Keep payroll fields in sync when loader data lands / refreshes (e.g. after
  // assign-role elsewhere, or when clientLoader cache is bypassed).
  useEffect(() => {
    if (!editingUser) return;
    setPayrollProfile((prev) => ({
      ...prev,
      payRoleId: editingUser.payRoleId ?? null,
      employmentType: editingUser.employmentType ?? prev.employmentType,
      salaryBasis: editingUser.salaryBasis ?? prev.salaryBasis,
      taxStatus: editingUser.taxStatus ?? prev.taxStatus,
      flatMonthlyAmount: editingUser.flatMonthlyAmount ?? prev.flatMonthlyAmount,
      annualRent: editingUser.annualRent ?? prev.annualRent,
      tin: editingUser.tin ?? prev.tin,
      reportsToUserId: editingUser.reportsToUserId ?? prev.reportsToUserId ?? null,
      crmLinked: editingUser.crmLinked ?? prev.crmLinked,
    }));
  }, [
    editingUser?.id,
    editingUser?.payRoleId,
    editingUser?.employmentType,
    editingUser?.salaryBasis,
    editingUser?.taxStatus,
    editingUser?.flatMonthlyAmount,
    editingUser?.annualRent,
    editingUser?.tin,
    editingUser?.reportsToUserId,
    editingUser?.crmLinked,
  ]);

  // Reset permissions to role defaults — standalone server action via fetcher.
  const resetPermsFetcher = useFetcher<{ success?: boolean; error?: string; message?: string }>();
  useFetcherToast(resetPermsFetcher.data, { successMessage: 'Permissions reset to role defaults' });
  const isResettingPermissions = resetPermsFetcher.state !== 'idle';
  // On success, also clear local overrides state so the matrix reflects the reset.
  useEffect(() => {
    if (resetPermsFetcher.data?.success) {
      setPermissionOverrides({});
    }
  }, [resetPermsFetcher.data]);
  // Support accounts are read-only, except country access (owner 2026-12-19):
  // they save the country list on its own, through users.setCountryAccess.
  const canSaveCountriesOnly = isEditMode && viewerRole === 'SUPPORT';
  const countryFetcher = useFetcher<{ success?: boolean; error?: string; message?: string }>();
  useFetcherToast(countryFetcher.data, { successMessage: 'Countries saved' });
  const isSavingCountries = countryFetcher.state !== 'idle';
  const handleSaveCountriesOnly = () => {
    if (!editingUser) return;
    countryFetcher.submit(
      {
        intent: 'setCountryAccess',
        // Only this company's countries: "other company" rows are not saved here.
        currencyCodes: selectedCurrencyCodes
          .filter((code) => currencyOptions.some((c) => c.code === code && !c.foreign))
          .join(','),
      },
      { method: 'post' },
    );
  };

  const handleResetPermissionsToDefaults = () => {
    if (!editingUser) return;
    resetPermsFetcher.submit(
      { intent: 'resetPermissionsToDefaults' },
      { method: 'post' },
    );
  };

  /**
   * Phone format follows the country this staff member is being assigned to,
   * rather than being hardcoded to Nigeria.
   *
   * The field used to prefix `+234` and demand exactly 10 digits starting 7/8/9,
   * so a Ghanaian or Kenyan number could not be entered at all — on prod every
   * one of 240 staff phones was Nigerian because nothing else was accepted.
   *
   * Which country: the first country selected for the user, falling back to the
   * company's default currency, then Nigeria. A staff member may legitimately
   * keep a phone from another market, so this drives the HINT and the prefix,
   * while the server accepts any operating country's format.
   */
  // The phone's country is its own choice. The countries a person may WORK ON say
  // nothing about where their phone is registered: taking "the first country
  // ticked" gave a Nigerian media buyer with Ghana ticked a +233 field that
  // rejected their Nigerian number.
  const phoneCountryOptions = useMemo(
    () =>
      activeCurrencies.flatMap((c) => {
        const country = countryForCurrency(c.code)?.country;
        const dial = country ? phoneRuleForCountry(country).dialCode : '';
        return country && dial ? [{ code: c.code, country, dial }] : [];
      }),
    [activeCurrencies],
  );
  const [phoneCurrencyChoice, setPhoneCurrencyChoice] = useState<string | null>(() => {
    const dial = staffPhoneDialCode(editingUser?.phone ?? '');
    if (!dial) return null;
    for (const c of currenciesCatalog) {
      const country = countryForCurrency(c.code)?.country;
      if (country && phoneRuleForCountry(country).dialCode === dial) return c.code;
    }
    return null;
  });
  const phoneCountryCode = useMemo(() => {
    if (phoneCurrencyChoice) return phoneCurrencyChoice;
    // Default: the company's home country, unless the person works in other countries only.
    const home = activeCurrencies.find((c) => c.isDefault) ?? activeCurrencies[0];
    if (selectedCurrencyCodes.length === 0 || (home && selectedCurrencyCodes.includes(home.code))) {
      return home?.code ?? 'NGN';
    }
    return selectedCurrencyCodes[0]!;
  }, [phoneCurrencyChoice, selectedCurrencyCodes, activeCurrencies]);

  const phoneRule = useMemo(() => {
    const country = countryForCurrency(phoneCountryCode)?.country;
    return phoneRuleForCountry(country);
  }, [phoneCountryCode]);

  /** National significant length, excluding the trunk '0'. */
  const phoneNationalLength = useMemo(() => {
    const country = countryForCurrency(phoneCountryCode)?.country;
    return (country && COUNTRY_NUMBER_SPECS[country]?.len) || 10;
  }, [phoneCountryCode]);

  const phoneAllowedPrefixes = useMemo(() => {
    const country = countryForCurrency(phoneCountryCode)?.country;
    return (country && COUNTRY_NUMBER_SPECS[country]?.prefixes) || ['7', '8', '9'];
  }, [phoneCountryCode]);

  const phoneIsComplete = useMemo(() => {
    if (phoneLocal.length !== phoneNationalLength) return false;
    return phoneAllowedPrefixes.some((pfx) => phoneLocal.startsWith(pfx));
  }, [phoneLocal, phoneNationalLength, phoneAllowedPrefixes]);

  const phoneError = (() => {
    if (phoneLocal.length === 0 || phoneIsComplete) return undefined;
    if (phoneLocal.length < phoneNationalLength) {
      return `Enter all ${phoneNationalLength} digits.`;
    }
    const list = phoneAllowedPrefixes.join(', ');
    return `Number must start with ${list}.`;
  })();

  // In edit mode, suppress the conflict warning when the role isn't actually changing —
  // the existing user already holds that head slot and re-saving shouldn't trigger a warning
  // about themselves. Also exclude the user being edited from the conflict candidates.
  const conflictingHead =
    HEAD_ROLES.includes(selectedRole) && !(isEditMode && selectedRole === editingUser?.role)
      ? activeHeads.find((h) => {
          if (h.role !== selectedRole) return false;
          if (editingUser && h.id === editingUser.id) return false;
          if (ORG_WIDE_DEPARTMENT_HEAD_ROLES.has(selectedRole)) return true;
          return !!selectedBranchId && h.primaryBranchId === selectedBranchId;
        })
      : undefined;
  const conflictingBranch = conflictingHead
    ? branches.find((b) => b.id === conflictingHead.primaryBranchId)
    : undefined;
  const conflictScopeLabel = ORG_WIDE_DEPARTMENT_HEAD_ROLES.has(selectedRole)
    ? 'The organization'
    : (conflictingBranch?.name ?? 'This branch');

  // Role-conditional visibility
  // Capacity is only meaningful for roles that work an individual workload — Sales closers
  // (max concurrent orders they can handle) and Media Buyers (max concurrent campaigns).
  // Managers / heads don't carry a personal load, so hiding it removes noise from their forms.
  const showCapacity = ['CS_CLOSER', 'MEDIA_BUYER'].includes(selectedRole);
  const showLogisticsLocation = selectedRole === 'TPL_MANAGER';
  const is3PLRole = selectedRole === 'TPL_MANAGER';
  const showProductAssignment = selectedRole === 'MEDIA_BUYER';
  // Compensation is edited in HR's commission plans page, not on the user form. Hide it in edit mode.
  const showCompensation = !!selectedRole && !isEditMode;

  useEffect(() => {
    if (!showLogisticsLocation) setLogisticsLocationId('');
  }, [showLogisticsLocation]);

  // Reset the conflict-confirmation flag whenever the role or branch changes —
  // any of those changes the conflict, so the admin should re-acknowledge.
  useEffect(() => {
    setConfirmedConflict(false);
  }, [selectedRole, selectedBranchId]);

  useEffect(() => {
    if (compensationMode !== 'existing') setCommissionPlanId('');
  }, [compensationMode]);

  const toggleProduct = (id: string) => {
    setSelectedProductIds((prev) =>
      prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id],
    );
  };

  // Mirrors the branch matrix above — checkbox in the list header that
  // selects every product or clears them all. Goes indeterminate when only a
  // subset is selected so the visual cue matches the data.
  const allProductsSelected =
    products.length > 0 && products.every((p) => selectedProductIds.includes(p.id));
  const someProductsSelected =
    products.length > 0 &&
    !allProductsSelected &&
    products.some((p) => selectedProductIds.includes(p.id));
  const selectAllProductsRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = selectAllProductsRef.current;
    if (el) el.indeterminate = someProductsSelected;
  }, [someProductsSelected]);
  const toggleSelectAllProducts = () => {
    if (allProductsSelected) {
      setSelectedProductIds([]);
      return;
    }
    setSelectedProductIds(products.map((p) => p.id));
  };

  const filteredPlans = plans.filter((p) => !selectedRole || p.role === selectedRole);

  const templateByRole = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of roleTemplates ?? []) {
      if (t.kind === 'SYSTEM' && t.mappedRole) map.set(t.mappedRole, t.id);
    }
    return map;
  }, [roleTemplates]);

  useEffect(() => {
    if (!selectedRole) return;
    // In edit mode, keep the user's stored roleTemplateId as long as the role is unchanged —
    // overriding it on mount with the SYSTEM template would lose any custom template assignment.
    if (isEditMode && selectedRole === editingUser?.role && editingUser?.roleTemplateId) {
      return;
    }
    const tid = templateByRole.get(selectedRole);
    if (tid) setSelectedTemplateId(tid);
  }, [selectedRole, templateByRole, isEditMode, editingUser?.role, editingUser?.roleTemplateId]);

  const activeBranches = useMemo(
    () => branches.filter((b: UserCreateBranch) => b.status === 'ACTIVE'),
    [branches],
  );

  const allBranchesSelected =
    activeBranches.length > 0 &&
    activeBranches.every((b) => selectedBranchIds.includes(b.id));

  const someBranchesSelected =
    activeBranches.length > 0 &&
    !allBranchesSelected &&
    activeBranches.some((b) => selectedBranchIds.includes(b.id));

  const selectAllBranchesRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = selectAllBranchesRef.current;
    if (el) el.indeterminate = someBranchesSelected;
  }, [someBranchesSelected]);

  /**
   * Memberships the form cannot show, because `branches` is scoped to the
   * EDITOR's active company. A user can belong to branches in another company,
   * and those ids must survive every bulk operation here: select-all and
   * clear-all previously replaced the whole selection, silently REVOKING an
   * invisible membership the admin never saw and never intended to touch.
   */
  const hiddenBranchIds = useMemo(() => {
    const visible = new Set(branches.map((b: UserCreateBranch) => b.id));
    return selectedBranchIds.filter((id) => !visible.has(id));
  }, [branches, selectedBranchIds]);

  const toggleSelectAllBranches = () => {
    if (allBranchesSelected) {
      // Clear only what is visible; keep other companies' memberships.
      setSelectedBranchIds(hiddenBranchIds);
      setPrimaryBranchByGroup({});
      return;
    }
    const ids = activeBranches.map((b) => b.id);
    setSelectedBranchIds([...new Set([...hiddenBranchIds, ...ids])]);
    // Auto-assign primaries will be handled by the useEffect above.
  };

  const toggleBranch = (id: string) => {
    setSelectedBranchIds((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((branchId) => branchId !== id);
        // Clear primary for this branch's group if it was the primary
        const branch = branches.find((b) => b.id === id);
        if (branch?.groupId && primaryBranchByGroup[branch.groupId] === id) {
          const fallback = branches.find(
            (b) => b.groupId === branch.groupId && b.id !== id && next.includes(b.id),
          );
          setPrimaryBranchByGroup((prev) => {
            const updated = { ...prev };
            if (fallback) {
              updated[branch.groupId!] = fallback.id;
            } else {
              delete updated[branch.groupId!];
            }
            return updated;
          });
        }
        return next;
      }
      // Adding a branch — set as primary for its group if none set
      const branch = branches.find((b) => b.id === id);
      if (branch?.groupId && !primaryBranchByGroup[branch.groupId]) {
        setPrimaryBranchByGroup((prev) => ({ ...prev, [branch.groupId!]: id }));
      }
      return [...prev, id];
    });
  };

  // Toggle every branch in a company group at once. When the group is fully
  // selected, clicking clears it; otherwise it selects all of the group's
  // branches (keeping any already-selected branches from other groups).
  const toggleGroupBranches = (groupBranches: UserCreateBranch[], allSelected: boolean) => {
    const groupIds = groupBranches.map((b) => b.id);
    const groupId = groupBranches[0]?.groupId;
    if (allSelected) {
      const groupIdSet = new Set(groupIds);
      setSelectedBranchIds((prev) => prev.filter((id) => !groupIdSet.has(id)));
      if (groupId) {
        setPrimaryBranchByGroup((prev) => {
          const updated = { ...prev };
          delete updated[groupId];
          return updated;
        });
      }
      return;
    }
    setSelectedBranchIds((prev) => [...new Set([...prev, ...groupIds])]);
    // Auto-assign primary will be handled by the useEffect.
  };

  const avatarGradient =
    selectedRole && ROLE_AVATAR_GRADIENTS[selectedRole]
      ? ROLE_AVATAR_GRADIENTS[selectedRole]
      : 'from-brand-500 to-brand-700';
  const avatarInitials =
    accountName
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase())
      .slice(0, 2)
      .join('') || '?';

  // Reset permission overrides whenever the role/template changes — but in edit mode,
  // keep the seeded user overrides on initial mount (when role + template still match the
  // user's stored values). Once the user actually changes the role or template, deltas reset.
  useEffect(() => {
    if (
      isEditMode &&
      selectedRole === editingUser?.role &&
      selectedTemplateId === (editingUser?.roleTemplateId ?? '')
    ) {
      return;
    }
    setPermissionOverrides({});
  }, [
    selectedTemplateId,
    selectedRole,
    isEditMode,
    editingUser?.role,
    editingUser?.roleTemplateId,
  ]);

  const templatePermissionCodes = selectedTemplateId
    ? (templatePermissionsById[selectedTemplateId] ?? [])
    : [];

  return (
    <div className="w-full space-y-6">
      <PageHeader
        title={isEditMode ? 'Edit user' : 'Add User'}
        backTo={usersBasePath}
        description={
          isEditMode
            ? 'Update account, branch memberships, permissions, and role settings.'
            : 'Create a new account for a team member with role-specific settings.'
        }
      />

      {/* Success: requires approval */}
      {actionData?.requiresApproval && (
        <div className="rounded-lg bg-success-50 dark:bg-success-700/20 border border-success-200 dark:border-success-700/50 px-4 py-3">
          <p className="text-sm text-success-700 dark:text-success-500">
            {actionData.message ?? 'User creation request submitted. SuperAdmin will review.'}
          </p>
          <Link
            to="/admin/permission-requests"
            className="text-sm font-medium text-success-600 dark:text-success-400 hover:underline mt-1 inline-block"
          >
            View pending requests →
          </Link>
        </div>
      )}

      {/* Error */}
      {actionData?.error && !dismissedError && (
        <div ref={errorRef}>
          <PageNotification
            variant="error"
            message={actionData.error}
            durationMs={5000}
            onDismiss={() => setDismissedError(true)}
          />
        </div>
      )}

      <Form
        method="post"
        data-branch-scoped-action={roleNeedsBranch ? 'true' : 'false'}
        className="space-y-6"
        onSubmit={(e) => {
          if (conflictingHead && !confirmedConflict) {
            e.preventDefault();
            setConflictModalOpen(true);
          }
        }}
      >
        {/* Update intent — only sent in edit mode */}
        {isEditMode && <input type="hidden" name="intent" value="update" />}
        {/* Set after the admin confirms the duplicate-name warning modal. */}
        {confirmedDuplicateName && (
          <input type="hidden" name="confirmDuplicateName" value="true" />
        )}
        {/* Hidden fields for JSON arrays */}
        {showProductAssignment && selectedProductIds.length > 0 && (
          <input type="hidden" name="productIds" value={JSON.stringify(selectedProductIds)} />
        )}
        {/* Org-wide roles (Finance, Stock Manager, Logistics, HR, Admin, etc.)
            don't carry branch scope — submit empty arrays so the action layer
            can handle them like the explicit "no branches" case. The backend's
            `branches.assignUser` rejects org-wide roles regardless. */}
        <input
          type="hidden"
          name="branchIds"
          value={JSON.stringify(selectedBranchIds)}
        />
        <input
          type="hidden"
          name="primaryBranchId"
          value={roleNeedsBranch ? selectedBranchId : reportingBranchId}
        />
        {roleNeedsBranch && hasMultiGroupSelection && (
          <input
            type="hidden"
            name="primaryBranchByGroup"
            value={JSON.stringify(primaryBranchByGroup)}
          />
        )}
        {selectedTemplateId ? (
          <input type="hidden" name="roleTemplateId" value={selectedTemplateId} />
        ) : null}
        <input
          type="hidden"
          name="permissionOverrides"
          value={JSON.stringify(permissionOverrides)}
        />
        {/* Only submit currency scoping when the feature is active — single-currency
            installs default to base (NGN) server-side. */}
        {showCurrencyScope ? (
          <input
            type="hidden"
            name="currencyCodes"
            value={JSON.stringify(selectedCurrencyCodes)}
          />
        ) : null}
        {showLogisticsLocation ? (
          <input type="hidden" name="logisticsLocationId" value={logisticsLocationId} />
        ) : null}
        {compensationMode === 'existing' && filteredPlans.length > 0 ? (
          <input type="hidden" name="commissionPlanId" value={commissionPlanId} />
        ) : null}

        {/* Section 1: Account Details */}
        <div className="card space-y-4">
          <div className="flex flex-col-reverse sm:flex-row sm:items-start sm:justify-between gap-4">
            <h2 className="text-lg font-semibold text-app-fg shrink-0">Account Details</h2>
            <div
              className={`sm:mt-0 w-14 h-14 sm:w-16 sm:h-16 rounded-xl bg-gradient-to-br ${avatarGradient} flex items-center justify-center shadow-md ring-2 ring-app-border flex-shrink-0 self-start sm:self-auto`}
              aria-hidden
            >
              <span className="text-lg sm:text-xl font-bold text-white tracking-wide">
                {avatarInitials}
              </span>
            </div>
          </div>
          <p className="text-xs text-app-fg-muted -mt-2 sm:-mt-1">
            Initials preview from the full name and role (same style as the user profile header).
          </p>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {/* Role — first so conditional sections appear below */}
            <div className="sm:col-span-2">
              <FormSelect
                id="role"
                name="role"
                label="Role"
                required
                value={selectedRole}
                onChange={(e) => setSelectedRole(e.target.value)}
                placeholder="Select a role"
                options={ROLES.map((r) => ({ value: r.value, label: r.label }))}
              />
              {selectedRole && (
                <p className="text-xs text-app-fg-muted mt-1">
                  {ROLES.find((r) => r.value === selectedRole)?.description}
                </p>
              )}
            </div>

            {/* Permission template is resolved automatically from the role
                (the SYSTEM template for the selected role). The picker used to
                live here but most HR users never need to override it; the
                matrix below shows the effective permissions and lets them
                add/remove individual codes. The state still tracks the
                resolved template id so the matrix and the submit payload
                continue to work. */}

            {selectedRole && permissionCatalog.length > 0 && (
              <div className="sm:col-span-2 space-y-1">
                <PermissionMatrix
                  permissions={permissionCatalog}
                  templateCodes={templatePermissionCodes}
                  overrides={permissionOverrides}
                  onOverridesChange={setPermissionOverrides}
                  selectedRoleLabel={selectedRole ? formatRole(selectedRole) : undefined}
                  onResetToDefaults={isEditMode ? handleResetPermissionsToDefaults : undefined}
                  isResettingDefaults={isResettingPermissions}
                />
              </div>
            )}

            <div>
              <TextInput
                id="name"
                name="name"
                label="Full Name"
                required
                minLength={2}
                placeholder="John Doe"
                value={accountName}
                onChange={(e) => setAccountName(e.target.value)}
              />
            </div>

            <div>
              <TextInput
                id="email"
                name="email"
                type="email"
                label="Email Address"
                required
                placeholder="john@company.com"
                defaultValue={editingUser?.email ?? ''}
                hint={
                  isEditMode
                    ? 'Email changes may require approval before taking effect.'
                    : 'A password will be auto-generated and sent to this email.'
                }
              />
            </div>

            {/* Show branch picker for branch-eligible roles, OR for admin-level on any role (company group scoping). */}
            {(roleNeedsBranch || ((viewerRole === 'SUPER_ADMIN' || viewerRole === 'ADMIN') && selectedRole && !BRANCH_ELIGIBLE_ROLES.has(selectedRole))) ? (
            <div className="sm:col-span-2 space-y-3">
              <label className="block text-sm font-medium text-app-fg-muted">
                {roleNeedsBranch ? 'Branch Memberships' : 'Company Group Access'}
              </label>
              {/* Org-wide roles: show company group checkboxes (selecting a group = all its branches) */}
              {!roleNeedsBranch && branchGroups && branchGroups.length > 0 ? (
                <div className="border border-app-border rounded-lg overflow-hidden">
                  <div className="max-h-48 overflow-y-auto">
                    {branchGroups.map((group) => {
                      const groupBranches = activeBranches.filter((b: UserCreateBranch) => b.groupId === group.id);
                      if (groupBranches.length === 0) return null;
                      const allGroupSelected = groupBranches.every((b: UserCreateBranch) => selectedBranchIds.includes(b.id));
                      return (
                        <label
                          key={group.id}
                          className="flex items-center gap-3 px-3 py-2.5 hover:bg-app-hover/50 cursor-pointer border-b border-app-border last:border-b-0"
                        >
                          <Checkbox
                            checked={allGroupSelected}
                            onChange={() => {
                              if (allGroupSelected) {
                                // Deselect all branches in this group
                                const groupIds = new Set(groupBranches.map((b: UserCreateBranch) => b.id));
                                setSelectedBranchIds((prev) => prev.filter((id) => !groupIds.has(id)));
                              } else {
                                // Select all branches in this group
                                const groupIds = groupBranches.map((b: UserCreateBranch) => b.id);
                                setSelectedBranchIds((prev) => [...new Set([...prev, ...groupIds])]);
                              }
                            }}
                          />
                          <span className="text-sm font-medium text-app-fg">{group.name}</span>
                          <span className="text-xs text-app-fg-muted ml-auto">{groupBranches.length} branch{groupBranches.length !== 1 ? 'es' : ''}</span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              ) : !roleNeedsBranch ? (
                <div className="border border-app-border rounded-lg overflow-hidden">
                  <div className="max-h-48 overflow-y-auto">
                    {activeBranches.map((branch: UserCreateBranch) => (
                      <label
                        key={branch.id}
                        className="flex items-center gap-3 px-3 py-2 hover:bg-app-hover/50 cursor-pointer border-b border-app-border last:border-b-0"
                      >
                        <Checkbox
                          checked={selectedBranchIds.includes(branch.id)}
                          onChange={() => toggleBranch(branch.id)}
                        />
                        <span className="text-sm text-app-fg">{branch.name}</span>
                        <span className="text-xs text-app-fg-muted ml-auto">{branch.code}</span>
                      </label>
                    ))}
                  </div>
                </div>
              ) : (
              /* Branch-eligible roles: accordion grouped by company, collapsed by default */
              <BranchMembershipAccordion
                branchGroups={branchGroups}
                activeBranches={activeBranches}
                selectedBranchIds={selectedBranchIds}
                toggleBranch={toggleBranch}
                toggleGroupBranches={toggleGroupBranches}
                allBranchesSelected={allBranchesSelected}
                toggleSelectAllBranches={toggleSelectAllBranches}
                selectAllBranchesRef={selectAllBranchesRef}
                viewerRole={viewerRole}
              />
              )}
              {roleNeedsBranch && !hasMultiGroupSelection && (
              <SearchableSelect
                id="primaryBranchId"
                label="Primary Branch"
                required
                placeholder="Select primary branch"
                searchPlaceholder="Search selected branches..."
                value={selectedBranchId}
                onChange={setSelectedBranchId}
                options={branches
                  .filter((branch: UserCreateBranch) => selectedBranchIds.includes(branch.id))
                  .map((branch: UserCreateBranch) => ({
                    value: branch.id,
                    label: branch.name,
                    description: branch.code,
                  }))}
              />
              )}
              {roleNeedsBranch && hasMultiGroupSelection && (
                <div className="space-y-3">
                  <p className="text-sm font-medium text-app-fg">Primary Branch per Company <span className="text-red-500">*</span></p>
                  {groupsWithSelectedBranches.map((group) => {
                    const groupBranches = branches.filter(
                      (b) => b.groupId === group.id && selectedBranchIds.includes(b.id),
                    );
                    return (
                      <SearchableSelect
                        key={group.id}
                        id={`primaryBranch-${group.id}`}
                        label={group.name}
                        required
                        placeholder={`Select primary for ${group.name}`}
                        searchPlaceholder="Search branches..."
                        value={primaryBranchByGroup[group.id] ?? ''}
                        onChange={(val) =>
                          setPrimaryBranchByGroup((prev) => ({ ...prev, [group.id]: val }))
                        }
                        options={groupBranches.map((b) => ({
                          value: b.id,
                          label: b.name,
                          description: b.code,
                        }))}
                      />
                    );
                  })}
                </div>
              )}
              {selectedRole && COMPANY_WIDE_OPTIONAL_SQUAD_ROLES.has(selectedRole) ? (
                <p className="text-xs text-app-fg-muted mt-2 rounded-md border border-app-border bg-app-hover/60 px-3 py-2">
                  Team and department placement is optional for this role — attach branches only when they need branch scope.
                </p>
              ) : null}
            </div>
            ) : selectedRole ? (
              <div className="sm:col-span-2 rounded-md border border-app-border bg-app-hover/60 px-3 py-2 text-xs text-app-fg-muted">
                <span className="font-medium text-app-fg">{formatRole(selectedRole)}</span> is an
                {' '}org-wide role — branch assignment is not required. They have visibility across every branch.
              </div>
            ) : null}

            {/* Reporting office — org-wide roles operate company-wide but still
                report to a physical office. This ties them to a branch for
                attendance and payroll only; it does not restrict their scope. */}
            {!roleNeedsBranch && selectedRole && activeBranches.length > 0 ? (
              <div className="sm:col-span-2 space-y-1.5">
                <SearchableSelect
                  id="reportingBranchId"
                  label="Reporting office"
                  clearable
                  placeholder="Select reporting office"
                  searchPlaceholder="Search offices..."
                  value={reportingBranchId}
                  onChange={setReportingBranchId}
                  options={activeBranches.map((branch: UserCreateBranch) => ({
                    value: branch.id,
                    label: branch.name,
                    description: branch.code,
                  }))}
                />
                <p className="text-xs text-app-fg-muted">
                  The office this staff clocks in at, for attendance. Their access stays company-wide.
                </p>
              </div>
            ) : null}

            {conflictingHead && (
              <div className="sm:col-span-2">
                <InlineNotification
                  variant="info"
                  message={`${conflictScopeLabel} already has an active ${formatRole(selectedRole)} (${conflictingHead.name}). Yannis allows multiple holders. Continue if intended.`}
                />
              </div>
            )}

            {/* Country / currency scope — only when the company runs 2+ active
                currencies. Single-currency installs render nothing and default
                to base (NGN) server-side. */}
            {showCurrencyScope && selectedRole && currencyOptions.length > 0 ? (
              <div className="sm:col-span-2 space-y-2">
                <label className="block text-sm font-medium text-app-fg-muted">
                  Countries this user can access
                </label>
                <div className="border border-app-border rounded-lg overflow-hidden">
                  <div className="max-h-48 overflow-y-auto">
                    {currencyOptions.map((c) => (
                      <label
                        key={c.code}
                        className="flex items-center gap-3 px-3 py-2 hover:bg-app-hover/50 cursor-pointer border-b border-app-border last:border-b-0"
                      >
                        <Checkbox
                          checked={selectedCurrencyCodes.includes(c.code)}
                          onChange={() => toggleCurrencyCode(c.code)}
                        />
                        <span className="text-sm text-app-fg">{c.countryName}</span>
                        {c.foreign && (
                          <span className="ml-auto text-[10px] uppercase tracking-wide text-app-fg-muted">
                            other company
                          </span>
                        )}
                      </label>
                    ))}
                  </div>
                </div>
                <p className="text-xs text-app-fg-muted">
                  Leave empty for base country only. Media Buyers see every country but can only create forms for the ones ticked here.
                </p>
                {canSaveCountriesOnly ? (
                  <Button
                    type="button"
                    variant="primary"
                    onClick={handleSaveCountriesOnly}
                    disabled={isSavingCountries}
                  >
                    {isSavingCountries ? 'Saving…' : 'Save countries'}
                  </Button>
                ) : null}
              </div>
            ) : null}

            <div>
              {isEditMode ? (
                <>
                <RadioGroup
                  name="status"
                  label="Status"
                  layout="horizontal"
                  value={editStatus}
                  onChange={setEditStatus}
                  options={(
                    ['PENDING', 'ACTIVE', 'INACTIVE', 'DEACTIVATED', 'ARCHIVED'] as const
                  ).map((s) => ({
                    value: s,
                    label: s.charAt(0) + s.slice(1).toLowerCase(),
                  }))}
                />
                {editingUser?.status === 'ACTIVE' && LEAVING_STATUSES.includes(editStatus) ? (
                  <div className="mt-3 max-w-xs">
                    <LastWorkingDayField />
                  </div>
                ) : null}
                </>
              ) : (
                <>
                  <label className="block text-sm font-medium text-app-fg-muted mb-1.5">
                    Status
                  </label>
                  <p className="text-sm text-app-fg">Pending</p>
                  <input type="hidden" name="status" value="PENDING" />
                </>
              )}
            </div>
          </div>
        </div>

        {/* Section 2: Role-Specific Settings */}
        {(showCapacity || showLogisticsLocation || showProductAssignment) && (
          <div className="card space-y-4">
            <h2 className="text-lg font-semibold text-app-fg">Role Settings</h2>

            {/* Capacity (CS roles) */}
            {showCapacity && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <TextInput
                  id="capacity"
                  name="capacity"
                  type="number"
                  label="Order Capacity"
                  labelInfo="Max concurrent orders this agent can handle"
                  min={1}
                  max={100}
                  defaultValue={
                    isEditMode && editingUser?.capacity != null
                      ? String(editingUser.capacity)
                      : '10'
                  }
                />
              </div>
            )}

            {/* Logistics Location (TPL roles) */}
            {showLogisticsLocation && (
              <div>
                <SearchableSelect
                  id="logisticsLocationId"
                  label="Logistics Location"
                  value={logisticsLocationId}
                  onChange={setLogisticsLocationId}
                  placeholder="Select location"
                  searchPlaceholder="Search locations..."
                  options={locations.map((loc: UserCreateLocation) => ({
                    value: loc.id,
                    label: loc.providerName ? `${loc.name} ● ${loc.providerName}` : loc.name,
                    description: loc.address,
                  }))}
                />
                {locations.length === 0 && (
                  <InlineNotification
                    variant="warning"
                    message="No logistics locations found. Create one first."
                    action={{ label: 'Go to Logistics', href: '/admin/logistics' }}
                    className="mt-2"
                  />
                )}
              </div>
            )}

            {/* Product Assignment */}
            {showProductAssignment && (
              <div>
                <label className="flex items-center gap-1.5 text-sm font-medium text-app-fg-muted mb-1.5">
                  Assign Products
                  <span title="Leave blank to assign all products. Select specific products to restrict access.">
                    <svg className="w-3.5 h-3.5 text-app-fg-muted cursor-help" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                  </span>
                </label>
                {products.length > 0 ? (
                  <div className="border border-app-border rounded-lg overflow-hidden flex flex-col">
                    <label className="flex items-center gap-3 px-3 py-2.5 bg-app-hover/70 border-b border-app-border hover:bg-app-hover cursor-pointer shrink-0">
                      <Checkbox
                        ref={selectAllProductsRef}
                        checked={allProductsSelected}
                        onChange={toggleSelectAllProducts}
                        aria-label="Select all products"
                      />
                      <span className="text-sm font-medium text-app-fg">Select all products</span>
                      <span className="text-xs text-app-fg-muted ml-auto">
                        {selectedProductIds.length} / {products.length}
                      </span>
                    </label>
                    <div className="max-h-48 overflow-y-auto">
                      {products.map((product: UserCreateProduct) => (
                        <label
                          key={product.id}
                          className="flex items-center gap-3 px-3 py-2 hover:bg-app-hover/50 cursor-pointer border-b border-app-border last:border-b-0"
                        >
                          <Checkbox
                            checked={selectedProductIds.includes(product.id)}
                            onChange={() => toggleProduct(product.id)}
                          />
                          <span className="text-sm text-app-fg">{product.name}</span>
                          <span className="text-xs text-app-fg-muted ml-auto">
                            {product.category ?? ''}
                          </span>
                        </label>
                      ))}
                    </div>
                  </div>
                ) : null}

                {selectedProductIds.length > 0 && (
                  <div className="mt-3">
                    <label className="flex items-center gap-2 cursor-pointer">
                      <Checkbox
                        name="restrictProductAccess"
                        value="true"
                        defaultChecked={editingUser?.restrictProductAccess ?? false}
                      />
                      <span className="text-sm text-app-fg-muted">
                        Restrict access to only assigned products
                      </span>
                    </label>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Section 3: Compensation */}
        {showCompensation && (
          <div className="card space-y-4">
            <h2 className="text-lg font-semibold text-app-fg">Compensation</h2>

            {/* Mode toggle — always show so user can choose plan vs flat */}
            <RadioGroup
              name="_compensationModeToggle"
              options={[
                { value: 'inline', label: 'Define compensation (flat)' },
                { value: 'existing', label: 'Use existing plan' },
              ]}
              value={compensationMode}
              onChange={(v) => setCompensationMode(v as 'inline' | 'existing')}
              layout="horizontal"
            />

            {/* Existing plan selector — dropdown when plans exist */}
            {compensationMode === 'existing' && filteredPlans.length > 0 && (
              <div>
                <SearchableSelect
                  id="commissionPlanId"
                  label="Commission Plan"
                  value={commissionPlanId}
                  onChange={setCommissionPlanId}
                  placeholder="Select a plan"
                  searchPlaceholder="Search plans..."
                  options={filteredPlans.map((plan: UserCreateCommissionPlan) => ({
                    value: plan.id,
                    label: plan.planName,
                  }))}
                />
              </div>
            )}

            {/* No plans for this role — show Create plan action */}
            {compensationMode === 'existing' && filteredPlans.length === 0 && (
              <div className="rounded-lg bg-app-hover border border-app-border px-4 py-3">
                <p className="text-sm text-app-fg-muted">No commission plans for this role yet.</p>
                <Link
                  to="/hr/payroll?open=plan"
                  className="text-sm font-medium text-brand-500 hover:text-brand-600 dark:text-brand-400 dark:hover:text-brand-300 mt-2 inline-block"
                >
                  Create plan →
                </Link>
              </div>
            )}

            {/* Inline compensation fields */}
            {compensationMode === 'inline' && (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  {/* Fixed Salary */}
                  <div>
                    <label
                      htmlFor="fixedSalary"
                      className="block text-sm font-medium text-app-fg-muted mb-1.5"
                    >
                      Fixed Salary
                    </label>
                    <AmountInput
                      id="fixedSalary"
                      name="fixedSalary"
                      prefix="NGN"
                      className="input"
                      placeholder="0.00"
                    />
                  </div>

                  {/* Bonus */}
                  <div>
                    <label
                      htmlFor="bonus"
                      className="block text-sm font-medium text-app-fg-muted mb-1.5"
                    >
                      Bonus
                    </label>
                    <AmountInput
                      id="bonus"
                      name="bonus"
                      prefix="NGN"
                      className="input"
                      placeholder="0.00"
                    />
                  </div>
                </div>

                <p className="text-xs text-app-fg-muted">
                  Fixed salary, bonus, and flat commission amounts are monthly.
                </p>
              </>
            )}
          </div>
        )}

        {isEditMode ? (
          Array.isArray(payRoles) && payRoles.length > 0 ? (
          <>
            <input type="hidden" name="payRoleId" value={payrollProfile.payRoleId ?? ''} />
            <input type="hidden" name="employmentType" value={payrollProfile.employmentType} />
            <input type="hidden" name="salaryBasis" value={payrollProfile.salaryBasis} />
            <input type="hidden" name="taxStatus" value={payrollProfile.taxStatus} />
            <input type="hidden" name="reportsToUserId" value={payrollProfile.reportsToUserId ?? ''} />
            <input type="hidden" name="crmLinked" value={payrollProfile.crmLinked ? 'true' : 'false'} />
            <PayrollUserProfileSection
              values={payrollProfile}
              payRoles={payRoles as import('~/features/hr/payroll-prd-types').PayRole[]}
              userRole={selectedRole}
              onChange={(patch) => setPayrollProfile((prev) => ({ ...prev, ...patch }))}
            />
          </>
          ) : (
            <div className="card space-y-2">
              <h2 className="text-lg font-semibold text-app-fg">Payroll profile</h2>
              <p className="text-sm text-app-fg-muted">
                {picklistsLoading
                  ? 'Loading pay roles…'
                  : 'No pay roles found for the selected company. Create one under HR → Payroll → Pay roles, or switch company in the header.'}
              </p>
            </div>
          )
        ) : null}

        {/* Section 4: Contact */}
        {selectedRole && (
          <div className="card space-y-4">
            <h2 className="text-lg font-semibold text-app-fg">Contact</h2>
            <div className="sm:w-1/2">
              {/* Visible input is the LOCAL part for the selected country; the
                  hidden field below submits the full international form. Both
                  the length and the dial code follow `phoneRule`, so a Ghanaian
                  or Kenyan number is enterable rather than silently rejected. */}
              <TextInput
                id="phone-local"
                type="tel"
                inputMode="numeric"
                autoComplete="tel-national"
                label="WhatsApp / Phone Number"
                placeholder={phoneRule.example.replace(/^0/, '')}
                value={phoneLocal}
                onChange={(e) => {
                  // Strip non-digits, drop this country's dial code and any
                  // leading trunk 0 if pasted, then cap at the national length.
                  let digits = e.target.value.replace(/\D/g, '');
                  if (phoneRule.dialCode && digits.startsWith(phoneRule.dialCode)) {
                    digits = digits.slice(phoneRule.dialCode.length);
                  }
                  if (digits.startsWith('0')) digits = digits.slice(1);
                  setPhoneLocal(digits.slice(0, phoneNationalLength));
                }}
                leftAddon={
                  phoneCountryOptions.length > 1 ? (
                    <select
                      aria-label="Phone country code"
                      value={phoneCountryCode}
                      onChange={(e) => setPhoneCurrencyChoice(e.target.value)}
                      className="-mx-2 h-full cursor-pointer border-0 bg-transparent py-0 pl-2 pr-6 text-sm text-app-fg focus:ring-0"
                    >
                      {phoneCountryOptions.map((o) => (
                        <option key={o.code} value={o.code}>
                          +{o.dial} {o.country}
                        </option>
                      ))}
                    </select>
                  ) : (
                    `+${phoneRule.dialCode}`
                  )
                }
                hint={
                  isEditMode
                    ? undefined
                    : `${phoneNationalLength} digits, starting with ${phoneAllowedPrefixes.join(', ')}. Must be unique across all staff. Never displayed publicly; masked in all views.`
                }
                error={phoneError}
                required={!isEditMode}
                maxLength={phoneNationalLength}
              />
              {/* No "current value" hint anymore — the field is prefilled with
                  the user's existing number, so the editor sees it directly. */}
              <input
                type="hidden"
                name="phone"
                value={phoneIsComplete ? `+${phoneRule.dialCode}${phoneLocal}` : ''}
              />
            </div>
          </div>
        )}

        {/* Actions */}
        <div className="flex flex-col-reverse sm:flex-row items-center justify-end gap-3">
          <Link
            to={isEditMode && editingUser ? `${usersBasePath}/${editingUser.id}` : usersBasePath}
            className="btn-secondary w-full sm:w-auto"
          >
            Cancel
          </Link>
          <Button
            type="submit"
            variant="primary"
            className="w-full sm:w-auto"
            loading={isSubmitting}
            loadingText={isEditMode ? 'Saving...' : 'Creating...'}
            disabled={
              isEditMode
                ? !selectedRole ||
                  (roleNeedsBranch && (selectedBranchIds.length === 0 || !allGroupPrimariesSet)) ||
                  // phoneLocal is optional on edit — if non-empty, it must be a complete value
                  (phoneLocal.length > 0 && !phoneIsComplete)
                : !selectedRole ||
                  !phoneIsComplete ||
                  (roleNeedsBranch && (selectedBranchIds.length === 0 || !allGroupPrimariesSet))
            }
          >
            {isEditMode ? 'Save changes' : 'Create User'}
          </Button>
        </div>
      </Form>

      {conflictModalOpen && conflictingHead && (
        <Modal
          open
          onClose={() => setConflictModalOpen(false)}
          maxWidth="max-w-md"
          contentClassName="p-6"
        >
          <h3 className="text-lg font-semibold text-app-fg mb-2">
            Confirm a second {formatRole(selectedRole)}?
          </h3>
          <p className="text-sm text-app-fg-muted mb-3">
            {ORG_WIDE_DEPARTMENT_HEAD_ROLES.has(selectedRole) ? (
              <>
                <strong>{conflictingHead.name}</strong> already holds{' '}
                <strong>{formatRole(selectedRole)}</strong> across the organization.
              </>
            ) : (
              <>
                <strong>{conflictingHead.name}</strong> already holds{' '}
                <strong>{formatRole(selectedRole)}</strong> at{' '}
                <strong>{conflictingBranch ? conflictingBranch.name : 'this branch'}</strong>.
              </>
            )}
          </p>
          <p className="text-sm text-app-fg-muted mb-4">
            Yannis allows multiple holders — both will get the role&apos;s notifications and
            visibility. Permissions still control what each person can do. Continue if this is
            intended (e.g. handover, co-heads, regional split). You can also{' '}
            <Link
              to={`${usersBasePath}/${conflictingHead.id}`}
              className="text-brand-500 hover:text-brand-600 underline"
              onClick={() => setConflictModalOpen(false)}
            >
              review {conflictingHead.name}
            </Link>{' '}
            first.
          </p>
          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setConflictModalOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                setConfirmedConflict(true);
                setConflictModalOpen(false);
                // Resubmit the form now that the conflict is acknowledged.
                // The next render's onSubmit lets it through because
                // confirmedConflict === true.
                requestAnimationFrame(() => {
                  if (typeof document !== 'undefined') {
                    const form = document.querySelector<HTMLFormElement>('form[data-branch-scoped-action]');
                    form?.requestSubmit();
                  }
                });
              }}
            >
              Continue anyway
            </Button>
          </div>
        </Modal>
      )}

      {duplicateModalOpen && (actionData?.duplicates?.length ?? 0) > 0 && (
        <Modal
          open
          onClose={() => setDuplicateModalOpen(false)}
          maxWidth="max-w-md"
          contentClassName="p-6"
        >
          <h3 className="text-lg font-semibold text-app-fg mb-2">Possible duplicate staff member</h3>
          <p className="text-sm text-app-fg-muted mb-3">
            {actionData?.message ??
              'A staff member with a very similar name already exists.'}
          </p>
          <ul className="mb-3 space-y-1.5 rounded-lg border border-app-border bg-app-hover/40 px-3 py-2">
            {actionData?.duplicates?.map((d) => (
              <li key={d.id} className="flex items-center justify-between gap-2 text-sm">
                <div className="min-w-0">
                  <Link
                    to={`${usersBasePath}/${d.id}`}
                    className="text-brand-500 hover:text-brand-600 underline truncate block"
                    onClick={() => setDuplicateModalOpen(false)}
                  >
                    {d.name}
                  </Link>
                  {d.email && (
                    <span className="text-2xs text-app-fg-muted truncate block">{d.email}</span>
                  )}
                </div>
                <span className="text-2xs uppercase tracking-wide text-app-fg-muted flex-shrink-0">
                  {d.status.charAt(0) + d.status.slice(1).toLowerCase()}
                </span>
              </li>
            ))}
          </ul>
          <p className="text-sm text-app-fg-muted mb-4">
            If this is the same person, open their account and reactivate it instead of creating a
            duplicate — a new account starts a separate record with its own orders and history.
          </p>
          <div className="flex flex-col-reverse sm:flex-row justify-end gap-2">
            <Button type="button" variant="secondary" onClick={() => setDuplicateModalOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="primary"
              onClick={() => {
                setConfirmedDuplicateName(true);
                setDuplicateModalOpen(false);
                // Resubmit once React has rendered the hidden confirm field.
                requestAnimationFrame(() => {
                  if (typeof document !== 'undefined') {
                    const form = document.querySelector<HTMLFormElement>('form[data-branch-scoped-action]');
                    form?.requestSubmit();
                  }
                });
              }}
            >
              Create anyway
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}
