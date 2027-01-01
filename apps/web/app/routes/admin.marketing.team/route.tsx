import { useLoaderData } from '@remix-run/react';
import { CachedAwait } from '~/components/ui/cached-await';
import { cachedClientLoader } from '~/lib/loader-cache';
import { defer, type LoaderFunctionArgs, MetaFunction } from '@remix-run/node';
import { apiRequest, getSessionCookie, requirePermissionOrRoles, redirectIfUnauthorized } from '~/lib/api.server';
import { matchesStaffStatus, parseStaffStatusParam } from '@yannis/shared';
import { MarketingTeamPage } from '~/features/marketing/MarketingTeamPage';
import { MarketingTeamLoadingShell } from '~/features/marketing/MarketingDeferredLoadingShells';
import type { FundingBalanceRow, MarketingTeamOverviewStats, MarketingSquadOverview } from '~/features/marketing/types';
import { buildLeaderboardInput, resolveMarketingDateFilters } from '~/lib/marketing-pages.server';
import { isAdminLevel } from '~/lib/rbac';

export const meta: MetaFunction = () => [
  { title: 'Team Analysis — Yannis EOSE' },
];

function toBalanceRows(users: Array<{ id: string; name: string; role: string }>): FundingBalanceRow[] {
  return users.map((u) => ({
    userId: u.id,
    name: u.name,
    role: u.role,
    totalReceived: '0',
    totalDistributed: '0',
    totalSpend: '0',
    balance: '0',
  }));
}

function rollupSquadOverview(
  team: {
    id: string;
    name: string;
    branchId: string;
    supervisorNames: string[];
    memberIds: string[];
  },
  membersById: Map<string, FundingBalanceRow>,
): MarketingSquadOverview {
  const members = team.memberIds
    .map((id) => membersById.get(id))
    .filter((m): m is FundingBalanceRow => !!m);

  let totalOrders = 0;
  let confirmedOrders = 0;
  let deliveredOrders = 0;
  let deliveredThisMonth = 0;
  let funnelOrders = 0;
  let totalAdSpend = 0;
  let deliveredRevenue = 0;
  let totalBalance = 0;
  let totalReceived = 0;
  let totalSpent = 0;
  let totalDistributed = 0;
  const profitScores: number[] = [];

  for (const m of members) {
    totalOrders += m.totalOrders ?? 0;
    // Fall back to totalOrders when a row predates the funnel split.
    funnelOrders += m.funnelOrders ?? m.totalOrders ?? 0;
    confirmedOrders += m.confirmedOrders ?? 0;
    deliveredOrders += m.deliveredOrders ?? 0;
    deliveredThisMonth += m.deliveredThisMonth ?? 0;
    totalAdSpend += m.adSpend ?? 0;
    deliveredRevenue += m.deliveredRevenue ?? 0;
    totalBalance += Number(m.balance) || 0;
    totalReceived += Number(m.totalReceived) || 0;
    totalSpent += Number(m.totalSpend) || 0;
    totalDistributed += Number(m.totalDistributed) || 0;
    if (m.profitabilityScore != null) profitScores.push(m.profitabilityScore);
  }

  return {
    id: team.id,
    name: team.name,
    branchId: team.branchId,
    supervisorNames: team.supervisorNames,
    memberIds: team.memberIds,
    memberCount: team.memberIds.length,
    totalOrders,
    confirmedOrders,
    deliveredOrders,
    deliveredThisMonth,
    confirmationRate: totalOrders > 0 ? (confirmedOrders / totalOrders) * 100 : null,
    deliveryRate: totalOrders > 0 ? (deliveredOrders / totalOrders) * 100 : null,
    totalAdSpend,
    avgCpa: totalOrders > 0 ? totalAdSpend / totalOrders : null,
    funnelOrders,
    funnelCpa: funnelOrders > 0 ? totalAdSpend / funnelOrders : null,
    deliveredRevenue,
    // Same formula as the API's trueRoas: ₦ delivered revenue / approved ad spend.
    roas: totalAdSpend > 0 ? deliveredRevenue / totalAdSpend : null,
    totalBalance,
    totalReceived,
    totalSpent,
    totalDistributed,
    profitabilityScore:
      profitScores.length > 0
        ? profitScores.reduce((a, b) => a + b, 0) / profitScores.length
        : null,
  };
}

