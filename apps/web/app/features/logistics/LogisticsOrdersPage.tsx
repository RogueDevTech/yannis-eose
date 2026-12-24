import { Suspense, useState, useEffect, useMemo, useCallback } from 'react';
import { Await, Link, useFetcher, useSearchParams } from '@remix-run/react';
import { clipName } from '~/lib/clip-name';
import { Button } from '~/components/ui/button';
import { ConfirmActionModal } from '~/components/ui/confirm-action-modal';
import { Modal } from '~/components/ui/modal';
import { FunnelBreakdownModal } from '~/features/dashboard/funnel-breakdown';
import { DateFilterBar } from '~/components/ui/date-filter-bar';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import { PageRefreshButton } from '~/components/ui/page-refresh-button';
import { CompareButton } from '~/features/compare/CompareButton';
import { useFetcherToast } from '~/components/ui/toast';
import { CsCommentIcon, MobileCommentPreview } from '~/components/ui/cs-comment-icon';
import { OrderStatusBadge } from '~/components/ui/order-status-badge';
import { ORDER_TABLE_PANEL_CLASS } from '~/lib/order-table';
import { OrderIdBadge } from '~/components/ui/order-id-badge';
import { NairaPrice } from '~/components/ui/naira-price';
import { TableLoadingOverlay } from '~/components/ui/table-loading-overlay';
import { useLoaderRefetchBusy } from '~/hooks/use-loader-refetch-busy';
import { ModalFetcherInlineError, useFetcherActionSurface } from '~/hooks/use-fetcher-action-surface';
import { OverviewStatStrip } from '~/components/ui/overview-stat-strip';
import { FileUpload } from '~/components/ui/file-upload';
import { ASSET_FOLDERS } from '~/lib/object-storage';
import { orderDetailHref, type OrderDetailListFrom } from '~/lib/order-detail-return';
import { PageHeader } from '~/components/ui/page-header';
import { PageHeaderMobileTools } from '~/components/ui/page-header-mobile-tools';
import { FilterDismiss } from '~/components/ui/filter-dismiss';
import { ToolbarFiltersCollapsible } from '~/components/ui/toolbar-filters-collapsible';
import { DeferredError } from '~/components/ui/deferred-section';
import { OrdersChartViewShellSkeleton, StatValuePulse } from '~/components/ui/deferred-skeletons';
import { OrdersChartView } from '~/components/ui/orders-chart-view-lazy';
import { PageSearchControl } from '~/components/ui/page-search-control';
import { FormSelect } from '~/components/ui/form-select';
import { useCurrencySymbol, useCurrencyFilterOptions } from '~/contexts/currencies-catalog-context';
import { SearchableSelect } from '~/components/ui/searchable-select';
import { Spinner } from '~/components/ui/spinner';
import {
  CompactTable,
  CompactTableActions,
  type CompactTableColumn,
  type CompactTableMobileCardHelpers,
} from '~/components/ui/compact-table';
import { TableActionButton } from '~/components/ui/table-action-button';
import { Pagination } from '~/components/ui/pagination';
import { TextInput } from '~/components/ui/text-input';
import { formatStatus } from '~/features/shared/order-status';
import { formatOrderTimestamp } from '~/lib/format-date';
import type { Order } from '~/features/orders/types';
import type { Location } from './types';
import { LOGISTICS_ORDERS_PAGE_SIZE_OPTIONS } from '~/lib/page-size-options';

// Logistics can now see the full funnel (pre-confirmation included) so they can
// track/chase orders CS hasn't confirmed yet. The pre-confirmation options let
// them filter to those explicitly; they still can't act until CONFIRMED.
const LOGISTICS_STATUS_OPTIONS = ['ALL', 'UNPROCESSED', 'CS_ASSIGNED', 'CS_ENGAGED', 'CONFIRMED', 'AGENT_ASSIGNED', 'DISPATCHED', 'DELIVERED'] as const;

export interface LogisticsOrderRow extends Order {
  logisticsLocationId?: string | null;
  riderId?: string | null;
  deliveryNotes?: string | null;
  preferredDeliveryDate?: string | null;
  locationName: string;
  locationProviderName: string | null;
  riderName: string;
  servicingBranchId?: string | null;
  orderCategory?: 'funnel' | 'cart' | 'follow-up';
}

export interface RiderOption {
  id: string;
  name: string;
  logisticsLocationId: string | null;
}

/** Streamed after `orders.list` when using `deferredSecondary` (admin logistics + TPL orders). */
export type LogisticsOrdersDeferredSecondary = {
  statusCounts: Record<string, number>;
  locations: Location[];
  /** Legacy rider list for historical name lookup; dispatch no longer uses riders. */
  riders?: RiderOption[];
  /** TPL — scope-filtered allocate targets; omitted on admin (derived from `locations`). */
  allocatableLocations?: Location[];
};

interface LogisticsOrdersPageProps {
  orders: LogisticsOrderRow[];
  total: number;
  totalPages: number;
  page: number;
  limit: number;
  /** Omitted when `deferredSecondary` is used (admin logistics route). */
  statusCounts?: Record<string, number>;
  statusFilter?: string;
  searchFilter?: string;
  locationFilter?: string;
  branchFilter?: string;
  currencyFilter?: string;
  listErrorMessage?: string;
  /** Omitted when `deferredSecondary` is used. */
  locations?: Location[];
  branches?: Array<{ id: string; name: string }>;
  /** Stream counts + locations (+ optional riders / TPL allocatable list) after `orders.list`. */
  deferredSecondary?: Promise<LogisticsOrdersDeferredSecondary>;
  /** When provided (e.g. TPL), only these locations in allocate dropdown; else locations where !dispatchLocked */
  allocatableLocations?: Location[];
  riders: RiderOption[];
  filters: { startDate: string; endDate: string; periodAllTime: boolean };
  isTplManagerScoped?: boolean;
  /** Show the Branch column — only for Head-of-Logistics / org-wide viewers who
   *  see orders across branches. Off for single-branch logistics staff. */
  canViewBranchColumn?: boolean;
  /** Override page title (e.g. "Orders" for 3PL layout) */
  pageTitle?: string;
  /** Base path for order detail links (e.g. "/tpl/orders" for TPL, "/admin/logistics/orders" for admin) */
  orderDetailBasePath?: string;
  /**
   * When opening unified `/admin/orders/:id`, append `?from=` so breadcrumb "Orders" returns here
   * (important for admin-class users who are not logistics-role in session).
   */
  orderDetailFrom?: OrderDetailListFrom | null;
  /**
   * When true, pipeline actions (allocate, dispatch, in-transit, mark delivered) live on the order
   * detail page only — the list shows View (and optional TPL-only controls like Resolve order).
   */
  allocationOnDetailOnly?: boolean;
  /** When true, show Edit button to change preferred delivery date (e.g. TPL orders page) */
  canEditDeliveryDate?: boolean;
  /** Label for DISPATCHED → IN_TRANSIT button (e.g. "Mark In Transit" for TPL, default "Start Delivery") */
  markInTransitLabel?: string;
  /** Daily order count series for the "Orders over time" chart (from `orders.timeSeriesByCreated`). */
  dailyCounts?: Array<{ date: string; orderCount: number; deliveredCount?: number }>;
  /** Optional hero description under the page title */
  pageDescription?: string;
  /**
   * Caller-driven skeleton mode — used by the admin route's `CachedAwait`
   * fallback path so the table body renders skeleton rows while the loader
   * resolves. The component itself flips this on internally when
   * `deferredSecondary` is awaiting, but the route also needs to pass it for
   * the first-paint fallback before `pageData` arrives.
   */
  deferredLoading?: boolean;
}

