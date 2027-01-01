import { useState, useMemo, useEffect } from 'react';
import { Link, useSearchParams } from '@remix-run/react';
import { Button } from '~/components/ui/button';
import { CompactTable, CompactTableActionButton, type CompactTableColumn } from '~/components/ui/compact-table';
import { TableRowActionsSheet } from '~/components/ui/table-row-actions-sheet';
import { CompactUserAvatar } from '~/components/ui/compact-user-avatar';
import { OverviewStatStrip } from '~/components/ui/overview-stat-strip';
import { PageHeader } from '~/components/ui/page-header';
import { StaffStatusFilterSelect, useStaffStatusFilter } from '~/components/ui/staff-status-filter';
import { PageHeaderMobileTools } from '~/components/ui/page-header-mobile-tools';
import { CompareButton } from '~/features/compare/CompareButton';
import { PageRefreshButton } from '~/components/ui/page-refresh-button';
import { FilterDismiss } from '~/components/ui/filter-dismiss';
import { ToolbarFiltersCollapsible } from '~/components/ui/toolbar-filters-collapsible';
import { EmptyState } from '~/components/ui/empty-state';
import { NairaPrice } from '~/components/ui/naira-price';
import { ConvertedRevenue } from '~/components/ui/converted-revenue';
import { DateFilterBar } from '~/components/ui/date-filter-bar';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import { SortMenu } from '~/components/ui/sort-menu';
import { FormSelect } from '~/components/ui/form-select';
import { PageSearchControl } from '~/components/ui/page-search-control';
import { SearchableSelect } from '~/components/ui/searchable-select';
import { Pagination } from '~/components/ui/pagination';
import { ExportModal } from '~/components/ui/export-modal';
import { Modal } from '~/components/ui/modal';
import { EXPORT_CONFIGS } from '~/lib/export-config';
import { formatNaira } from '~/lib/format-amount';
import { SupervisorBadge } from '~/components/ui/supervisor-badge';
import type { FundingBalanceRow, MarketingTeamOverviewStats, MarketingSquadOverview } from './types';
import {
  confirmationRateColorClass,
  deliveryRateColorClass,
} from '~/lib/rate-color';

export type MarketingTeamLayoutView = 'listing' | 'team';

export interface MarketingTeamPageProps {
  teamMembers: FundingBalanceRow[];
  fundingSummary: { totalSent: string; totalCompleted: string; totalDisputed: string; sentCount: number; completedCount: number; disputedCount: number };
  dateFilters: { startDate: string; endDate: string; periodAllTime: boolean };
  leaderboardPeriod: 'this_month' | 'all_time';
  page?: number;
  totalPages?: number;
  /** URL-driven rows-per-page — feeds the `<Pagination>` per-page picker. */
  limit?: number;
  totalCount?: number;
  unfilteredCount?: number;
  q?: string;
  sortBy?: string;
  sortDir?: 'asc' | 'desc';
  /** Org-wide profitability thresholds — colors the Profitability column. */
  profitabilityConfig?: { targetRoas: number; greenThreshold: number };
  overviewStats: MarketingTeamOverviewStats;
  /**
   * Full team roster (id + name only) for the Media Buyer SearchableSelect.
   * Sourced from the pre-search team set so the dropdown shows every buyer,
   * even when `q` has already narrowed the visible rows.
   */
  allMembersForFilter?: Array<{ id: string; name: string }>;
  /**
   * Team card layout is for HoM + admin-class (SUPER_ADMIN / ADMIN / SUPPORT).
   * Branch marketing supervisors stay on Listing only.
   */
  canUseTeamView?: boolean;
  /** Marketing squad overviews for Team view cards. */
  squadOverviews?: MarketingSquadOverview[];
  /** Active squad filter (`?teamId=`). */
  selectedTeamId?: string | null;
  selectedTeamName?: string | null;
}

/** Green if trueRoas ≥ green threshold, red below. Neutral when no spend/data. */
function profitabilityCellColorClass(
  row: FundingBalanceRow,
  greenThreshold: number,
): string {
  if (row.profitabilityScore == null || row.trueRoas == null) return 'text-app-fg';
  return row.trueRoas >= greenThreshold
    ? 'text-success-600 dark:text-success-400 font-semibold'
    : 'text-danger-600 dark:text-danger-400 font-semibold';
}

/** ROAS text: green at/above the profitability green threshold, red below, neutral without ad spend. */
function roasColorClass(roas: number | null | undefined, greenThreshold: number): string {
  if (roas == null) return 'text-app-fg';
  return roas >= greenThreshold
    ? 'text-success-600 dark:text-success-400'
    : 'text-danger-600 dark:text-danger-400';
}

/** ROAS only exists when the buyer had approved ad spend in the period. */
function memberRoas(m: { adSpend?: number; trueRoas?: number }): number | null {
  return (m.adSpend ?? 0) > 0 && m.trueRoas != null ? m.trueRoas : null;
}

function formatRoas(roas: number | null | undefined): string {
  return roas != null ? `${roas.toFixed(2)}x` : '\u2014';
}

/** Single compact stat tile — mirrors `CSTeamCompactStat` from Sales for visual parity. */
function MarketingTeamCompactStat({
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
      <span className={['block text-sm font-semibold leading-none tabular-nums', valueClassName].filter(Boolean).join(' ')}>
        {value}
      </span>
      <span className="mt-1 block text-micro font-medium uppercase tracking-[0.14em] text-app-fg-muted">
        {label}
      </span>
    </div>
  );
}

/**
 * Squad overview card for Team view — rolled-up metrics for one marketing team.
 * Tap filters Listing to that team's members.
 */