function computeMarketingTeamOverview(
  teamMembers: FundingBalanceRow[],
  leaderboard: Array<{
    mediaBuyerId: string;
    totalSpend: number;
    totalOrders: number;
    confirmedOrders: number;
    deliveredOrders: number;
    deliveredThisMonth?: number;
    /** Front-end orders only — Funnel CPA's denominator. */
    funnelOrders?: number;
    /** ₦ delivered revenue (FX-converted). ROAS numerator. */
    deliveredRevenue?: number;
  }>,
): MarketingTeamOverviewStats {
  const mbMembers = teamMembers.filter((m) => m.role === 'MEDIA_BUYER');
  // All team members (MBs + HoMs) are "active" — only leaderboard entries
  // not in teamMembers are truly inactive/deactivated.
  const activeMemberIds = new Set(teamMembers.filter((m) => m.isActive !== false).map((m) => m.userId));

  const totals = leaderboard.reduce(
    (acc, entry) => {
      acc.totalOrders += entry.totalOrders;
      // Fall back to totalOrders so a leaderboard row predating the funnel
      // split doesn't silently drag the team Funnel CPA denominator down.
      acc.funnelOrders += entry.funnelOrders ?? entry.totalOrders;
      acc.confirmedOrders += entry.confirmedOrders;
      acc.deliveredOrders += entry.deliveredOrders;
      acc.totalAdSpend += entry.totalSpend;
      acc.totalDeliveredRevenue += entry.deliveredRevenue ?? 0;
      acc.totalCarryOver += entry.deliveredThisMonth ?? 0;
      if (activeMemberIds.has(entry.mediaBuyerId)) {
        acc.activeOrders += entry.totalOrders;
      } else {
        acc.inactiveOrders += entry.totalOrders;
      }
      return acc;
    },
    { totalOrders: 0, funnelOrders: 0, confirmedOrders: 0, deliveredOrders: 0, totalAdSpend: 0, totalDeliveredRevenue: 0, totalCarryOver: 0, activeOrders: 0, inactiveOrders: 0 },
  );

  const totalDisbursed = mbMembers.reduce((s, m) => s + Number(m.totalReceived), 0);
  const mbUnspentBalance = mbMembers.reduce((s, m) => s + Number(m.balance), 0);
  const totalExpenses = mbMembers.reduce((s, m) => s + Number(m.totalSpend), 0);

  return {
    teamMembers: mbMembers.length,
    totalOrders: totals.totalOrders,
    activeOrders: totals.activeOrders,
    inactiveOrders: totals.inactiveOrders,
    averageConfirmationRate:
      totals.totalOrders > 0 ? (totals.confirmedOrders / totals.totalOrders) * 100 : null,
    averageDeliveryRate:
      totals.totalOrders > 0 ? (totals.deliveredOrders / totals.totalOrders) * 100 : null,
    totalAdSpend: totals.totalAdSpend,
    totalExpenses,
    avgCpa: totals.totalOrders > 0 ? totals.totalAdSpend / totals.totalOrders : 0,
    // Team-level Funnel CPA: same ad spend over front-end orders only.
    funnelCpa: totals.funnelOrders > 0 ? totals.totalAdSpend / totals.funnelOrders : 0,
    funnelOrders: totals.funnelOrders,
    totalDeliveredRevenue: totals.totalDeliveredRevenue,
    // Team ROAS: summed ₦ revenue / summed approved ad spend (never an average of ratios).
    roas: totals.totalAdSpend > 0 ? totals.totalDeliveredRevenue / totals.totalAdSpend : null,
    totalDisbursed,
    mbUnspentBalance,
    mbCount: mbMembers.length,
    totalCarryOver: totals.totalCarryOver,
  };
}

