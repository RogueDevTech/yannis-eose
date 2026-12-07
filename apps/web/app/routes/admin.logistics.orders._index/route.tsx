import { defer, json } from '@remix-run/node';
import type { LoaderFunctionArgs, ActionFunctionArgs, MetaFunction } from '@remix-run/node';
import { useLoaderData } from '@remix-run/react';
import { CachedAwait } from '~/components/ui/cached-await';
import { cachedClientLoader } from '~/lib/loader-cache';
import {
  apiRequest,
  BULK_ORDER_MUTATION_TIMEOUT_MS,
  getSessionCookie,
  parsePerPage,
  requirePermission,
  safeStatus,
  defaultThisMonthRange,
} from '~/lib/api.server';
import { extractApiErrorMessage } from '~/lib/api-error';
import { canViewAllBranches } from '~/lib/rbac';
import { usePageRefreshOnEvent, usePollingFallback } from '~/hooks/useSocket';
import { LogisticsOrdersPage } from '~/features/logistics/LogisticsOrdersPage';
import type { Order } from '~/features/orders/types';
import type { Location } from '~/features/logistics/types';

export const meta: MetaFunction = () => [
  { title: 'Logistics Orders — Yannis EOSE' },
];

/** Default page size for the logistics orders table — historical default is 40. The user
 *  can switch via `?perPage=`. Keeps 40 in the allowed set so the default URL works. */
const LOGISTICS_PAGE_SIZE_OPTIONS = [20, 40, 50, 100, 200, 500, 1000];
// Logistics is the middle-man between marketing/CS and delivery, so they need
// full-funnel visibility — including pre-confirmation orders (UNPROCESSED /
// CS_ASSIGNED / CS_ENGAGED) they can't act on yet but must be able to see and
// chase. Excludes only CANCELLED (legacy-deleted) and DELETED (soft-removed:
// including it would also drop the deletedAt filter server-side and pollute the
// working list with removed orders). Customer phones stay role-masked server-side
// regardless of status, so widening this does not expose raw PII (Pillar 2).
const LOGISTICS_STATUS_SCOPE = [
  'UNPROCESSED',
  'CS_ASSIGNED',
  'CS_ENGAGED',
  'CONFIRMED',
  'AGENT_ASSIGNED',
  'DISPATCHED',
  'IN_TRANSIT',
  'DELIVERED',
  'PARTIALLY_DELIVERED',
  'RETURNED',
  'RESTOCKED',
  'WRITTEN_OFF',
  'REMITTED',
] as const;

const defaultToday = defaultThisMonthRange;

export interface LogisticsOrder extends Order {
  logisticsLocationId?: string | null;
  riderId?: string | null;
  preferredDeliveryDate?: string | null;
  orderCategory?: 'funnel' | 'cart' | 'follow-up';
}