function MarketingSquadOverviewCard({
  squad,
  greenThreshold,
  onOpen,
}: {
  squad: MarketingSquadOverview;
  greenThreshold: number;
  onOpen: () => void;
}) {
  const balanceToneClass =
    squad.totalBalance < 50000
      ? 'text-danger-600 dark:text-danger-400'
      : 'text-brand-600 dark:text-brand-400';
  const profitClass =
    squad.profitabilityScore == null
      ? 'text-app-fg'
      : squad.profitabilityScore >= 1
        ? 'text-success-600 dark:text-success-400'
        : 'text-danger-600 dark:text-danger-400';
  const supervisorLabel =
    squad.supervisorNames.length > 0 ? squad.supervisorNames.join(', ') : 'No supervisor';

  return (
    <button
      type="button"
      onClick={onOpen}
      className="card space-y-3 w-full text-left transition-colors hover:border-brand-500/40 hover:bg-app-hover/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500/40"
    >
      <div className="min-w-0">
        <p className="truncate text-sm font-semibold text-app-fg">{squad.name}</p>
        <p className="mt-0.5 truncate text-mini font-medium uppercase tracking-[0.14em] text-app-fg-muted">
          {supervisorLabel} · {squad.memberCount} member{squad.memberCount === 1 ? '' : 's'}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <MarketingTeamCompactStat
          label="Balance"
          value={formatNaira(squad.totalBalance)}
          valueClassName={balanceToneClass}
        />
        <MarketingTeamCompactStat label="Received" value={formatNaira(squad.totalReceived)} />
        <MarketingTeamCompactStat label="Total Spent" value={formatNaira(squad.totalSpent)} />
        <MarketingTeamCompactStat
          label="Distributed"
          value={squad.totalDistributed > 0 ? formatNaira(squad.totalDistributed) : '—'}
        />
        <MarketingTeamCompactStat label="Ad Spend" value={formatNaira(squad.totalAdSpend)} />
        <MarketingTeamCompactStat
          label="Avg CPA"
          value={squad.avgCpa != null ? <NairaPrice amount={squad.avgCpa} /> : '—'}
        />
        <MarketingTeamCompactStat
          label="Funnel CPA"
          value={squad.funnelCpa != null ? <NairaPrice amount={squad.funnelCpa} /> : '—'}
        />
        <MarketingTeamCompactStat
          label="ROAS"
          value={formatRoas(squad.roas)}
          valueClassName={roasColorClass(squad.roas, greenThreshold)}
        />
        <MarketingTeamCompactStat
          label="Orders"
          value={squad.totalOrders.toLocaleString()}
          valueClassName="text-brand-600 dark:text-brand-400"
        />
        <MarketingTeamCompactStat
          label="Profit"
          value={squad.profitabilityScore != null ? squad.profitabilityScore.toFixed(1) : '—'}
          valueClassName={profitClass}
        />
        <MarketingTeamCompactStat
          label="Confirmed"
          value={
            <span className="tabular-nums">
              <span className="text-brand-600 dark:text-brand-400">{squad.confirmedOrders.toLocaleString()}</span>
              {squad.confirmationRate != null && (
                <>
                  <span className="mx-0.5 text-app-fg-muted">·</span>
                  <span className={confirmationRateColorClass(squad.confirmationRate)}>
                    {Math.round(squad.confirmationRate)}%
                  </span>
                </>
              )}
            </span>
          }
        />
        <MarketingTeamCompactStat
          label="Delivered"
          value={
            <span className="tabular-nums">
              <span className="text-success-600 dark:text-success-400">{squad.deliveredOrders.toLocaleString()}</span>
              {squad.deliveryRate != null && (
                <>
                  <span className="mx-0.5 text-app-fg-muted">·</span>
                  <span className={deliveryRateColorClass(squad.deliveryRate)}>
                    {Math.round(squad.deliveryRate)}%
                  </span>
                </>
              )}
            </span>
          }
        />
        {squad.deliveredThisMonth != null && (
          <MarketingTeamCompactStat
            label="Carry-over"
            value={
              <span className="tabular-nums text-success-600 dark:text-success-400">
                {squad.deliveredThisMonth.toLocaleString()}
              </span>
            }
          />
        )}
      </div>

      <p className="text-xs font-medium text-brand-600 dark:text-brand-400">View members →</p>
    </button>
  );
}

/**
 * Media buyer peek card — used by Listing mobile peek modal.
 */
function MarketingTeamMemberCard({
  member,
  dateFilters,
  greenThreshold,
  embedded,
}: {
  member: FundingBalanceRow;
  dateFilters: { startDate: string; endDate: string; periodAllTime: boolean };
  greenThreshold: number;
  embedded?: boolean;
}) {
  const balance = Number(member.balance);
  const balanceToneClass =
    balance < 50000
      ? 'text-danger-600 dark:text-danger-400'
      : 'text-brand-600 dark:text-brand-400';
  const profitabilityToneClass =
    member.profitabilityScore != null && member.trueRoas != null
      ? member.trueRoas >= greenThreshold
        ? 'text-success-600 dark:text-success-400'
        : 'text-danger-600 dark:text-danger-400'
      : 'text-app-fg';
  const inPipeline =
    member.confirmedOrders != null
      ? Math.max(0, member.confirmedOrders - (member.deliveredOrders ?? 0))
      : null;
  const roleLabel = member.role === 'HEAD_OF_MARKETING' ? 'Head of Marketing' : 'Media Buyer';
  const ledgerHref = `/admin/marketing/funding/ledger?userId=${member.userId}${dateFilters.periodAllTime ? '&period=all_time' : dateFilters.startDate && dateFilters.endDate ? `&startDate=${dateFilters.startDate}&endDate=${dateFilters.endDate}` : ''}`;
  const expensesHref = `/admin/marketing/expenses?mediaBuyerId=${member.userId}${dateFilters.periodAllTime ? '&period=all_time' : dateFilters.startDate && dateFilters.endDate ? `&startDate=${dateFilters.startDate}&endDate=${dateFilters.endDate}` : ''}`;

  return (
    <div className={embedded ? 'space-y-3' : 'card space-y-3'}>
      <div className="flex items-start gap-3">
        <CompactUserAvatar name={member.name} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <Link
              to={`/hr/users/${member.userId}`}
              prefetch="intent"
              className="truncate text-sm font-medium text-app-fg hover:underline"
            >
              {member.name}
            </Link>
            {member.role === 'HEAD_OF_MARKETING' && (
              <span className="shrink-0 rounded-full bg-purple-100 dark:bg-purple-900/30 px-2 py-0.5 text-micro font-semibold text-purple-700 dark:text-purple-300">HoM</span>
            )}
            {member.isTeamSupervisor && <SupervisorBadge size="sm" />}
            {member.userStatus === 'INACTIVE' && (
              <span className="shrink-0 rounded-full bg-danger-100 dark:bg-danger-900/30 px-2 py-0.5 text-micro font-semibold text-danger-700 dark:text-danger-300">Inactive</span>
            )}
          </div>
          <p className="truncate text-mini font-medium uppercase tracking-[0.14em] text-app-fg-muted">
            {roleLabel}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <MarketingTeamCompactStat
          label="Balance"
          value={formatNaira(balance)}
          valueClassName={balanceToneClass}
        />
        <MarketingTeamCompactStat label="Received" value={formatNaira(Number(member.totalReceived))} />
        <MarketingTeamCompactStat label="Total Spent" value={formatNaira(Number(member.totalSpend))} />
        <MarketingTeamCompactStat
          label="Distributed"
          value={Number(member.totalDistributed) > 0 ? formatNaira(Number(member.totalDistributed)) : '—'}
        />
      </div>

      <div className="grid grid-cols-2 gap-2">
        <MarketingTeamCompactStat
          label="Ad Spend"
          value={member.adSpend != null ? formatNaira(member.adSpend) : '—'}
        />
        <MarketingTeamCompactStat
          label="Avg CPA"
          value={member.cpa != null ? <NairaPrice amount={member.cpa} /> : '—'}
        />
        <MarketingTeamCompactStat
          label="Funnel CPA"
          value={member.funnelCpa != null ? <NairaPrice amount={member.funnelCpa} /> : '—'}
        />
        <MarketingTeamCompactStat
          label="ROAS"
          value={formatRoas(memberRoas(member))}
          valueClassName={roasColorClass(memberRoas(member), greenThreshold)}
        />
        <MarketingTeamCompactStat
          label="Orders"
          value={
            member.totalOrders != null ? (
              <Link
                to={buildOrdersQuery(member.userId, dateFilters)}
                className="underline-offset-2 hover:underline"
              >
                {member.totalOrders.toLocaleString()}
              </Link>
            ) : (
              '—'
            )
          }
          valueClassName="text-brand-600 dark:text-brand-400"
        />
      </div>

      <div className="grid grid-cols-3 gap-2">
        <MarketingTeamCompactStat
          label="Confirmed"
          value={
            member.confirmedOrders == null && member.confirmationRate == null ? (
              '—'
            ) : (
              <span className="tabular-nums">
                {inPipeline != null && (
                  <span className="text-brand-600 dark:text-brand-400">{inPipeline.toLocaleString()}</span>
                )}
                {inPipeline != null && member.confirmationRate != null && (
                  <span className="mx-0.5 text-app-fg-muted">·</span>
                )}
                {member.confirmationRate != null && (
                  <span className={confirmationRateColorClass(member.confirmationRate)}>
                    {Math.round(member.confirmationRate)}%
                  </span>
                )}
              </span>
            )
          }
        />
        <MarketingTeamCompactStat
          label="Delivered"
          value={
            member.deliveredOrders == null && member.deliveryRate == null ? (
              '—'
            ) : (
              <span className="tabular-nums">
                {member.deliveredOrders != null && (
                  <span className="text-success-600 dark:text-success-400">
                    {member.deliveredOrders.toLocaleString()}
                  </span>
                )}
                {member.deliveredOrders != null && member.deliveryRate != null && (
                  <span className="mx-0.5 text-app-fg-muted">·</span>
                )}
                {member.deliveryRate != null && (
                  <span className={deliveryRateColorClass(member.deliveryRate)}>
                    {Math.round(member.deliveryRate)}%
                  </span>
                )}
              </span>
            )
          }
        />
        {member.deliveredThisMonth != null && (
          <MarketingTeamCompactStat
            label="Carry-over"
            value={
              <span className="tabular-nums text-success-600 dark:text-success-400">
                {member.deliveredThisMonth.toLocaleString()}
              </span>
            }
          />
        )}
        <MarketingTeamCompactStat
          label="Profit"
          value={member.profitabilityScore != null ? member.profitabilityScore.toFixed(1) : '—'}
          valueClassName={profitabilityToneClass}
        />
      </div>

      <div className="border-t border-app-border pt-3">
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <CompactTableActionButton
            to={buildOrdersQuery(member.userId, dateFilters)}
            className="w-full justify-center"
            tone="brand"
          >
            Orders
          </CompactTableActionButton>
          <CompactTableActionButton to={ledgerHref} className="w-full justify-center">
            Ledger
          </CompactTableActionButton>
          <CompactTableActionButton to={expensesHref} className="w-full justify-center">
            Expenses
          </CompactTableActionButton>
          <CompactTableActionButton
            to={`/hr/users/${member.userId}`}
            className="w-full justify-center"
          >
            Profile
          </CompactTableActionButton>
        </div>
      </div>
    </div>
  );
}

