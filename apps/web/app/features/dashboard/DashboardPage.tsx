import { useState } from 'react';
import { Link, useSearchParams } from '@remix-run/react';
import { BranchScopedLink } from '~/components/ui/branch-scoped-link';
import { OverviewStatStrip, OverviewStatStripSkeleton } from '~/components/ui/overview-stat-strip';
import { confirmationRateColorClass, deliveryRateColorClass, cpaColorClass } from '~/lib/rate-color';
import { carryOverTileLabel } from '~/features/marketing/carry-over-label';
import { DateFilterBar } from '~/components/ui/date-filter-bar';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import { PageHeader } from '~/components/ui/page-header';
import { PageHeaderMobileTools } from '~/components/ui/page-header-mobile-tools';
import { PageRefreshButton } from '~/components/ui/page-refresh-button';
import { OrderStatusBadge } from '~/components/ui/order-status-badge';
import { FilterPills } from '~/components/ui/filter-pills';
import { FormSelect } from '~/components/ui/form-select';
import { Modal } from '~/components/ui/modal';
import { formatNaira } from '~/lib/format-amount';
import { LensedMoney } from '~/components/ui/lensed-money';
import { dashboardLink } from '~/lib/dashboard-link';
import { ConvertedRevenue } from '~/components/ui/converted-revenue';
import { useMetricsMoney, NO_FX_RATE_LABEL } from '~/hooks/useMetricsMoney';
import { formatOrderTimestampShort } from '~/lib/format-date';
import type { DashboardData, DashboardPageData, DashboardPageProps } from './types';
import { isAdminLevel, hasFinanceAccess } from '~/lib/rbac';
import { FunnelInfoIcon, FunnelBreakdownModal } from './funnel-breakdown';
import {
  DashboardCartOrdersSection,
  DashboardDeliveredFollowUpSection,
  DashboardFollowUpSection,
  DashboardHRSection,
  DashboardMetricsSection,
  DashboardProfitSection,
  DashboardSecondaryProvider,
  DashboardSupervisorMetricsSection,
  DashboardTotalProductsSection,
  useDashboardSecondary,
} from './dashboard-secondary-context';


const KNOWN_ROLES = [
  'SUPER_ADMIN',
  'ADMIN',
  'HEAD_OF_CS',
  'CS_CLOSER',
  'HEAD_OF_MARKETING',
  'MEDIA_BUYER',
  'FINANCE_OFFICER',
  'HEAD_OF_LOGISTICS',
  'LOGISTICS_MANAGER',
  'TPL_MANAGER',
  'STOCK_MANAGER',
  'HR_MANAGER',
  'BRANCH_ADMIN',
] as const;

export function DashboardPage({
  data,
  role,
  userName,
  userId,
  filters,
  isMarketingTeamSupervisor = false,
  isCsTeamSupervisor = false,
}: DashboardPageProps) {
  const [searchParams, setSearchParams] = useSearchParams();
  const firstName = userName?.split(' ')[0] ?? 'User';
  const teamsForFilter = data.teamsForFilter ?? [];
  const hasTeamFilter = teamsForFilter.length > 1;
  const isKnownRole = role && KNOWN_ROLES.includes(role as (typeof KNOWN_ROLES)[number]);
  const dateFilters = filters ?? { startDate: '', endDate: '', periodAllTime: false };
  const naira = (amount: number, opts?: Parameters<typeof formatNaira>[1]) => formatNaira(amount, opts);

  return (
    <DashboardSecondaryProvider filters={dateFilters}>
    <div className="space-y-6">
      <PageHeader
        title={`${getGreeting()}, ${firstName}`}
        description={getRoleDescription(role)}
        actions={
          <PageHeaderMobileTools
            sheetTitle="Dashboard options"
            triggerAriaLabel="Dashboard actions"
            desktop={
              <>
                <PageRefreshButton />
                <DateFilterBar
                  startDate={dateFilters.startDate}
                  endDate={dateFilters.endDate}
                  periodAllTime={dateFilters.periodAllTime ?? false}
                  chrome="pill"
                />
                {hasTeamFilter && (
                  <FormSelect
                    value={searchParams.get('teamId') || ''}
                    onChange={(e) => {
                      setSearchParams((p) => {
                        const next = new URLSearchParams(p);
                        if (e.target.value) next.set('teamId', e.target.value);
                        else next.delete('teamId');
                        return next;
                      });
                    }}
                    options={[
                      { value: '', label: 'All teams' },
                      ...teamsForFilter.map((t) => ({ value: t.id, label: t.name || 'Unnamed team' })),
                    ]}
                    wrapperClassName="w-44"
                  />
                )}
              </>
            }
            sheet={
              <div className="flex flex-col gap-2.5">
                {hasTeamFilter ? (
                  <FormSelect
                    label="Team"
                    value={searchParams.get('teamId') || ''}
                    onChange={(e) => {
                      setSearchParams((p) => {
                        const next = new URLSearchParams(p);
                        if (e.target.value) next.set('teamId', e.target.value);
                        else next.delete('teamId');
                        return next;
                      });
                    }}
                    options={[
                      { value: '', label: 'All teams' },
                      ...teamsForFilter.map((t) => ({ value: t.id, label: t.name || 'Unnamed team' })),
                    ]}
                  />
                ) : null}
              </div>
            }
          />
        }
      />

      <MobileDateFilterRow
        startDate={dateFilters.startDate}
        endDate={dateFilters.endDate}
        periodAllTime={dateFilters.periodAllTime ?? false}
        actionsSheetTitle="Dashboard options"
        actionsSheet={
          hasTeamFilter ? (
            <FormSelect
              value={searchParams.get('teamId') || ''}
              onChange={(e) => {
                setSearchParams((p) => {
                  const next = new URLSearchParams(p);
                  if (e.target.value) next.set('teamId', e.target.value);
                  else next.delete('teamId');
                  return next;
                });
              }}
              options={[
                { value: '', label: 'All teams' },
                ...teamsForFilter.map((t) => ({ value: t.id, label: t.name || 'Unnamed team' })),
              ]}
            />
          ) : <span className="text-sm text-app-fg-muted">No additional filters available.</span>
        }
      />

      {/* Missing role: minimal welcome (safer than defaulting to SuperAdmin) */}
      {!role && <GenericFallbackDashboard />}

      {/* Role-specific dashboard */}
      {role && isAdminLevel({ role }) && <SuperAdminDashboard data={data} naira={naira} />}
      {(role === 'HEAD_OF_CS' || role === 'CS_CLOSER') && (
        <CSDashboard data={data} role={role} isCsTeamSupervisor={isCsTeamSupervisor} filters={dateFilters} />
      )}
      {(role === 'HEAD_OF_MARKETING' || role === 'MEDIA_BUYER') && (
        <MarketingDashboard
          data={data}
          role={role}
          naira={naira}
          userId={userId}
          isMarketingTeamSupervisor={isMarketingTeamSupervisor}
          filters={dateFilters}
        />
      )}
      {hasFinanceAccess({ role: role ?? '' }) && !isAdminLevel({ role: role ?? '' }) && <FinanceDashboard data={data} naira={naira} />}
      {(role === 'HEAD_OF_LOGISTICS' || role === 'LOGISTICS_MANAGER' || role === 'TPL_MANAGER') && <LogisticsDashboard data={data} role={role} />}
      {(role === 'STOCK_MANAGER') && <WarehouseDashboard data={data} />}
      {(role === 'HR_MANAGER') && <HRDashboard naira={naira} />}
      {(role === 'BRANCH_ADMIN') && <BranchAdminDashboard />}

      {/* Unknown role: generic fallback */}
      {role && !isKnownRole && <GenericFallbackDashboard />}
    </div>
    </DashboardSecondaryProvider>
  );
}

function DualCardSkeleton() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div className="card animate-pulse min-h-[11rem] bg-app-hover/40" />
      <div className="card animate-pulse min-h-[11rem] bg-app-hover/40" />
    </div>
  );
}

// ── Helper functions ─────────────────────────────────────