export async function loader({ request }: LoaderFunctionArgs) {
  const user = await requirePermission(request, 'logistics.read');
  const cookie = getSessionCookie(request);
  const url = new URL(request.url);
  // URL-driven page size — defaults to 40 (this page's historical default), allows
  // [20, 40, 50, 100]. The shared <Pagination> picker reads this from `?perPage=`.
  const { perPage: ORDERS_PER_PAGE } = parsePerPage(url.searchParams, {
    defaultPerPage: 100,
    allowed: LOGISTICS_PAGE_SIZE_OPTIONS,
  });

  const isTplManager = user.role === 'TPL_MANAGER';
  // Head-of-Logistics / org-wide viewers see orders across branches, so they get a
  // Branch column to tell rows apart. Single-branch logistics staff don't (every
  // row would show the same branch). Mirrors the API's canViewAllBranches gate.
  const canViewBranchColumn = canViewAllBranches(user);
  const branchFilter = url.searchParams.get('branch') || undefined;
  const userLocationFilter = url.searchParams.get('location') || undefined;
  // Session-wide currency scope still applies via the global country switcher
  // (ctx.effectiveCurrencyCodes). This per-page `?currency=` filter narrows WITHIN
  // that scope, so a multi-country logistics head can see all their countries and
  // switch to one currency at a time (mirrors the Marketing Orders currency filter).
  const currencyFilter = url.searchParams.get('currency') || undefined;
  const effectiveLogisticsLocationId =
    isTplManager && user.logisticsLocationId
      ? user.logisticsLocationId
      : userLocationFilter || undefined;

  const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10));
  const status = url.searchParams.get('status') || 'ALL';
  const isOverdueFilter = status === 'OVERDUE';
  const search = url.searchParams.get('search') || undefined;
  // Always send the full scope: the stat tiles count within it whichever tile is picked, so Total
  // Orders does not change when you click a tile. A single `status` still narrows the list (the API
  // ignores `statuses` when `status` is set).
  const scopedStatuses = [...LOGISTICS_STATUS_SCOPE];

  let startDate = url.searchParams.get('startDate') ?? undefined;
  let endDate = url.searchParams.get('endDate') ?? undefined;
  const period = url.searchParams.get('period') ?? undefined;
  const periodAllTime = period === 'all_time';
  if (!periodAllTime && !startDate && !endDate) {
    const def = defaultToday();
    startDate = def.startDate;
    endDate = def.endDate;
  }
  if (periodAllTime) {
    startDate = undefined;
    endDate = undefined;
  }

  // Unified bundle input — queries orders + cart_orders + follow_up_orders
  const bundleInput: Record<string, unknown> = {
    page,
    limit: ORDERS_PER_PAGE,
    // OVERDUE is not a real status — use scheduleKind filter instead
    status: (status === 'ALL' || isOverdueFilter) ? undefined : status,
    ...(scopedStatuses ? { statuses: scopedStatuses } : {}),
    ...(isOverdueFilter ? { scheduleKind: 'delivery_overdue' as const } : {}),
    search: search || undefined,
    sortBy: 'preferredDeliveryDate' as const,
    sortOrder: 'asc' as const,
    ...(startDate && { startDate }),
    ...(endDate && { endDate }),
    ...(effectiveLogisticsLocationId && { logisticsLocationId: effectiveLogisticsLocationId }),
    ...(branchFilter && { servicingBranchId: branchFilter }),
    ...(currencyFilter && { currencyCode: currencyFilter }),
  };
  const bundleInputEnc = encodeURIComponent(JSON.stringify(bundleInput));

  const logisticsOrdersShell = {
    filters: {
      startDate: startDate ?? '',
      endDate: endDate ?? '',
      periodAllTime,
    },
    page,
    limit: ORDERS_PER_PAGE,
    statusFilter: status,
    searchFilter: search ?? '',
    locationFilter: userLocationFilter ?? '',
    branchFilter: branchFilter ?? '',
    currencyFilter: currencyFilter ?? '',
    isTplManagerScoped: isTplManager && !!user.logisticsLocationId,
    canViewBranchColumn,
    canEditDeliveryDate: false,
    allocationOnDetailOnly: true,
    orderDetailBasePath: '/admin/orders',
    orderDetailFrom: 'logistics' as const,
    pageDescription:
      'Every order, with the delivery company it is assigned to and where it is.',
  };

  const pageData = (async () => {
    // Unified bundle: orders + cart_orders + follow_up_orders in one call.
    // Overdue count is a separate lightweight query (only the main orders table
    // has preferred_delivery_date, so overdue is already scoped there).
    const overdueCountInput: Record<string, unknown> = {
      page: 1,
      limit: 1,
      scheduleKind: 'delivery_overdue' as const,
      ...(scopedStatuses ? { statuses: scopedStatuses } : {}),
      ...(startDate && { startDate }),
      ...(endDate && { endDate }),
      ...(effectiveLogisticsLocationId && { logisticsLocationId: effectiveLogisticsLocationId }),
      ...(currencyFilter && { currencyCode: currencyFilter }),
    };
    const [bundleRes, overdueRes] = await Promise.all([
      apiRequest<unknown>(
        `/trpc/logistics.logisticsOrdersPageBundle?input=${bundleInputEnc}`,
        { method: 'GET', cookie },
      ),
      apiRequest<unknown>(
        `/trpc/orders.list?input=${encodeURIComponent(JSON.stringify(overdueCountInput))}`,
        { method: 'GET', cookie },
      ),
    ]);

    type BundleData = {
      orders: Array<LogisticsOrder & { orderCategory: 'funnel' | 'cart' | 'follow-up' }>;
      pagination: { total: number; totalPages: number };
      statusCounts: Record<string, number>;
      locations: Location[];
      branches: Array<{ id: string; name: string }>;
    };
    const bundleData = bundleRes.ok
      ? (bundleRes.data as { result?: { data?: BundleData } })?.result?.data
      : null;
    const listErrorMessage = !bundleRes.ok
      ? extractApiErrorMessage(bundleRes.data, 'Could not load logistics orders')
      : undefined;

    const ordersRaw = bundleData?.orders ?? [];
    const total = bundleData?.pagination?.total ?? 0;
    const totalPages = bundleData?.pagination?.totalPages ?? Math.ceil(total / ORDERS_PER_PAGE);
    const statusCounts = bundleData?.statusCounts ?? {};
    const locations = bundleData?.locations ?? [];
    const branches = bundleData?.branches ?? [];

    const placeholderOrders = ordersRaw.map((o) => ({
      ...o,
      // Fields required by Order interface but not returned by unified query
      customerPhoneDisplay: o.customerPhoneDisplay ?? '',
      assignedCsId: o.assignedCsId ?? null,
      locationName: '—',
      locationProviderName: null,
      riderName: '—',
    }));

    // Overdue count
    const overdueData = overdueRes.ok
      ? (overdueRes.data as { result?: { data?: { pagination?: { total?: number } } } })?.result?.data
      : null;
    statusCounts['__OVERDUE'] = overdueData?.pagination?.total ?? 0;

    return {
      orders: placeholderOrders,
      total,
      totalPages,
      page: logisticsOrdersShell.page,
      limit: logisticsOrdersShell.limit,
      statusFilter: logisticsOrdersShell.statusFilter,
      searchFilter: logisticsOrdersShell.searchFilter,
      locationFilter: logisticsOrdersShell.locationFilter,
      branchFilter: logisticsOrdersShell.branchFilter,
      currencyFilter: logisticsOrdersShell.currencyFilter,
      listErrorMessage,
      statusCounts,
      locations,
      branches,
      riders: [] as Array<{ id: string; name: string; logisticsLocationId: string | null }>,
      dailyCounts: undefined,
      filters: logisticsOrdersShell.filters,
      isTplManagerScoped: logisticsOrdersShell.isTplManagerScoped,
      canViewBranchColumn: logisticsOrdersShell.canViewBranchColumn,
      canEditDeliveryDate: logisticsOrdersShell.canEditDeliveryDate,
      allocationOnDetailOnly: logisticsOrdersShell.allocationOnDetailOnly,
      orderDetailBasePath: logisticsOrdersShell.orderDetailBasePath,
      orderDetailFrom: logisticsOrdersShell.orderDetailFrom,
      pageDescription: logisticsOrdersShell.pageDescription,
    };
  })();

  return defer({ logisticsOrdersShell, pageData });
}