/** Build the query string to forward the active date filter to /admin/marketing/orders. */
function buildOrdersQuery(
  mediaBuyerId: string,
  dateFilters: { startDate: string; endDate: string; periodAllTime: boolean },
): string {
  const params = new URLSearchParams();
  params.set('mediaBuyerId', mediaBuyerId);
  if (dateFilters.periodAllTime) {
    params.set('period', 'all_time');
  } else {
    if (dateFilters.startDate) params.set('startDate', dateFilters.startDate);
    if (dateFilters.endDate) params.set('endDate', dateFilters.endDate);
  }
  return `/admin/marketing/orders?${params.toString()}`;
}

/** SortMenu options for the marketing team list — names use A→Z vocab, numerics use Highest/Lowest. */
const TEAM_SORT_MENU_OPTIONS = [
  {
    value: 'name',
    label: 'Name',
    ascLabel: 'A → Z',
    descLabel: 'Z → A',
    defaultDir: 'asc' as const,
  },
  {
    value: 'balance',
    label: 'Balance',
    description: 'Total received minus approved ad spend.',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'desc' as const,
  },
  {
    value: 'received',
    label: 'Received',
    description: 'Funding the buyer has been allocated.',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'desc' as const,
  },
  {
    value: 'spent',
    label: 'Total Spent',
    description: 'All expense categories (ad spend + operational).',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'desc' as const,
  },
  {
    value: 'adSpend',
    label: 'Ad Spend',
    description: 'Approved ad spend only (drives CPA).',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'desc' as const,
  },
  {
    value: 'orders',
    label: 'Orders',
    description: 'Orders created in the period (by created date).',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'desc' as const,
  },
  {
    value: 'cpa',
    label: 'Avg CPA',
    description: 'Ad spend divided by all orders, including cart-graduated deliveries.',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'asc' as const,
  },
  {
    value: 'funnelCpa',
    label: 'Funnel CPA',
    description: 'Ad spend divided by front-end funnel orders only.',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'asc' as const,
  },
  {
    value: 'roas',
    label: 'ROAS',
    description: 'Delivered revenue divided by approved ad spend.',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'desc' as const,
  },
  {
    value: 'profitability',
    label: 'Profitability',
    description: 'True profit attributable to this buyer.',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'desc' as const,
  },
  {
    value: 'confirm',
    label: 'Confirm %',
    description: 'Share of orders confirmed by CS.',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'desc' as const,
  },
  {
    value: 'delivery',
    label: 'Delivery %',
    description: 'Share of confirmed orders that were delivered.',
    ascLabel: 'Lowest first',
    descLabel: 'Highest first',
    defaultDir: 'desc' as const,
  },
];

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