function getGreeting() {
  const h = new Date().getHours();
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

function getRoleDescription(role: string | null) {
  if (!role) return 'Welcome. Please sign in again if you see this.';
  const descriptions: Record<string, string> = {
    SUPER_ADMIN: "Here's your full platform overview.",
    ADMIN: "Here's an overview of your business.",
    HEAD_OF_CS: 'Your Sales team performance at a glance.',
    CS_CLOSER: 'Your personal queue and performance.',
    HEAD_OF_MARKETING: 'Marketing performance and team metrics.',
    MEDIA_BUYER: 'Your campaign performance and payouts.',
    FINANCE_OFFICER: 'Financial overview and pending approvals.',
    HEAD_OF_LOGISTICS: 'Logistics operations and delivery metrics.',
    LOGISTICS_MANAGER: 'Your location operations overview.',
    TPL_MANAGER: 'Your 3PL location stock and deliveries.',
    STOCK_MANAGER: 'Stock levels and inventory movements.',
    HR_MANAGER: 'Payroll overview and pending actions.',
    BRANCH_ADMIN: 'Mark and review attendance for your branch.',
  };
  return descriptions[role] ?? "Here's an overview of your business.";
}

// ── Generic Fallback (missing/unknown role) ──────────────

function GenericFallbackDashboard() {
  return (
    <div className="card">
      <div className="flex flex-col items-center justify-center py-12 text-center">
        <div className="w-12 h-12 rounded-full bg-app-hover flex items-center justify-center mb-4">
          <svg className="w-6 h-6 text-app-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6A2.25 2.25 0 016 3.75h2.25A2.25 2.25 0 0110.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z" />
          </svg>
        </div>
        <h2 className="text-lg font-semibold text-app-fg mb-2">Welcome</h2>
        <p className="text-sm text-app-fg-muted mb-6 max-w-sm">
          Use the sidebar to navigate to your modules, or visit settings to manage your account.
        </p>
        <Link
          to="/admin/settings"
          prefetch="intent"
          className="inline-flex items-center gap-2 rounded-lg bg-brand-600 px-4 py-2.5 text-sm font-medium text-white hover:bg-brand-700 transition-colors"
        >
          Settings
        </Link>
      </div>
    </div>
  );
}

// ── Branch Admin Dashboard ───────────────────────────────
// Branch Admin is a slim role focused on ATTENDANCE (worked with HR) + seeing
// their branch roster. Their landing page leads straight into attendance instead
// of the generic Welcome card.
function BranchAdminDashboard() {
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <div className="card">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-lg bg-brand-50 dark:bg-brand-900/30 flex items-center justify-center shrink-0">
            <svg className="w-5 h-5 text-brand-600 dark:text-brand-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M6.75 3v2.25M17.25 3v2.25M3 18.75V7.5a2.25 2.25 0 012.25-2.25h13.5A2.25 2.25 0 0121 7.5v11.25m-18 0A2.25 2.25 0 005.25 21h13.5A2.25 2.25 0 0021 18.75m-18 0v-7.5A2.25 2.25 0 015.25 9h13.5A2.25 2.25 0 0121 11.25v7.5m-9-6h.008v.008H12v-.008z" />
            </svg>
          </div>
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-app-fg">Attendance</h2>
            <p className="text-sm text-app-fg-muted mt-1">
              Mark and review daily attendance for your branch, and keep the master sheet up to date with HR.
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {/* Branch Admin marks their branch's staff, not themselves — no "My Attendance". */}
              <Link to="/hr/attendance" prefetch="intent" className="btn-primary btn-sm">Open Attendance</Link>
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-lg bg-app-hover flex items-center justify-center shrink-0">
            <svg className="w-5 h-5 text-app-fg-muted" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 19.128a9.38 9.38 0 002.625.372 9.337 9.337 0 004.121-.952 4.125 4.125 0 00-7.533-2.493M15 19.128v-.003c0-1.113-.285-2.16-.786-3.07M15 19.128v.106A12.318 12.318 0 018.624 21c-2.331 0-4.512-.645-6.374-1.766l-.001-.109a6.375 6.375 0 0111.964-3.07M12 6.375a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zm8.25 2.25a2.625 2.625 0 11-5.25 0 2.625 2.625 0 015.25 0z" />
            </svg>
          </div>
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-app-fg">Branch staff</h2>
            <p className="text-sm text-app-fg-muted mt-1">
              View the users in your branch.
            </p>
            <div className="mt-4">
              <Link to="/hr/users" prefetch="intent" className="btn-secondary btn-sm">View staff</Link>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── SuperAdmin Dashboard ─────────────────────────────────

function SuperAdminDashboard({ data, naira }: { data: DashboardPageData; naira: (amount: number, opts?: Parameters<typeof formatNaira>[1]) => string }) {
  const counts = data.orderCounts as Record<string, number>;
  const unprocessed = counts['UNPROCESSED'] ?? 0;
  const confirmed = counts['CONFIRMED'] ?? 0;

  return (
    <>
      <DashboardProfitSection fallback={<OverviewStatStripSkeleton count={4} />}>
        {(profit) => (
          <OverviewStatStrip
            mobileGrid
            items={[
              { label: 'Revenue', value: <LensedMoney amounts={profit.revenueByCurrency ?? { NGN: profit.revenue }} />, valueClassName: 'text-app-fg' },
              {
                label: 'True Profit',
                value: naira(Math.round(profit.trueProfit)),
                valueClassName:
                  profit.trueProfit >= 0 ? 'text-success-600 dark:text-success-400' : 'text-danger-600 dark:text-danger-400',
              },
              { label: 'Orders', value: data.totalOrders.toString(), valueClassName: 'text-app-fg' },
              {
                label: 'Unprocessed',
                value: unprocessed.toString(),
                valueClassName:
                  unprocessed > 10 ? 'text-danger-600 dark:text-danger-400' : unprocessed > 0 ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg',
              },
            ]}
          />
        )}
      </DashboardProfitSection>

      {/* Awaiting logistics assignment alert */}
      {confirmed > 0 && (
        <div className="card border-warning-200 dark:border-warning-700/50">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg bg-warning-50 dark:bg-warning-700/20 flex items-center justify-center shrink-0">
                <svg className="w-5 h-5 text-warning-600 dark:text-warning-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </div>
              <div>
                <h3 className="text-sm font-semibold text-app-fg">
                  {confirmed} {confirmed === 1 ? 'order' : 'orders'} awaiting logistics assignment
                </h3>
                <p className="text-sm text-app-fg-muted">
                  Confirmed orders need a logistics location assignment before dispatch.
                </p>
              </div>
            </div>
            <Link to="/admin/logistics/orders" prefetch="intent" className="btn-primary btn-sm shrink-0">
              Assign
            </Link>
          </div>
        </div>
      )}

      <div className="card">
        <h2 className="text-lg font-semibold text-app-fg mb-4">Order Pipeline</h2>
        <OverviewStatStrip
          mobileGrid
          embedded
          tileClassName="min-w-[5.5rem]"
          items={[
            { label: 'Unassigned', value: counts['UNPROCESSED'] ?? 0, valueClassName: 'text-warning-600 dark:text-warning-400' },
            { label: 'Assigned', value: counts['CS_ASSIGNED'] ?? 0, valueClassName: 'text-info-600 dark:text-info-400' },
            { label: 'Unconfirmed', value: counts['CS_ENGAGED'] ?? 0, valueClassName: 'text-cyan-600 dark:text-cyan-400' },
            // Confirmed rolls up CONFIRMED + the in-flight logistics sub-stages
            // (AGENT_ASSIGNED / DISPATCHED / IN_TRANSIT) so this matches the
            // OrderStatusBadge default. Logistics-specific dashboards keep the
            // sub-stage tiles where ops actually need them.
            {
              label: 'Confirmed',
              value:
                (counts['CONFIRMED'] ?? 0) +
                (counts['AGENT_ASSIGNED'] ?? 0) +
                (counts['DISPATCHED'] ?? 0) +
                (counts['IN_TRANSIT'] ?? 0),
              valueClassName: 'text-brand-600 dark:text-brand-400',
            },
            { label: 'Delivered', value: counts['DELIVERED'] ?? 0, valueClassName: 'text-success-600 dark:text-success-400' },
            { label: 'Cash Remitted', value: counts['REMITTED'] ?? 0, valueClassName: 'text-green-600 dark:text-green-400' },
            { label: 'Deleted', value: counts['DELETED'] ?? 0, valueClassName: 'text-danger-600 dark:text-danger-400' },
            { label: 'Returned', value: counts['RETURNED'] ?? 0, valueClassName: 'text-danger-600 dark:text-danger-400' },
          ]}
        />
      </div>

      {/* Recent Orders + Quick Actions — immediate */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="lg:col-span-2">
          <RecentOrdersCard orders={data.recentOrders} />
        </div>
        <QuickActionsCard role="SUPER_ADMIN" unprocessed={unprocessed} />
      </div>
    </>
  );
}

// ── Sales Dashboard ─────────────────────────────────────────

/** Statuses `marketing.metrics` counts as confirmed, minus DELIVERED/REMITTED. */
const OFFLINE_CONFIRMED_NOT_DELIVERED = [
  'CONFIRMED',
  'AGENT_ASSIGNED',
  'DISPATCHED',
  'IN_TRANSIT',
  'PARTIALLY_DELIVERED',
  'RETURNED',
  'RESTOCKED',
  'WRITTEN_OFF',
] as const;

function CSDashboard({
  data,
  role,
  isCsTeamSupervisor = false,
  filters: dateFilters,
}: {
  data: DashboardPageData;
  role: string;
  /** When the viewer is a Sales Closer who supervises the branch's Sales team,
   *  render the HoCS-style "Team Management" card AND switch the layout
   *  from the lean closer-only view to the operational HoCS view. Metric
   *  tiles already reflect team-aggregated scope (the API auto-applies
   *  supervisorScope via the orders.ts helper). */
  isCsTeamSupervisor?: boolean;
  filters: { startDate: string; endDate: string; periodAllTime?: boolean };
}) {
  const showsTeamManagementCard = role === 'HEAD_OF_CS' || isCsTeamSupervisor;
  const offlineCount = data.offlineCount ?? 0;
  const counts = data.orderCounts as Record<string, number>;
  const offSc = (data.offlineStatusCounts ?? {}) as Record<string, number>;
  // Funnel counts exclude offline orders — offline has its own strip below.
  const unprocessed = (counts['UNPROCESSED'] ?? 0) - (offSc['UNPROCESSED'] ?? 0);
  const csAssigned = (counts['CS_ASSIGNED'] ?? 0) - (offSc['CS_ASSIGNED'] ?? 0);
  const engaged = (counts['CS_ENGAGED'] ?? 0) - (offSc['CS_ENGAGED'] ?? 0);
  const pendingQueue = unprocessed + csAssigned;
  const [searchParams] = useSearchParams();
  const teamId = searchParams.get('teamId') || undefined;
  const link = (base: string, extra?: Record<string, string>) => dashboardLink(base, { ...dateFilters, teamId }, extra);

  // `marketing.metrics` runs CS (servicing) rules for HoCS and closers: its
  // totals include offline, which has its own strip, so take offline out here.
  // Same derivation for both views so their Funnel strips can never disagree.
  const funnelFromMetrics = (metrics: DashboardData['metrics']) => {
    const offTotal = Object.entries(offSc).filter(([k]) => k !== 'DELETED').reduce((s, [, n]) => s + (n || 0), 0);
    const offDelivered = (offSc['DELIVERED'] ?? 0) + (offSc['REMITTED'] ?? 0);
    // Every status `metrics.confirmedOrders` counts, minus the delivered pair
    // (taken out below), so offline is removed from Confirmed in full.
    const offConfirmed = OFFLINE_CONFIRMED_NOT_DELIVERED.reduce((sum, st) => sum + (offSc[st] ?? 0), 0);
    const total = Math.max(0, metrics.totalOrders - offTotal);
    const delivered = Math.max(0, metrics.deliveredOrders - offDelivered);
    const confirmed = Math.max(0, metrics.confirmedOrders - metrics.deliveredOrders - offConfirmed);
    return {
      total,
      delivered,
      confirmed,
      cr: total > 0 ? ((confirmed + delivered) / total) * 100 : 0,
      dr: total > 0 ? (delivered / total) * 100 : 0,
    };
  };

  // Sales Closers get the lean MB-style dashboard: stats strip + Performance Summary | Quick Actions.
  // No Order Pipeline (they don't manage flow), no Recent Orders feed (they have a dedicated
  // queue/orders page) — keeps the landing page fast and focused on the metrics they care
  // about: their own confirmation/delivery performance.
  // EXCEPT: a Sales Closer who's been promoted to supervise their team falls through to the
  // operational HoCS-style view below — same Pipeline / Team Management / metrics as HoCS,
  // scoped to their team via `applySupervisorScope`.
  if (role === 'CS_CLOSER' && !isCsTeamSupervisor) {
    return (
      <>
        {/* TOTAL ORDERS first — grand total across all pipelines */}
        <TotalOrdersStrip orderCounts={counts} offlineStatusCounts={offSc} offlineCount={offlineCount} link={link} />

        <DashboardMetricsSection fallback={<OverviewStatStripSkeleton count={7} />}>
          {(metrics) => {
            const f = funnelFromMetrics(metrics);
            return (
            <div>
            <h2 className="text-xs font-semibold text-app-fg-muted uppercase tracking-wider mb-3">Funnel Orders</h2>
            <OverviewStatStrip
              mobileGrid
              tileClassName="min-w-[6rem]"
              items={[
                { label: 'Total', value: f.total.toString(), valueClassName: 'text-app-fg', to: link('/admin/sales/orders') },
                // CS_ASSIGNED only, exactly what the link lists.
                { label: 'Assigned', value: Math.max(0, csAssigned).toString(), valueClassName: 'text-info-600 dark:text-info-400', to: link('/admin/sales/orders', { status: 'CS_ASSIGNED' }) },
                { label: 'Unconfirmed', value: Math.max(0, engaged).toString(), valueClassName: 'text-cyan-600 dark:text-cyan-400', to: link('/admin/sales/orders', { status: 'CS_ENGAGED' }) },
                { label: 'Confirmed', value: f.confirmed.toString(), valueClassName: 'text-brand-600 dark:text-brand-400', to: link('/admin/sales/orders', { status: 'CONFIRMED' }) },
                { label: 'Delivered', value: f.delivered.toString(), valueClassName: 'text-success-600 dark:text-success-400', to: link('/admin/sales/orders', { status: 'DELIVERED' }) },
                { label: 'CR', value: `${f.cr.toFixed(1)}%`, valueClassName: confirmationRateColorClass(f.cr) },
                { label: 'DR', value: `${f.dr.toFixed(1)}%`, valueClassName: deliveryRateColorClass(f.dr) },
              ]}
            />
            </div>
            );
          }}
        </DashboardMetricsSection>

        {/* ── Offline Orders ── */}
        {(() => {
          const offTotal = Object.entries(offSc).filter(([k]) => k !== 'DELETED').reduce((sum, [, n]) => sum + (n || 0), 0);
          if (offTotal === 0 && offlineCount === 0) return null;
          const offAssigned = offSc['CS_ASSIGNED'] ?? 0;
          const offEngaged = offSc['CS_ENGAGED'] ?? 0;
          const offConfirmed =
            (offSc['CONFIRMED'] ?? 0) +
            (offSc['AGENT_ASSIGNED'] ?? 0) +
            (offSc['DISPATCHED'] ?? 0) +
            (offSc['IN_TRANSIT'] ?? 0);
          const offDelivered = (offSc['DELIVERED'] ?? 0) + (offSc['REMITTED'] ?? 0);
          const offCR = offTotal > 0 ? (offConfirmed + offDelivered) / offTotal * 100 : 0;
          const offDR = offTotal > 0 ? offDelivered / offTotal * 100 : 0;
          return (
            <div>
              <h2 className="text-xs font-semibold text-app-fg-muted uppercase tracking-wider mb-3">Offline Orders</h2>
              <OverviewStatStrip
                mobileGrid
                tileClassName="min-w-[6rem]"
                items={[
                  { label: 'Total', value: offTotal, valueClassName: 'text-app-fg', to: link('/admin/sales/offline-orders') },
                  { label: 'Assigned', value: offAssigned, valueClassName: 'text-info-600 dark:text-info-400', to: link('/admin/sales/offline-orders', { status: 'CS_ASSIGNED' }) },
                  { label: 'Unconfirmed', value: offEngaged, valueClassName: 'text-cyan-600 dark:text-cyan-400', to: link('/admin/sales/offline-orders', { status: 'CS_ENGAGED' }) },
                  { label: 'Confirmed', value: offConfirmed, valueClassName: 'text-brand-600 dark:text-brand-400', to: link('/admin/sales/offline-orders', { status: 'CONFIRMED' }) },
                  { label: 'Delivered', value: offDelivered, valueClassName: 'text-success-600 dark:text-success-400', to: link('/admin/sales/offline-orders', { status: 'DELIVERED' }) },
                  { label: 'CR', value: `${offCR.toFixed(1)}%`, valueClassName: confirmationRateColorClass(offCR) },
                  { label: 'DR', value: `${offDR.toFixed(1)}%`, valueClassName: deliveryRateColorClass(offDR) },
                ]}
              />
            </div>
          );
        })()}

        <FollowUpDashboardStrip showUnassigned={false} filters={dateFilters} />
        <CartOrdersDashboardStrip showUnassigned={false} filters={dateFilters} />
        <DeliveredFollowUpDashboardStrip filters={dateFilters} />

        <DashboardMetricsSection fallback={<DualCardSkeleton />}>
          {(metrics) => {
            // Same funnel numbers as the Funnel Orders strip above.
            const f = funnelFromMetrics(metrics);
            return (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <div className="card">
                <h2 className="text-lg font-semibold text-app-fg mb-4">Performance Summary</h2>
                <div className="space-y-3">
                  <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Total Orders</span><span className="text-sm font-medium text-app-fg">{f.total}</span></div>
                  <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Confirmed</span><span className="text-sm font-medium text-success-600 dark:text-success-400">{f.confirmed}</span></div>
                  <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Delivered</span><span className="text-sm font-medium text-success-600 dark:text-success-400">{f.delivered}</span></div>
                  <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Conf. Rate</span><span className="text-sm font-medium text-app-fg">{f.cr.toFixed(1)}%</span></div>
                  <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Delivery Rate</span><span className="text-sm font-medium text-app-fg">{f.dr.toFixed(1)}%</span></div>
                </div>
              </div>

              <QuickActionsCard role={role} unprocessed={pendingQueue} />
            </div>
            );
          }}
        </DashboardMetricsSection>
      </>
    );
  }

  // Head of CS: KPI strip + team controls + quick links (no full pipeline strip).
  return (
    <>
      <TotalOrdersStrip orderCounts={counts} offlineStatusCounts={offSc} offlineCount={offlineCount} link={link} />

      <DashboardMetricsSection fallback={<OverviewStatStripSkeleton count={10} />}>
        {(metrics) => {
          const f = funnelFromMetrics(metrics);
          return (
          <div>
          <h2 className="text-xs font-semibold text-app-fg-muted uppercase tracking-wider mb-3">Funnel Orders</h2>
          <OverviewStatStrip
            mobileGrid
            tileClassName="min-w-[6rem]"
            items={[
              { label: 'Total', value: f.total.toString(), valueClassName: 'text-app-fg', to: link('/admin/sales/orders') },
              { label: 'Unassigned', value: Math.max(0, unprocessed).toString(), valueClassName: 'text-warning-600 dark:text-warning-400', to: link('/admin/sales/orders', { status: 'UNPROCESSED' }) },
              { label: 'Assigned', value: Math.max(0, csAssigned).toString(), valueClassName: 'text-info-600 dark:text-info-400', to: link('/admin/sales/orders', { status: 'CS_ASSIGNED' }) },
              { label: 'Unconfirmed', value: Math.max(0, engaged).toString(), valueClassName: 'text-cyan-600 dark:text-cyan-400', to: link('/admin/sales/orders', { status: 'CS_ENGAGED' }) },
              { label: 'Confirmed', value: f.confirmed.toString(), valueClassName: 'text-brand-600 dark:text-brand-400', to: link('/admin/sales/orders', { status: 'CONFIRMED' }) },
              { label: 'Delivered', value: f.delivered.toString(), valueClassName: 'text-success-600 dark:text-success-400', to: link('/admin/sales/orders', { status: 'DELIVERED' }) },
              { label: 'CR', value: `${f.cr.toFixed(1)}%`, valueClassName: confirmationRateColorClass(f.cr) },
              { label: 'DR', value: `${f.dr.toFixed(1)}%`, valueClassName: deliveryRateColorClass(f.dr) },
            ]}
          />
          </div>
          );
        }}
      </DashboardMetricsSection>

      {/* Order Pipeline strip retired 2026-05-03 — the KPI row above (queue health +
          period Delivered + Delivery Rate) is the at-a-glance row for Head of CS.
          Live-bucket `Confirmed` is current CONFIRMED count; `Delivered` / rate use
          the selected date range from `marketing.metrics`. Per-status counts remain
          on `/admin/sales/orders` via the status filter pills. */}

      {/* ── Offline Orders ── */}
      {(() => {
        const offSc = (data.offlineStatusCounts ?? {}) as Record<string, number>;
        const offTotal = Object.entries(offSc).filter(([k]) => k !== 'DELETED').reduce((sum, [, n]) => sum + (n || 0), 0);
        if (offTotal === 0 && offlineCount === 0) return null;
        const offUnassigned = offSc['UNPROCESSED'] ?? 0;
        const offAssigned = offSc['CS_ASSIGNED'] ?? 0;
        const offEngaged = offSc['CS_ENGAGED'] ?? 0;
        const offConfirmed =
          (offSc['CONFIRMED'] ?? 0) +
          (offSc['AGENT_ASSIGNED'] ?? 0) +
          (offSc['DISPATCHED'] ?? 0) +
          (offSc['IN_TRANSIT'] ?? 0);
        const offDelivered = (offSc['DELIVERED'] ?? 0) + (offSc['REMITTED'] ?? 0);
        const offCR = offTotal > 0 ? (offConfirmed + offDelivered) / offTotal * 100 : 0;
        const offDR = offTotal > 0 ? offDelivered / offTotal * 100 : 0;
        return (
          <div>
            <h2 className="text-xs font-semibold text-app-fg-muted uppercase tracking-wider mb-3">Offline Orders</h2>
            <OverviewStatStrip
              mobileGrid
              tileClassName="min-w-[6rem]"
              items={[
                { label: 'Total', value: offTotal, valueClassName: 'text-app-fg', to: link('/admin/sales/offline-orders') },
                { label: 'Unassigned', value: offUnassigned, valueClassName: offUnassigned > 0 ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg', to: link('/admin/sales/offline-orders', { status: 'UNPROCESSED' }) },
                { label: 'Assigned', value: offAssigned, valueClassName: 'text-info-600 dark:text-info-400', to: link('/admin/sales/offline-orders', { status: 'CS_ASSIGNED' }) },
                { label: 'Unconfirmed', value: offEngaged, valueClassName: 'text-cyan-600 dark:text-cyan-400', to: link('/admin/sales/offline-orders', { status: 'CS_ENGAGED' }) },
                { label: 'Confirmed', value: offConfirmed, valueClassName: 'text-brand-600 dark:text-brand-400', to: link('/admin/sales/offline-orders', { status: 'CONFIRMED' }) },
                { label: 'Delivered', value: offDelivered, valueClassName: 'text-success-600 dark:text-success-400', to: link('/admin/sales/offline-orders', { status: 'DELIVERED' }) },
                { label: 'CR', value: `${offCR.toFixed(1)}%`, valueClassName: confirmationRateColorClass(offCR) },
                { label: 'DR', value: `${offDR.toFixed(1)}%`, valueClassName: deliveryRateColorClass(offDR) },
              ]}
            />
          </div>
        );
      })()}

      <FollowUpDashboardStrip filters={dateFilters} />
      <CartOrdersDashboardStrip filters={dateFilters} />
      <DeliveredFollowUpDashboardStrip filters={dateFilters} />

      {showsTeamManagementCard && (
        <div className="card">
          <h2 className="text-lg font-semibold text-app-fg mb-2">Team Management</h2>
          <p className="text-sm text-app-fg-muted mb-4">
            {role === 'HEAD_OF_CS'
              ? 'Manage agent assignments and monitor queue health.'
              : "Monitor your team's pipeline. Metrics above aggregate across every closer you supervise on this branch."}
          </p>
          <div className="flex gap-2 flex-wrap">
            <Link to="/admin/sales/queue" prefetch="intent" className="btn-primary btn-sm">Sales Dashboard</Link>
            <Link to="/admin/sales/orders" prefetch="intent" className="btn-secondary btn-sm">View All Orders</Link>
            {/* Team Analysis is HoCS-style team performance — supervisors get the same lens. */}
            <Link to="/admin/sales/team" prefetch="intent" className="btn-secondary btn-sm">Team Analysis</Link>
          </div>
        </div>
      )}

      {/* Quick links is HoCS-only — Approvals + Notifications are privileged
          surfaces a CS-team supervisor doesn't manage even when they own a
          team. (Team Performance + Leaderboard are reachable via the Team
          Management card above for supervisors.) */}
      {role === 'HEAD_OF_CS' && (
        <div className="card">
          <h2 className="text-lg font-semibold text-app-fg mb-2">Quick links</h2>
          <p className="text-sm text-app-fg-muted mb-4">
            Jump to the surfaces you use day-to-day.
          </p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <Link to="/admin/sales/team" prefetch="intent" className="rounded-lg border border-app-border p-3 hover:bg-app-hover/50 transition-colors">
              <p className="text-sm font-semibold text-app-fg">Team performance</p>
              <p className="text-xs text-app-fg-muted mt-0.5">Confirm + delivery rates per agent</p>
            </Link>
            <Link to="/admin/sales/leaderboard" prefetch="intent" className="rounded-lg border border-app-border p-3 hover:bg-app-hover/50 transition-colors">
              <p className="text-sm font-semibold text-app-fg">Leaderboard</p>
              <p className="text-xs text-app-fg-muted mt-0.5">Top closers this period</p>
            </Link>
            <Link to="/admin/permission-requests" prefetch="intent" className="rounded-lg border border-app-border p-3 hover:bg-app-hover/50 transition-colors">
              <p className="text-sm font-semibold text-app-fg">Approvals</p>
              <p className="text-xs text-app-fg-muted mt-0.5">Price changes, deletions, etc.</p>
            </Link>
            <Link to="/admin/notifications" prefetch="intent" className="rounded-lg border border-app-border p-3 hover:bg-app-hover/50 transition-colors">
              <p className="text-sm font-semibold text-app-fg">Notifications</p>
              <p className="text-xs text-app-fg-muted mt-0.5">Broadcasts, automations, log</p>
            </Link>
          </div>
        </div>
      )}
    </>
  );
}

// ── Marketing Dashboard ──────────────────────────────────

function MarketingMetricsStrip({ metrics, naira, abandonedCartCount = 0, mediaBuyerId, cartOrdersCounts, marketingStatusCounts, startDate, endDate }: { metrics: DashboardData['metrics']; naira: (amount: number) => string; abandonedCartCount?: number; mediaBuyerId?: string; cartOrdersCounts?: Record<string, number>; marketingStatusCounts?: Record<string, number>; startDate?: string; endDate?: string }) {
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  // Money is in the top-bar country's currency when one is picked (see useMetricsMoney).
  const money = useMetricsMoney(metrics);
  /** Append `&mediaBuyerId=…` when viewing personal performance so the orders
   *  page lands on the "My Orders" tab with the correct filter pre-selected. */
  const q = (base: string) => {
    if (!mediaBuyerId) return base;
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}mediaBuyerId=${mediaBuyerId}`;
  };
  // Cart-graduated orders: only DELIVERED/REMITTED count toward marketing total.
  const cartGraduatedDelivered = (cartOrdersCounts?.['DELIVERED'] ?? 0) + (cartOrdersCounts?.['REMITTED'] ?? 0);

  // When marketingStatusCounts is available (from orders.statusCounts), use it
  // for the order count tiles so the dashboard matches the Marketing Orders page.
  // Fall back to metrics.* (from getPerformanceMetrics) when unavailable.
  const funnelTotal = marketingStatusCounts
    ? Object.entries(marketingStatusCounts).filter(([k]) => k !== 'DELETED').reduce((s, [, n]) => s + n, 0)
    : metrics.totalOrders;
  const funnelDelivered = marketingStatusCounts
    ? (marketingStatusCounts['DELIVERED'] ?? 0) + (marketingStatusCounts['REMITTED'] ?? 0)
    : metrics.deliveredOrders;
  const funnelConfirmedOrBeyond = marketingStatusCounts
    ? (marketingStatusCounts['CONFIRMED'] ?? 0) + (marketingStatusCounts['AGENT_ASSIGNED'] ?? 0) +
      (marketingStatusCounts['DISPATCHED'] ?? 0) + (marketingStatusCounts['IN_TRANSIT'] ?? 0) +
      funnelDelivered
    : metrics.confirmedOrders;

  const totalOrders = funnelTotal + cartGraduatedDelivered;
  const confirmedOrders = funnelConfirmedOrBeyond + cartGraduatedDelivered;
  const deliveredOrders = funnelDelivered + cartGraduatedDelivered;
  const unconfirmedOrders = Math.max(0, totalOrders - confirmedOrders);
  // CR/DR use the same base as the Marketing Orders page for consistency
  const cr = totalOrders > 0 ? (confirmedOrders / totalOrders) * 100 : 0;
  const dr = totalOrders > 0 ? (deliveredOrders / totalOrders) * 100 : 0;
  return (
    <>
      <OverviewStatStrip
        mobileGrid
        tileClassName="min-w-[6rem]"
        items={[
          {
            label: (
              <span className="inline-flex items-center gap-0.5">
                Total
                <FunnelInfoIcon onClick={() => setBreakdownOpen(true)} />
              </span>
            ),
            value: totalOrders.toString(),
            valueClassName: 'text-app-fg',
            to: q('/admin/marketing/orders'),
          },
          {
            label: 'Unconfirmed',
            value: unconfirmedOrders.toString(),
            valueClassName: 'text-warning-600 dark:text-warning-400',
            to: q('/admin/marketing/orders?status=UNPROCESSED'),
          },
          {
            label: 'Confirmed',
            value: Math.max(0, confirmedOrders - deliveredOrders).toString(),
            valueClassName: 'text-brand-600 dark:text-brand-400',
            to: q('/admin/marketing/orders?status=CONFIRMED'),
          },
          {
            label: 'Delivered',
            value: deliveredOrders.toString(),
            valueClassName: 'text-success-600 dark:text-success-400',
            to: q('/admin/marketing/orders?status=DELIVERED'),
          },
          {
            label: 'CPA',
            value: money.fxRateMissing ? NO_FX_RATE_LABEL : money.fmt(metrics.cpa),
            // Thresholds are in ₦, so colour from the ₦ CPA whatever the display currency.
            valueClassName: money.fxRateMissing ? 'text-app-fg-muted' : cpaColorClass(metrics.cpaBase ?? metrics.cpa),
            to: '/admin/marketing/expenses',
          },
          {
            label: 'True ROAS',
            value: money.fxRateMissing ? NO_FX_RATE_LABEL : `${metrics.trueRoas.toFixed(2)}x`,
            valueClassName: metrics.trueRoas >= 2 ? 'text-success-600 dark:text-success-400' : metrics.trueRoas >= 1 ? 'text-warning-600 dark:text-warning-400' : 'text-danger-600 dark:text-danger-400',
            to: '/admin/marketing/overview',
          },
          {
            label: 'Delivery Rate',
            value: `${dr.toFixed(1)}%`,
            valueClassName: deliveryRateColorClass(dr),
            to: q('/admin/marketing/orders?status=DELIVERED'),
          },
          {
            label: 'Confirmation Rate',
            value: `${cr.toFixed(1)}%`,
            valueClassName: confirmationRateColorClass(cr),
            to: q('/admin/marketing/orders?status=CONFIRMED'),
          },
          {
            label: 'Cart Abandonment',
            value: abandonedCartCount.toString(),
            valueClassName: 'text-amber-600 dark:text-amber-400',
            title: 'Captured carts not yet recovered (browsing + dropped off)',
            to: q('/admin/marketing/orders?fromCart=1'),
          },
          {
            // Carry-over only: orders delivered this period but generated in a
            // prior month. Display-only; excluded from DR above.
            label: carryOverTileLabel(startDate, endDate),
            value: (metrics.deliveredThisMonth ?? 0).toString(),
            valueClassName: 'text-success-600 dark:text-success-400',
            title: 'Carry-over delivered: orders delivered this period but generated in a prior month. Does not affect Delivery Rate.',
          },
          {
            label: 'Ad Spend',
            value: money.fxRateMissing ? NO_FX_RATE_LABEL : money.fmt(metrics.approvedSpend ?? metrics.totalSpend),
            valueClassName: money.fxRateMissing ? 'text-app-fg-muted' : 'text-app-fg',
            to: '/admin/marketing/expenses',
            title: money.fxRateMissing
              ? `No FX rate for ${money.code}, so naira ad spend can't be shown in ${money.code}.`
              : (metrics.pendingSpend ?? 0) > 0
                ? `Approved ad spend (basis for CPA/ROAS). Pending unapproved: ${money.fmt(metrics.pendingSpend ?? 0)}`
                : 'Approved ad spend (basis for CPA/ROAS)',
          },
        ]}
      />
      <FunnelBreakdownModal
        open={breakdownOpen}
        onClose={() => setBreakdownOpen(false)}
        title="Order Breakdown"
        description="How the total is calculated"
        lines={[
          { label: 'Funnel orders', value: funnelTotal },
          { label: 'Delivered cart orders', value: cartGraduatedDelivered },
          { label: 'Total', value: totalOrders, bold: true },
        ]}
      />
    </>
  );
}

