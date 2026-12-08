import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useNavigation, useSearchParams } from '@remix-run/react';
import {
  CompactTable,
  CompactTableActionButton,
  type CompactTableColumn,
} from '~/components/ui/compact-table';
import { PageHeader } from '~/components/ui/page-header';
import { formatRoleLabel } from '~/components/ui/role-badge';
import { PageHeaderMobileTools } from '~/components/ui/page-header-mobile-tools';
import { CompareButton } from '~/features/compare/CompareButton';
import { PageRefreshButton } from '~/components/ui/page-refresh-button';
import { EmptyState } from '~/components/ui/empty-state';
import { OverviewStatStrip } from '~/components/ui/overview-stat-strip';
import { DateFilterBar } from '~/components/ui/date-filter-bar';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import { FilterDismiss } from '~/components/ui/filter-dismiss';
import { InactiveStaffBadge, StaffStatusFilterSelect, useStaffStatusFilter } from '~/components/ui/staff-status-filter';
import { ToolbarFiltersCollapsible } from '~/components/ui/toolbar-filters-collapsible';
import { Button } from '~/components/ui/button';
import { ExportModal } from '~/components/ui/export-modal';
import { Modal } from '~/components/ui/modal';
import { EXPORT_CONFIGS } from '~/lib/export-config';
import { CompactUserAvatar } from '~/components/ui/compact-user-avatar';
import { PageSearchControl } from '~/components/ui/page-search-control';
import { FormSelect } from '~/components/ui/form-select';
import { CONTROL_HEIGHT_CLASS } from '~/components/ui/_control-heights';
import { SortMenu, type SortMenuOption, type SortMenuValue } from '~/components/ui/sort-menu';
import type { CSTeamMemberOverview } from './types';
import { CloserCountryGapsNotice, type CloserCountryGap } from './CloserCountryGapsNotice';
import { UserBranchBadges } from '~/components/ui/user-branch-badges';
import {
  confirmationRateColorClass,
  deliveryRateColorClass,
  formatRate,
} from '~/lib/rate-color';

export interface CSTeamPageProps {
  teamMembers: CSTeamMemberOverview[];
  summary: {
    agentCount: number;
    totalPending: number;
    engagedTotal: number;
    confirmedTotal: number;
    deliveredTotal: number;
    cancelledTotal: number;
    callsMadeTotal: number;
    avgCallDuration: number | null;
    confirmationRate: number | null;
    deliveryRate: number | null;
  };
  page?: number;
  totalPages?: number;
  totalCount?: number;
  unfilteredCount?: number;
  q?: string;
  activityFilter?: string;
  backlogFilter?: string;
  sort?: string;
  /** Date filter from URL — controls the leaderboard window for order counts. */
  dateFilters?: { startDate: string; endDate: string; periodAllTime: boolean };
  offlineCount?: number;
  /** Active order category filters (funnel, offline, follow_up, cart, delivered_follow_up). */
  categories?: string[];
  /** Per-category order counts for the stat strip breakdown. */
  categoryCounts?: {
    funnel: number;
    offline: number;
    followUp: number;
    cart: number;
    deliveredFollowUp: number;
  };
  /** Total orders from the main orders table (onlyGraduateNonMarketing logic). */
  totalOrdersFromMainTable?: number;
  /** Status counts from the follow_up_orders table (separate from main orders). */
  followUpTableCounts?: Record<string, number>;
  /** Status counts from the cart_orders table (separate from main orders). */
  cartTableCounts?: Record<string, number>;
  /** Cross-table delivered total (main + follow-up + cart tables) — matches Dashboard. */
  crossTableDeliveredTotal?: number;
  /** Cross-table confirmed total (main + follow-up + cart tables) — matches Dashboard. */
  crossTableConfirmedTotal?: number;
  /** Closers hidden from Assign lists (no access to their branch's country). */
  countryGaps?: CloserCountryGap[];
  /** Caller may fix a gap in one click (`users.update`). */
  canGrantCountry?: boolean;
}

function StatInfoIcon({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={(e) => { e.preventDefault(); e.stopPropagation(); onClick(); }}
      className="ml-1 inline-flex items-center justify-center rounded-full text-app-fg-muted hover:text-app-fg transition-colors"
      aria-label="View breakdown"
    >
      <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
        <circle cx="12" cy="12" r="10" />
        <path strokeLinecap="round" d="M12 16v-4M12 8h.01" />
      </svg>
    </button>
  );
}

const CS_ACTIVITY_OPTIONS = [
  { value: 'ALL', label: 'All activity' },
  { value: 'ACTIVE', label: 'Active only' },
  { value: 'IDLE', label: 'Idle only' },
];

const CS_BACKLOG_OPTIONS = [
  { value: 'ALL', label: 'All backlog' },
  { value: 'HAS_PENDING', label: 'Has pending' },
  { value: 'NO_PENDING', label: 'No pending' },
];

const CS_CATEGORY_OPTIONS = [
  { value: 'funnel', label: 'Funnel' },
  { value: 'offline', label: 'Offline' },
  { value: 'follow_up', label: 'Follow-up' },
  { value: 'cart', label: 'Cart' },
  { value: 'delivered_follow_up', label: 'Delivered follow-up' },
];

const ALL_CATEGORY_VALUES = CS_CATEGORY_OPTIONS.map((o) => o.value);