export const clientLoader = cachedClientLoader;
clientLoader.hydrate = false;

export async function action({ request }: ActionFunctionArgs) {
  const cookie = getSessionCookie(request);
  if (!cookie) {
    return json({ success: false, error: 'Not authenticated' }, { status: 401 });
  }

  const formData = await request.formData();
  const intent = formData.get('intent')?.toString();

  if (intent === 'allocate') {
    await requirePermission(request, 'logistics.read');
    const orderId = formData.get('orderId')?.toString();
    const logisticsLocationId = formData.get('logisticsLocationId')?.toString();
    if (!orderId || !logisticsLocationId) {
      return json({ success: false, error: 'Order and logistics location are required' }, { status: 400 });
    }
    const res = await apiRequest<unknown>('/trpc/orders.transition', {
      method: 'POST',
      cookie,
      body: {
        orderId,
        newStatus: 'AGENT_ASSIGNED',
        metadata: { logisticsLocationId },
      },
    });
    if (!res.ok) {
      return json({ success: false, error: extractApiErrorMessage(res.data, 'Allocation failed') }, { status: safeStatus(res.status) });
    }
    return json({ success: true });
  }

  if (intent === 'bulkAllocate') {
    await requirePermission(request, 'orders.bulkTransition');
    const orderIds = JSON.parse((formData.get('orderIds') as string) ?? '[]') as string[];
    const logisticsLocationId = formData.get('logisticsLocationId')?.toString();
    if (!orderIds.length || !logisticsLocationId) {
      return json({ success: false, error: 'Select at least one order and a logistics location' }, { status: 400 });
    }
    const res = await apiRequest<{ result?: { data?: { succeeded: number; failed: number; results: Array<{ orderId: string; success: boolean; error?: string }> } } }>(
      '/trpc/orders.bulkTransition',
      {
        method: 'POST',
        cookie,
        body: {
          orderIds,
          newStatus: 'AGENT_ASSIGNED',
          metadata: { logisticsLocationId },
        },
        timeoutMs: BULK_ORDER_MUTATION_TIMEOUT_MS,
      },
    );
    if (!res.ok) {
      return json(
        {
          success: false,
          error: extractApiErrorMessage(res.data, 'Bulk allocation failed'),
          succeeded: 0,
          failed: orderIds.length,
          results: [],
        },
        { status: safeStatus(res.status) },
      );
    }
    const data = res.data?.result?.data;
    return json({
      success: true,
      succeeded: data?.succeeded ?? 0,
      failed: data?.failed ?? 0,
      results: data?.results ?? [],
    });
  }

  if (intent === 'transition') {
    await requirePermission(request, 'logistics.read');
    const orderId = formData.get('orderId')?.toString();
    const newStatus = formData.get('newStatus')?.toString()?.trim();
    if (!orderId || !newStatus) {
      return json({ success: false, error: 'Order and status are required' }, { status: 400 });
    }
    const metadata: Record<string, unknown> = {};
    const deliveryFeeAddOnStr = formData.get('deliveryFeeAddOn')?.toString();
    if (deliveryFeeAddOnStr !== undefined && deliveryFeeAddOnStr !== '') {
      const addOn = parseFloat(deliveryFeeAddOnStr);
      if (!Number.isNaN(addOn) && addOn >= 0) metadata.deliveryFeeAddOn = addOn;
    }
    const deliveryDiscountAmountStr = formData.get('deliveryDiscountAmount')?.toString();
    if (deliveryDiscountAmountStr !== undefined && deliveryDiscountAmountStr !== '') {
      const discount = parseFloat(deliveryDiscountAmountStr);
      if (!Number.isNaN(discount) && discount >= 0) metadata.deliveryDiscountAmount = discount;
    }
    const res = await apiRequest<unknown>('/trpc/orders.transition', {
      method: 'POST',
      cookie,
      body: {
        orderId,
        newStatus,
        metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
      },
    });
    if (!res.ok) {
      return json({ success: false, error: extractApiErrorMessage(res.data, 'Transition failed') }, { status: safeStatus(res.status) });
    }
    return json({ success: true });
  }

  if (intent === 'dispatch') {
    await requirePermission(request, 'logistics.read');
    const orderId = formData.get('orderId')?.toString();
    if (!orderId) {
      return json({ success: false, error: 'Order is required' }, { status: 400 });
    }
    const res = await apiRequest<unknown>('/trpc/orders.transition', {
      method: 'POST',
      cookie,
      body: {
        orderId,
        newStatus: 'DISPATCHED',
      },
    });
    if (!res.ok) {
      return json({ success: false, error: extractApiErrorMessage(res.data, 'Dispatch failed') }, { status: safeStatus(res.status) });
    }
    return json({ success: true });
  }

  if (intent === 'bulkDispatch') {
    await requirePermission(request, 'orders.bulkTransition');
    const orderIds = JSON.parse((formData.get('orderIds') as string) ?? '[]') as string[];
    if (!orderIds.length) {
      return json({ success: false, error: 'Select at least one order' }, { status: 400 });
    }
    const res = await apiRequest<{ result?: { data?: { succeeded: number; failed: number; results: Array<{ orderId: string; success: boolean; error?: string }> } } }>(
      '/trpc/orders.bulkTransition',
      {
        method: 'POST',
        cookie,
        body: {
          orderIds,
          newStatus: 'DISPATCHED',
        },
        timeoutMs: BULK_ORDER_MUTATION_TIMEOUT_MS,
      },
    );
    if (!res.ok) {
      return json(
        {
          success: false,
          error: extractApiErrorMessage(res.data, 'Bulk dispatch failed'),
          succeeded: 0,
          failed: orderIds.length,
          results: [],
        },
        { status: safeStatus(res.status) },
      );
    }
    const data = res.data?.result?.data;
    return json({
      success: true,
      succeeded: data?.succeeded ?? 0,
      failed: data?.failed ?? 0,
      results: data?.results ?? [],
    });
  }

  return json({ success: false, error: 'Unknown action' }, { status: 400 });
}