function MarketingPerformanceSummary({ metrics, naira, cartOrdersCounts, marketingStatusCounts }: { metrics: DashboardData['metrics']; naira: (amount: number) => string; cartOrdersCounts?: Record<string, number>; marketingStatusCounts?: Record<string, number> }) {
  const cartGraduatedDelivered = (cartOrdersCounts?.['DELIVERED'] ?? 0) + (cartOrdersCounts?.['REMITTED'] ?? 0);
  const funnelTotal = marketingStatusCounts
    ? Object.entries(marketingStatusCounts).filter(([k]) => k !== 'DELETED').reduce((s, [, n]) => s + n, 0)
    : metrics.totalOrders;
  const funnelDelivered = marketingStatusCounts
    ? (marketingStatusCounts['DELIVERED'] ?? 0) + (marketingStatusCounts['REMITTED'] ?? 0)
    : metrics.deliveredOrders;
  const totalOrders = funnelTotal + cartGraduatedDelivered;
  const deliveredOrders = funnelDelivered + cartGraduatedDelivered;
  const confirmedOrders = marketingStatusCounts
    ? (marketingStatusCounts['CONFIRMED'] ?? 0) + (marketingStatusCounts['AGENT_ASSIGNED'] ?? 0) +
      (marketingStatusCounts['DISPATCHED'] ?? 0) + (marketingStatusCounts['IN_TRANSIT'] ?? 0) +
      funnelDelivered + cartGraduatedDelivered
    : metrics.confirmedOrders + cartGraduatedDelivered;
  const cr = totalOrders > 0 ? (confirmedOrders / totalOrders) * 100 : 0;
  return (
    <div className="card">
      <h2 className="text-lg font-semibold text-app-fg mb-4">Performance Summary</h2>
      <div className="space-y-3">
        <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Total Orders</span><span className="text-sm font-medium text-app-fg">{totalOrders}</span></div>
        <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Delivered</span><span className="text-sm font-medium text-success-600 dark:text-success-400">{deliveredOrders}</span></div>
        <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Confirmed</span><span className="text-sm font-medium text-success-600 dark:text-success-400">{Math.max(0, confirmedOrders - deliveredOrders)}</span></div>
        <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Conf. Rate</span><span className="text-sm font-medium text-app-fg">{cr.toFixed(1)}%</span></div>
        <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Delivered Revenue</span><ConvertedRevenue className="text-sm font-medium text-app-fg" amount={metrics.deliveredRevenue} byCurrency={metrics.deliveredRevenueByCurrency} unconverted={metrics.unconvertedRevenueByCurrency} currencyCode={metrics.currencyCode} /></div>
      </div>
    </div>
  );
}