// ── Delivery Date Helpers (above page — used by column memo) ─────────────────

function formatDeliveryDate(date: string): string {
  const d = new Date(date + 'T00:00:00');
  return d.toLocaleDateString('en-NG', { month: 'short', day: 'numeric', year: 'numeric' });
}

function isOverdue(date: string): boolean {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const deliveryDate = new Date(date + 'T00:00:00');
  return deliveryDate < today;
}

function isToday(date: string): boolean {
  const today = new Date();
  const d = new Date(date + 'T00:00:00');
  return d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
}

/** Preferred date vs calendar "overdue" only applies while the order is still in flight. */
const DELIVERY_DATE_FULFILLED_STATUSES = new Set([
  'DELIVERED',
  'REMITTED',
  'PARTIALLY_DELIVERED',
]);

function DeliveryDateCell({ date, status }: { date?: string | null; status: string }) {
  if (!date) {
    return <span className="text-app-fg-muted text-sm">Not set</span>;
  }

  const fulfilled = DELIVERY_DATE_FULFILLED_STATUSES.has(status);
  const overdue = !fulfilled && isOverdue(date);
  const today = !fulfilled && isToday(date);

  return (
    <span
      className={`text-sm font-medium ${
        fulfilled
          ? 'text-success-600 dark:text-success-400'
          : overdue
            ? 'text-danger-600 dark:text-danger-400'
            : today
              ? 'text-warning-600 dark:text-warning-400'
              : 'text-app-fg'
      }`}
    >
      {formatDeliveryDate(date)}
      {overdue && <span className="ml-1 text-xs font-normal">(overdue)</span>}
      {today && <span className="ml-1 text-xs font-normal">(today)</span>}
    </span>
  );
}