export default function LogisticsOrdersRoute() {
  const { logisticsOrdersShell, pageData } = useLoaderData<typeof loader>();
  usePageRefreshOnEvent(['order:new', 'order:status_changed']);
  usePollingFallback(30_000);
  return (
    <CachedAwait
      resolve={pageData}
      fallback={
        <LogisticsOrdersPage
          deferredLoading
          orders={[]}
          total={0}
          totalPages={1}
          listErrorMessage={undefined}
          statusCounts={{}}
          locations={[]}
          branches={[]}
          riders={[]}
          page={logisticsOrdersShell.page}
          limit={logisticsOrdersShell.limit}
          statusFilter={logisticsOrdersShell.statusFilter}
          searchFilter={logisticsOrdersShell.searchFilter}
          filters={logisticsOrdersShell.filters}
          isTplManagerScoped={logisticsOrdersShell.isTplManagerScoped}
          canViewBranchColumn={logisticsOrdersShell.canViewBranchColumn}
          canEditDeliveryDate={logisticsOrdersShell.canEditDeliveryDate}
          allocationOnDetailOnly={logisticsOrdersShell.allocationOnDetailOnly}
          orderDetailBasePath={logisticsOrdersShell.orderDetailBasePath}
          orderDetailFrom={logisticsOrdersShell.orderDetailFrom}
          pageDescription={logisticsOrdersShell.pageDescription}
        />
      }
      loaderShell={{ logisticsOrdersShell }}
      deferredKey="pageData"
    >
      {(data) => <LogisticsOrdersPage {...data} />}
    </CachedAwait>
  );
}