function MarketingDashboard({
  data,
  role,
  naira,
  userId,
  isMarketingTeamSupervisor = false,
  filters,
}: {
  data: DashboardPageData;
  role: string;
  naira: (amount: number, opts?: Parameters<typeof formatNaira>[1]) => string;
  userId?: string;
  isMarketingTeamSupervisor?: boolean;
  filters?: { startDate: string; endDate: string; periodAllTime?: boolean };
}) {
  const isHeadOfMarketing = role === 'HEAD_OF_MARKETING';
  const showsTeamManagementCard = isHeadOfMarketing || isMarketingTeamSupervisor;
  // HoM + MB-supervisors both get the personal/team toggle. HoM may also run
  // ads — "My Performance" shows their own orders (zero when they haven't).
  const showsPersonalToggle = isHeadOfMarketing || isMarketingTeamSupervisor;
  const showsSupervisorLayout = isHeadOfMarketing || isMarketingTeamSupervisor;
  const deletedCount = (data.orderCounts as Record<string, number>)['DELETED'] ?? 0;
  const [viewTab, setViewTab] = useState<'personal' | 'team'>('team');

  // MB-Supervisor with personal/team toggle
  if (showsPersonalToggle) {
    return (
      <>
        <FilterPills
          variant="tab"
          options={[
            { label: 'My Team', value: 'team' },
            { label: 'My Performance', value: 'personal' },
          ]}
          value={viewTab}
          onChange={(v) => setViewTab(v as 'personal' | 'team')}
        />

        <DashboardSupervisorMetricsSection fallback={<OverviewStatStripSkeleton count={11} />}>
          {(teamMetrics, personalMetrics, abandonedCartCount, cartOrdersCounts, marketingStatusCounts) => {
            const isPersonal = viewTab === 'personal';
            const active = isPersonal ? (personalMetrics ?? teamMetrics) : teamMetrics;
            return <MarketingMetricsStrip metrics={active} naira={(a) => naira(a)} abandonedCartCount={isPersonal ? 0 : abandonedCartCount} cartOrdersCounts={isPersonal ? undefined : cartOrdersCounts} marketingStatusCounts={isPersonal ? undefined : marketingStatusCounts} mediaBuyerId={isPersonal ? userId : undefined} startDate={filters?.startDate} endDate={filters?.endDate} />;
          }}
        </DashboardSupervisorMetricsSection>

        {viewTab === 'team' && (
          <div className="card">
            <h2 className="text-lg font-semibold text-app-fg mb-2">Team Management</h2>
            <p className="text-sm text-app-fg-muted mb-4">
              Monitor your team's performance. Metrics above aggregate across every buyer you supervise on this branch.
            </p>
            <div className="flex flex-wrap gap-2">
              <Link to="/admin/marketing/overview" prefetch="intent" className="btn-primary btn-sm">Live Activities</Link>
              <Link to="/admin/marketing/team" prefetch="intent" className="btn-secondary btn-sm">Team Analysis</Link>
              <Link to="/admin/marketing/leaderboard" prefetch="intent" className="btn-secondary btn-sm">Leaderboard</Link>
            </div>
          </div>
        )}

        <DashboardSupervisorMetricsSection fallback={<DualCardSkeleton />}>
          {(teamMetrics, personalMetrics, _abandonedCartCount, cartOrdersCounts, marketingStatusCounts) => {
            const isPersonal = viewTab === 'personal';
            const active = isPersonal ? (personalMetrics ?? teamMetrics) : teamMetrics;
            return (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <MarketingPerformanceSummary metrics={active} naira={(a) => naira(a)} cartOrdersCounts={isPersonal ? undefined : cartOrdersCounts} marketingStatusCounts={isPersonal ? undefined : marketingStatusCounts} />
                <QuickActionsCard role={role} unprocessed={0} />
              </div>
            );
          }}
        </DashboardSupervisorMetricsSection>
      </>
    );
  }

  // HoM: single branch-wide view with team management card (no personal toggle)
  if (isHeadOfMarketing) {
    return (
      <>
        <DashboardMetricsSection fallback={<OverviewStatStripSkeleton count={11} />}>
          {(metrics, abandonedCartCount, cartOrdersCounts, marketingStatusCounts) => <MarketingMetricsStrip metrics={metrics} naira={(a) => naira(a)} abandonedCartCount={abandonedCartCount} cartOrdersCounts={cartOrdersCounts} marketingStatusCounts={marketingStatusCounts} startDate={filters?.startDate} endDate={filters?.endDate} />}
        </DashboardMetricsSection>

        <div className="card">
          <h2 className="text-lg font-semibold text-app-fg mb-2">Team Management</h2>
          <p className="text-sm text-app-fg-muted mb-4">
            Branch-wide performance. Metrics above aggregate across all media buyers in your branch.
          </p>
          <div className="flex flex-wrap gap-2">
            <Link to="/admin/marketing/overview" prefetch="intent" className="btn-primary btn-sm">Live Activities</Link>
            <Link to="/admin/marketing/team" prefetch="intent" className="btn-secondary btn-sm">Team Analysis</Link>
            <Link to="/admin/marketing/funding" prefetch="intent" className="btn-secondary btn-sm">Funding</Link>
            <Link to="/admin/marketing/expenses" prefetch="intent" className="btn-secondary btn-sm">Ad spend</Link>
            <Link to="/admin/marketing/leaderboard" prefetch="intent" className="btn-secondary btn-sm">Leaderboard</Link>
          </div>
        </div>

        <DashboardMetricsSection fallback={<DualCardSkeleton />}>
          {(metrics, _abandonedCartCount, cartOrdersCounts, marketingStatusCounts) => (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              <MarketingPerformanceSummary metrics={metrics} naira={(a) => naira(a)} cartOrdersCounts={cartOrdersCounts} marketingStatusCounts={marketingStatusCounts} />
              <QuickActionsCard role={role} unprocessed={0} />
            </div>
          )}
        </DashboardMetricsSection>
      </>
    );
  }

  // Non-supervisor MB: original layout
  return (
    <>
      <DashboardMetricsSection fallback={<OverviewStatStripSkeleton count={11} />}>
        {(metrics, abandonedCartCount, cartOrdersCounts, marketingStatusCounts) => <MarketingMetricsStrip metrics={metrics} naira={(a) => naira(a)} abandonedCartCount={abandonedCartCount} cartOrdersCounts={cartOrdersCounts} marketingStatusCounts={marketingStatusCounts} startDate={filters?.startDate} endDate={filters?.endDate} />}
      </DashboardMetricsSection>

      {showsTeamManagementCard && (
        <div className="card">
          <h2 className="text-lg font-semibold text-app-fg mb-2">Team Management</h2>
          <p className="text-sm text-app-fg-muted mb-4">
            Manage media buyers and monitor team performance.
          </p>
          <div className="flex flex-wrap gap-2">
            <Link to="/admin/marketing/overview" prefetch="intent" className="btn-primary btn-sm">Live Activities</Link>
            <Link to="/admin/marketing/team" prefetch="intent" className="btn-secondary btn-sm">Team Analysis</Link>
            {role === 'HEAD_OF_MARKETING' && (
              <>
                <Link to="/admin/marketing/funding" prefetch="intent" className="btn-secondary btn-sm">Funding</Link>
                <Link to="/admin/marketing/expenses" prefetch="intent" className="btn-secondary btn-sm">Ad spend</Link>
              </>
            )}
            <Link to="/admin/marketing/leaderboard" prefetch="intent" className="btn-secondary btn-sm">Leaderboard</Link>
          </div>
        </div>
      )}

      <DashboardMetricsSection fallback={<DualCardSkeleton />}>
        {(metrics, _abandonedCartCount, cartOrdersCounts, marketingStatusCounts) => (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <MarketingPerformanceSummary metrics={metrics} naira={(a) => naira(a)} cartOrdersCounts={cartOrdersCounts} marketingStatusCounts={marketingStatusCounts} />
            <QuickActionsCard role={role} unprocessed={0} />
          </div>
        )}
      </DashboardMetricsSection>
    </>
  );
}