function LogisticsOrdersPageImpl({
  orders,
  total,
  totalPages,
  page,
  limit,
  statusCounts: statusCountsProp,
  statusFilter,
  searchFilter,
  locationFilter: locationFilterProp,
  branchFilter: branchFilterProp,
  currencyFilter: currencyFilterProp,
  listErrorMessage,
  locations: locationsProp,
  branches: branchesProp,
  allocatableLocations: allocatableLocationsProp,
  riders,
  filters,
  isTplManagerScoped = false,
  canViewBranchColumn = false,
  pageTitle = 'Logistics Orders',
  orderDetailBasePath = '/admin/logistics/orders',
  orderDetailFrom = null,
  allocationOnDetailOnly = false,
  canEditDeliveryDate = false,
  markInTransitLabel = 'Start Delivery',
  dailyCounts,
  pageDescription = 'Every order, with the delivery company it is assigned to and where it is.',
  deferredLoading = false,
}: LogisticsOrdersPageProps & { deferredLoading?: boolean }) {
  const statusCounts = statusCountsProp ?? {};
  const locations = locationsProp ?? [];
  const branches = branchesProp ?? [];
  // Resolve an order's servicing branch id → branch name for the Branch column
  // (Head of Logistics needs to see which branch each order belongs to).
  const branchNameById = useMemo(
    () => new Map(branches.map((b) => [b.id, b.name])),
    [branches],
  );

  const displayOrders = useMemo((): LogisticsOrderRow[] => {
    const locationNameById = new Map(locations.map((l) => [l.id, l.name]));
    const locationProviderById = new Map(locations.map((l) => [l.id, l.providerName ?? null]));
    const riderById = new Map(riders.map((r) => [r.id, r]));
    return orders.map((o) => ({
      ...o,
      locationName: o.logisticsLocationId ? locationNameById.get(o.logisticsLocationId) ?? '—' : '—',
      locationProviderName: o.logisticsLocationId ? locationProviderById.get(o.logisticsLocationId) ?? null : null,
      riderName: o.riderName ?? (o.riderId ? riderById.get(o.riderId)?.name : null) ?? 'Not set',
    }));
  }, [orders, locations, riders]);

  const toOrderDetail = useCallback(
    (orderId: string, _category?: 'funnel' | 'cart' | 'follow-up') =>
      orderDetailHref(orderDetailBasePath, orderId, orderDetailFrom ?? undefined),
    [orderDetailBasePath, orderDetailFrom],
  );

  const [searchParams, setSearchParams] = useSearchParams();
  const [showChartView, setShowChartView] = useState(false);
  const isFilterLoading = useLoaderRefetchBusy().busy;
  const trendFetcher = useFetcher<{
    ok: boolean;
    dailyCounts: Array<{ date: string; orderCount: number; deliveredCount?: number }>;
    error: string | null;
  }>();
  const [selectedStatus, setSelectedStatus] = useState(statusFilter || 'ALL');
  const [selectedLocation, setSelectedLocation] = useState(locationFilterProp || '');
  const [selectedBranch, setSelectedBranch] = useState(branchFilterProp || '');
  const [selectedCurrency, setSelectedCurrency] = useState(currencyFilterProp || 'ALL');
  // Multi-currency filter options — null (dormant) until the company has 2+ currencies.
  const currencyFilterOptions = useCurrencyFilterOptions();

  const handleCurrencyChange = (currency: string) => {
    setSelectedCurrency(currency);
    setSearchParams((p) => {
      const next = new URLSearchParams(p);
      next.set('page', '1');
      if (currency && currency !== 'ALL') next.set('currency', currency);
      else next.delete('currency');
      return next;
    });
  };

  const handleLocationChange = (locationId: string) => {
    setSelectedLocation(locationId);
    setSearchParams((p) => {
      const next = new URLSearchParams(p);
      next.set('page', '1');
      if (locationId) next.set('location', locationId);
      else next.delete('location');
      return next;
    });
  };

  const handleBranchChange = (branchId: string) => {
    setSelectedBranch(branchId);
    setSearchParams((p) => {
      const next = new URLSearchParams(p);
      next.set('page', '1');
      if (branchId) next.set('branch', branchId);
      else next.delete('branch');
      return next;
    });
  };

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [allocateLocationId, setAllocateLocationId] = useState('');
  const [rowAllocateLocationByOrder, setRowAllocateLocationByOrder] = useState<Record<string, string>>({});
  const [bulkResult, setBulkResult] = useState<{ succeeded: number; failed: number; errors: string[] } | null>(null);

  const [peekOrder, setPeekOrder] = useState<LogisticsOrderRow | null>(null);
  const [deliverConfirm, setDeliverConfirm] = useState<{ orderId: string; customerName: string; currencyCode?: string | null } | null>(null);
  // Symbol for the order being marked delivered — money-input labels (₦, GH₵…).
  const deliverConfirmSymbol = useCurrencySymbol(deliverConfirm?.currencyCode);
  const [deliverConfirmDiscount, setDeliverConfirmDiscount] = useState('');
  const [deliverConfirmDeliveryCost, setDeliverConfirmDeliveryCost] = useState('');
  const [editDeliveryDateOrder, setEditDeliveryDateOrder] = useState<{
    orderId: string;
    customerName: string;
    preferredDeliveryDate: string | null;
    currencyCode?: string | null;
  } | null>(null);
  // Symbol for the order whose delivery date is being edited (declared after the
  // state it reads, so it isn't used before assignment).
  const editDeliveryCurrencySymbol = useCurrencySymbol(editDeliveryDateOrder?.currencyCode);

  const fetcher = useFetcher();
  const fetcherSurface = useFetcherActionSurface(fetcher);
  const logisticsMutationsModalOpen = !!deliverConfirm || !!editDeliveryDateOrder;
  const fetcherResult = fetcher.data as {
    success?: boolean;
    deliveryConfirmation?: boolean;
    intent?: string;
  } | undefined;
  useFetcherToast(fetcher.data, {
    successMessage:
      fetcherResult?.intent === 'updateDeliveryDate'
        ? 'Delivery date updated'
        : fetcherResult?.deliveryConfirmation
          ? 'Delivery confirmation submitted for approval'
          : 'Logistics action completed',
    skipErrorToast: logisticsMutationsModalOpen,
  });

  // Close deliver confirm modal on success
  useEffect(() => {
    if (fetcher.state === 'idle' && fetcherResult?.success && deliverConfirm) {
      setDeliverConfirm(null);
      setDeliverConfirmDiscount('');
      setDeliverConfirmDeliveryCost('');
    }
  }, [fetcher.state, fetcherResult, deliverConfirm]);

  // Close Resolve order modal after request completes (success or error) so user is not stuck
  useEffect(() => {
    if (
      fetcher.state === 'idle' &&
      fetcher.data &&
      typeof fetcher.data === 'object' &&
      (fetcher.data as { intent?: string }).intent === 'updateDeliveryDate' &&
      editDeliveryDateOrder
    ) {
      setEditDeliveryDateOrder(null);
    }
  }, [fetcher.state, fetcher.data, editDeliveryDateOrder]);

  useEffect(() => {
    setSelectedStatus(statusFilter || 'ALL');
  }, [statusFilter]);

  const trendQueryString = useMemo(() => {
    const p = new URLSearchParams();
    p.set('status', statusFilter || 'ALL');
    if (filters.startDate) p.set('startDate', filters.startDate);
    if (filters.endDate) p.set('endDate', filters.endDate);
    if (filters.periodAllTime) p.set('periodAllTime', 'true');
    return p.toString();
  }, [statusFilter, filters.startDate, filters.endDate, filters.periodAllTime]);

  useEffect(() => {
    void trendFetcher.load(`/api/logistics-orders-trend?${trendQueryString}`);
  }, [trendQueryString]);

  const trendCounts = trendFetcher.data?.ok ? trendFetcher.data.dailyCounts : dailyCounts;
  const trendLoading = trendFetcher.state === 'loading' && !trendFetcher.data;

  useEffect(() => {
    if (fetcher.data && typeof fetcher.data === 'object' && 'results' in fetcher.data && !bulkResult) {
      const data = fetcher.data as { succeeded?: number; failed?: number; results?: Array<{ orderId: string; success: boolean; error?: string }> };
      const errors = (data.results ?? [])
        .filter((r) => !r.success)
        .map((r) => `${r.orderId.slice(0, 8)}...: ${r.error ?? 'Unknown'}`);
      setBulkResult({
        succeeded: data.succeeded ?? 0,
        failed: data.failed ?? 0,
        errors,
      });
    }
  }, [fetcher.data, bulkResult]);

  const [infoModalOpen, setInfoModalOpen] = useState(false);
  const confirmedCount = statusCounts['CONFIRMED'] ?? 0;
  const allocatedCount = statusCounts['AGENT_ASSIGNED'] ?? 0;
  const dispatchedCount = statusCounts['DISPATCHED'] ?? 0;
  const inTransitCount = statusCounts['IN_TRANSIT'] ?? 0;
  const deliveredCount = statusCounts['DELIVERED'] ?? 0;
  const remittedCount = statusCounts['REMITTED'] ?? 0;
  const overdueCount = statusCounts['__OVERDUE'] ?? 0;
  const totalOrdersCount = Object.entries(statusCounts)
    .filter(([k]) => !k.startsWith('__'))
    .reduce((sum, [, n]) => sum + (n ?? 0), 0);

  const buildStatusQuery = (status: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('page', '1');
    if (status === 'ALL' || !status) next.delete('status');
    else next.set('status', status);
    const qs = next.toString();
    return qs ? `?${qs}` : '?';
  };

  const handleStatusChange = (status: string) => {
    setSelectedStatus(status);
    setSelectedIds(new Set());
    setBulkResult(null);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('page', '1');
      if (status === 'ALL' || !status) next.delete('status');
      else next.set('status', status);
      return next;
    });
  };

  const logisticsOrdersToolbarFilterBadge = useMemo(
    () =>
      (selectedStatus !== 'ALL' ? 1 : 0) +
      (selectedLocation ? 1 : 0) +
      (selectedBranch ? 1 : 0) +
      (selectedCurrency !== 'ALL' ? 1 : 0),
    [selectedStatus, selectedLocation, selectedBranch, selectedCurrency],
  );

  const confirmedOrders = displayOrders.filter((o) => o.status === 'CONFIRMED');
  const allocatedOrders = displayOrders.filter((o) => o.status === 'AGENT_ASSIGNED');
  const selectedOrders = displayOrders.filter((o) => selectedIds.has(o.id));
  const selectedConfirmed = selectedOrders.filter((o) => o.status === 'CONFIRMED');
  const selectedAllocated = selectedOrders.filter((o) => o.status === 'AGENT_ASSIGNED');
  const selectedInTransit = selectedOrders.filter((o) => o.status === 'IN_TRANSIT');
  const canBulkAllocate = selectedConfirmed.length > 0 && selectedConfirmed.length === selectedIds.size;
  const canBulkDispatch =
    selectedAllocated.length > 0 &&
    selectedAllocated.length === selectedIds.size &&
    new Set(selectedAllocated.map((o) => o.logisticsLocationId)).size === 1;
  const canBulkMarkDelivered = selectedInTransit.length > 0 && selectedInTransit.length === selectedIds.size;

  const hasVisibleBulkActions =
    (canBulkAllocate && !allocationOnDetailOnly) ||
    (canBulkDispatch && !allocationOnDetailOnly) ||
    (canBulkMarkDelivered && !allocationOnDetailOnly);

  /** Locations available for allocation; TPL passes only their location */
  const allocatableLocations = allocatableLocationsProp ?? locations.filter((loc) => !loc.dispatchLocked);

  const clearSelection = () => {
    setSelectedIds(new Set());
    setBulkResult(null);
    setAllocateLocationId('');
  };

  const isSubmitting = fetcher.state !== 'idle';

  const logisticsOrderColumns = useMemo((): CompactTableColumn<LogisticsOrderRow>[] => {
    return [
      {
        key: 'orderId',
        header: 'Order ID',
        nowrap: true,
        hideable: false,
        render: (order) => (
          <OrderIdBadge id={order.id} orderNumber={order.orderNumber} currencyCode={order.currencyCode} linkTo={toOrderDetail(order.id, order.orderCategory)} />
        ),
      },
      {
        key: 'customer',
        header: 'Customer',
        render: (order) => <span className="whitespace-nowrap font-medium text-app-fg" title={order.customerName}>{clipName(order.customerName, 15)}</span>,
      },
      {
        key: 'amount',
        header: 'Amount',
        align: 'right',
        render: (order) => (
          <span className="font-medium">
            <NairaPrice
              amount={order.totalAmount ? Number(order.totalAmount) : null}
              currencyCode={order.currencyCode}
            />
          </span>
        ),
      },
      {
        key: 'status',
        header: 'Status',
        nowrap: true,
        render: (order) => <OrderStatusBadge status={order.status} expanded />,
      },
      {
        key: 'category',
        header: 'Source',
        render: (order) => {
          const cat = order.orderCategory ?? 'funnel';
          const label = cat === 'funnel' ? 'Funnel' : cat === 'cart' ? 'Cart' : 'Follow-Up';
          const cls = cat === 'funnel'
            ? 'bg-blue-500/10 text-blue-400'
            : cat === 'cart'
              ? 'bg-amber-500/10 text-amber-400'
              : 'bg-purple-500/10 text-purple-400';
          return (
            <span className={`inline-flex items-center whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${cls}`}>
              {label}
            </span>
          );
        },
      },
      {
        key: 'deliveryDate',
        header: 'Delivery date',
        nowrap: true,
        render: (order) => (
          <DeliveryDateCell date={order.preferredDeliveryDate} status={order.status} />
        ),
      },
      ...(canViewBranchColumn
        ? [{
            key: 'branch',
            header: 'Branch',
            render: (order: LogisticsOrderRow) => (
              <span className="whitespace-nowrap text-app-fg-muted">
                {(order.servicingBranchId && branchNameById.get(order.servicingBranchId)) || '—'}
              </span>
            ),
          } as CompactTableColumn<LogisticsOrderRow>]
        : []),
      {
        key: 'location',
        header: 'Company',
        render: (order) => {
          const company = order.locationProviderName
            ? `${order.locationProviderName} · ${order.locationName}`
            : order.locationName;
          return (
            <span className="block max-w-[6rem] truncate text-app-fg-muted 2xl:max-w-[9rem]" title={company}>
              {company}
            </span>
          );
        },
      },
      {
        key: 'actions',
        header: '',
        align: 'right',
        tight: true,
        nowrap: true,
        hideable: false,
        minWidth: allocationOnDetailOnly ? 'min-w-[4.5rem]' : 'min-w-[220px]',
        mobileShowLabel: false,
        headerClassName: 'text-right',
        render: (order) => {
          return (
            <CompactTableActions className="inline-flex shrink-0 flex-nowrap items-center justify-end gap-1.5">
              {order.lastCsComment && (
                <CsCommentIcon comment={order.lastCsComment.comment} actorName={order.lastCsComment.actorName} />
              )}
              <TableActionButton to={toOrderDetail(order.id, order.orderCategory)} variant="primary">
                View
              </TableActionButton>
              {canEditDeliveryDate && order.status === 'CONFIRMED' && (
                <TableActionButton
                  variant="neutral"
                  onClick={() =>
                    setEditDeliveryDateOrder({
                      orderId: order.id,
                      customerName: order.customerName,
                      preferredDeliveryDate: order.preferredDeliveryDate ?? null,
                      currencyCode: order.currencyCode,
                    })
                  }
                >
                  Resolve order
                </TableActionButton>
              )}
              {order.status === 'IN_TRANSIT' && !allocationOnDetailOnly && (
                <Button
                  variant="success"
                  size="sm"
                  onClick={() => setDeliverConfirm({ orderId: order.id, customerName: order.customerName, currencyCode: order.currencyCode })}
                >
                  Mark Delivered
                </Button>
              )}
              {order.status === 'CONFIRMED' && !allocationOnDetailOnly && (
                <fetcher.Form method="post" className="inline-flex items-center gap-1">
                  <input type="hidden" name="intent" value="allocate" />
                  <input type="hidden" name="orderId" value={order.id} />
                  <input type="hidden" name="logisticsLocationId" value={rowAllocateLocationByOrder[order.id] ?? ''} />
                  <SearchableSelect
                    id={`logistics-row-allocate-${order.id}`}
                    value={rowAllocateLocationByOrder[order.id] ?? ''}
                    onChange={(value) => setRowAllocateLocationByOrder((prev) => ({ ...prev, [order.id]: value }))}
                    placeholder="Location"
                    searchPlaceholder="Search locations..."
                    options={allocatableLocations.map((loc) => ({
                      value: loc.id,
                      label: loc.providerName ? `${loc.name} ● ${loc.providerName}` : loc.name,
                    }))}
                    wrapperClassName="w-36"
                    controlSize="sm"
                  />
                  <Button type="submit" variant="primary" size="sm" disabled={isSubmitting || !(rowAllocateLocationByOrder[order.id] ?? '')} loading={isSubmitting} loadingText="Assigning...">
                    Assign
                  </Button>
                </fetcher.Form>
              )}
              {order.status === 'AGENT_ASSIGNED' && !allocationOnDetailOnly && (
                <fetcher.Form method="post" className="inline">
                  <input type="hidden" name="intent" value="dispatch" />
                  <input type="hidden" name="orderId" value={order.id} />
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    disabled={isSubmitting}
                    loading={isSubmitting}
                  >
                    Dispatch
                  </Button>
                </fetcher.Form>
              )}
              {order.status === 'DISPATCHED' && !allocationOnDetailOnly && (
                <fetcher.Form method="post" className="inline">
                  <input type="hidden" name="intent" value="transition" />
                  <input type="hidden" name="orderId" value={order.id} />
                  <input type="hidden" name="newStatus" value="IN_TRANSIT" />
                  <Button type="submit" variant="primary" size="sm" disabled={isSubmitting} loading={isSubmitting} loadingText="Dispatching...">
                    {markInTransitLabel}
                  </Button>
                </fetcher.Form>
              )}
            </CompactTableActions>
          );
        },
      },
    ];
  }, [
    fetcher,
    isSubmitting,
    orderDetailBasePath,
    toOrderDetail,
    canEditDeliveryDate,
    allocationOnDetailOnly,
    rowAllocateLocationByOrder,
    allocatableLocations,
    markInTransitLabel,
    branchNameById,
    canViewBranchColumn,
  ]);

  const renderLogisticsOrderMobileCard = (
    order: LogisticsOrderRow,
    _index: number,
    _helpers: CompactTableMobileCardHelpers<LogisticsOrderRow>,
  ) => {
    return (
      <button
        type="button"
        onClick={() => setPeekOrder(order)}
        className="-mx-3 -my-2.5 block w-[calc(100%+1.5rem)] px-3 py-2.5 space-y-1.5 text-left"
      >
        {/* Row 1: customer + order ID */}
        <div className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate text-sm font-medium text-app-fg" title={order.customerName ?? undefined}>
            {clipName(order.customerName)}
          </span>
          <OrderIdBadge
            id={order.id}
            orderNumber={order.orderNumber}
            currencyCode={order.currencyCode}
            textClassName="text-sm font-medium text-app-fg"
          />
        </div>
        {/* Row 2: status + category + date */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <OrderStatusBadge status={order.status} expanded />
            {order.orderCategory && order.orderCategory !== 'funnel' && (
              <span className={`inline-flex items-center rounded-full px-1.5 py-0.5 text-[10px] font-medium ${
                order.orderCategory === 'cart' ? 'bg-amber-500/10 text-amber-400' : 'bg-purple-500/10 text-purple-400'
              }`}>
                {order.orderCategory === 'cart' ? 'Cart' : 'Follow-Up'}
              </span>
            )}
          </div>
          <span className="whitespace-nowrap text-xs text-app-fg-muted">
            {formatOrderTimestamp(order.createdAt)}
          </span>
        </div>
        {order.lastCsComment && (
          <MobileCommentPreview comment={order.lastCsComment.comment} />
        )}
      </button>
    );
  };

  return (
    <div className="space-y-4">
      <div className="space-y-4">
        <PageHeader
          title={pageTitle}
          mobileInlineActions
          description={pageDescription}
          actions={
            <PageHeaderMobileTools
              sheetTitle="Actions"
              triggerAriaLabel="Logistics orders tools"
              saveFilterKey
              filtersBadgeCount={logisticsOrdersToolbarFilterBadge}
              desktopActions
              desktop={
                <>
                  <PageRefreshButton />
                  <DateFilterBar
                      startDate={filters.startDate}
                      endDate={filters.endDate}
                      periodAllTime={filters.periodAllTime} chrome="pill" />
                </>
              }
              filters={
                <>
                  {currencyFilterOptions ? (
                    <div className="relative w-full">
                      {selectedCurrency !== 'ALL' && (
                        <FilterDismiss onClear={() => handleCurrencyChange('ALL')} />
                      )}
                      <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                        <FormSelect
                          value={selectedCurrency}
                          onChange={(e) => handleCurrencyChange(e.target.value)}
                          options={currencyFilterOptions}
                          controlSize="sm"
                          openAs="modal"
                          className="!bg-transparent !border-transparent !text-center" inlineChevron
                          wrapperClassName="w-full"
                        />
                      </div>
                    </div>
                  ) : null}
                  <div className="relative w-full">
                    {selectedStatus !== 'ALL' && (
                      <FilterDismiss onClear={() => handleStatusChange('ALL')} />
                    )}
                    <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                      <FormSelect
                        value={selectedStatus}
                        onChange={(e) => handleStatusChange(e.target.value)}
                        options={LOGISTICS_STATUS_OPTIONS.map((status) => ({
                          value: status,
                          label: status === 'ALL' ? 'All Statuses' : formatStatus(status),
                        }))}
                        controlSize="sm"
                        openAs="modal"
                        className="!bg-transparent !border-transparent !text-center" inlineChevron
                        wrapperClassName="w-full"
                      />
                    </div>
                  </div>
                  {!isTplManagerScoped && locations.length > 0 && (
                    <div className="relative w-full">
                      {!!selectedLocation && (
                        <FilterDismiss onClear={() => handleLocationChange('')} />
                      )}
                      <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                        <SearchableSelect
                          id="logistics-location-filter-mobile"
                          value={selectedLocation}
                          onChange={handleLocationChange}
                          options={[
                            { value: '', label: 'All locations' },
                            ...locations.map((loc) => ({
                              value: loc.id,
                              label: loc.providerName ? `${loc.name} ● ${loc.providerName}` : loc.name,
                            })),
                          ]}
                          triggerClassName="!bg-transparent !border-transparent !text-center" inlineChevron
                          wrapperClassName="w-full"
                          placeholder="All locations"
                          searchPlaceholder="Search locations..."
                        />
                      </div>
                    </div>
                  )}
                  {branches.length > 0 && (
                    <div className="relative w-full">
                      {!!selectedBranch && (
                        <FilterDismiss onClear={() => handleBranchChange('')} />
                      )}
                      <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                        <SearchableSelect
                          id="logistics-branch-filter-mobile"
                          value={selectedBranch}
                          onChange={handleBranchChange}
                          options={[
                            { value: '', label: 'All branches' },
                            ...branches.map((b) => ({
                              value: b.id,
                              label: b.name,
                            })),
                          ]}
                          triggerClassName="!bg-transparent !border-transparent !text-center" inlineChevron
                          wrapperClassName="w-full"
                          placeholder="All branches"
                          searchPlaceholder="Search branches..."
                        />
                      </div>
                    </div>
                  )}
                </>
              }
              sheet={({ closeSheet }) => (
                <>
                  <CompareButton source="logistics-orders" />
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    className="h-12 w-full justify-center"
                    onClick={() => {
                      closeSheet();
                      setShowChartView((v) => !v);
                    }}
                  >
                    {showChartView ? 'View as data' : 'View data in chart'}
                  </Button>
                </>
              )}
            />
          }
        />

        <MobileDateFilterRow
          startDate={filters.startDate}
          endDate={filters.endDate}
          periodAllTime={filters.periodAllTime}
        />
      </div>

      {deferredLoading ? (
        <OverviewStatStrip
          mobileGrid
          items={[
            { label: 'Total Orders', value: <StatValuePulse className="min-w-[2.5rem]" /> },
            { label: 'Agent Unassigned', value: <StatValuePulse className="min-w-[2rem]" /> },
            { label: 'Agent Assigned', value: <StatValuePulse className="min-w-[2rem]" /> },
            { label: 'Delivered', value: <StatValuePulse className="min-w-[2rem]" /> },
            { label: 'Remitted', value: <StatValuePulse className="min-w-[2rem]" /> },
            { label: 'Overdue', value: <StatValuePulse className="min-w-[2rem]" /> },
          ]}
        />
      ) : (
        <OverviewStatStrip
          mobileGrid
          items={[
            { label: <span className="flex items-center">Total Orders<button type="button" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setInfoModalOpen(true); }} className="ml-1 inline-flex items-center justify-center rounded-full text-app-fg-muted hover:text-app-fg transition-colors" aria-label="View breakdown"><svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><circle cx="12" cy="12" r="10" /><path strokeLinecap="round" d="M12 16v-4M12 8h.01" /></svg></button></span>, value: totalOrdersCount.toLocaleString(), valueClassName: 'text-app-fg', to: buildStatusQuery('ALL'), active: selectedStatus === 'ALL' },
            { label: 'Agent Unassigned', value: confirmedCount, valueClassName: 'text-brand-600 dark:text-brand-400', to: buildStatusQuery('CONFIRMED'), active: selectedStatus === 'CONFIRMED' },
            { label: 'Agent Assigned', value: allocatedCount, valueClassName: 'text-info-600 dark:text-info-400', to: buildStatusQuery('AGENT_ASSIGNED'), active: selectedStatus === 'AGENT_ASSIGNED' },
            { label: 'Delivered', value: deliveredCount, valueClassName: 'text-success-600 dark:text-success-400', to: buildStatusQuery('DELIVERED'), active: selectedStatus === 'DELIVERED' },
            { label: 'Remitted', value: remittedCount, valueClassName: 'text-purple-600 dark:text-purple-400', to: buildStatusQuery('REMITTED'), active: selectedStatus === 'REMITTED' },
            { label: 'Overdue', value: overdueCount, valueClassName: 'text-danger-600 dark:text-danger-400', to: buildStatusQuery('OVERDUE'), active: selectedStatus === 'OVERDUE' },
          ]}
        />
      )}

      {/* Bulk action toolbar */}
      {selectedIds.size > 0 && (
        <div className="card bg-brand-50 dark:bg-brand-900/20 border-brand-200 dark:border-brand-700/50">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3">
              <span className="text-sm font-semibold text-brand-700 dark:text-brand-300">
                {selectedIds.size} order{selectedIds.size !== 1 ? 's' : ''} selected
              </span>
              <button type="button" onClick={clearSelection} className="text-xs text-brand-500 hover:text-brand-600 underline">
                Clear
              </button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {canBulkAllocate && !allocationOnDetailOnly && (
                <>
                  <SearchableSelect
                    id="logistics-bulk-allocate-location"
                    value={allocateLocationId}
                    onChange={setAllocateLocationId}
                    wrapperClassName="w-48"
                    placeholder="Select location"
                    searchPlaceholder="Search locations..."
                    options={allocatableLocations.map((loc) => ({
                      value: loc.id,
                      label: loc.providerName ? `${loc.name} ● ${loc.providerName}` : loc.name,
                    }))}
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={!allocateLocationId || isSubmitting}
                    loading={isSubmitting}
                    loadingText="Assigning…"
                    onClick={() => {
                      if (!allocateLocationId) return;
                      fetcher.submit(
                        {
                          intent: 'bulkAllocate',
                          orderIds: JSON.stringify([...selectedIds]),
                          logisticsLocationId: allocateLocationId,
                        },
                        { method: 'post' },
                      );
                      setBulkResult(null);
                    }}
                  >
                    Assign selected
                  </Button>
                </>
              )}
              {canBulkDispatch && !allocationOnDetailOnly && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={isSubmitting}
                  loading={isSubmitting}
                  loadingText="Dispatching..."
                  onClick={() => {
                    fetcher.submit(
                      {
                        intent: 'bulkDispatch',
                        orderIds: JSON.stringify([...selectedIds]),
                      },
                      { method: 'post' },
                    );
                    setBulkResult(null);
                  }}
                >
                  Dispatch selected
                </Button>
              )}
              {canBulkMarkDelivered && !allocationOnDetailOnly && (
                <Button
                  variant="success"
                  size="sm"
                  disabled={isSubmitting}
                  loading={isSubmitting}
                  loadingText="Marking delivered..."
                  onClick={() => {
                    fetcher.submit(
                      {
                        intent: 'bulkMarkDelivered',
                        orderIds: JSON.stringify([...selectedIds]),
                      },
                      { method: 'post' },
                    );
                    setBulkResult(null);
                  }}
                >
                  Mark delivered
                </Button>
              )}
              {selectedIds.size > 0 && !hasVisibleBulkActions && (
                <span className="text-xs text-app-fg-muted">
                  {allocationOnDetailOnly
                    ? 'Open an order from the list to assign to logistics, dispatch, and confirm delivery on the order detail page.'
                    : 'Select only CONFIRMED orders to assign for delivery, only agent-assigned orders (same location) to bulk dispatch, or only IN_TRANSIT orders to mark delivered.'}
                </span>
              )}
            </div>
          </div>
          {bulkResult && (
            <div className="mt-3 p-3 rounded-lg bg-app-elevated border border-app-border">
              <div className="flex gap-3 text-sm">
                {bulkResult.succeeded > 0 && (
                  <span className="text-success-600 dark:text-success-400 font-medium">{bulkResult.succeeded} succeeded</span>
                )}
                {bulkResult.failed > 0 && (
                  <span className="text-danger-600 dark:text-danger-400 font-medium">{bulkResult.failed} failed</span>
                )}
              </div>
              {bulkResult.errors.length > 0 && (
                <div className="mt-2 space-y-1">
                  {bulkResult.errors.slice(0, 5).map((err, i) => (
                    <p key={i} className="text-xs text-danger-600 dark:text-danger-400">
                      {err}
                    </p>
                  ))}
                  {bulkResult.errors.length > 5 && (
                    <p className="text-xs text-app-fg-muted">
                      +{bulkResult.errors.length - 5} more
                    </p>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <ToolbarFiltersCollapsible
        className="!border-0 !p-0 !bg-transparent"
        hideMobileSheet
        badgeCount={logisticsOrdersToolbarFilterBadge}
        searchRow={
            <PageSearchControl
              value={searchFilter || ''}
              placeholder="Search by customer name..."
              title="Search orders"
              onApply={(query) => {
                setSearchParams((p) => {
                  const next = new URLSearchParams(p);
                  next.set('page', '1');
                  if (query) next.set('search', query);
                  else next.delete('search');
                  return next;
                });
              }}
            />
          }
          desktopInlineFilters={
            <>
                {currencyFilterOptions ? (
                  <div className="relative" data-toolbar-filter>
                    {selectedCurrency !== 'ALL' && (
                      <FilterDismiss onClear={() => handleCurrencyChange('ALL')} />
                    )}
                    <FormSelect
                      value={selectedCurrency}
                      onChange={(e) => handleCurrencyChange(e.target.value)}
                      options={currencyFilterOptions}
                      wrapperClassName="w-full min-w-0 sm:w-48"
                    />
                  </div>
                ) : null}
                <div className="relative" data-toolbar-filter>
                  {selectedStatus !== 'ALL' && (
                    <FilterDismiss onClear={() => handleStatusChange('ALL')} />
                  )}
                  <FormSelect
                    value={selectedStatus}
                    onChange={(e) => handleStatusChange(e.target.value)}
                    options={LOGISTICS_STATUS_OPTIONS.map((status) => ({
                      value: status,
                      label: status === 'ALL' ? 'All Statuses' : formatStatus(status),
                    }))}
                    wrapperClassName="w-full min-w-0 sm:w-48"
                  />
                </div>
                {branches.length > 0 && (
                  <div className="relative" data-toolbar-filter>
                    {!!selectedBranch && (
                      <FilterDismiss onClear={() => handleBranchChange('')} />
                    )}
                    <SearchableSelect
                      id="logistics-branch-filter-desktop"
                      value={selectedBranch}
                      onChange={handleBranchChange}
                      options={[
                        { value: '', label: 'All branches' },
                        ...branches.map((b) => ({
                          value: b.id,
                          label: b.name,
                        })),
                      ]}
                      placeholder="All branches"
                      searchPlaceholder="Search branches..."
                      wrapperClassName="w-full min-w-0 sm:w-48"
                    />
                  </div>
                )}
            </>
          }
          sheetFilterBody={null}
        />

      {showChartView ? (
        deferredLoading ? (
          <OrdersChartViewShellSkeleton />
        ) : trendLoading && !trendCounts ? (
          <div className="card !p-4">
            <div className="flex items-center gap-2 text-sm text-app-fg-muted">
              <Spinner className="w-4 h-4" />
              <span>Loading chart…</span>
            </div>
          </div>
        ) : (
          <OrdersChartView
            statusCounts={statusCounts}
            total={totalOrdersCount}
            scopeLabel="Logistics orders"
            dailyCounts={trendCounts}
          />
        )
      ) : (
      <TableLoadingOverlay show={isFilterLoading}>
        {/* Card chrome is desktop-only — on mobile each order renders as its
            own elevated card, so an outer card would just double the chrome
            and waste horizontal space. Use the shared `list-panel` class (not a
            hand-rolled card) so it does NOT set `overflow-hidden` — an
            overflow-hidden ancestor breaks the sticky <thead>, clipping the first
            row up into the header. See CompactTable's list-panel note. */}
        <div className={`list-panel ${ORDER_TABLE_PANEL_CLASS}`}>
          <CompactTable<LogisticsOrderRow>
            columnVisibilityKey="admin.logistics.orders"
            withCard={false}
            columns={logisticsOrderColumns}
            rows={displayOrders}
            rowKey={(o) => o.id}
            rowClassName={(o) => (selectedIds.has(o.id) ? 'bg-brand-50/50 dark:bg-brand-900/10' : '')}
            selection={{
              selectedIds,
              onToggle: (id, selected) => {
                setSelectedIds((prev) => {
                  const next = new Set(prev);
                  if (selected) next.add(id);
                  else next.delete(id);
                  return next;
                });
                setBulkResult(null);
              },
              onToggleAll: (selectAll) => {
                if (selectAll) setSelectedIds(new Set(displayOrders.map((o) => o.id)));
                else setSelectedIds(new Set());
                setBulkResult(null);
              },
            }}
            emptyTitle={listErrorMessage ? 'Could not load orders' : 'No orders found'}
            emptyDescription={listErrorMessage ?? 'Try changing the status filter or date range.'}
            renderMobileCard={renderLogisticsOrderMobileCard}
          />
        </div>
      </TableLoadingOverlay>
      )}

      {!showChartView && (
        <div className="mt-3 flex flex-col sm:flex-row items-center justify-between gap-3">
          <p className="text-sm text-app-fg-muted">
            {total > 0
              ? `Showing ${(page - 1) * limit + 1}–${Math.min(page * limit, total)} of ${total} orders`
              : 'No orders'}
          </p>
          <Pagination
            page={page}
            totalPages={totalPages}
            pageParam="page"
            pageSize={limit}
            pageSizeOptions={LOGISTICS_ORDERS_PAGE_SIZE_OPTIONS}
            showWhenSinglePage
          />
        </div>
      )}

      {/* Mark Delivered confirmation modal */}
      {deliverConfirm && (
        <ConfirmActionModal
          open={!!deliverConfirm}
          onClose={() => {
            setDeliverConfirm(null);
            setDeliverConfirmDiscount('');
            setDeliverConfirmDeliveryCost('');
          }}
          error={fetcherSurface.errorMatchingIntent('transition')}
          title="Mark order as delivered?"
          description={
            <>
              Confirm delivery for order <strong>{deliverConfirm.orderId.slice(0, 8)}...</strong> ({deliverConfirm.customerName}).
            </>
          }
          details={
            <div className="space-y-2">
              <TextInput
                type="number"
                label={`Cost of delivery (${deliverConfirmSymbol}), optional`}
                min={0}
                step="0.01"
                value={deliverConfirmDeliveryCost}
                onChange={(e) => setDeliverConfirmDeliveryCost(e.target.value)}
                placeholder="0"
                disabled={fetcher.state === 'submitting'}
                className="w-28"
              />
              <TextInput
                type="number"
                label={`Discount at delivery (${deliverConfirmSymbol}), optional`}
                min={0}
                step="0.01"
                value={deliverConfirmDiscount}
                onChange={(e) => setDeliverConfirmDiscount(e.target.value)}
                placeholder="0"
                disabled={fetcher.state === 'submitting'}
                className="w-28"
              />
            </div>
          }
          confirmLabel="Mark Delivered"
          variant="warning"
          loading={fetcher.state === 'submitting'}
          onConfirm={() => {
            const payload: Record<string, string> = {
              intent: 'transition',
              orderId: deliverConfirm.orderId,
              newStatus: 'DELIVERED',
            };
            const costNum = deliverConfirmDeliveryCost.trim() !== '' ? parseFloat(deliverConfirmDeliveryCost) : NaN;
            if (!Number.isNaN(costNum) && costNum >= 0) {
              payload.deliveryFeeAddOn = String(costNum);
            }
            const discountNum = deliverConfirmDiscount.trim() !== '' ? parseFloat(deliverConfirmDiscount) : NaN;
            if (!Number.isNaN(discountNum) && discountNum >= 0) {
              payload.deliveryDiscountAmount = String(discountNum);
            }
            fetcher.submit(payload, { method: 'post' });
          }}
        />
      )}

      {/* Edit delivery date modal */}
      {editDeliveryDateOrder && (
        <EditDeliveryDateModal
          orderId={editDeliveryDateOrder.orderId}
          customerName={editDeliveryDateOrder.customerName}
          currencySymbol={editDeliveryCurrencySymbol}
          initialDate={editDeliveryDateOrder.preferredDeliveryDate}
          submissionError={fetcherSurface.errorMatchingIntent('updateDeliveryDate')}
          onClose={() => setEditDeliveryDateOrder(null)}
          loading={fetcher.state === 'submitting'}
          onSave={(preferredDeliveryDate, deliveryFeeAddOn, deliveryDiscountAmount, resolveReceiptUrl) => {
            const payload: Record<string, string> = {
              intent: 'updateDeliveryDate',
              orderId: editDeliveryDateOrder.orderId,
              preferredDeliveryDate,
              resolveReceiptUrl: resolveReceiptUrl ?? '',
            };
            if (deliveryFeeAddOn !== undefined && !Number.isNaN(deliveryFeeAddOn) && deliveryFeeAddOn >= 0) {
              payload.deliveryFeeAddOn = String(deliveryFeeAddOn);
            }
            if (deliveryDiscountAmount !== undefined && !Number.isNaN(deliveryDiscountAmount) && deliveryDiscountAmount >= 0) {
              payload.deliveryDiscountAmount = String(deliveryDiscountAmount);
            }
            fetcher.submit(payload, { method: 'post' });
          }}
        />
      )}

      {/* Mobile peek modal */}
      <Modal
        open={!!peekOrder}
        onClose={() => setPeekOrder(null)}
        maxWidth="max-w-sm"
        contentClassName="p-5"
      >
        {peekOrder && (() => {
          const o = peekOrder;
          const companyLine = o.locationProviderName
            ? `${o.locationProviderName} · ${o.locationName}`
            : o.locationName;
          return (
            <div className="space-y-4">
              {/* Header */}
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-app-fg truncate min-w-0" title={o.customerName ?? undefined}>{clipName(o.customerName)}</p>
                <OrderIdBadge id={o.id} orderNumber={o.orderNumber} currencyCode={o.currencyCode} textClassName="text-sm font-medium text-app-fg" />
              </div>

              {/* Details */}
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-app-fg-muted">Status</span>
                  <OrderStatusBadge status={o.status} expanded />
                </div>
                <div className="flex justify-between">
                  <span className="text-app-fg-muted">Amount</span>
                  <span className="font-medium text-app-fg">
                    <NairaPrice
                      amount={o.totalAmount ? Number(o.totalAmount) : null}
                      currencyCode={o.currencyCode}
                    />
                  </span>
                </div>
                {companyLine && companyLine !== '—' && (
                  <div className="flex justify-between">
                    <span className="text-app-fg-muted">Company</span>
                    <span className="text-app-fg text-right truncate max-w-[60%]">{companyLine}</span>
                  </div>
                )}
                {o.preferredDeliveryDate && (
                  <div className="flex justify-between">
                    <span className="text-app-fg-muted">Delivery date</span>
                    <DeliveryDateCell date={o.preferredDeliveryDate} status={o.status} />
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-app-fg-muted">Created</span>
                  <span className="text-app-fg">{formatOrderTimestamp(o.createdAt)}</span>
                </div>
                {o.riderName && o.riderName !== 'Not set' && (
                  <div className="flex justify-between">
                    <span className="text-app-fg-muted">Rider</span>
                    <span className="text-app-fg">{o.riderName}</span>
                  </div>
                )}
              </div>

              {/* Inline actions */}
              {!allocationOnDetailOnly && (
                <div className="space-y-2">
                  {o.status === 'CONFIRMED' && (
                    <fetcher.Form method="post" className="flex gap-1.5">
                      <input type="hidden" name="intent" value="allocate" />
                      <input type="hidden" name="orderId" value={o.id} />
                      <input type="hidden" name="logisticsLocationId" value={rowAllocateLocationByOrder[o.id] ?? ''} />
                      <SearchableSelect
                        value={rowAllocateLocationByOrder[o.id] ?? ''}
                        onChange={(value) => setRowAllocateLocationByOrder((prev) => ({ ...prev, [o.id]: value }))}
                        placeholder="Select location"
                        searchPlaceholder="Search locations..."
                        options={allocatableLocations.map((loc) => ({
                          value: loc.id,
                          label: loc.providerName ? `${loc.name} ● ${loc.providerName}` : loc.name,
                        }))}
                        wrapperClassName="min-w-0 flex-1"
                        controlSize="sm"
                      />
                      <Button type="submit" variant="primary" size="sm" disabled={isSubmitting || !(rowAllocateLocationByOrder[o.id] ?? '')}>
                        Assign
                      </Button>
                    </fetcher.Form>
                  )}
                  {o.status === 'AGENT_ASSIGNED' && (
                    <fetcher.Form method="post">
                      <input type="hidden" name="intent" value="dispatch" />
                      <input type="hidden" name="orderId" value={o.id} />
                      <Button type="submit" variant="primary" size="sm" disabled={isSubmitting} className="w-full">
                        Dispatch
                      </Button>
                    </fetcher.Form>
                  )}
                  {o.status === 'DISPATCHED' && (
                    <fetcher.Form method="post">
                      <input type="hidden" name="intent" value="transition" />
                      <input type="hidden" name="orderId" value={o.id} />
                      <input type="hidden" name="newStatus" value="IN_TRANSIT" />
                      <Button type="submit" variant="primary" size="sm" className="w-full" disabled={isSubmitting}>
                        {markInTransitLabel}
                      </Button>
                    </fetcher.Form>
                  )}
                  {o.status === 'IN_TRANSIT' && (
                    <Button
                      variant="success"
                      size="sm"
                      className="w-full"
                      onClick={() => {
                        setPeekOrder(null);
                        setDeliverConfirm({ orderId: o.id, customerName: o.customerName });
                      }}
                    >
                      Mark Delivered
                    </Button>
                  )}
                </div>
              )}

              {/* View order link */}
              <div className="pt-1 border-t border-app-border">
                <Link
                  to={toOrderDetail(o.id, o.orderCategory)}
                  prefetch="intent"
                  className="btn-primary btn-sm inline-flex w-full items-center justify-center"
                  onClick={() => setPeekOrder(null)}
                >
                  View order
                </Link>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Info modal: breakdown of Total Orders by order category */}
      <FunnelBreakdownModal
        open={infoModalOpen}
        onClose={() => setInfoModalOpen(false)}
        title="Total Orders Breakdown"
        description="All orders across every order category."
        lines={[
          { label: 'Funnel (standard orders)', value: statusCounts['__FUNNEL'] ?? 0 },
          { label: 'Cart (recovered carts)', value: statusCounts['__CART'] ?? 0 },
          { label: 'Follow-up orders', value: statusCounts['__FOLLOW_UP'] ?? 0 },
          { label: 'Total', value: totalOrdersCount, bold: true },
        ]}
      />
    </div>
  );
}

export function LogisticsOrdersPage(props: LogisticsOrdersPageProps) {
  if (props.deferredSecondary) {
    const { deferredSecondary, ...rest } = props;
    return (
      <Suspense
        fallback={
          <LogisticsOrdersPageImpl
            {...rest}
            deferredSecondary={undefined}
            statusCounts={{}}
            locations={[]}
            deferredLoading
          />
        }
      >
        <Await resolve={deferredSecondary} errorElement={<DeferredError />}>
          {(sec) => (
            <LogisticsOrdersPageImpl
              {...rest}
              deferredSecondary={undefined}
              statusCounts={sec.statusCounts}
              locations={sec.locations}
              riders={sec.riders ?? rest.riders}
              allocatableLocations={sec.allocatableLocations ?? rest.allocatableLocations}
            />
          )}
        </Await>
      </Suspense>
    );
  }
  return <LogisticsOrdersPageImpl {...props} />;
}

// ── Edit Delivery Date Modal ───────────────────────────────────

function getTodayYYYYMMDD(): string {
  return new Date().toISOString().slice(0, 10);
}

function EditDeliveryDateModal({
  orderId,
  customerName,
  currencySymbol,
  initialDate,
  submissionError,
  onClose,
  loading,
  onSave,
}: {
  orderId: string;
  customerName: string;
  /** Symbol for the order's frozen currency (₦, GH₵…) for money-input labels. */
  currencySymbol: string;
  initialDate: string | null;
  submissionError?: string | null;
  onClose: () => void;
  loading: boolean;
  onSave: (preferredDeliveryDate: string, deliveryFeeAddOn?: number, deliveryDiscountAmount?: number, resolveReceiptUrl?: string) => void;
}) {
  const [dateValue, setDateValue] = useState(initialDate ?? getTodayYYYYMMDD());
  const [deliveryCost, setDeliveryCost] = useState('');
  const [discount, setDiscount] = useState('');
  const [receiptUrl, setReceiptUrl] = useState('');

  const canSave = dateValue.trim() !== '' && receiptUrl.trim() !== '';

  const handleSave = () => {
    const trimmed = dateValue.trim();
    if (!trimmed || !receiptUrl.trim()) return;
    const costNum = deliveryCost.trim() !== '' ? parseFloat(deliveryCost) : undefined;
    const discountNum = discount.trim() !== '' ? parseFloat(discount) : undefined;
    onSave(
      trimmed,
      costNum !== undefined && !Number.isNaN(costNum) ? costNum : undefined,
      discountNum !== undefined && !Number.isNaN(discountNum) ? discountNum : undefined,
      receiptUrl.trim(),
    );
  };

  return (
    <Modal open onClose={onClose} maxWidth="max-w-md" role="dialog" aria-labelledby="edit-delivery-date-title" contentClassName="p-0 border border-app-border">
        <div className="flex items-center justify-between pb-2 border-b border-app-border px-4 pt-4 sm:px-5 sm:pt-5">
          <h3 id="edit-delivery-date-title" className="text-lg font-semibold text-app-fg">
            Resolve order
          </h3>
        </div>
        <div className="space-y-4 pt-4 px-4 sm:px-5">
          <ModalFetcherInlineError message={submissionError} />
          <p className="text-sm text-app-fg-muted">
            Order <strong>{orderId.slice(0, 8)}...</strong> · {customerName}
          </p>
          <TextInput
            type="date"
            label="Preferred delivery date"
            value={dateValue}
            onChange={(e) => setDateValue(e.target.value)}
            disabled={loading}
          />
          <TextInput
            type="number"
            label={`Cost of delivery (${currencySymbol}), optional`}
            min={0}
            step="0.01"
            value={deliveryCost}
            onChange={(e) => setDeliveryCost(e.target.value)}
            placeholder="0"
            disabled={loading}
          />
          <TextInput
            type="number"
            label={`Discount at delivery (${currencySymbol}), optional`}
            min={0}
            step="0.01"
            value={discount}
            onChange={(e) => setDiscount(e.target.value)}
            placeholder="0"
            disabled={loading}
          />
          <div>
            <label className="block text-sm font-medium text-app-fg-muted">
              Receipt <span className="text-danger-600 dark:text-danger-400">*</span>
            </label>
            <FileUpload
              folder={ASSET_FOLDERS.RECEIPTS}
              onUpload={setReceiptUrl}
              accept="image/*,.pdf"
              label="Upload receipt"
            />
          </div>
        </div>
        <div className="flex items-center justify-end gap-3 pt-4 mt-4 border-t border-app-border px-4 sm:px-5 pb-[max(1rem,env(safe-area-inset-bottom))]">
          <Button type="button" variant="secondary" onClick={onClose} disabled={loading}>
            Cancel
          </Button>
          <Button type="button" variant="primary" onClick={handleSave} loading={loading} disabled={!canSave}>
            Save
          </Button>
        </div>
    </Modal>
  );
}