function CategoryCheckboxFilter({
  selected,
  onChange,
}: {
  /** Empty = all selected (no filter). */
  selected: string[];
  onChange: (next: string[]) => void;
}) {
  // Local state for instant checkbox feedback. Synced from prop on external changes.
  const [localSelected, setLocalSelected] = useState(selected);
  const commitRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Sync local state when prop changes (e.g. after navigation completes).
  useEffect(() => {
    setLocalSelected(selected);
  }, [selected]);

  const effectiveChecked = localSelected.length === 0 ? ALL_CATEGORY_VALUES : localSelected;

  const commitChange = useCallback((next: string[]) => {
    setLocalSelected(next);
    // Debounce the URL update so rapid clicks don't trigger multiple navigations.
    if (commitRef.current) clearTimeout(commitRef.current);
    commitRef.current = setTimeout(() => onChange(next), 300);
  }, [onChange]);

  // Clean up timeout on unmount
  useEffect(() => () => { if (commitRef.current) clearTimeout(commitRef.current); }, []);

  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 0, left: 0, minWidth: 0 });
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      const target = e.target as Node;
      if (
        triggerRef.current && !triggerRef.current.contains(target) &&
        popoverRef.current && !popoverRef.current.contains(target)
      ) setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  useEffect(() => {
    if (!open || !triggerRef.current) return;
    const rect = triggerRef.current.getBoundingClientRect();
    setPos({ top: rect.bottom + 4, left: rect.left, minWidth: Math.floor(rect.width) });
  }, [open]);

  const isAllSelected = localSelected.length === 0;
  const label = isAllSelected
    ? 'All categories'
    : localSelected.length === 1
      ? CS_CATEGORY_OPTIONS.find((o) => o.value === localSelected[0])?.label ?? 'Category'
      : `${localSelected.length} categories`;

  const toggle = (value: string) => {
    const isChecked = effectiveChecked.includes(value);
    if (isChecked) {
      const next = effectiveChecked.filter((v) => v !== value);
      if (next.length === 0) return;
      commitChange(next);
    } else {
      const next = [...effectiveChecked, value];
      if (next.length === ALL_CATEGORY_VALUES.length) commitChange([]);
      else commitChange(next);
    }
  };

  return (
    <div className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((p) => !p)}
        className={[
          'w-full appearance-none rounded-lg border transition-colors text-left',
          'bg-app-canvas text-app-fg',
          'border-app-border focus:border-brand-500 focus:ring-1 focus:ring-brand-500 focus:outline-none',
          'cursor-pointer',
          `${CONTROL_HEIGHT_CLASS} px-3 pr-8 text-sm`,
        ].join(' ')}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        <span className="block min-w-0 truncate text-app-fg">{label}</span>
      </button>
      <span
        className="pointer-events-none absolute top-1/2 right-2.5 -translate-y-1/2 w-3.5 h-3.5 text-app-fg-muted"
        aria-hidden="true"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" className="h-full w-full">
          <path fillRule="evenodd" d="M5.23 7.21a.75.75 0 011.06.02L10 11.168l3.71-3.938a.75.75 0 111.08 1.04l-4.25 4.5a.75.75 0 01-1.08 0l-4.25-4.5a.75.75 0 01.02-1.06z" clipRule="evenodd" />
        </svg>
      </span>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          className="fixed z-[9999] flex max-h-[min(24rem,calc(100dvh-1rem))] flex-col rounded-lg border border-app-border bg-app-elevated p-2 shadow-lg"
          style={{ top: pos.top, left: pos.left, minWidth: pos.minWidth, width: 'auto' }}
        >
          <div className="min-w-0 overflow-y-auto overscroll-y-contain">
            {CS_CATEGORY_OPTIONS.map((opt) => {
              const checked = effectiveChecked.includes(opt.value);
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={checked}
                  className={[
                    'flex w-full cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-left transition-colors',
                    checked ? 'bg-brand-50 dark:bg-brand-900/20' : 'hover:bg-app-hover',
                  ].join(' ')}
                  onClick={() => toggle(opt.value)}
                >
                  <span className={[
                    'flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors',
                    checked
                      ? 'border-brand-500 bg-brand-500 text-white'
                      : 'border-app-border bg-app-canvas',
                  ].join(' ')}>
                    {checked && (
                      <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth={2}>
                        <path d="M2.5 6l2.5 2.5 4.5-5" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                    )}
                  </span>
                  <span className="truncate text-sm text-app-fg">{opt.label}</span>
                </button>
              );
            })}
          </div>
          {!isAllSelected && (
            <div className="mt-1 border-t border-app-border pt-1">
              <button
                type="button"
                onClick={() => commitChange([])}
                className="w-full rounded-md px-2 py-1.5 text-left text-xs font-medium text-app-fg-muted hover:bg-app-hover"
              >
                Select all
              </button>
            </div>
          )}
        </div>,
        document.body,
      )}
    </div>
  );
}