export function MarketingTeamPage({
  teamMembers,
  fundingSummary,
  dateFilters,
  page = 1,
  totalPages = 1,
  limit,
  totalCount = 0,
  unfilteredCount = 0,
  q = '',
  sortBy: sortByFromLoader = 'name',
  sortDir: sortDirFromLoader = 'asc',
  profitabilityConfig = { targetRoas: 3, greenThreshold: 2.5 },
  overviewStats,
  allMembersForFilter = [],
  canUseTeamView = false,
  squadOverviews = [],
  selectedTeamId = null,
  selectedTeamName = null,
}: MarketingTeamPageProps) {
  const greenThreshold = profitabilityConfig.greenThreshold;
  // Both come from the strip's own rows, so they always add up to its total
  // (also with a team or a country picked).
  const funnelOrders = overviewStats.funnelOrders;
  const cartGraduatedDelivered = overviewStats.totalOrders - funnelOrders;
  const [searchParams, setSearchParams] = useSearchParams();
  const [showExportModal, setShowExportModal] = useState(false);
  const [previewMember, setPreviewMember] = useState<FundingBalanceRow | null>(null);
  const [breakdownModal, setBreakdownModal] = useState(false);
  const [spendBreakdownMember, setSpendBreakdownMember] = useState<FundingBalanceRow | null>(null);

  const rawView = searchParams.get('view');
  const layoutView: MarketingTeamLayoutView =
    canUseTeamView && rawView === 'team' ? 'team' : 'listing';

  // Unauthorized `?view=team` (or stale links) → force Listing in the URL.
  useEffect(() => {
    if (!canUseTeamView && rawView === 'team') {
      const params = new URLSearchParams(searchParams);
      params.delete('view');
      setSearchParams(params, { replace: true });
    }
  }, [canUseTeamView, rawView, searchParams, setSearchParams]);

  const mergeListParams = (overrides: {
    q?: string;
    sortBy?: string;
    sortDir?: 'asc' | 'desc';
    page?: number;
    view?: MarketingTeamLayoutView;
    teamId?: string | null;
  }) => {
    const params = new URLSearchParams(searchParams);
    if (overrides.q !== undefined) {
      const trimmed = overrides.q.trim();
      if (trimmed) params.set('q', trimmed);
      else params.delete('q');
    }
    if (overrides.sortBy !== undefined) params.set('sortBy', overrides.sortBy);
    if (overrides.sortDir !== undefined) params.set('sortDir', overrides.sortDir);
    if (overrides.page !== undefined) {
      if (overrides.page <= 1) params.delete('page');
      else params.set('page', String(overrides.page));
    }
    if (overrides.view !== undefined) {
      if (overrides.view === 'listing') params.delete('view');
      else params.set('view', overrides.view);
    }
    if (overrides.teamId !== undefined) {
      if (overrides.teamId) params.set('teamId', overrides.teamId);
      else params.delete('teamId');
    }
    setSearchParams(params);
  };

  const showSearchEmpty = unfilteredCount > 0 && teamMembers.length === 0;

  const [staffStatus] = useStaffStatusFilter();
  const teamToolbarFilterBadge = useMemo(() => {
    let n = 0;
    if (staffStatus !== 'active') n += 1;
    if (sortByFromLoader !== 'name') n += 1;
    if (sortDirFromLoader !== 'asc') n += 1;
    if (canUseTeamView && layoutView === 'team') n += 1;
    if (selectedTeamId) n += 1;
    return n;
  }, [sortByFromLoader, sortDirFromLoader, canUseTeamView, layoutView, selectedTeamId, staffStatus]);

  const viewFilterSelect = canUseTeamView ? (
    <FormSelect
      id="marketing-team-view-filter"
      aria-label="Team analysis layout"
      value={layoutView}
      onChange={(e) => {
        const next = e.target.value === 'team' ? 'team' : 'listing';
        mergeListParams({ view: next, page: 1, teamId: next === 'team' ? null : undefined });
      }}
      options={[
        { value: 'listing', label: 'View by member' },
        { value: 'team', label: 'View by Teams' },
      ]}
      wrapperClassName="w-auto min-w-[11.5rem] sm:w-48"
    />
  ) : null;

  // Pick a team leader: the strip and the table become that leader's report.
  const teamFilterSelect = (wrapperClassName: string, triggerClassName?: string) =>
    canUseTeamView && squadOverviews.length > 0 ? (
      <SearchableSelect
        id={`marketing-team-filter-leader-${triggerClassName ? 'sheet' : 'inline'}`}
        value={selectedTeamId ?? 'ALL'}
        onChange={(v) => mergeListParams({ view: 'listing', teamId: v === 'ALL' ? null : v, page: 1 })}
        options={[
          { value: 'ALL', label: 'All team leaders' },
          ...squadOverviews.map((s) => ({
            value: s.id,
            label: s.supervisorNames.length > 0 ? `${s.supervisorNames.join(', ')} (${s.name})` : `${s.name} (no leader)`,
          })),
        ]}
        placeholder="All team leaders"
        searchPlaceholder="Search team leaders…"
        {...(triggerClassName ? { controlSize: 'lg' as const, triggerClassName } : {})}
        wrapperClassName={wrapperClassName}
      />
    ) : null;

  const viewLabel = layoutView === 'team' ? 'View by Teams' : 'View by member';
  const viewIsDefault = layoutView === 'listing';
  const [viewMenuOpen, setViewMenuOpen] = useState(false);
  const [viewDraft, setViewDraft] = useState<MarketingTeamLayoutView>(layoutView);
  useEffect(() => {
    if (viewMenuOpen) setViewDraft(layoutView);
  }, [viewMenuOpen, layoutView]);

  // Mobile Actions sheet: match SortMenu trigger chrome (bordered pill), not FormSelect.
  const viewFilterSelectSheet = canUseTeamView ? (
    <>
      <button
        type="button"
        onClick={() => setViewMenuOpen(true)}
        className={[
          'inline-flex items-center gap-1.5 rounded-md border bg-app-surface px-3 py-1.5 text-sm font-medium transition-colors',
          viewIsDefault
            ? 'border-app-border text-app-fg-muted hover:bg-app-hover'
            : 'border-brand-300 dark:border-brand-700 bg-brand-50 dark:bg-brand-900/20 text-brand-700 dark:text-brand-200 hover:bg-brand-100 dark:hover:bg-brand-900/30',
        ].join(' ')}
        aria-label="Open view menu"
      >
        <svg className="h-4 w-4 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M3.75 6A2.25 2.25 0 016 3.75h2.25A2.25 2.25 0 0110.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 018.25 20.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z"
          />
        </svg>
        <span className="text-app-fg-muted">View:</span>
        <span className="text-app-fg">{viewLabel}</span>
      </button>

      <Modal open={viewMenuOpen} onClose={() => setViewMenuOpen(false)} contentClassName="p-0" maxWidth="max-w-md">
        <div className="border-b border-app-border px-5 pb-3 pt-5">
          <h2 className="text-base font-semibold text-app-fg">View</h2>
          <p className="mt-1 text-xs text-app-fg-muted">Choose how to browse Team Analysis.</p>
        </div>
        <div className="space-y-1 px-5 py-4">
          {(
            [
              { value: 'listing' as const, label: 'View by member', description: 'Table of individual media buyers' },
              { value: 'team' as const, label: 'View by Teams', description: 'Cards with rolled-up squad performance' },
            ] as const
          ).map((opt) => {
            const selected = viewDraft === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => setViewDraft(opt.value)}
                className={[
                  'flex w-full flex-col items-start gap-0.5 rounded-md border px-3 py-2.5 text-left transition-colors',
                  selected
                    ? 'border-brand-400 bg-brand-50 dark:border-brand-600 dark:bg-brand-900/20'
                    : 'border-app-border hover:bg-app-hover',
                ].join(' ')}
              >
                <span className="text-sm font-medium text-app-fg">{opt.label}</span>
                <span className="text-xs text-app-fg-muted">{opt.description}</span>
              </button>
            );
          })}
        </div>
        <div className="flex gap-2 border-t border-app-border p-3">
          <Button
            type="button"
            variant="secondary"
            className="flex-1"
            onClick={() => {
              mergeListParams({ view: 'listing', page: 1, teamId: null });
              setViewMenuOpen(false);
            }}
          >
            Reset
          </Button>
          <Button
            type="button"
            variant="primary"
            className="flex-1"
            onClick={() => {
              mergeListParams({
                view: viewDraft,
                page: 1,
                teamId: viewDraft === 'team' ? null : undefined,
              });
              setViewMenuOpen(false);
            }}
          >
            Apply
          </Button>
        </div>
      </Modal>
    </>
  ) : null;

  const activeFilterCount = useMemo(() => {
    let n = 0;
    if (searchParams.get('q')) n += 1;
    const sb = searchParams.get('sortBy');
    const sd = searchParams.get('sortDir');
    if ((sb && sb !== 'name') || (sd && sd !== 'asc')) n += 1;
    if (searchParams.get('startDate') || searchParams.get('endDate') || searchParams.get('period')) n += 1;
    if (searchParams.get('staff')) n += 1;
    return n;
  }, [searchParams]);

  const teamColumns = useMemo((): CompactTableColumn<FundingBalanceRow>[] => {
    return [
      {
        key: 'member',
        header: 'Member',
        render: (m) => (
          <Link
            to={`/hr/users/${m.userId}`}
            prefetch="intent"
            className="inline-flex items-center gap-1.5 min-w-0 font-medium text-app-fg hover:underline"
          >
            <span className="truncate">{m.name}</span>
            {m.role === 'HEAD_OF_MARKETING' && (
              <span className="shrink-0 rounded-full bg-purple-100 dark:bg-purple-900/30 px-2 py-0.5 text-micro font-semibold text-purple-700 dark:text-purple-300">HoM</span>
            )}
            {m.isTeamSupervisor && <SupervisorBadge size="sm" />}
            {m.userStatus === 'INACTIVE' && (
              <span className="shrink-0 rounded-full bg-danger-100 dark:bg-danger-900/30 px-2 py-0.5 text-micro font-semibold text-danger-700 dark:text-danger-300">Inactive</span>
            )}
          </Link>
        ),
      },
      {
        key: 'balance',
        header: 'Balance',
        align: 'right',
        nowrap: true,
        render: (m) => {
          const bal = Number(m.balance);
          const cls = bal < 50000
            ? 'font-medium text-danger-600 dark:text-danger-400'
            : 'font-medium text-brand-600 dark:text-brand-400';
          return <span className={cls}>{formatNaira(bal)}</span>;
        },
      },
      {
        key: 'received',
        header: 'Received',
        align: 'right',
        nowrap: true,
        render: (m) => <span className="text-app-fg-muted">{formatNaira(Number(m.totalReceived))}</span>,
      },
      {
        key: 'spent',
        header: 'Total Spent',
        align: 'right',
        nowrap: true,
        render: (m) => {
          const spent = Number(m.totalSpend);
          if (spent === 0 || !m.spendBreakdown) {
            return <span className="text-app-fg-muted">{formatNaira(spent)}</span>;
          }
          return (
            <button
              type="button"
              onClick={() => setSpendBreakdownMember(m)}
              className="text-app-fg-muted underline-offset-2 hover:underline tabular-nums"
              title="View spend breakdown"
            >
              {formatNaira(spent)}
            </button>
          );
        },
      },
      {
        key: 'distributed',
        header: 'Distributed',
        align: 'right',
        nowrap: true,
        render: (m) => {
          const dist = Number(m.totalDistributed);
          return dist > 0
            ? <span className="text-app-fg-muted">{formatNaira(dist)}</span>
            : <span className="text-app-fg-muted">—</span>;
        },
      },
      {
        key: 'adSpend',
        header: 'Ad Spend',
        align: 'right',
        nowrap: true,
        render: (m) => m.adSpend != null ? <span className="text-app-fg-muted">{formatNaira(m.adSpend)}</span> : '\u2014',
      },
      {
        key: 'deliveredRevenue',
        header: 'Del. Revenue',
        align: 'right',
        nowrap: true,
        render: (m) =>
          m.deliveredRevenue != null ? (
            <span className="text-app-fg-muted">
              <ConvertedRevenue
                amount={m.deliveredRevenue}
                byCurrency={m.deliveredRevenueByCurrency}
                unconverted={m.unconvertedRevenueByCurrency}
              />
            </span>
          ) : (
            '\u2014'
          ),
      },
      {
        key: 'roas',
        header: 'ROAS',
        align: 'right',
        nowrap: true,
        cellTitle: (m) =>
          memberRoas(m) != null ? 'Delivered revenue ÷ approved ad spend' : 'No approved ad spend in this period',
        render: (m) => (
          <span className={['tabular-nums font-semibold', roasColorClass(memberRoas(m), greenThreshold)].join(' ')}>
            {formatRoas(memberRoas(m))}
          </span>
        ),
      },
      {
        key: 'cpa',
        header: 'Avg CPA',
        align: 'right',
        nowrap: true,
        render: (m) => (m.cpa != null ? <NairaPrice amount={m.cpa} /> : '\u2014'),
      },
      {
        key: 'funnelCpa',
        header: 'Funnel CPA',
        align: 'right',
        nowrap: true,
        render: (m) => (m.funnelCpa != null ? <NairaPrice amount={m.funnelCpa} /> : '\u2014'),
      },
      {
        key: 'orders',
        header: 'Orders',
        align: 'right',
        nowrap: true,
        render: (m) =>
          m.totalOrders != null ? (
            <Link
              to={buildOrdersQuery(m.userId, dateFilters)}
              className="tabular-nums text-app-fg underline-offset-2 hover:underline"
            >
              {m.totalOrders.toLocaleString()}
            </Link>
          ) : (
            '\u2014'
          ),
      },
      {
        key: 'confirmed',
        header: 'Confirmed',
        align: 'right',
        nowrap: true,
        render: (m) => {
          if (m.confirmedOrders == null && m.confirmationRate == null) return '\u2014';
          const inPipeline = m.confirmedOrders != null ? m.confirmedOrders - (m.deliveredOrders ?? 0) : null;
          return (
            <span className="tabular-nums">
              {inPipeline != null && <span className="text-brand-600 dark:text-brand-400">{Math.max(0, inPipeline).toLocaleString()}</span>}
              {inPipeline != null && m.confirmationRate != null && <span className="text-app-fg-muted mx-0.5">·</span>}
              {m.confirmationRate != null && <span className={confirmationRateColorClass(m.confirmationRate)}>{Math.round(m.confirmationRate)}%</span>}
            </span>
          );
        },
      },
      {
        key: 'delivered',
        header: 'Delivered',
        align: 'right',
        nowrap: true,
        render: (m) => {
          if (m.deliveredOrders == null && m.deliveryRate == null) return '\u2014';
          return (
            <span className="tabular-nums">
              {m.deliveredOrders != null && <span className="text-success-600 dark:text-success-400">{m.deliveredOrders.toLocaleString()}</span>}
              {m.deliveredOrders != null && m.deliveryRate != null && <span className="text-app-fg-muted mx-0.5">·</span>}
              {m.deliveryRate != null && <span className={deliveryRateColorClass(m.deliveryRate)}>{Math.round(m.deliveryRate)}%</span>}
            </span>
          );
        },
      },
      {
        // Carry-over delivered: delivered this period but generated in a prior
        // month. Display-only column; does not affect the Delivered % above.
        key: 'totalDelivered',
        header: 'Carry-over',
        align: 'right',
        nowrap: true,
        render: (m) =>
          m.deliveredThisMonth != null ? (
            <span className="tabular-nums text-success-600 dark:text-success-400">{m.deliveredThisMonth.toLocaleString()}</span>
          ) : (
            '—'
          ),
      },
      {
        key: 'profitability',
        header: 'Profit',
        align: 'right',
        nowrap: true,
        cellClassName: (m) => profitabilityCellColorClass(m, greenThreshold),
        cellTitle: (m) =>
          m.profitabilityScore != null && m.trueRoas != null
            ? `True ROAS ${m.trueRoas.toFixed(2)}x · target ${profitabilityConfig.targetRoas}x · green ≥ ${greenThreshold}x`
            : undefined,
        render: (m) => (m.profitabilityScore != null ? m.profitabilityScore.toFixed(1) : '\u2014'),
      },
      {
        key: 'actions',
        header: '',
        align: 'right',
        tight: true,
        nowrap: true,
        mobileShowLabel: false,
        render: (m) => (
          <TableRowActionsSheet
            ariaLabel={`Actions for ${m.name}`}
            sheetTitle={m.name}
            actions={[
              {
                key: 'orders',
                kind: 'link',
                label: 'Orders',
                to: buildOrdersQuery(m.userId, dateFilters),
              },
              {
                key: 'ledger',
                kind: 'link',
                label: 'Ledger',
                to: `/admin/marketing/funding/ledger?userId=${m.userId}${dateFilters.periodAllTime ? '&period=all_time' : dateFilters.startDate && dateFilters.endDate ? `&startDate=${dateFilters.startDate}&endDate=${dateFilters.endDate}` : ''}`,
              },
              {
                key: 'expenses',
                kind: 'link',
                label: 'Expenses',
                to: `/admin/marketing/expenses?mediaBuyerId=${m.userId}${dateFilters.periodAllTime ? '&period=all_time' : dateFilters.startDate && dateFilters.endDate ? `&startDate=${dateFilters.startDate}&endDate=${dateFilters.endDate}` : ''}`,
              },
              {
                key: 'profile',
                kind: 'link',
                label: 'Profile',
                to: `/hr/users/${m.userId}`,
              },
            ]}
          />
        ),
      },
    ];
  }, [dateFilters, greenThreshold, profitabilityConfig.targetRoas]);
  // setSpendBreakdownMember is a stable setState function; referenced in the
  // Total Spent column render above but intentionally left out of deps.

  return (
    <div className="space-y-6">
      <PageHeader
        title="Team Analysis"
        mobileInlineActions
        description="View media buyer performance."
        actions={
          <PageHeaderMobileTools
            sheetTitle="Actions"
            triggerAriaLabel="Team analysis toolbar and date range"
            saveFilterKey
            filtersBadgeCount={teamToolbarFilterBadge}
            filters={
              <div className="flex w-full flex-col gap-3">
                {viewFilterSelectSheet}
                {teamFilterSelect('w-full', '!bg-app-hover text-center')}
                <StaffStatusFilterSelect layout="sheet-box" />
                <SortMenu
                  value={{ sortBy: sortByFromLoader, sortDir: sortDirFromLoader }}
                  onChange={(next) =>
                    mergeListParams({ sortBy: next.sortBy, sortDir: next.sortDir, page: 1 })
                  }
                  defaultValue={{ sortBy: 'name', sortDir: 'asc' }}
                  options={TEAM_SORT_MENU_OPTIONS}
                  className="w-full justify-center"
                />
              </div>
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
                <CompareButton source="marketing-team" />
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
        }
      />

      <MobileDateFilterRow
        startDate={dateFilters.startDate}
        endDate={dateFilters.endDate}
        periodAllTime={dateFilters.periodAllTime}
      />

      <ExportModal
        open={showExportModal}
        onClose={() => setShowExportModal(false)}
        config={EXPORT_CONFIGS.marketing_team}
        initialFilters={
          dateFilters.periodAllTime
            ? { periodAllTime: true as const }
            : dateFilters.startDate && dateFilters.endDate
              ? { startDate: dateFilters.startDate, endDate: dateFilters.endDate }
              : {}
        }
      />

      <OverviewStatStrip
        mobileGrid
        showScrollControls={false}
        items={[
          {
            label: `Team Members`,
            value: overviewStats.teamMembers.toLocaleString(),
            valueClassName: 'text-app-fg',
          },
          {
            label: <span className="flex items-center">Total Orders<StatInfoIcon onClick={() => setBreakdownModal(true)} /></span>,
            value: overviewStats.totalOrders.toLocaleString(),
            valueClassName: 'text-app-fg',
          },
          {
            label: 'Avg Confirmation %',
            value:
              overviewStats.averageConfirmationRate != null
                ? `${Math.round(overviewStats.averageConfirmationRate)}%`
                : '\u2014',
            valueClassName: confirmationRateColorClass(overviewStats.averageConfirmationRate),
          },
          {
            label: 'Avg Delivery %',
            value:
              overviewStats.averageDeliveryRate != null
                ? `${Math.round(overviewStats.averageDeliveryRate)}%`
                : '\u2014',
            valueClassName: deliveryRateColorClass(overviewStats.averageDeliveryRate),
          },
          {
            // Sum of carry-over across all members: delivered this period but
            // generated in a prior month. Display-only; not in any rate above.
            label: 'Total Carry-over',
            value: (overviewStats.totalCarryOver ?? 0).toLocaleString(),
            valueClassName: 'text-success-600 dark:text-success-400',
            title: 'Total orders delivered this period but generated in a prior month, across all members. Does not affect Avg Delivery %.',
          },
          {
            label: 'Total Ad Spend',
            value: <NairaPrice amount={overviewStats.totalAdSpend} />,
            valueClassName: overviewStats.totalAdSpend > 0 ? 'text-orange-600 dark:text-orange-400' : 'text-app-fg',
            title: 'Approved ad spend in this period. With a country picked, each day is split by where that buyer\'s orders came from.',
          },
          {
            label: 'Avg CPA',
            value: overviewStats.avgCpa > 0 ? <NairaPrice amount={Math.round(overviewStats.avgCpa)} /> : '\u2014',
            valueClassName: 'text-app-fg',
            title: `Total ad spend ÷ all orders (funnel + cart-graduated deliveries) = ₦${Math.round(overviewStats.avgCpa).toLocaleString()}`,
          },
          {
            label: 'Funnel CPA',
            value: overviewStats.funnelCpa > 0 ? <NairaPrice amount={Math.round(overviewStats.funnelCpa)} /> : '\u2014',
            valueClassName: 'text-app-fg',
            title: `Total ad spend ÷ ${overviewStats.funnelOrders.toLocaleString()} front-end funnel orders = ₦${Math.round(overviewStats.funnelCpa).toLocaleString()}`,
          },
          {
            label: 'ROAS',
            value: formatRoas(overviewStats.roas),
            valueClassName: roasColorClass(overviewStats.roas, greenThreshold),
            title:
              overviewStats.roas != null
                ? `Delivered revenue ₦${Math.round(overviewStats.totalDeliveredRevenue).toLocaleString()} ÷ approved ad spend ₦${Math.round(overviewStats.totalAdSpend).toLocaleString()}`
                : 'No approved ad spend in this period',
          },
          {
            label: 'MB Unspent Balance (all-time)',
            value: <NairaPrice amount={overviewStats.mbUnspentBalance} />,
            valueClassName: overviewStats.mbUnspentBalance > 0
              ? 'text-blue-600 dark:text-blue-400'
              : overviewStats.mbUnspentBalance < 0
                ? 'text-danger-600 dark:text-danger-400'
                : 'text-app-fg',
            title: 'Cumulative unspent funding across all media buyers (received − ad spend − distributed)',
          },
        ]}
      />
      <Modal open={breakdownModal} onClose={() => setBreakdownModal(false)} maxWidth="max-w-sm" contentClassName="p-5">
        <h2 className="text-base font-semibold text-app-fg mb-3">Order Breakdown</h2>
        <div className="space-y-0.5">
          <div className="flex items-center justify-between gap-4 py-1.5">
            <span className="text-sm text-app-fg">Active media buyers</span>
            <span className="text-sm tabular-nums text-app-fg">{overviewStats.activeOrders.toLocaleString()}</span>
          </div>
          {overviewStats.inactiveOrders > 0 && (
            <div className="flex items-center justify-between gap-4 py-1.5">
              <span className="text-sm text-app-fg">Inactive media buyers</span>
              <span className="text-sm tabular-nums text-app-fg">{overviewStats.inactiveOrders.toLocaleString()}</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-4 py-1.5 border-t border-app-border pt-2.5 mt-1">
            <span className="text-sm text-app-fg-muted">Funnel orders</span>
            <span className="text-sm tabular-nums text-app-fg">{funnelOrders.toLocaleString()}</span>
          </div>
          {cartGraduatedDelivered > 0 && (
            <div className="flex items-center justify-between gap-4 py-1.5">
              <span className="text-sm text-app-fg-muted">Delivered cart orders</span>
              <span className="text-sm tabular-nums text-app-fg">{cartGraduatedDelivered.toLocaleString()}</span>
            </div>
          )}
          <div className="flex items-center justify-between gap-4 py-1.5 font-semibold border-t border-app-border pt-2.5 mt-1">
            <span className="text-sm text-app-fg">Total</span>
            <span className="text-sm tabular-nums text-app-fg">{overviewStats.totalOrders.toLocaleString()}</span>
          </div>
        </div>
      </Modal>

      <Modal
        open={spendBreakdownMember != null}
        onClose={() => setSpendBreakdownMember(null)}
        maxWidth="max-w-sm"
        contentClassName="p-5"
      >
        {spendBreakdownMember && (() => {
          const b = spendBreakdownMember.spendBreakdown;
          const approvedAd = Number(b?.approvedAdSpend ?? 0);
          const pendingAd = Number(b?.pendingAdSpend ?? 0);
          const other = Number(b?.otherExpenses ?? 0);
          const total = Number(spendBreakdownMember.totalSpend);
          return (
            <>
              <h2 className="text-base font-semibold text-app-fg mb-0.5">Spend Breakdown</h2>
              <p className="text-sm text-app-fg-muted mb-3">
                {spendBreakdownMember.name} · how Total Spent is made up
              </p>
              <div className="space-y-0.5">
                <div className="flex items-center justify-between gap-4 py-1.5">
                  <span className="text-sm text-app-fg">Approved ad spend</span>
                  <span className="text-sm tabular-nums text-app-fg">{formatNaira(approvedAd)}</span>
                </div>
                {pendingAd > 0 && (
                  <div className="flex items-center justify-between gap-4 py-1.5">
                    <span className="text-sm text-app-fg">Pending ad spend</span>
                    <span className="text-sm tabular-nums text-app-fg">{formatNaira(pendingAd)}</span>
                  </div>
                )}
                {other > 0 && (
                  <div className="flex items-center justify-between gap-4 py-1.5">
                    <span className="text-sm text-app-fg">Other expenses</span>
                    <span className="text-sm tabular-nums text-app-fg">{formatNaira(other)}</span>
                  </div>
                )}
                <div className="flex items-center justify-between gap-4 py-1.5 font-semibold border-t border-app-border pt-2.5 mt-1">
                  <span className="text-sm text-app-fg">Total Spent</span>
                  <span className="text-sm tabular-nums text-app-fg">{formatNaira(total)}</span>
                </div>
              </div>
              <p className="text-xs text-app-fg-muted mt-3">
                Pending and non-ad expenses deduct from balance immediately, so Total Spent can exceed the Ad Spend column (approved ad spend only).
              </p>
            </>
          );
        })()}
      </Modal>

      <div className="list-panel">
        <ToolbarFiltersCollapsible
          className="!border-0"
          hideMobileSheet
          badgeCount={teamToolbarFilterBadge}
          searchRow={
            <PageSearchControl
              value={q}
              placeholder="Search by name or role…"
              title="Search team"
              onApply={(query) => mergeListParams({ q: query, page: 1 })}
            />
          }
          desktopInlineFilters={
            <>
              {viewFilterSelect}
              {teamFilterSelect('w-auto min-w-[12rem] sm:w-64')}
              <StaffStatusFilterSelect />
              {allMembersForFilter.length > 0 ? (
                <div className="relative">
                  {!!q && (
                    <FilterDismiss onClear={() => mergeListParams({ q: '', page: 1 })} />
                  )}
                  <SearchableSelect
                    id="marketing-team-filter-buyer"
                    value={(() => {
                      const match = allMembersForFilter.find((m) => m.name === q);
                      return match ? match.id : 'ALL';
                    })()}
                    onChange={(v) => {
                      const picked = allMembersForFilter.find((m) => m.id === v);
                      // Picking a buyer drives the existing `q` filter to that exact
                      // name. "All" / clear resets `q`. Reuses the loader's name
                      // filter — no new URL param or backend change needed.
                      mergeListParams({ q: picked ? picked.name : '', page: 1 });
                    }}
                    options={[
                      { value: 'ALL', label: 'All media buyers' },
                      ...allMembersForFilter.map((m) => ({ value: m.id, label: m.name })),
                    ]}
                    placeholder="All media buyers"
                    searchPlaceholder="Search buyers…"
                    wrapperClassName="w-auto min-w-[12rem] sm:w-56"
                  />
                </div>
              ) : null}
              <SortMenu
                value={{ sortBy: sortByFromLoader, sortDir: sortDirFromLoader }}
                onChange={(next) =>
                  mergeListParams({ sortBy: next.sortBy, sortDir: next.sortDir, page: 1 })
                }
                defaultValue={{ sortBy: 'name', sortDir: 'asc' }}
                options={TEAM_SORT_MENU_OPTIONS}
              />
            </>
          }
          sheetFilterBody={
            <div className="flex flex-col gap-3">
              {viewFilterSelectSheet}
              {teamFilterSelect('w-full', '!bg-app-hover text-center')}
              <StaffStatusFilterSelect layout="sheet" showLabel={false} />
              {allMembersForFilter.length > 0 ? (
                <div className="relative">
                  {!!q && (
                    <FilterDismiss onClear={() => mergeListParams({ q: '', page: 1 })} />
                  )}
                  <SearchableSelect
                    id="marketing-team-filter-buyer-sheet"
                    value={(() => {
                      const match = allMembersForFilter.find((m) => m.name === q);
                      return match ? match.id : 'ALL';
                    })()}
                    onChange={(v) => {
                      const picked = allMembersForFilter.find((m) => m.id === v);
                      mergeListParams({ q: picked ? picked.name : '', page: 1 });
                    }}
                    options={[
                      { value: 'ALL', label: 'All media buyers' },
                      ...allMembersForFilter.map((m) => ({ value: m.id, label: m.name })),
                    ]}
                    placeholder="All media buyers"
                    searchPlaceholder="Search buyers…"
                    controlSize="lg"
                    triggerClassName="!bg-app-hover text-center"
                    wrapperClassName="w-full"
                  />
                </div>
              ) : null}
              <SortMenu
                value={{ sortBy: sortByFromLoader, sortDir: sortDirFromLoader }}
                onChange={(next) =>
                  mergeListParams({ sortBy: next.sortBy, sortDir: next.sortDir, page: 1 })
                }
                defaultValue={{ sortBy: 'name', sortDir: 'asc' }}
                options={TEAM_SORT_MENU_OPTIONS}
                className="w-full justify-center"
              />
            </div>
          }
        />
      </div>

      {totalCount > 0 && (q || sortByFromLoader !== 'name' || sortDirFromLoader !== 'asc') && (
          <p className="text-xs text-app-fg-muted mb-3" aria-live="polite">
            {totalCount} member{totalCount === 1 ? '' : 's'}
            {q ? ` matching "${q}"` : ''}
          </p>
        )}

        {teamMembers.length === 0 && !showSearchEmpty ? (
          <div className="card">
            <EmptyState
              title="No team members yet"
              description="Manage staff from HR → Users."
            />
          </div>
        ) : showSearchEmpty ? (
          <div className="card">
            <EmptyState
              title="No matching team members"
              description="Try a different name, role, or clear the search field."
            />
          </div>
        ) : layoutView === 'team' ? (
          squadOverviews.length === 0 ? (
            <div className="card">
              <EmptyState
                title="No marketing teams yet"
                description="Create marketing squads on the branch page to see team performance cards here."
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {squadOverviews.map((squad) => (
                <MarketingSquadOverviewCard
                  key={squad.id}
                  squad={squad}
                  greenThreshold={greenThreshold}
                  onOpen={() =>
                    mergeListParams({
                      view: 'listing',
                      teamId: squad.id,
                      page: 1,
                    })
                  }
                />
              ))}
            </div>
          )
        ) : (
          <>
            {selectedTeamId && selectedTeamName ? (
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <span className="inline-flex items-center gap-1.5 rounded-full border border-app-border bg-app-hover/50 px-2.5 py-1 text-xs font-medium text-app-fg">
                  Team: {selectedTeamName}
                  <button
                    type="button"
                    className="text-app-fg-muted hover:text-app-fg"
                    aria-label="Clear team filter"
                    onClick={() => mergeListParams({ teamId: null, page: 1 })}
                  >
                    ×
                  </button>
                </span>
              </div>
            ) : null}
            <CompactTable
              columns={teamColumns}
              rows={teamMembers}
              rowKey={(m) => m.userId}
              // The wide (min-w-[960px]) table gets its own horizontal-scroll
              // container so ONLY the table scrolls sideways — the overview stat
              // strip above stays put. `scrollX` renders the overflow-x-auto
              // wrapper only when stickyHeader is off (a sticky header needs the
              // table in page flow), so we opt this table out of the pinned header.
              stickyHeader={false}
              className="md:min-w-[960px]"
              renderMobileCard={(m) => {
                const initials = m.name
                  .split(' ')
                  .map((n) => n[0])
                  .join('')
                  .slice(0, 2)
                  .toUpperCase();
                return (
                  <button
                    type="button"
                    onClick={() => setPreviewMember(m)}
                    className="-mx-3 -my-2.5 block w-[calc(100%+1.5rem)] px-3 py-2.5 space-y-1.5 text-left"
                  >
                    {/* Row 1: avatar + name + balance */}
                    <div className="flex items-center gap-2.5">
                      <div className="w-7 h-7 rounded-full bg-brand-100 dark:bg-brand-900/30 flex items-center justify-center shrink-0">
                        <span className="text-[10px] font-bold text-brand-600 dark:text-brand-400">{initials}</span>
                      </div>
                      <span className="min-w-0 flex-1 truncate text-sm font-semibold text-app-fg">
                        {m.name}
                        {m.userStatus === 'INACTIVE' && (
                          <span className="ml-1.5 inline-flex rounded-full bg-danger-100 dark:bg-danger-900/30 px-1.5 py-0.5 text-micro font-semibold text-danger-700 dark:text-danger-300 align-middle">Inactive</span>
                        )}
                      </span>
                      <span className={`shrink-0 text-sm font-medium tabular-nums ${Number(m.balance) < 50000 ? 'text-danger-600 dark:text-danger-400' : 'text-brand-600 dark:text-brand-400'}`}>
                        {formatNaira(Number(m.balance))}
                      </span>
                    </div>
                    {/* Row 2: orders + confirmed + delivered + CR% + DR% */}
                    <div className="flex items-center gap-3 text-xs text-app-fg-muted tabular-nums pl-[calc(1.75rem+0.625rem)] flex-wrap">
                      {m.totalOrders != null && <span>{m.totalOrders.toLocaleString()} orders</span>}
                      {m.confirmedOrders != null && <span>{m.confirmedOrders.toLocaleString()} conf</span>}
                      {m.deliveredOrders != null && <span>{m.deliveredOrders.toLocaleString()} del</span>}
                      {m.confirmationRate != null && (
                        <span className={confirmationRateColorClass(m.confirmationRate)}>
                          CR {Math.round(m.confirmationRate)}%
                        </span>
                      )}
                      {m.deliveryRate != null && (
                        <span className={deliveryRateColorClass(m.deliveryRate)}>
                          DR {Math.round(m.deliveryRate)}%
                        </span>
                      )}
                    </div>
                  </button>
                );
              }}
            />

            {totalPages > 1 && (
              <div className="flex flex-col sm:flex-row items-center justify-between gap-3">
                <p className="text-sm text-app-fg-muted">
                  {totalCount > 0
                    ? `Showing ${(page - 1) * (limit ?? 0) + 1}–${Math.min(page * (limit ?? totalCount), totalCount)} of ${totalCount} ${totalCount === 1 ? 'member' : 'members'}`
                    : 'No members'}
                </p>
                <Pagination page={page} totalPages={totalPages} pageParam="page" pageSize={limit} pageSizeParam="perPage" />
              </div>
            )}
          </>
        )}

      {/* Mobile peek modal — full media-buyer detail + actions, mirrors Sales pattern */}
      <Modal
        open={!!previewMember}
        onClose={() => setPreviewMember(null)}
        maxWidth="max-w-sm"
        contentClassName="p-4"
      >
        {previewMember && (
          <MarketingTeamMemberCard
            member={previewMember}
            dateFilters={dateFilters}
            greenThreshold={greenThreshold}
            embedded
          />
        )}
      </Modal>
    </div>
  );
}