// ── Finance Dashboard ────────────────────────────────────

function FinanceDashboard({ data, naira }: { data: DashboardPageData; naira: (amount: number, opts?: Parameters<typeof formatNaira>[1]) => string }) {
  return (
    <>
      <DashboardProfitSection fallback={<OverviewStatStripSkeleton count={4} />}>
        {(profit) => {
          const totalCosts = profit.landedCost + profit.deliveryFee + profit.adSpend + profit.commission + profit.fulfillmentCost + profit.operationalLoss;
          return (
            <>
              <OverviewStatStrip
                mobileGrid
                items={[
                  { label: 'Revenue', value: naira(Math.round(profit.revenue)), valueClassName: 'text-app-fg' },
                  {
                    label: 'True Profit',
                    value: naira(Math.round(profit.trueProfit)),
                    valueClassName:
                      profit.trueProfit >= 0 ? 'text-success-600 dark:text-success-400' : 'text-danger-600 dark:text-danger-400',
                  },
                  {
                    label: 'Net Margin',
                    value: `${profit.margin.toFixed(1)}%`,
                    valueClassName:
                      profit.margin >= 20
                        ? 'text-success-600 dark:text-success-400'
                        : profit.margin > 0
                          ? 'text-warning-600 dark:text-warning-400'
                          : 'text-danger-600 dark:text-danger-400',
                  },
                  { label: 'Total Costs', value: naira(Math.round(totalCosts)), valueClassName: 'text-danger-600 dark:text-danger-400' },
                ]}
              />

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-6">
                <div className="card">
                  <h2 className="text-lg font-semibold text-app-fg mb-4">Cost Breakdown</h2>
                  <div className="space-y-3">
                    <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Landed COGS</span><span className="text-sm font-medium text-app-fg">{naira(Math.round(profit.landedCost))}</span></div>
                    <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Delivery Fees</span><span className="text-sm font-medium text-app-fg">{naira(Math.round(profit.deliveryFee))}</span></div>
                    <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Ad Spend</span><span className="text-sm font-medium text-app-fg">{naira(Math.round(profit.adSpend))}</span></div>
                    <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Commission</span><span className="text-sm font-medium text-app-fg">{naira(Math.round(profit.commission))}</span></div>
                    <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Fulfillment</span><span className="text-sm font-medium text-app-fg">{naira(Math.round(profit.fulfillmentCost))}</span></div>
                    <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Operational Loss</span><span className="text-sm font-medium text-app-fg">{naira(Math.round(profit.operationalLoss))}</span></div>
                    <div className="pt-2 border-t border-app-border flex justify-between">
                      <span className="text-sm font-semibold text-app-fg">True Profit</span>
                      <span className={`text-sm font-bold ${profit.trueProfit >= 0 ? 'text-success-600 dark:text-success-400' : 'text-danger-600 dark:text-danger-400'}`}>
                        {naira(Math.round(profit.trueProfit))}
                      </span>
                    </div>
                  </div>
                </div>
                <QuickActionsCard role="FINANCE_OFFICER" unprocessed={0} />
              </div>
            </>
          );
        }}
      </DashboardProfitSection>
    </>
  );
}

// ── Logistics Dashboard ──────────────────────────────────