export async function loader({ request }: LoaderFunctionArgs) {
  const user = await requirePermissionOrRoles(request, {
    roles: ['SUPER_ADMIN', 'ADMIN', 'HEAD_OF_MARKETING'],
    permission: 'marketing.teamOverview',
    orMarketingTeamSupervisorOnBranch: true,
  });
  const cookie = getSessionCookie(request);
  if (!cookie) throw new Response('Session cookie missing', { status: 401 });

  // Resolve URL date filters; defaults to current month so confirmation/delivery rates and
  // the "View orders" deep-link reflect the picked range.
  const url = new URL(request.url);
  const { startDate, endDate, periodAllTime, filters, leaderboardPeriod } = resolveMarketingDateFilters(url, 'today');
  const leaderboardInput = buildLeaderboardInput(startDate, endDate, periodAllTime);
  const teamShell = { dateFilters: filters, leaderboardPeriod };

  const pageData = (async () => {
  // One bundle endpoint replaces the original 4 parallel calls (and the optional
  // 2-call MB+HoM fallback when balances are empty). All four fans out in
  // parallel on the API side; the wire trip happens once.
  const bundleInput = encodeURIComponent(JSON.stringify(leaderboardInput));
  const bundleRes = await apiRequest<unknown>(
    `/trpc/marketing.teamPageBundle?input=${bundleInput}`,
    { method: 'GET', cookie },
  );
  redirectIfUnauthorized(bundleRes, new URL(request.url).pathname);

  type BundleData = {
    balances: FundingBalanceRow[];
    fundingSummary: { totalSent: string; totalCompleted: string; totalDisputed: string; sentCount: number; completedCount: number; disputedCount: number };
    leaderboard: LeaderboardEntry[];
    profitabilityConfig: { targetRoas: number; greenThreshold: number };
    usersFallback: Array<{ id: string; name: string; role: string }> | null;
    marketingTeams?: Array<{
      id: string;
      name: string;
      branchId: string;
      supervisorNames: string[];
      memberIds: string[];
    }>;
  };
  const bundle = bundleRes.ok
    ? ((bundleRes.data as { result?: { data?: BundleData } })?.result?.data ?? null)
    : null;

  const profitabilityConfig = bundle?.profitabilityConfig ?? { targetRoas: 3, greenThreshold: 2.5 };
  let teamMembers: FundingBalanceRow[] = bundle?.balances ?? [];
  const fundingSummary = bundle?.fundingSummary ?? { totalSent: '0', totalCompleted: '0', totalDisputed: '0', sentCount: 0, completedCount: 0, disputedCount: 0 };

  if (teamMembers.length === 0 && bundle?.usersFallback?.length) {
    const merged = [...bundle.usersFallback].sort((a, b) => a.name.localeCompare(b.name));
    teamMembers = toBalanceRows(merged);
  }

  type LeaderboardEntry = {
    mediaBuyerId: string;
    name: string;
    totalSpend: number;
    totalOrders: number;
    confirmedOrders: number;
    deliveredOrders: number;
    /** Carry-over delivered (by delivered_at). Display-only. */
    deliveredThisMonth?: number;
    deliveredRevenue: number;
    deliveredRevenueByCurrency?: Record<string, number>;
    unconvertedRevenueByCurrency?: Record<string, number>;
    confirmationRate: number;
    deliveryRate: number;
    cpa: number;
    /** Ad spend / funnel orders only. Sits beside `cpa`, never replaces it. */
    funnelCpa: number;
    /** Front-end order count — the Funnel CPA denominator. */
    funnelOrders: number;
    trueRoas: number;
    profitabilityScore: number | null;
  };
  const leaderboard: LeaderboardEntry[] = bundle?.leaderboard ?? [];

  // Team filter (`?teamId=`): the strip describes the same people as the table,
  // so picking a team leader shows that leader's report without mirroring.
  const teamIdParam = (url.searchParams.get('teamId') ?? '').trim();
  const marketingTeamsRaw = bundle?.marketingTeams ?? [];
  const selectedTeam = marketingTeamsRaw.find((t) => t.id === teamIdParam) ?? null;
  const selectedTeamMemberIds = selectedTeam ? new Set(selectedTeam.memberIds) : null;
  const overviewStats = computeMarketingTeamOverview(
    selectedTeamMemberIds ? teamMembers.filter((m) => selectedTeamMemberIds.has(m.userId)) : teamMembers,
    selectedTeamMemberIds ? leaderboard.filter((e) => selectedTeamMemberIds.has(e.mediaBuyerId)) : leaderboard,
  );
  const metricsByUser = new Map(
    leaderboard.map((e) => [
      e.mediaBuyerId,
      {
        adSpend: e.totalSpend,
        totalOrders: e.totalOrders,
        confirmedOrders: e.confirmedOrders,
        deliveredOrders: e.deliveredOrders,
        deliveredRevenue: e.deliveredRevenue,
        deliveredRevenueByCurrency: e.deliveredRevenueByCurrency,
        unconvertedRevenueByCurrency: e.unconvertedRevenueByCurrency,
        deliveredThisMonth: e.deliveredThisMonth,
        confirmationRate: e.confirmationRate,
        deliveryRate: e.deliveryRate,
        cpa: e.cpa,
        funnelCpa: e.funnelCpa,
        funnelOrders: e.funnelOrders,
        trueRoas: e.trueRoas,
        profitabilityScore: e.profitabilityScore,
      },
    ]),
  );

  const teamMemberIds = new Set(teamMembers.map((m) => m.userId));
  const teamMembersWithMetrics: FundingBalanceRow[] = teamMembers.map((m) => {
    const metrics = metricsByUser.get(m.userId);
    return metrics
      ? {
          ...m,
          userStatus: m.isActive === false ? ('INACTIVE' as const) : ('ACTIVE' as const),
          adSpend: metrics.adSpend,
          totalOrders: metrics.totalOrders,
          confirmedOrders: metrics.confirmedOrders,
          deliveredOrders: metrics.deliveredOrders,
          deliveredRevenue: metrics.deliveredRevenue,
          deliveredRevenueByCurrency: metrics.deliveredRevenueByCurrency,
          unconvertedRevenueByCurrency: metrics.unconvertedRevenueByCurrency,
          deliveredThisMonth: metrics.deliveredThisMonth,
          confirmationRate: metrics.confirmationRate,
          deliveryRate: metrics.deliveryRate,
          cpa: metrics.cpa,
          funnelCpa: metrics.funnelCpa,
          funnelOrders: metrics.funnelOrders,
          trueRoas: metrics.trueRoas,
          profitabilityScore: metrics.profitabilityScore,
        }
      : { ...m, userStatus: m.isActive === false ? ('INACTIVE' as const) : ('ACTIVE' as const) };
  });

  // Add inactive MBs with orders in the period as rows so their data is visible.
  const inactiveMbRows: FundingBalanceRow[] = leaderboard
    .filter((e) => !teamMemberIds.has(e.mediaBuyerId) && (e.totalOrders > 0 || e.totalSpend > 0))
    .map((e) => ({
      userId: e.mediaBuyerId,
      name: e.name,
      role: 'MEDIA_BUYER',
      userStatus: 'INACTIVE' as const,
      totalReceived: '0',
      totalDistributed: '0',
      totalSpend: '0',
      balance: '0',
      adSpend: e.totalSpend,
      totalOrders: e.totalOrders,
      confirmedOrders: e.confirmedOrders,
      deliveredOrders: e.deliveredOrders,
      deliveredRevenue: e.deliveredRevenue,
      deliveredRevenueByCurrency: e.deliveredRevenueByCurrency,
      unconvertedRevenueByCurrency: e.unconvertedRevenueByCurrency,
      deliveredThisMonth: e.deliveredThisMonth,
      confirmationRate: e.confirmationRate,
      deliveryRate: e.deliveryRate,
      cpa: e.cpa,
      funnelCpa: e.funnelCpa,
      funnelOrders: e.funnelOrders,
      trueRoas: e.trueRoas,
      profitabilityScore: e.profitabilityScore,
    }));
  teamMembersWithMetrics.push(...inactiveMbRows);

  // Staff filter (default Active). The overview strip above keeps every buyer,
  // active or not, so team totals stay whole whichever rows are listed.
  const staffStatus = parseStaffStatusParam(url.searchParams.get('staff'));
  const listedMembers = teamMembersWithMetrics.filter((m) =>
    matchesStaffStatus(m.userStatus !== 'INACTIVE', staffStatus),
  );

  const SORT_BY_VALUES = new Set([
    'name',
    'balance',
    'received',
    'spent',
    'adSpend',
    'orders',
    'confirm',
    'delivery',
    'cpa',
    'funnelCpa',
    'roas',
    'profitability',
  ]);
  const q = (url.searchParams.get('q') ?? '').trim();
  const qLower = q.toLowerCase();
  const sortByRaw = url.searchParams.get('sortBy') ?? 'name';
  const sortBy = SORT_BY_VALUES.has(sortByRaw) ? sortByRaw : 'name';
  const sortDirParam = url.searchParams.get('sortDir');
  const sortDir: 'asc' | 'desc' =
    sortDirParam === 'asc' || sortDirParam === 'desc'
      ? sortDirParam
      : sortBy === 'name'
        ? 'asc'
        : 'desc';

  const unfilteredCount = listedMembers.length;

  let afterSearch = listedMembers;
  if (selectedTeamMemberIds) {
    afterSearch = afterSearch.filter((m) => selectedTeamMemberIds.has(m.userId));
  }
  if (qLower.length > 0) {
    afterSearch = afterSearch.filter((m) => {
      const name = m.name.toLowerCase();
      const role = m.role.toLowerCase().replaceAll('_', ' ');
      if (name.includes(qLower) || m.role.toLowerCase().includes(qLower) || role.includes(qLower)) {
        return true;
      }
      return false;
    });
  }

  // Role priority: HoMs always appear first regardless of sort column.
  const rolePriority = (m: FundingBalanceRow) => m.role === 'HEAD_OF_MARKETING' ? 0 : 1;

  const sorted = [...afterSearch];
  if (sortBy === 'name') {
    sorted.sort((a, b) => {
      const rp = rolePriority(a) - rolePriority(b);
      if (rp !== 0) return rp;
      const c = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
      return sortDir === 'asc' ? c : -c;
    });
  } else {
    const num = (m: FundingBalanceRow) =>
      sortBy === 'balance'
        ? Number(m.balance)
        : sortBy === 'received'
          ? Number(m.totalReceived)
          : sortBy === 'spent'
            ? Number(m.totalSpend)
            : sortBy === 'adSpend'
              ? m.adSpend ?? 0
              : sortBy === 'orders'
                ? m.totalOrders ?? 0
                : sortBy === 'cpa'
                  ? m.cpa ?? 0
                  : sortBy === 'funnelCpa'
                    ? m.funnelCpa ?? 0
                    : 0;
    const rate = (m: FundingBalanceRow, k: 'confirmationRate' | 'deliveryRate') => m[k];
    sorted.sort((a, b) => {
      const rp = rolePriority(a) - rolePriority(b);
      if (rp !== 0) return rp;
      if (
        sortBy === 'balance' ||
        sortBy === 'received' ||
        sortBy === 'spent' ||
        sortBy === 'adSpend' ||
        sortBy === 'orders' ||
        sortBy === 'cpa' ||
        sortBy === 'funnelCpa'
      ) {
        return sortDir === 'asc' ? num(a) - num(b) : num(b) - num(a);
      }
      if (sortBy === 'profitability' || sortBy === 'roas') {
        // ROAS only exists with ad spend; buyers without spend sort last.
        const roasOf = (m: FundingBalanceRow) => ((m.adSpend ?? 0) > 0 ? (m.trueRoas ?? null) : null);
        const av = sortBy === 'roas' ? roasOf(a) : a.profitabilityScore;
        const bv = sortBy === 'roas' ? roasOf(b) : b.profitabilityScore;
        const aNull = av == null;
        const bNull = bv == null;
        if (aNull && bNull) return 0;
        if (aNull) return 1;
        if (bNull) return -1;
        return sortDir === 'asc' ? av - bv : bv - av;
      }
      const k = sortBy === 'confirm' ? 'confirmationRate' : 'deliveryRate';
      const av = rate(a, k);
      const bv = rate(b, k);
      const aNull = av == null;
      const bNull = bv == null;
      if (aNull && bNull) return 0;
      if (aNull) return 1;
      if (bNull) return -1;
      return sortDir === 'asc' ? av - bv : bv - av;
    });
  }

  const totalCount = sorted.length;

  // Full id+name list for the Media Buyer SearchableSelect — derived from the
  // pre-search set so the dropdown shows every team member, not just whoever
  // happens to match the current `q` search.
  const allMembersForFilter = listedMembers
    .map((m) => ({ id: m.userId, name: m.name }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  // Team card view is for branch-wide managers only (HoM + admin-class).
  // Marketing team supervisors stay on Listing.
  const canUseTeamView =
    user.role === 'HEAD_OF_MARKETING' || isAdminLevel(user);

  const membersById = new Map(teamMembersWithMetrics.map((m) => [m.userId, m]));
  const squadOverviews: MarketingSquadOverview[] = marketingTeamsRaw
    .map((t) => rollupSquadOverview(t, membersById))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  return {
    teamMembers: sorted,
    fundingSummary,
    dateFilters: filters,
    leaderboardPeriod,
    page: 1,
    totalPages: 1,
    limit: totalCount,
    totalCount,
    q,
    sortBy,
    sortDir,
    unfilteredCount,
    profitabilityConfig,
    overviewStats,
    allMembersForFilter,
    canUseTeamView,
    squadOverviews,
    selectedTeamId: selectedTeam?.id ?? null,
    selectedTeamName: selectedTeam?.name ?? null,
  };
  })();

  return defer({ teamShell, pageData });
}

export const clientLoader = cachedClientLoader;
clientLoader.hydrate = false;

export default function MarketingTeamRoute() {
  const { teamShell, pageData } = useLoaderData<typeof loader>();
  return (
    <CachedAwait resolve={pageData} fallback={<MarketingTeamLoadingShell dateFilters={teamShell.dateFilters} />}
      loaderShell={{ teamShell }}
      deferredKey="pageData"
    >
      {(data) => (
          <MarketingTeamPage
            teamMembers={data.teamMembers}
            fundingSummary={data.fundingSummary}
            dateFilters={data.dateFilters}
            leaderboardPeriod={data.leaderboardPeriod}
            page={data.page}
            totalPages={data.totalPages}
            limit={data.limit}
            totalCount={data.totalCount}
            q={data.q}
            sortBy={data.sortBy}
            sortDir={data.sortDir}
            unfilteredCount={data.unfilteredCount}
            profitabilityConfig={data.profitabilityConfig}
            overviewStats={data.overviewStats}
            allMembersForFilter={data.allMembersForFilter}
            canUseTeamView={data.canUseTeamView}
            squadOverviews={data.squadOverviews}
            selectedTeamId={data.selectedTeamId}
            selectedTeamName={data.selectedTeamName}
          />
        )}
    </CachedAwait>
  );
}