const CS_SORT_MENU_OPTIONS: SortMenuOption[] = [
  { value: 'total', label: 'Total orders', description: 'Orders assigned to the closer.', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
  { value: 'confirmed', label: 'Confirmed', description: 'Orders the closer confirmed.', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
  { value: 'delivered', label: 'Delivered', description: 'Orders delivered.', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
  { value: 'calls', label: 'Calls made', defaultDir: 'desc', ascLabel: 'Fewest first', descLabel: 'Most first' },
  { value: 'conf-rate', label: 'Confirmation rate', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
  { value: 'delivery-rate', label: 'Delivery rate', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
  { value: 'backlog', label: 'Backlog', description: 'Pending orders in queue.', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
  { value: 'name', label: 'Name', defaultDir: 'asc', ascLabel: 'A → Z', descLabel: 'Z → A' },
];
const CS_SORT_DEFAULT: SortMenuValue = { sortBy: 'total', sortDir: 'desc' };

function formatLastActive(lastActionAt: string | null): string {
  if (!lastActionAt) return '—';
  const d = new Date(lastActionAt);
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const diffMins = Math.floor(diffMs / 60_000);
  if (diffMins < 1) return 'Just now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function csRoleLabel(role: string): string {
  return role === 'CS_CLOSER' ? 'Closer' : formatRoleLabel(role);
}

function formatCallDuration(seconds: number | null): string {
  if (seconds == null || seconds <= 0) return '—';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

function CSTeamCompactStat({
  label,
  value,
  valueClassName = 'text-app-fg',
}: {
  label: string;
  value: React.ReactNode;
  valueClassName?: string;
}) {
  return (
    <div className="rounded-lg border border-app-border bg-app-hover/40 px-2.5 py-2">
      <span className={['block text-sm font-semibold leading-none', valueClassName].filter(Boolean).join(' ')}>
        {value}
      </span>
      <span className="mt-1 block text-micro font-medium uppercase tracking-[0.14em] text-app-fg-muted">
        {label}
      </span>
    </div>
  );
}

function CSTeamMemberCard({ member, embedded }: { member: CSTeamMemberOverview; embedded?: boolean }) {
  const isAgent = member.role === 'CS_CLOSER';
  const workload = member.workload;
  const leaderboard = member.leaderboardEntry;
  const roleLabel = csRoleLabel(member.role);
  const dailyPct =
    workload && workload.capacity > 0 ? ((workload.todayClosesCount ?? 0) / workload.capacity) * 100 : 0;
  const progressPct = Math.min(dailyPct, 100);
  const dutyToneClass =
    dailyPct >= 100
      ? 'text-success-600 dark:text-success-400'
      : dailyPct >= 70
        ? 'text-warning-600 dark:text-warning-400'
        : 'text-brand-600 dark:text-brand-400';
  const progressBarClass =
    dailyPct >= 100 ? 'bg-success-500' : dailyPct >= 70 ? 'bg-warning-500' : 'bg-brand-500';
  const activityValue = member.isIdle ? 'Idle' : workload ? formatLastActive(workload.lastActionAt) : '—';
  const activityToneClass = member.isIdle ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg';

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3'}>
      <div className="flex items-start gap-3">
        <CompactUserAvatar name={member.name} />
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-medium text-app-fg">{member.name}</p>
              <p className="truncate text-mini font-medium uppercase tracking-[0.14em] text-app-fg-muted">
                {roleLabel}
              </p>
            </div>
            {member.isInactive && <InactiveStaffBadge />}
            {isAgent && member.isIdle && (
              <span className="shrink-0 rounded-full bg-warning-500/10 px-2 py-0.5 text-micro font-semibold uppercase tracking-wide text-warning-700 dark:text-warning-300">
                Idle
              </span>
            )}
          </div>
          <div className="mt-1.5">
            <UserBranchBadges branches={member.branchMemberships} compact />
          </div>
        </div>
      </div>

      {isAgent && workload && (
        <div className="space-y-2.5">
          <div className="grid grid-cols-3 gap-2">
            <CSTeamCompactStat
              label="Duty"
              value={`${workload.todayClosesCount ?? 0}/${workload.capacity}`}
              valueClassName={dutyToneClass}
            />
            <CSTeamCompactStat label="Backlog" value={workload.pendingCount} />
            <CSTeamCompactStat label={member.isIdle ? 'Status' : 'Active'} value={activityValue} valueClassName={activityToneClass} />
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between text-mini font-medium text-app-fg-muted">
              <span>Lagos duty</span>
              <span className={dutyToneClass}>{Math.round(progressPct)}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-app-hover">
              <div
                className={`h-full rounded-full transition-all duration-300 ${progressBarClass}`}
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
          {leaderboard && (() => {
            const pending = Math.max(0, leaderboard.ordersEngaged - leaderboard.ordersConfirmed);
            return (
              <>
                <div className="grid grid-cols-2 gap-2">
                  <CSTeamCompactStat label="Total" value={leaderboard.ordersEngaged} valueClassName="text-brand-600 dark:text-brand-400" />
                  <CSTeamCompactStat
                    label="Pending"
                    value={pending}
                    valueClassName={pending > 0 ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg'}
                  />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <CSTeamCompactStat label="Confirmed" value={leaderboard.ordersConfirmed} />
                  <CSTeamCompactStat label="Delivered" value={leaderboard.ordersDelivered} />
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <CSTeamCompactStat label="Calls" value={leaderboard.callsMade} />
                  <CSTeamCompactStat label="Avg call" value={formatCallDuration(leaderboard.avgCallDurationSeconds)} />
                </div>
              </>
            );
          })()}
          {leaderboard && (
            <div className="grid grid-cols-2 gap-2">
              <CSTeamCompactStat
                label="Conf. rate"
                value={formatRate(leaderboard.confirmationRate)}
                valueClassName={confirmationRateColorClass(leaderboard.confirmationRate)}
              />
              <CSTeamCompactStat
                label="Delivery rate"
                value={formatRate(leaderboard.deliveryRate)}
                valueClassName={deliveryRateColorClass(leaderboard.deliveryRate)}
              />
            </div>
          )}
        </div>
      )}

      <div className="border-t border-app-border pt-3">
        <div className="grid grid-cols-2 gap-2">
          <CompactTableActionButton
            to={`/admin/sales/orders?csCloserId=${member.id}&period=all_time`}
            className="w-full justify-center"
          >
            Orders
          </CompactTableActionButton>
          <CompactTableActionButton to={`/hr/users/${member.id}`} className="w-full justify-center">
            Profile
          </CompactTableActionButton>
        </div>
      </div>
    </div>
  );
}

export function CSTeamPage({
  teamMembers,
  summary,
  page = 1,
  totalPages = 1,
  totalCount = 0,
  unfilteredCount = 0,
  q = '',
  activityFilter = 'ALL',
  backlogFilter = 'ALL',
  sort = 'total-desc',
  dateFilters,
  offlineCount = 0,
  categories = [],
  categoryCounts = { funnel: 0, offline: 0, followUp: 0, cart: 0, deliveredFollowUp: 0 },
  totalOrdersFromMainTable = 0,
  followUpTableCounts = {},
  cartTableCounts = {},
  crossTableDeliveredTotal,
  crossTableConfirmedTotal,
  countryGaps = [],
  canGrantCountry = false,
}: CSTeamPageProps) {
  // Parse flat sort string (e.g. "total-desc") into SortMenu value
  const sortMenuValue = useMemo((): SortMenuValue => {
    if (sort === 'name') return { sortBy: 'name', sortDir: 'asc' };
    const lastDash = sort.lastIndexOf('-');
    if (lastDash === -1) return CS_SORT_DEFAULT;
    const sortBy = sort.substring(0, lastDash);
    const sortDir = sort.substring(lastDash + 1) as 'asc' | 'desc';
    return { sortBy, sortDir: sortDir === 'asc' || sortDir === 'desc' ? sortDir : 'desc' };
  }, [sort]);
  const [showExportModal, setShowExportModal] = useState(false);
  const [peekMember, setPeekMember] = useState<CSTeamMemberOverview | null>(null);
  const [breakdownModal, setBreakdownModal] = useState<'total' | 'unassigned' | null>(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const navigation = useNavigation();
  const isNavigating = navigation.state === 'loading';

  const mergeListParams = (overrides: {
    q?: string;
    activity?: string;
    backlog?: string;
    sort?: string;
    page?: number;
    categories?: string[];
  }) => {
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        if (overrides.q !== undefined) {
          const trimmed = overrides.q.trim();
          if (trimmed) params.set('q', trimmed);
          else params.delete('q');
        }
        if (overrides.activity !== undefined) {
          if (overrides.activity === 'ALL') params.delete('activity');
          else params.set('activity', overrides.activity);
        }
        if (overrides.backlog !== undefined) {
          if (overrides.backlog === 'ALL') params.delete('backlog');
          else params.set('backlog', overrides.backlog);
        }
        if (overrides.sort !== undefined) {
          if (overrides.sort === 'total-desc') params.delete('sort');
          else params.set('sort', overrides.sort);
        }
        if (overrides.page !== undefined) {
          if (overrides.page <= 1) params.delete('page');
          else params.set('page', String(overrides.page));
        }
        if (overrides.categories !== undefined) {
          if (overrides.categories.length === 0) params.delete('categories');
          else params.set('categories', overrides.categories.join(','));
        }
        return params;
      },
      { replace: true },
    );
  };

  const handleSortChange = (next: SortMenuValue) => {
    const flat = next.sortBy === 'name' && next.sortDir === 'asc' ? 'name' : `${next.sortBy}-${next.sortDir}`;
    mergeListParams({ sort: flat, page: 1 });
  };

  /** Mirrors `mergeListParams` but returns a `?query` string for `<Link to>`. */
  const buildListQuery = (overrides: { activity?: string; backlog?: string; page?: number }) => {
    const params = new URLSearchParams(searchParams);
    if (overrides.activity !== undefined) {
      if (overrides.activity === 'ALL') params.delete('activity');
      else params.set('activity', overrides.activity);
    }
    if (overrides.backlog !== undefined) {
      if (overrides.backlog === 'ALL') params.delete('backlog');
      else params.set('backlog', overrides.backlog);
    }
    if (overrides.page !== undefined) {
      if (overrides.page <= 1) params.delete('page');
      else params.set('page', String(overrides.page));
    }
    const qs = params.toString();
    return qs ? `?${qs}` : '?';
  };

  const hasCategoryFilter = categories.length > 0;

  const [staffStatus] = useStaffStatusFilter();
  const filtersBadgeCount = useMemo(() => {
    let count = 0;
    if (staffStatus !== 'active') count += 1;
    if (activityFilter !== 'ALL') count += 1;
    if (backlogFilter !== 'ALL') count += 1;
    if (sort !== 'total-desc') count += 1;
    if (hasCategoryFilter) count += 1;
    return count;
  }, [activityFilter, backlogFilter, sort, hasCategoryFilter, staffStatus]);

  const showFilteredEmpty = unfilteredCount > 0 && totalCount === 0;
  const hasActiveFilters =
    q.length > 0 || activityFilter !== 'ALL' || backlogFilter !== 'ALL' || hasCategoryFilter || staffStatus !== 'active';

  const teamColumns = useMemo<CompactTableColumn<CSTeamMemberOverview>[]>(
    () => [
      {
        key: 'member',
        header: 'Member',
        render: (member) => (
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className="font-medium text-app-fg truncate">{member.name}</span>
            {member.isInactive && <InactiveStaffBadge />}
          </span>
        ),
      },
      {
        key: 'workload',
        header: 'Workload',
        nowrap: true,
        render: (member) => {
          const isAgent = member.role === 'CS_CLOSER';
          const workload = member.workload;
          const dailyPct =
            workload && workload.capacity > 0 ? ((workload.todayClosesCount ?? 0) / workload.capacity) * 100 : 0;
          return isAgent && workload ? (
            <span className="text-sm text-app-fg">
              <span className={`font-medium ${dailyPct >= 100 ? 'text-success-600 dark:text-success-400' : 'text-app-fg'}`}>
                {workload.todayClosesCount ?? 0}/{workload.capacity}
              </span>
              <span className="text-app-fg-muted font-normal"> duty · </span>
              <span className="font-medium text-app-fg-muted">{workload.pendingCount}</span>
              <span className="text-app-fg-muted font-normal"> backlog</span>
            </span>
          ) : (
            <span className="text-sm text-app-fg-muted">{'\u2014'}</span>
          );
        },
      },
      {
        key: 'totalOrders',
        header: 'Total',
        align: 'right',
        nowrap: true,
        render: (member) => {
          const lb = member.leaderboardEntry;
          return lb ? (
            <span className="text-sm font-semibold text-brand-600 dark:text-brand-400 tabular-nums">{lb.ordersEngaged}</span>
          ) : (
            '\u2014'
          );
        },
      },
      {
        key: 'pending',
        header: 'Pending',
        align: 'right',
        nowrap: true,
        render: (member) => {
          const lb = member.leaderboardEntry;
          if (!lb) return '\u2014';
          // engaged = all orders assigned (DELETED excluded); confirmed = confirmed-or-beyond.
          // Pending is the unworked-or-in-conversation backlog (UNPROCESSED + CS_ASSIGNED + CS_ENGAGED).
          // Surfacing it here makes Total = Pending + Confirmed visible at a glance.
          const pending = Math.max(0, lb.ordersEngaged - lb.ordersConfirmed);
          return (
            <span className={`text-sm font-medium tabular-nums ${pending > 0 ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg-muted'}`}>
              {pending}
            </span>
          );
        },
      },
      {
        key: 'confirmed',
        header: 'Confirmed',
        align: 'right',
        nowrap: true,
        render: (member) => {
          const lb = member.leaderboardEntry;
          return lb ? (
            <span className="text-sm font-medium text-brand-600 dark:text-brand-400 tabular-nums">{lb.ordersConfirmed}</span>
          ) : (
            '\u2014'
          );
        },
      },
      {
        key: 'delivered',
        header: 'Delivered',
        align: 'right',
        nowrap: true,
        render: (member) => {
          const lb = member.leaderboardEntry;
          return lb ? (
            <span className="text-sm font-medium text-success-600 dark:text-success-400 tabular-nums">{lb.ordersDelivered}</span>
          ) : (
            '\u2014'
          );
        },
      },
      {
        key: 'calls',
        header: 'Calls',
        align: 'right',
        nowrap: true,
        render: (member) => {
          const lb = member.leaderboardEntry;
          return lb ? (
            <span className="text-sm font-medium text-app-fg tabular-nums">{lb.callsMade}</span>
          ) : (
            '\u2014'
          );
        },
      },
      {
        key: 'confRate',
        header: 'Conf. rate',
        align: 'right',
        nowrap: true,
        render: (member) => {
          const lb = member.leaderboardEntry;
          return lb ? (
            <span className={`text-sm font-medium tabular-nums ${confirmationRateColorClass(lb.confirmationRate)}`}>
              {formatRate(lb.confirmationRate)}
            </span>
          ) : (
            '\u2014'
          );
        },
      },
      {
        key: 'deliveryRate',
        header: 'Delivery rate',
        align: 'right',
        nowrap: true,
        render: (member) => {
          const lb = member.leaderboardEntry;
          return lb ? (
            <span className={`text-sm font-medium tabular-nums ${deliveryRateColorClass(lb.deliveryRate)}`}>
              {formatRate(lb.deliveryRate)}
            </span>
          ) : (
            '\u2014'
          );
        },
      },
      {
        key: 'actions',
        header: 'Actions',
        tight: true,
        render: (member) => (
          <div className="inline-flex items-center gap-1.5">
            <CompactTableActionButton to={`/admin/sales/orders?csCloserId=${member.id}&period=all_time`}>
              Orders
            </CompactTableActionButton>
            <CompactTableActionButton to={`/hr/users/${member.id}`}>Profile</CompactTableActionButton>
          </div>
        ),
      },
    ],
    [],
  );

  return (
    <div className="space-y-6">
      <PageHeader
        title="Team Analysis"
        mobileInlineActions
        description="View closer workload and performance."
        actions={
          dateFilters ? (
            <PageHeaderMobileTools
              sheetTitle="Actions"
              triggerAriaLabel="Sales team toolbar and date range"
              saveFilterKey
              filtersBadgeCount={filtersBadgeCount}
              filters={
                <>
                  <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                    <CategoryCheckboxFilter
                      selected={categories}
                      onChange={(next) => mergeListParams({ categories: next, page: 1 })}
                    />
                  </div>
                  <StaffStatusFilterSelect layout="sheet-box" />
                  <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                    <FormSelect
                      value={activityFilter}
                      onChange={(event) => mergeListParams({ activity: event.target.value, page: 1 })}
                      options={CS_ACTIVITY_OPTIONS}
                      className="!bg-transparent !border-transparent !text-center" inlineChevron
                      controlSize="sm"
                      openAs="modal"
                      wrapperClassName="w-full"
                    />
                  </div>
                  <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                    <FormSelect
                      value={backlogFilter}
                      onChange={(event) => mergeListParams({ backlog: event.target.value, page: 1 })}
                      options={CS_BACKLOG_OPTIONS}
                      className="!bg-transparent !border-transparent !text-center" inlineChevron
                      controlSize="sm"
                      openAs="modal"
                      wrapperClassName="w-full"
                    />
                  </div>
                  <div className="relative">
                    {sort !== 'total-desc' && (
                      <FilterDismiss onClear={() => mergeListParams({ sort: 'total-desc', page: 1 })} />
                    )}
                    <SortMenu
                      value={sortMenuValue}
                      onChange={handleSortChange}
                      options={CS_SORT_MENU_OPTIONS}
                      defaultValue={CS_SORT_DEFAULT}
                    />
                  </div>
                </>
              }
              desktopActions
              desktop={
                <>
                  <PageRefreshButton />
                  <DateFilterBar
                      startDate={dateFilters.startDate}
                      endDate={dateFilters.endDate}
                      periodAllTime={dateFilters.periodAllTime} chrome="pill" />
                </>
              }
              sheet={({ closeSheet }) => (
                <>
                  <CompareButton source="sales-team" />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="h-12 w-full justify-center"
                    onClick={() => {
                      closeSheet();
                      setShowExportModal(true);
                    }}
                  >
                    Generate report
                  </Button>
                </>
              )}
            />
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <Button type="button" variant="secondary" size="sm" onClick={() => setShowExportModal(true)}>
                Generate report
              </Button>
              <PageRefreshButton />
            </div>
          )
        }
      />

      {dateFilters ? (
        <MobileDateFilterRow
          startDate={dateFilters.startDate}
          endDate={dateFilters.endDate}
          periodAllTime={dateFilters.periodAllTime}
        />
      ) : null}

      <CloserCountryGapsNotice gaps={countryGaps} canGrant={canGrantCountry} />

      <ExportModal
        open={showExportModal}
        onClose={() => setShowExportModal(false)}
        config={EXPORT_CONFIGS.cs_team}
        initialFilters={
          dateFilters
            ? dateFilters.periodAllTime
              ? { periodAllTime: true as const }
              : dateFilters.startDate && dateFilters.endDate
                ? { startDate: dateFilters.startDate, endDate: dateFilters.endDate }
                : {}
            : {}
        }
      />

      <div className={`relative transition-opacity duration-200 ${isNavigating ? 'opacity-50 pointer-events-none' : ''}`}>

      {unfilteredCount > 0 && (() => {
        // Follow-up and cart orders from separate tables — sum all statuses except DELETED
        const sumTableCounts = (counts: Record<string, number>) =>
          Object.entries(counts).filter(([k]) => k !== 'DELETED').reduce((s, [, n]) => s + (n || 0), 0);
        const fuTableTotal = sumTableCounts(followUpTableCounts);
        const cartTableTotal = sumTableCounts(cartTableCounts);
        // Grand total = sum of all category counts + separate tables.
        // Derived from the displayed breakdown so the numbers always tally.
        const grandTotal = categoryCounts.funnel + categoryCounts.offline + categoryCounts.deliveredFollowUp + fuTableTotal + cartTableTotal;

        return (
        <div className="space-y-2">
          {/* Row 1: Category breakdown */}
          <OverviewStatStrip
            mobileGrid
            items={[
              {
                label: 'Closers',
                value: summary.agentCount.toString(),
                valueClassName: 'text-app-fg',
              },
              {
                label: <span className="flex items-center">Total orders<StatInfoIcon onClick={() => setBreakdownModal('total')} /></span>,
                value: grandTotal.toString(),
                valueClassName: 'text-brand-600 dark:text-brand-400',
                title: hasCategoryFilter
                  ? 'Orders matching selected categories in this period'
                  : 'Total orders across all tables in this period',
              },
              {
                label: 'Funnel',
                value: categoryCounts.funnel.toString(),
                valueClassName: categoryCounts.funnel > 0 ? 'text-brand-600 dark:text-brand-400' : 'text-app-fg',
                title: 'Orders from marketing forms',
              },
              {
                label: 'Offline',
                value: categoryCounts.offline.toString(),
                valueClassName: categoryCounts.offline > 0 ? 'text-purple-600 dark:text-purple-400' : 'text-app-fg',
                title: 'Orders created manually',
              },
              {
                label: 'Follow-up',
                value: fuTableTotal.toString(),
                valueClassName: fuTableTotal > 0 ? 'text-teal-600 dark:text-teal-400' : 'text-app-fg',
                title: 'Follow-up orders (separate table)',
              },
              {
                label: 'Cart',
                value: cartTableTotal.toString(),
                valueClassName: cartTableTotal > 0 ? 'text-orange-600 dark:text-orange-400' : 'text-app-fg',
                title: 'Cart-recovered orders (separate table)',
              },
              {
                label: 'Delivered follow-up',
                value: categoryCounts.deliveredFollowUp.toString(),
                valueClassName: categoryCounts.deliveredFollowUp > 0 ? 'text-indigo-600 dark:text-indigo-400' : 'text-app-fg',
                title: 'Delivered follow-up orders',
              },
            ]}
          />
          {/* Row 2: Performance stats — use cross-table totals to match Dashboard */}
          {(() => {
            const confirmedDisplay = crossTableConfirmedTotal ?? summary.confirmedTotal;
            const deliveredDisplay = crossTableDeliveredTotal ?? summary.deliveredTotal;
            const unassignedDisplay = grandTotal - confirmedDisplay - deliveredDisplay;
            const crDisplay = grandTotal > 0 ? ((confirmedDisplay + deliveredDisplay) / grandTotal) * 100 : null;
            const drDisplay = grandTotal > 0 ? (deliveredDisplay / grandTotal) * 100 : null;
            return (
          <OverviewStatStrip
            mobileGrid
            items={[
              {
                // Not "Unassigned": that word means "no closer" everywhere else, and this is every order
                // not yet confirmed or delivered (most of them do have a closer).
                label: <span className="flex items-center">Not confirmed<StatInfoIcon onClick={() => setBreakdownModal('unassigned')} /></span>,
                value: (unassignedDisplay > 0 ? unassignedDisplay : 0).toString(),
                valueClassName: unassignedDisplay > 0 ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg',
                title: 'Orders not yet confirmed or delivered in this period',
              },
              {
                label: 'Confirmed',
                value: confirmedDisplay.toString(),
                valueClassName: 'text-app-fg',
                title: 'Total confirmed orders across all pipelines',
              },
              {
                label: 'Delivered',
                value: deliveredDisplay.toString(),
                valueClassName: 'text-success-600 dark:text-success-400',
                title: 'Total delivered orders across all pipelines',
              },
              {
                label: 'Confirm rate',
                value: formatRate(crDisplay),
                valueClassName: confirmationRateColorClass(crDisplay),
                title: 'Confirmed ÷ Total across all pipelines',
              },
              {
                label: 'Delivery rate',
                value: formatRate(drDisplay),
                valueClassName: deliveryRateColorClass(drDisplay),
                title: 'Delivered ÷ Total across all pipelines',
              },
              {
                label: 'Calls made',
                value: summary.callsMadeTotal.toString(),
                valueClassName: 'text-app-fg',
                title: 'Total calls made by the team in this period',
              },
              {
                label: 'Avg call',
                value: formatCallDuration(summary.avgCallDuration),
                valueClassName: 'text-app-fg',
                title: 'Average call duration across the team',
              },
            ]}
          />
            );
          })()}
          {(() => {
            const allCatRows = [
              { key: 'funnel', label: 'Funnel Orders', value: categoryCounts.funnel },
              { key: 'offline', label: 'Offline Orders', value: categoryCounts.offline },
              { key: 'follow_up', label: 'Follow-Up Orders', value: fuTableTotal },
              { key: 'cart', label: 'Cart Orders', value: cartTableTotal },
              { key: 'delivered_follow_up', label: 'Delivered Follow-Up', value: categoryCounts.deliveredFollowUp },
            ];
            const catSet = new Set(categories);
            const visibleCatRows = allCatRows.map((r) => ({
              ...r,
              value: hasCategoryFilter && !catSet.has(r.key) ? 0 : r.value,
              dimmed: hasCategoryFilter && !catSet.has(r.key),
            }));
            const filteredTotal = visibleCatRows.reduce((s, r) => s + r.value, 0);
            return (
              <>
                <Modal open={breakdownModal === 'total'} onClose={() => setBreakdownModal(null)} maxWidth="max-w-sm" contentClassName="p-5">
                  <h2 className="text-base font-semibold text-app-fg mb-1">Total Orders: Breakdown</h2>
                  <p className="text-sm text-app-fg-muted mb-4">
                    {hasCategoryFilter ? 'Filtered by selected categories.' : 'Combined total across all order pipelines.'}
                  </p>
                  <div className="space-y-0.5">
                    {visibleCatRows.map((l, i) => (
                      <div key={i} className={`flex items-center justify-between gap-4 py-1.5 ${l.dimmed ? 'opacity-40' : ''}`}>
                        <span className="text-sm text-app-fg">{l.label}</span>
                        <span className="text-sm tabular-nums text-app-fg">{l.value.toLocaleString()}</span>
                      </div>
                    ))}
                    <div className="flex items-center justify-between gap-4 py-1.5 font-semibold border-t border-app-border pt-2.5 mt-1">
                      <span className="text-sm text-app-fg">Total</span>
                      <span className="text-sm tabular-nums text-app-fg">{filteredTotal.toLocaleString()}</span>
                    </div>
                  </div>
                </Modal>
                <Modal open={breakdownModal === 'unassigned'} onClose={() => setBreakdownModal(null)} maxWidth="max-w-sm" contentClassName="p-5">
                  <h2 className="text-base font-semibold text-app-fg mb-1">Not confirmed: Breakdown</h2>
                  <p className="text-sm text-app-fg-muted mb-4">
                    {hasCategoryFilter ? 'Filtered by selected categories.' : 'Engaged minus confirmed, by order category.'}
                  </p>
                  <div className="space-y-0.5">
                    {visibleCatRows.map((l, i) => (
                      <div key={i} className={`flex items-center justify-between gap-4 py-1.5 ${l.dimmed ? 'opacity-40' : ''}`}>
                        <span className="text-sm text-app-fg">{l.label}</span>
                        <span className="text-sm tabular-nums text-app-fg">{l.value.toLocaleString()}</span>
                      </div>
                    ))}
                    <div className="flex items-center justify-between gap-4 py-1.5 border-t border-app-border pt-2.5 mt-1">
                      <span className="text-sm text-app-fg">Total engaged</span>
                      <span className="text-sm tabular-nums text-app-fg font-semibold">{summary.engagedTotal.toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-1.5">
                      <span className="text-sm text-app-fg">Confirmed (incl. delivered)</span>
                      <span className="text-sm tabular-nums text-app-fg">&minus; {summary.confirmedTotal.toLocaleString()}</span>
                    </div>
                    <div className="flex items-center justify-between gap-4 py-1.5 font-semibold border-t border-app-border pt-2.5 mt-1">
                      <span className="text-sm text-app-fg">Not confirmed</span>
                      <span className="text-sm tabular-nums text-app-fg">{(summary.engagedTotal - summary.confirmedTotal).toLocaleString()}</span>
                    </div>
                  </div>
                </Modal>
              </>
            );
          })()}
        </div>
        );
      })()}

      <div>
        <ToolbarFiltersCollapsible
          className="mb-4 !border-0 !px-0 !py-0"
          hideMobileSheet
          badgeCount={filtersBadgeCount}
          searchRow={
            <PageSearchControl
              value={q}
              placeholder="Search by closer, role, or branch…"
              title="Search team"
              onApply={(query) => mergeListParams({ q: query, page: 1 })}
            />
          }
          desktopInlineFilters={
            <>
              <div className="relative">
                {hasCategoryFilter && (
                  <FilterDismiss onClear={() => mergeListParams({ categories: [], page: 1 })} />
                )}
                <CategoryCheckboxFilter
                  selected={categories}
                  onChange={(next) => mergeListParams({ categories: next, page: 1 })}
                />
              </div>
              <StaffStatusFilterSelect />
              <div className="relative">
                {activityFilter !== 'ALL' && (
                  <FilterDismiss onClear={() => mergeListParams({ activity: 'ALL', page: 1 })} />
                )}
                <FormSelect
                  value={activityFilter}
                  onChange={(event) => mergeListParams({ activity: event.target.value, page: 1 })}
                  options={CS_ACTIVITY_OPTIONS}
                  wrapperClassName="w-full min-w-0 sm:w-44"
                />
              </div>
              <div className="relative">
                {backlogFilter !== 'ALL' && (
                  <FilterDismiss onClear={() => mergeListParams({ backlog: 'ALL', page: 1 })} />
                )}
                <FormSelect
                  value={backlogFilter}
                  onChange={(event) => mergeListParams({ backlog: event.target.value, page: 1 })}
                  options={CS_BACKLOG_OPTIONS}
                  wrapperClassName="w-full min-w-0 sm:w-44"
                />
              </div>
              <div className="relative">
                {sort !== 'total-desc' && (
                  <FilterDismiss onClear={() => mergeListParams({ sort: 'total-desc', page: 1 })} />
                )}
                <SortMenu
                  value={sortMenuValue}
                  onChange={handleSortChange}
                  options={CS_SORT_MENU_OPTIONS}
                  defaultValue={CS_SORT_DEFAULT}
                />
              </div>
            </>
          }
          sheetFilterBody={
            <>
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-app-fg-muted">Category</span>
                <div className="relative">
                  {hasCategoryFilter && (
                    <FilterDismiss onClear={() => mergeListParams({ categories: [], page: 1 })} />
                  )}
                  <CategoryCheckboxFilter
                    selected={categories}
                    onChange={(next) => mergeListParams({ categories: next, page: 1 })}
                  />
                </div>
              </div>
              <StaffStatusFilterSelect layout="sheet" />
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-app-fg-muted">Activity</span>
                <div className="relative">
                  {activityFilter !== 'ALL' && (
                    <FilterDismiss onClear={() => mergeListParams({ activity: 'ALL', page: 1 })} />
                  )}
                  <FormSelect
                    value={activityFilter}
                    onChange={(event) => mergeListParams({ activity: event.target.value, page: 1 })}
                    options={CS_ACTIVITY_OPTIONS}
                    wrapperClassName="w-full"
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-app-fg-muted">Backlog</span>
                <div className="relative">
                  {backlogFilter !== 'ALL' && (
                    <FilterDismiss onClear={() => mergeListParams({ backlog: 'ALL', page: 1 })} />
                  )}
                  <FormSelect
                    value={backlogFilter}
                    onChange={(event) => mergeListParams({ backlog: event.target.value, page: 1 })}
                    options={CS_BACKLOG_OPTIONS}
                    wrapperClassName="w-full"
                  />
                </div>
              </div>
              <div className="space-y-1.5">
                <span className="text-xs font-medium text-app-fg-muted">Sort by</span>
                <div className="relative">
                  {sort !== 'total-desc' && (
                    <FilterDismiss onClear={() => mergeListParams({ sort: 'total-desc', page: 1 })} />
                  )}
                  <SortMenu
                    value={sortMenuValue}
                    onChange={handleSortChange}
                    options={CS_SORT_MENU_OPTIONS}
                    defaultValue={CS_SORT_DEFAULT}
                  />
                </div>
              </div>
            </>
          }
        />

        {hasActiveFilters && (
          <p className="mb-3 text-xs text-app-fg-muted" aria-live="polite">
            {totalCount} closer{totalCount === 1 ? '' : 's'}
            {q ? ` matching "${q}"` : ''}
            {hasCategoryFilter ? ` · ${categories.map((c) => CS_CATEGORY_OPTIONS.find((o) => o.value === c)?.label).filter(Boolean).join(', ')}` : ''}
            {staffStatus !== 'active' ? ` · ${staffStatus === 'all' ? 'All staff' : 'Inactive staff'}` : ''}
            {activityFilter !== 'ALL' ? ` · ${CS_ACTIVITY_OPTIONS.find((option) => option.value === activityFilter)?.label}` : ''}
            {backlogFilter !== 'ALL' ? ` · ${CS_BACKLOG_OPTIONS.find((option) => option.value === backlogFilter)?.label}` : ''}
          </p>
        )}
      </div>

      {unfilteredCount === 0 ? (
        <div className="card">
          <EmptyState
            title="No team members yet"
            description="Manage staff from HR → Users."
          />
        </div>
      ) : showFilteredEmpty ? (
        <div className="card">
          <EmptyState
            title="No matching closers"
            description="Try a different search, activity filter, or backlog filter."
          />
        </div>
      ) : (
        <div className="space-y-4">
          <div className="list-panel">
            <CompactTable
              withCard={false}
              columns={teamColumns}
              rows={teamMembers}
              rowKey={(m) => m.id}
              renderMobileCard={(m) => {
                const workload = m.workload;
                const leaderboard = m.leaderboardEntry;
                return (
                  <button
                    type="button"
                    onClick={() => setPeekMember(m)}
                    className="-mx-3 -my-2.5 block w-[calc(100%+1.5rem)] px-3 py-2.5 space-y-1.5 text-left"
                  >
                    {/* Row 1: avatar + name + backlog/idle */}
                    <div className="flex items-center gap-2.5">
                      <CompactUserAvatar name={m.name} />
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-app-fg">{m.name}</span>
                      {m.isInactive ? (
                        <InactiveStaffBadge />
                      ) : m.isIdle ? (
                        <span className="shrink-0 text-xs font-semibold text-warning-600 dark:text-warning-400">Idle</span>
                      ) : workload ? (
                        <span className="shrink-0 text-xs tabular-nums text-app-fg-muted">
                          {workload.pendingCount} pending
                        </span>
                      ) : null}
                    </div>
                    {/* Row 2: total orders + CR + DR */}
                    <div className="flex items-center gap-3 text-xs text-app-fg-muted tabular-nums pl-[calc(1.75rem+0.625rem)]">
                      {leaderboard && (
                        <span className="font-medium text-brand-600 dark:text-brand-400">{leaderboard.ordersEngaged} orders</span>
                      )}
                      {leaderboard?.confirmationRate != null && (
                        <span className={confirmationRateColorClass(leaderboard.confirmationRate)}>
                          CR {Math.round(leaderboard.confirmationRate)}%
                        </span>
                      )}
                      {leaderboard?.deliveryRate != null && (
                        <span className={deliveryRateColorClass(leaderboard.deliveryRate)}>
                          DR {Math.round(leaderboard.deliveryRate)}%
                        </span>
                      )}
                    </div>
                  </button>
                );
              }}
              pagination={
                totalPages > 1 ? { page, totalPages, pageParam: 'page' } : undefined
              }
            />
          </div>
        </div>
      )}

      <div className="card">
        <p className="text-sm text-app-fg-muted">
          <Link to="/admin/sales/queue" prefetch="intent" className="text-brand-500 hover:text-brand-600">
            Live activities
          </Link>
{': '}dashboard with workloads, unassigned orders, and leaderboard.
        </p>
      </div>

      </div>{/* end loading wrapper */}

      {/* Mobile peek modal — full closer detail + actions */}
      <Modal
        open={!!peekMember}
        onClose={() => setPeekMember(null)}
        maxWidth="max-w-sm"
        contentClassName="p-4"
      >
        {peekMember && (
          <CSTeamMemberCard member={peekMember} />
        )}
      </Modal>
    </div>
  );
}