function LogisticsDashboard({ data, role }: { data: DashboardPageData; role: string }) {
  const counts = data.orderCounts as Record<string, number>;
  const confirmed = counts['CONFIRMED'] ?? 0;
  const allocated = counts['AGENT_ASSIGNED'] ?? 0;
  const dispatched = counts['DISPATCHED'] ?? 0;
  const inTransit = counts['IN_TRANSIT'] ?? 0;
  const delivered = (counts['DELIVERED'] ?? 0) + (counts['REMITTED'] ?? 0);

  return (
    <>
      <OverviewStatStrip
        mobileGrid
        tileClassName="min-w-[6rem]"
        items={[
          {
            label: 'Awaiting logistics assignment',
            value: confirmed.toString(),
            valueClassName: confirmed > 10 ? 'text-danger-600 dark:text-danger-400' : confirmed > 0 ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg',
          },
          { label: 'Agent assigned', value: allocated.toString(), valueClassName: 'text-app-fg' },
          { label: 'Dispatched', value: dispatched.toString(), valueClassName: 'text-warning-600 dark:text-warning-400' },
          { label: 'In Transit', value: inTransit.toString(), valueClassName: 'text-app-fg' },
          { label: 'Delivered', value: delivered.toString(), valueClassName: 'text-success-600 dark:text-success-400' },
        ]}
      />

      {confirmed > 0 && (
        <div className="card border-warning-200 dark:border-warning-700/50">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-lg bg-warning-50 dark:bg-warning-700/20 flex items-center justify-center shrink-0">
                <svg className="w-5 h-5 text-warning-600 dark:text-warning-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
                </svg>
              </div>
              <div>
                <h3 className="text-sm font-semibold text-app-fg">
                  {confirmed} {confirmed === 1 ? 'order' : 'orders'} awaiting logistics assignment
                </h3>
                <p className="text-sm text-app-fg-muted">
                  Confirmed orders need a logistics location assignment before dispatch.
                </p>
              </div>
            </div>
            <Link to="/admin/logistics/orders" prefetch="intent" className="btn-primary btn-sm shrink-0">
              Assign
            </Link>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="card">
          <h2 className="text-lg font-semibold text-app-fg mb-4">Delivery Pipeline</h2>
          <div className="space-y-3">
            <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Awaiting logistics assignment</span><span className={`text-sm font-medium ${confirmed > 0 ? 'text-warning-600 dark:text-warning-400' : ''}`}>{confirmed}</span></div>
            <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Ready for dispatch</span><span className="text-sm font-medium">{allocated}</span></div>
            <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Active Deliveries</span><span className="text-sm font-medium">{inTransit}</span></div>
            <div className="flex justify-between"><span className="text-sm text-app-fg-muted">Returns Queue</span><span className="text-sm font-medium text-danger-600 dark:text-danger-400">{counts['RETURNED'] ?? 0}</span></div>
          </div>
        </div>
        <QuickActionsCard role={role} unprocessed={0} />
      </div>
    </>
  );
}

// ── Warehouse Dashboard ──────────────────────────────────

function WarehouseDashboard({ data }: { data: DashboardPageData }) {
  const [breakdownModal, setBreakdownModal] = useState<'totalBreakdown' | 'totalDelivered' | null>(null);

  // Use the same computation as SuperAdmin TOTAL ORDERS strip.
  // totalOrdersCounts = onlyGraduateNonMarketing (marketing at all statuses + others only DELIVERED/REMITTED).
  // Follow-up + cart counts come from the secondary context (separate tables).
  const tSc = data.totalOrdersCounts ?? data.orderCounts;
  const mktSc = data.funnelCounts ?? {};
  const offSc = data.offlineOrdersCounts ?? {};
  const dfuSc = data.dfuCounts ?? {};

  const sumExcludeDeleted = (sc: Record<string, number>) =>
    Object.entries(sc).filter(([k]) => k !== 'DELETED' && k !== 'CANCELLED').reduce((s, [, n]) => s + (n || 0), 0);
  const sumStatus = (sc: Record<string, number>, ...keys: string[]) =>
    keys.reduce((s, k) => s + (sc[k] ?? 0), 0);

  return (
    <>
      <DashboardTotalProductsSection fallback={<OverviewStatStripSkeleton count={4} />}>
        {(totalProducts) => (
          <DashboardFollowUpSection fallback={<OverviewStatStripSkeleton count={4} />}>
            {(followUpCounts) => (
              <DashboardCartOrdersSection fallback={<OverviewStatStripSkeleton count={4} />}>
                {(cartOrdersCounts) => {
                  const followUpSc = followUpCounts as Record<string, number>;
                  const cartSc = cartOrdersCounts as Record<string, number>;

                  const catFunnel = sumExcludeDeleted(mktSc);
                  const delFunnel = sumStatus(mktSc, 'DELIVERED', 'REMITTED');
                  const delOffline = sumStatus(offSc, 'DELIVERED', 'REMITTED');
                  const delFollowUp = sumStatus(followUpSc, 'DELIVERED', 'REMITTED');
                  const delCart = sumStatus(cartSc, 'DELIVERED', 'REMITTED');
                  const delDfu = sumStatus(dfuSc, 'DELIVERED', 'REMITTED');

                  // Total = funnel full pipeline + offline/followup/cart/dfu delivered only
                  const computedTotal = catFunnel + delOffline + delFollowUp + delCart + delDfu;
                  const computedDelivered = delFunnel + delOffline + delFollowUp + delCart + delDfu;

                  return (
                    <>
                      <OverviewStatStrip
                        mobileGrid
                        items={[
                          { label: 'Products', value: totalProducts.toString(), valueClassName: 'text-app-fg' },
                          {
                            label: <span className="flex items-center">Total Orders<FunnelInfoIcon onClick={() => setBreakdownModal('totalBreakdown')} /></span>,
                            value: computedTotal,
                            valueClassName: 'text-app-fg',
                          },
                          {
                            label: <span className="flex items-center">Delivered<FunnelInfoIcon onClick={() => setBreakdownModal('totalDelivered')} /></span>,
                            value: computedDelivered,
                            valueClassName: 'text-success-600 dark:text-success-400',
                          },
                          {
                            label: 'Remitted',
                            value: sumStatus(mktSc, 'REMITTED') + sumStatus(offSc, 'REMITTED') + sumStatus(followUpSc, 'REMITTED') + sumStatus(cartSc, 'REMITTED') + sumStatus(dfuSc, 'REMITTED'),
                            valueClassName: 'text-green-600 dark:text-green-400',
                          },
                          {
                            label: 'Returns',
                            value: ((tSc['RETURNED'] ?? 0)).toString(),
                            valueClassName: 'text-danger-600 dark:text-danger-400',
                          },
                        ]}
                      />
                      <FunnelBreakdownModal
                        open={breakdownModal === 'totalBreakdown'}
                        onClose={() => setBreakdownModal(null)}
                        title="Total Orders: Breakdown"
                        description="Funnel shows full pipeline. All other categories count delivered orders only toward the total."
                        lines={[
                          { label: 'Funnel Orders', value: catFunnel },
                          { label: 'Offline Orders (delivered only)', value: delOffline, muted: true },
                          { label: 'Follow-Up Orders (delivered only)', value: delFollowUp, muted: true },
                          { label: 'Cart Orders (delivered only)', value: delCart, muted: true },
                          { label: 'Delivered Follow-Up (delivered only)', value: delDfu, muted: true },
                          { label: 'Total', value: computedTotal, bold: true },
                        ]}
                      />
                      <FunnelBreakdownModal
                        open={breakdownModal === 'totalDelivered'}
                        onClose={() => setBreakdownModal(null)}
                        title="Total Delivered: Breakdown"
                        description="Delivered orders across all categories."
                        lines={[
                          { label: 'Funnel Orders', value: delFunnel },
                          { label: 'Offline Orders', value: delOffline },
                          { label: 'Follow-Up Orders', value: delFollowUp },
                          { label: 'Cart Orders', value: delCart },
                          { label: 'Delivered Follow-Up', value: delDfu },
                          { label: 'Total Delivered', value: computedDelivered, bold: true },
                        ]}
                      />
                    </>
                  );
                }}
              </DashboardCartOrdersSection>
            )}
          </DashboardFollowUpSection>
        )}
      </DashboardTotalProductsSection>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div className="card">
          <h2 className="text-lg font-semibold text-app-fg mb-2">Inventory Management</h2>
          <p className="text-sm text-app-fg-muted mb-4">
            Monitor stock levels, process intakes, and manage transfers.
          </p>
          <div className="flex gap-2">
            <Link to="/admin/inventory" prefetch="intent" className="btn-primary btn-sm">View Inventory</Link>
            <Link to="/admin/transfers" prefetch="intent" className="btn-secondary btn-sm">Transfers</Link>
            <Link to="/admin/inventory" prefetch="intent" className="btn-secondary btn-sm">Reconciliation</Link>
          </div>
        </div>
        <QuickActionsCard role="STOCK_MANAGER" unprocessed={0} />
      </div>
    </>
  );
}

// ── HR Dashboard ─────────────────────────────────────────

function HRDashboard({ naira }: { naira: (amount: number, opts?: Parameters<typeof formatNaira>[1]) => string }) {
  return (
    <DashboardHRSection fallback={<OverviewStatStripSkeleton count={4} />}>
      {({ payoutSummary: summary, totalUsers: total }) => {
        const draftTotal = Number(summary['DRAFT']?.total ?? 0);
        const approvedTotal = Number(summary['APPROVED']?.total ?? 0);
        const paidTotal = Number(summary['PAID']?.total ?? 0);

        return (
          <>
            <OverviewStatStrip
              mobileGrid
              items={[
                {
                  label: 'Draft Payouts',
                  value: naira(draftTotal),
                  valueClassName: draftTotal > 0 ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg',
                },
                { label: 'Approved', value: naira(approvedTotal), valueClassName: 'text-app-fg' },
                { label: 'Paid', value: naira(paidTotal), valueClassName: 'text-success-600 dark:text-success-400' },
                { label: 'Staff', value: total.toString(), valueClassName: 'text-app-fg' },
              ]}
            />

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 mt-6">
              <div className="card">
                <h2 className="text-lg font-semibold text-app-fg mb-2">Payroll Actions</h2>
                <p className="text-sm text-app-fg-muted mb-4">
                  Generate payouts, manage commission plans, and process adjustments.
                </p>
                <div className="flex gap-2">
                  <Link to="/hr/payroll" prefetch="intent" className="btn-primary btn-sm">HR & Payroll</Link>
                  <Link to="/hr/users" prefetch="intent" className="btn-secondary btn-sm">Staff Directory</Link>
                </div>
              </div>

              {draftTotal > 0 && (
                <div className="card border-warning-200 dark:border-warning-700/50">
                  <div className="flex items-start gap-3">
                    <div className="w-10 h-10 rounded-lg bg-warning-50 dark:bg-warning-700/20 flex items-center justify-center shrink-0">
                      <svg className="w-5 h-5 text-warning-600 dark:text-warning-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" />
                      </svg>
                    </div>
                    <div>
                      <h3 className="text-sm font-semibold text-app-fg">Pending Approval</h3>
                      <p className="text-sm text-app-fg-muted mt-1">
                        {summary['DRAFT']?.count ?? 0} draft payouts totaling {naira(draftTotal)} awaiting review.
                      </p>
                      <Link to="/hr/payroll" prefetch="intent" className="text-sm text-brand-500 hover:text-brand-600 font-medium mt-2 inline-block">
                        Review payouts →
                      </Link>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </>
        );
      }}
    </DashboardHRSection>
  );
}

// ── Shared Components ────────────────────────────────────

function RecentOrdersCard({ orders }: { orders: DashboardData['recentOrders'] }) {
  return (
    <div className="card">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold text-app-fg">Recent Orders</h2>
        <Link to="/admin/sales/orders" prefetch="intent" className="text-sm text-brand-500 hover:text-brand-600 font-medium">View All</Link>
      </div>
      {orders.length > 0 ? (
        <div className="space-y-2">
          {orders.map((order) => (
            <Link
              key={order.id}
              to={`/admin/orders/${order.id}`}
              prefetch="intent"
              className="flex items-center justify-between p-3 rounded-lg hover:bg-app-hover/50 transition-colors"
            >
              <div className="min-w-0 flex-1">
                <p className="font-medium text-app-fg truncate">{order.customerName}</p>
                <p className="text-sm text-app-fg-muted">
                  {formatOrderTimestampShort(order.createdAt)}
                </p>
              </div>
              <div className="flex items-center gap-3 ml-3">
                {order.totalAmount && (
                  <span className="text-sm font-medium text-app-fg">
                    {formatNaira(Number(order.totalAmount))}
                  </span>
                )}
                <OrderStatusBadge status={order.status} />
              </div>
            </Link>
          ))}
        </div>
      ) : (
        <div className="flex items-center justify-center h-32 text-app-fg-muted text-sm">No orders yet</div>
      )}
    </div>
  );
}

function QuickActionsCard({ role, unprocessed }: { role: string; unprocessed: number }) {
  const actions = getQuickActions(role, unprocessed);
  return (
    <div className="card">
      <h2 className="text-lg font-semibold text-app-fg mb-4">Quick Actions</h2>
      <div className="space-y-2">
        {actions.map((action) => (
          // Drop-in BranchScopedLink — for admin-class users (the only role that
          // currently lands `Add Staff` here) the modal never fires, but if a
          // future quick action targets a branch-scoped route this guards it.
          <BranchScopedLink
            key={action.href}
            to={action.href}
            actionLabel={action.label.toLowerCase()}
            prefetch="intent"
            className="flex items-center gap-3 p-3 rounded-lg hover:bg-app-hover/50 transition-colors"
          >
            <div className={`w-9 h-9 rounded-lg ${action.bg} flex items-center justify-center`}>
              <ActionIcon type={action.icon} />
            </div>
            <div>
              <p className="text-sm font-medium text-app-fg">{action.label}</p>
              <p className="text-sm text-app-fg-muted">{action.description}</p>
            </div>
          </BranchScopedLink>
        ))}
      </div>
    </div>
  );
}

function getQuickActions(role: string, unprocessed: number) {
  const common = [
    { href: '/admin/sales/orders', label: 'View Orders', description: unprocessed > 0 ? `${unprocessed} unprocessed` : 'All orders', icon: 'orders', bg: 'bg-warning-50 dark:bg-warning-700/20 text-warning-600 dark:text-warning-400' },
  ];

  switch (role) {
    case 'SUPER_ADMIN':
    case 'ADMIN':
      return [
        { href: '/admin/products/new', label: 'Add Product', description: 'Create a new product', icon: 'add', bg: 'bg-brand-50 dark:bg-brand-700/20 text-brand-600 dark:text-brand-400' },
        { href: '/hr/users/new', label: 'Add Staff', description: 'Invite a team member', icon: 'users', bg: 'bg-success-50 dark:bg-success-700/20 text-success-600 dark:text-success-400' },
        ...common,
        { href: '/admin/finance/overview', label: 'Finance', description: 'True profit reports', icon: 'revenue', bg: 'bg-info-50 dark:bg-info-700/20 text-info-600 dark:text-info-400' },
      ];
    case 'HEAD_OF_MARKETING':
    case 'MEDIA_BUYER':
      return [
        { href: '/admin/marketing/funding', label: 'Funding', description: 'Ledger & requests', icon: 'revenue', bg: 'bg-brand-50 dark:bg-brand-700/20 text-brand-600 dark:text-brand-400' },
        { href: '/admin/marketing/expenses', label: 'Ad spend', description: 'Log & approve spend', icon: 'revenue', bg: 'bg-info-50 dark:bg-info-700/20 text-info-600 dark:text-info-400' },
        { href: '/admin/marketing/forms', label: 'Forms', description: 'Manage forms', icon: 'orders', bg: 'bg-app-hover text-app-fg-muted' },
      ];
    case 'CS_CLOSER':
      return [
        // Not the Live Queue: closers lack cs.team.overview.view and landed on "unauthorized".
        { href: '/admin/sales/orders?status=CS_ASSIGNED', label: 'To call', description: unprocessed > 0 ? `${unprocessed} waiting for a first call` : 'Nothing waiting', icon: 'pending', bg: 'bg-warning-50 dark:bg-warning-700/20 text-warning-600 dark:text-warning-400' },
        { href: '/admin/sales/orders', label: 'My Orders', description: 'Orders assigned to you', icon: 'orders', bg: 'bg-brand-50 dark:bg-brand-700/20 text-brand-600 dark:text-brand-400' },
        { href: '/admin/sales/leaderboard', label: 'Leaderboard', description: 'See your ranking', icon: 'revenue', bg: 'bg-info-50 dark:bg-info-700/20 text-info-600 dark:text-info-400' },
      ];
    case 'FINANCE_OFFICER':
      return [
        { href: '/admin/finance/overview', label: 'Finance', description: 'Profit & invoices', icon: 'revenue', bg: 'bg-brand-50 dark:bg-brand-700/20 text-brand-600 dark:text-brand-400' },
        ...common,
      ];
    case 'STOCK_MANAGER':
      return [
        { href: '/admin/inventory', label: 'Inventory', description: 'Stock levels', icon: 'products', bg: 'bg-brand-50 dark:bg-brand-700/20 text-brand-600 dark:text-brand-400' },
        { href: '/admin/transfers', label: 'Transfers', description: 'Stock transfers', icon: 'orders', bg: 'bg-info-50 dark:bg-info-700/20 text-info-600 dark:text-info-400' },
        { href: '/admin/inventory', label: 'Reconciliation', description: 'Resolve stock mismatches', icon: 'pending', bg: 'bg-danger-50 dark:bg-danger-700/20 text-danger-600 dark:text-danger-400' },
      ];
    default:
      return [
        ...common,
        { href: '/admin/settings', label: 'Settings', description: 'Account settings', icon: 'settings', bg: 'bg-app-hover text-app-fg-muted' },
      ];
  }
}

function StatIcon({ type }: { type: string }) {
  const icons: Record<string, string> = {
    orders: 'M9 12h3.75M9 15h3.75M9 18h3.75m3 .75H18a2.25 2.25 0 002.25-2.25V6.108c0-1.135-.845-2.098-1.976-2.192a48.424 48.424 0 00-1.123-.08m-5.801 0c-.065.21-.1.433-.1.664 0 .414.336.75.75.75h4.5a.75.75 0 00.75-.75 2.25 2.25 0 00-.1-.664m-5.8 0A2.251 2.251 0 0113.5 2.25H15a2.25 2.25 0 012.15 1.586m-5.8 0c-.376.023-.75.05-1.124.08C9.095 4.01 8.25 4.973 8.25 6.108V8.25m0 0H4.875c-.621 0-1.125.504-1.125 1.125v11.25c0 .621.504 1.125 1.125 1.125h9.75c.621 0 1.125-.504 1.125-1.125V9.375c0-.621-.504-1.125-1.125-1.125H8.25z',
    pending: 'M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z',
    products: 'M21 7.5l-9-5.25L3 7.5m18 0l-9 5.25m9-5.25v9l-9 5.25M3 7.5l9 5.25M3 7.5v9l9 5.25m0-9v9',
    users: 'M15 19.128a9.38 9.38 0 002.625.372 9.337 9.337 0 004.121-.952 4.125 4.125 0 00-7.533-2.493M15 19.128v-.003c0-1.113-.285-2.16-.786-3.07M15 19.128v.106A12.318 12.318 0 018.624 21c-2.331 0-4.512-.645-6.374-1.766l-.001-.109a6.375 6.375 0 0111.964-3.07M12 6.375a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zm8.25 2.25a2.625 2.625 0 11-5.25 0 2.625 2.625 0 015.25 0z',
    revenue: 'M2.25 18.75a60.07 60.07 0 0115.797 2.101c.727.198 1.453-.342 1.453-1.096V18.75M3.75 4.5v.75A.75.75 0 013 6h-.75m0 0v-.375c0-.621.504-1.125 1.125-1.125H20.25M2.25 6v9m18-10.5v.75c0 .414.336.75.75.75h.75m-1.5-1.5h.375c.621 0 1.125.504 1.125 1.125v9.75c0 .621-.504 1.125-1.125 1.125h-.375m1.5-1.5H21a.75.75 0 00-.75.75v.75m0 0H3.75m0 0h-.375a1.125 1.125 0 01-1.125-1.125V15m1.5 1.5v-.75A.75.75 0 003 15h-.75M15 10.5a3 3 0 11-6 0 3 3 0 016 0zm3 0h.008v.008H18V10.5zm-12 0h.008v.008H6V10.5z',
    profit: 'M12 6v12m-3-2.818l.879.659c1.171.879 3.07.879 4.242 0 1.172-.879 1.172-2.303 0-3.182C13.536 12.219 12.768 12 12 12c-.725 0-1.45-.22-2.003-.659-1.106-.879-1.106-2.303 0-3.182s2.9-.879 4.006 0l.415.33M21 12a9 9 0 11-18 0 9 9 0 0118 0z',
    margin: 'M3 13.125C3 12.504 3.504 12 4.125 12h2.25c.621 0 1.125.504 1.125 1.125v6.75C7.5 20.496 6.996 21 6.375 21h-2.25A1.125 1.125 0 013 19.875v-6.75zM9.75 8.625c0-.621.504-1.125 1.125-1.125h2.25c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V8.625zM16.5 4.125c0-.621.504-1.125 1.125-1.125h2.25C20.496 3 21 3.504 21 4.125v15.75c0 .621-.504 1.125-1.125 1.125h-2.25a1.125 1.125 0 01-1.125-1.125V4.125z',
    roas: 'M2.25 18L9 11.25l4.306 4.307a11.95 11.95 0 015.814-5.519l2.74-1.22m0 0l-5.94-2.28m5.94 2.28l-2.28 5.941',
    add: 'M12 4.5v15m7.5-7.5h-15',
    settings: 'M9.594 3.94c.09-.542.56-.94 1.11-.94h2.593c.55 0 1.02.398 1.11.94l.213 1.281c.063.374.313.686.645.87.074.04.147.083.22.127.324.196.72.257 1.075.124l1.217-.456a1.125 1.125 0 011.37.49l1.296 2.247a1.125 1.125 0 01-.26 1.431l-1.003.827c-.293.24-.438.613-.431.992a6.759 6.759 0 010 .255c-.007.378.138.75.43.99l1.005.828c.424.35.534.954.26 1.43l-1.298 2.247a1.125 1.125 0 01-1.369.491l-1.217-.456c-.355-.133-.75-.072-1.076.124a6.57 6.57 0 01-.22.128c-.331.183-.581.495-.644.869l-.213 1.28c-.09.543-.56.941-1.11.941h-2.594c-.55 0-1.02-.398-1.11-.94l-.213-1.281c-.062-.374-.312-.686-.644-.87a6.52 6.52 0 01-.22-.127c-.325-.196-.72-.257-1.076-.124l-1.217.456a1.125 1.125 0 01-1.369-.49l-1.297-2.247a1.125 1.125 0 01.26-1.431l1.004-.827c.292-.24.437-.613.43-.992a6.932 6.932 0 010-.255c.007-.378-.138-.75-.43-.99l-1.004-.828a1.125 1.125 0 01-.26-1.43l1.297-2.247a1.125 1.125 0 011.37-.491l1.216.456c.356.133.751.072 1.076-.124.072-.044.146-.087.22-.128.332-.183.582-.495.644-.869l.214-1.281z',
  };

  const path = icons[type] ?? icons['orders'];
  return (
    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d={path} />
    </svg>
  );
}

function ActionIcon({ type }: { type: string }) {
  return <StatIcon type={type} />;
}

// ── Follow-Up stat strip ────────────────────────────────────
function FollowUpDashboardStrip({ showUnassigned = true, filters }: { showUnassigned?: boolean; filters?: { startDate: string; endDate: string; periodAllTime?: boolean } }) {
  function followUpLink(extra?: Record<string, string>): string {
    const params = new URLSearchParams();
    params.set('view', 'orders');
    if (filters?.periodAllTime) {
      params.set('period', 'all_time');
    } else {
      if (filters?.startDate) params.set('startDate', filters.startDate);
      if (filters?.endDate) params.set('endDate', filters.endDate);
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) params.set(k, v);
    }
    return `/admin/cs/follow-up?${params.toString()}`;
  }
  return (
    <DashboardFollowUpSection fallback={<OverviewStatStripSkeleton count={showUnassigned ? 6 : 5} />}>
      {(sc) => {
        const unassigned = sc['UNPROCESSED'] ?? 0;
        const assigned = sc['CS_ASSIGNED'] ?? 0;
        const engaged = sc['CS_ENGAGED'] ?? 0;
        const confirmed =
          (sc['CONFIRMED'] ?? 0) +
          (sc['AGENT_ASSIGNED'] ?? 0) +
          (sc['DISPATCHED'] ?? 0) +
          (sc['IN_TRANSIT'] ?? 0);
        const delivered = (sc['DELIVERED'] ?? 0) + (sc['REMITTED'] ?? 0);
        const total = Object.entries(sc).filter(([k]) => k !== 'DELETED').reduce((s, [, n]) => s + (n || 0), 0);
        return (
          <div>
            <h2 className="text-xs font-semibold text-app-fg-muted uppercase tracking-wider mb-3">
              Follow-Up Orders
            </h2>
            <OverviewStatStrip
              mobileGrid
              tileClassName="!py-2.5"
              items={[
                {
                  label: 'Total',
                  value: total,
                  valueClassName: 'text-app-fg',
                  to: followUpLink(),
                },
                ...(showUnassigned ? [{
                  label: 'Unassigned',
                  value: unassigned,
                  valueClassName: 'text-warning-600 dark:text-warning-400',
                  to: followUpLink({ status: 'UNPROCESSED' }),
                }] : []),
                {
                  label: 'Assigned',
                  value: assigned,
                  valueClassName: 'text-info-600 dark:text-info-400',
                  to: followUpLink({ status: 'CS_ASSIGNED' }),
                },
                {
                  label: 'Unconfirmed',
                  value: engaged,
                  valueClassName: 'text-cyan-600 dark:text-cyan-400',
                  to: followUpLink({ status: 'CS_ENGAGED' }),
                },
                {
                  label: 'Confirmed',
                  value: confirmed,
                  valueClassName: 'text-brand-600 dark:text-brand-400',
                  to: followUpLink({ status: 'CONFIRMED' }),
                },
                {
                  label: 'Delivered',
                  value: delivered,
                  valueClassName: 'text-success-600 dark:text-success-400',
                  to: followUpLink({ status: 'DELIVERED' }),
                },
                {
                  label: 'CR',
                  value: `${total > 0 ? ((confirmed + delivered) / total * 100).toFixed(1) : '0.0'}%`,
                  valueClassName: confirmationRateColorClass(total > 0 ? (confirmed + delivered) / total * 100 : 0),
                },
                {
                  label: 'DR',
                  value: `${total > 0 ? (delivered / total * 100).toFixed(1) : '0.0'}%`,
                  valueClassName: deliveryRateColorClass(total > 0 ? delivered / total * 100 : 0),
                },
              ]}
            />
          </div>
        );
      }}
    </DashboardFollowUpSection>
  );
}

// ── Cart Orders stat strip ───────────────────────────────────
function CartOrdersDashboardStrip({ showUnassigned = true, filters }: { showUnassigned?: boolean; filters?: { startDate: string; endDate: string; periodAllTime?: boolean } }) {
  function cartOrdersLink(extra?: Record<string, string>): string {
    const params = new URLSearchParams();
    if (filters?.periodAllTime) {
      params.set('period', 'all_time');
    } else {
      if (filters?.startDate) params.set('startDate', filters.startDate);
      if (filters?.endDate) params.set('endDate', filters.endDate);
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) params.set(k, v);
    }
    const qs = params.toString();
    return qs ? `/admin/sales/cart-orders?${qs}` : '/admin/sales/cart-orders';
  }
  return (
    <DashboardCartOrdersSection fallback={<OverviewStatStripSkeleton count={showUnassigned ? 6 : 5} />}>
      {(sc) => {
        const unassigned = sc['UNPROCESSED'] ?? 0;
        const assigned = sc['CS_ASSIGNED'] ?? 0;
        const engaged = sc['CS_ENGAGED'] ?? 0;
        const confirmed =
          (sc['CONFIRMED'] ?? 0) +
          (sc['AGENT_ASSIGNED'] ?? 0) +
          (sc['DISPATCHED'] ?? 0) +
          (sc['IN_TRANSIT'] ?? 0);
        const delivered = (sc['DELIVERED'] ?? 0) + (sc['REMITTED'] ?? 0);
        const total = Object.entries(sc).filter(([k]) => k !== 'DELETED').reduce((s, [, n]) => s + (n || 0), 0);
        return (
          <div>
            <h2 className="text-xs font-semibold text-app-fg-muted uppercase tracking-wider mb-3">
              Cart Orders
            </h2>
            <OverviewStatStrip
              mobileGrid
              tileClassName="!py-2.5"
              items={[
                {
                  label: 'Total',
                  value: total,
                  valueClassName: 'text-app-fg',
                  to: cartOrdersLink(),
                },
                ...(showUnassigned ? [{
                  label: 'Unassigned',
                  value: unassigned,
                  valueClassName: 'text-warning-600 dark:text-warning-400',
                  to: cartOrdersLink({ status: 'UNPROCESSED' }),
                }] : []),
                {
                  label: 'Assigned',
                  value: assigned,
                  valueClassName: 'text-info-600 dark:text-info-400',
                  to: cartOrdersLink({ status: 'CS_ASSIGNED' }),
                },
                {
                  label: 'Unconfirmed',
                  value: engaged,
                  valueClassName: 'text-cyan-600 dark:text-cyan-400',
                  to: cartOrdersLink({ status: 'CS_ENGAGED' }),
                },
                {
                  label: 'Confirmed',
                  value: confirmed,
                  valueClassName: 'text-brand-600 dark:text-brand-400',
                  to: cartOrdersLink({ status: 'CONFIRMED' }),
                },
                {
                  label: 'Delivered',
                  value: delivered,
                  valueClassName: 'text-success-600 dark:text-success-400',
                  to: cartOrdersLink({ status: 'DELIVERED' }),
                },
                {
                  label: 'CR',
                  value: `${total > 0 ? ((confirmed + delivered) / total * 100).toFixed(1) : '0.0'}%`,
                  valueClassName: confirmationRateColorClass(total > 0 ? (confirmed + delivered) / total * 100 : 0),
                },
                {
                  label: 'DR',
                  value: `${total > 0 ? (delivered / total * 100).toFixed(1) : '0.0'}%`,
                  valueClassName: deliveryRateColorClass(total > 0 ? delivered / total * 100 : 0),
                },
              ]}
            />
          </div>
        );
      }}
    </DashboardCartOrdersSection>
  );
}

// ── Delivered Follow-Up stat strip ─────────────────────────────
function DeliveredFollowUpDashboardStrip({ filters }: { filters?: { startDate: string; endDate: string; periodAllTime?: boolean } }) {
  function dfuLink(extra?: Record<string, string>): string {
    const params = new URLSearchParams();
    if (filters?.periodAllTime) {
      params.set('period', 'all_time');
    } else {
      if (filters?.startDate) params.set('startDate', filters.startDate);
      if (filters?.endDate) params.set('endDate', filters.endDate);
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) params.set(k, v);
    }
    const qs = params.toString();
    return `/admin/sales/delivered-follow-up${qs ? `?${qs}` : ''}`;
  }
  return (
    <DashboardDeliveredFollowUpSection fallback={<OverviewStatStripSkeleton count={5} />}>
      {(sc) => {
        const total = Object.entries(sc).filter(([k]) => k !== 'DELETED').reduce((s, [, n]) => s + (n || 0), 0);
        const unassigned = sc['UNPROCESSED'] ?? 0;
        const assigned = sc['CS_ASSIGNED'] ?? 0;
        const engaged = sc['CS_ENGAGED'] ?? 0;
        const confirmed =
          (sc['CONFIRMED'] ?? 0) +
          (sc['AGENT_ASSIGNED'] ?? 0) +
          (sc['DISPATCHED'] ?? 0) +
          (sc['IN_TRANSIT'] ?? 0);
        const delivered = (sc['DELIVERED'] ?? 0) + (sc['REMITTED'] ?? 0);
        const cr = total > 0 ? ((confirmed + delivered) / total) * 100 : 0;
        const dr = total > 0 ? (delivered / total) * 100 : 0;
        return (
          <div>
            <h2 className="text-xs font-semibold text-app-fg-muted uppercase tracking-wider mb-3">
              Delivered Follow-Up
            </h2>
            <OverviewStatStrip
              mobileGrid
              tileClassName="min-w-[6rem]"
              items={[
                { label: 'Total', value: total, valueClassName: 'text-app-fg', to: dfuLink() },
                { label: 'Unassigned', value: unassigned, valueClassName: unassigned > 0 ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg', to: dfuLink({ status: 'UNPROCESSED' }) },
                { label: 'Assigned', value: assigned, valueClassName: 'text-info-600 dark:text-info-400', to: dfuLink({ status: 'CS_ASSIGNED' }) },
                { label: 'Unconfirmed', value: engaged, valueClassName: 'text-cyan-600 dark:text-cyan-400', to: dfuLink({ status: 'CS_ENGAGED' }) },
                { label: 'Confirmed', value: confirmed, valueClassName: 'text-brand-600 dark:text-brand-400', to: dfuLink({ status: 'CONFIRMED' }) },
                { label: 'Delivered', value: delivered, valueClassName: 'text-success-600 dark:text-success-400', to: dfuLink({ status: 'DELIVERED' }) },
                { label: 'CR', value: `${cr.toFixed(1)}%`, valueClassName: confirmationRateColorClass(cr) },
                { label: 'DR', value: `${dr.toFixed(1)}%`, valueClassName: deliveryRateColorClass(dr) },
              ]}
            />
          </div>
        );
      }}
    </DashboardDeliveredFollowUpSection>
  );
}

// ── Total Orders — combined strip across all pipelines ──────
function TotalOrdersInfoIcon({ onClick }: { onClick: () => void }) {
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

/** TOTAL ORDERS tiles that open a per-pipeline breakdown. One status each, so every
 *  pipeline's list filters to exactly the orders the tile counted. */
const TOTAL_STRIP_STATUS_TILES = {
  UNPROCESSED: 'Unassigned',
  CS_ASSIGNED: 'Assigned',
  CS_ENGAGED: 'Unconfirmed',
} as const;
type TotalStripStatus = keyof typeof TOTAL_STRIP_STATUS_TILES;

function TotalOrdersStrip({
  orderCounts,
  offlineStatusCounts,
  offlineCount,
  link,
}: {
  orderCounts: Record<string, number>;
  offlineStatusCounts: Record<string, number>;
  offlineCount: number;
  /** Builds a list URL carrying the dashboard's dates and team (see `dashboardLink`). */
  link: (base: string, extra?: Record<string, string>) => string;
}) {
  const [breakdownModal, setBreakdownModal] = useState<'total' | 'delivered' | TotalStripStatus | null>(null);
  const { bundle } = useDashboardSecondary();
  const fuSc = bundle?.followUpCounts ?? {};
  const cartSc = bundle?.cartOrdersCounts ?? {};
  const dfuSc = bundle?.deliveredFollowUpCounts ?? {};
  const offSc = offlineStatusCounts;

  // orderCounts already includes offline (from the orders table).
  // Follow-up, cart, and delivered follow-up are separate — add them.
  const sumStatus = (key: string) => {
    const orders = (orderCounts[key] ?? 0); // funnel + offline combined
    const fu = fuSc[key] ?? 0;
    const cart = cartSc[key] ?? 0;
    const dfu = dfuSc[key] ?? 0;
    return orders + fu + cart + dfu;
  };

  // Per-category breakdown — defined first so `total` can use it
  const sumExcludeDeleted = (sc: Record<string, number>) =>
    Object.entries(sc).filter(([k]) => k !== 'DELETED' && k !== 'CANCELLED').reduce((s, [, n]) => s + (n || 0), 0);

  const unassigned = sumStatus('UNPROCESSED');
  const assigned = sumStatus('CS_ASSIGNED');
  const engaged = sumStatus('CS_ENGAGED');
  const confirmed =
    sumStatus('CONFIRMED') +
    sumStatus('AGENT_ASSIGNED') +
    sumStatus('DISPATCHED') +
    sumStatus('IN_TRANSIT');
  const deliveredOnly = sumStatus('DELIVERED');
  const remitted = sumStatus('REMITTED');
  const delivered = deliveredOnly + remitted;
  const deleted = sumStatus('DELETED');
  // Total = all non-DELETED statuses across all sources (orderCounts + FU + cart + DFU)
  const total = sumExcludeDeleted(orderCounts) + sumExcludeDeleted(fuSc) + sumExcludeDeleted(cartSc) + sumExcludeDeleted(dfuSc);
  const confirmedAndBeyond = confirmed + delivered;
  const cr = total > 0 ? (confirmedAndBeyond / total) * 100 : 0;
  const dr = total > 0 ? (delivered / total) * 100 : 0;
  const funnelSc: Record<string, number> = {};
  for (const k of Object.keys(orderCounts)) {
    funnelSc[k] = (orderCounts[k] ?? 0) - (offSc[k] ?? 0);
  }
  const catFunnel = sumExcludeDeleted(funnelSc);
  const catOffline = sumExcludeDeleted(offSc);
  const catFollowUp = sumExcludeDeleted(fuSc);
  const catCart = sumExcludeDeleted(cartSc);
  const catDeliveredFollowUp = sumExcludeDeleted(dfuSc);

  const delFunnel = (funnelSc['DELIVERED'] ?? 0) + (funnelSc['REMITTED'] ?? 0);
  const delOffline = (offSc['DELIVERED'] ?? 0) + (offSc['REMITTED'] ?? 0);
  const delFollowUp = (fuSc['DELIVERED'] ?? 0) + (fuSc['REMITTED'] ?? 0);
  const delCart = (cartSc['DELIVERED'] ?? 0) + (cartSc['REMITTED'] ?? 0);
  const delDeliveredFollowUp = (dfuSc['DELIVERED'] ?? 0) + (dfuSc['REMITTED'] ?? 0);

  return (
    <div>
      <h2 className="text-xs font-semibold text-app-fg-muted uppercase tracking-wider mb-3">Total Orders</h2>
      <OverviewStatStrip
        mobileGrid
        tileClassName="min-w-[6rem]"
        items={[
          {
            label: <span className="flex items-center">Total<TotalOrdersInfoIcon onClick={() => setBreakdownModal('total')} /></span>,
            value: total,
            valueClassName: 'text-app-fg',
          },
          // These three span every pipeline (funnel, offline, follow-up, cart,
          // delivered follow-up), so tapping one shows where its orders are.
          { label: 'Unassigned', value: unassigned, valueClassName: unassigned > 0 ? 'text-warning-600 dark:text-warning-400' : 'text-app-fg', onClick: () => setBreakdownModal('UNPROCESSED') },
          { label: 'Assigned', value: assigned, valueClassName: 'text-info-600 dark:text-info-400', onClick: () => setBreakdownModal('CS_ASSIGNED') },
          { label: 'Unconfirmed', value: engaged, valueClassName: 'text-cyan-600 dark:text-cyan-400', onClick: () => setBreakdownModal('CS_ENGAGED') },
          { label: 'Confirmed', value: confirmed, valueClassName: 'text-brand-600 dark:text-brand-400' },
          {
            label: <span className="flex items-center">Delivered<TotalOrdersInfoIcon onClick={() => setBreakdownModal('delivered')} /></span>,
            value: deliveredOnly,
            valueClassName: 'text-success-600 dark:text-success-400',
          },
          { label: 'Remitted', value: remitted, valueClassName: 'text-green-600 dark:text-green-400' },
          { label: 'CR', value: `${cr.toFixed(1)}%`, valueClassName: confirmationRateColorClass(cr) },
          { label: 'DR', value: `${dr.toFixed(1)}%`, valueClassName: deliveryRateColorClass(dr) },
          { label: 'Deleted', value: deleted, valueClassName: 'text-danger-600 dark:text-danger-400' },
        ]}
      />
      <Modal open={breakdownModal === 'total'} onClose={() => setBreakdownModal(null)} maxWidth="max-w-sm" contentClassName="p-5">
        <h2 className="text-base font-semibold text-app-fg mb-1">Total Orders: Breakdown</h2>
        <p className="text-sm text-app-fg-muted mb-4">Combined total across all order pipelines.</p>
        <div className="space-y-0.5">
          {[
            { label: 'Funnel Orders', value: catFunnel },
            { label: 'Offline Orders', value: catOffline },
            { label: 'Follow-Up Orders', value: catFollowUp },
            { label: 'Cart Orders', value: catCart },
            { label: 'Delivered Follow-Up', value: catDeliveredFollowUp },
            { label: 'Total', value: total, bold: true },
          ].map((l, i) => (
            <div key={i} className={`flex items-center justify-between gap-4 py-1.5 ${l.bold ? 'font-semibold border-t border-app-border pt-2.5 mt-1' : ''}`}>
              <span className="text-sm text-app-fg">{l.label}</span>
              <span className="text-sm tabular-nums text-app-fg">{l.value.toLocaleString()}</span>
            </div>
          ))}
        </div>
      </Modal>
      <Modal open={breakdownModal === 'delivered'} onClose={() => setBreakdownModal(null)} maxWidth="max-w-sm" contentClassName="p-5">
        <h2 className="text-base font-semibold text-app-fg mb-1">Total Delivered: Breakdown</h2>
        <p className="text-sm text-app-fg-muted mb-4">Delivered orders across all pipelines.</p>
        <div className="space-y-0.5">
          {[
            { label: 'Funnel Orders', value: delFunnel },
            { label: 'Offline Orders', value: delOffline },
            { label: 'Follow-Up Orders', value: delFollowUp },
            { label: 'Cart Orders', value: delCart },
            { label: 'Delivered Follow-Up', value: delDeliveredFollowUp },
            { label: 'Total Delivered', value: delivered, bold: true },
          ].map((l, i) => (
            <div key={i} className={`flex items-center justify-between gap-4 py-1.5 ${l.bold ? 'font-semibold border-t border-app-border pt-2.5 mt-1' : ''}`}>
              <span className="text-sm text-app-fg">{l.label}</span>
              <span className="text-sm tabular-nums text-app-fg">{l.value.toLocaleString()}</span>
            </div>
          ))}
        </div>
      </Modal>
      {(() => {
        const status = breakdownModal && breakdownModal in TOTAL_STRIP_STATUS_TILES ? (breakdownModal as TotalStripStatus) : null;
        if (!status) return null;
        const rows = [
          { label: 'Funnel Orders', value: funnelSc[status] ?? 0, to: link('/admin/sales/orders', { status }) },
          { label: 'Offline Orders', value: offSc[status] ?? 0, to: link('/admin/sales/offline-orders', { status }) },
          { label: 'Follow-Up Orders', value: fuSc[status] ?? 0, to: link('/admin/cs/follow-up', { view: 'orders', status }) },
          { label: 'Cart Orders', value: cartSc[status] ?? 0, to: link('/admin/sales/cart-orders', { status }) },
          { label: 'Delivered Follow-Up', value: dfuSc[status] ?? 0, to: link('/admin/sales/delivered-follow-up', { status }) },
        ];
        return (
          <Modal open onClose={() => setBreakdownModal(null)} maxWidth="max-w-sm" contentClassName="p-5">
            <h2 className="text-base font-semibold text-app-fg mb-1">{TOTAL_STRIP_STATUS_TILES[status]}: Breakdown</h2>
            <p className="text-sm text-app-fg-muted mb-4">Tap a pipeline to see its orders.</p>
            <div className="space-y-0.5">
              {rows.map((r) =>
                r.value > 0 ? (
                  <Link key={r.label} to={r.to} prefetch="intent" className="flex items-center justify-between gap-4 py-1.5 text-sm text-brand-600 dark:text-brand-400 hover:underline">
                    <span>{r.label}</span>
                    <span className="tabular-nums">{r.value.toLocaleString()}</span>
                  </Link>
                ) : (
                  <div key={r.label} className="flex items-center justify-between gap-4 py-1.5 text-sm text-app-fg-muted">
                    <span>{r.label}</span>
                    <span className="tabular-nums">0</span>
                  </div>
                ),
              )}
              <div className="flex items-center justify-between gap-4 font-semibold border-t border-app-border pt-2.5 mt-1 text-sm text-app-fg">
                <span>Total</span>
                <span className="tabular-nums">{rows.reduce((s, r) => s + r.value, 0).toLocaleString()}</span>
              </div>
            </div>
          </Modal>
        );
      })()}
    </div>
  );
}
