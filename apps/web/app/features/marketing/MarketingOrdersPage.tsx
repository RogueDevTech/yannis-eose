import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link, useFetcher, useSearchParams } from '@remix-run/react';
import { useLoaderRefetchBusy } from '~/hooks/use-loader-refetch-busy';
import { confirmationRateColorClass, deliveryRateColorClass, cpaColorClass } from '~/lib/rate-color';
import { clipName, firstName } from '~/lib/clip-name';
import { carryOverTileLabel } from './carry-over-label';
import { Button } from '~/components/ui/button';
import { Modal } from '~/components/ui/modal';
import { useFetcherToast } from '~/components/ui/toast';
import { DateFilterBar } from '~/components/ui/date-filter-bar';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import { formatOrderTimestamp } from '~/lib/format-date';
import { LiveIndicator } from '~/components/ui/live-indicator';
import { OverviewStatStrip } from '~/components/ui/overview-stat-strip';
import { useLiveIndicator } from '~/hooks/useSocket';
import { OrderStatusBadge } from '~/components/ui/order-status-badge';
import { PageHeader } from '~/components/ui/page-header';
import { PageHeaderMobileTools } from '~/components/ui/page-header-mobile-tools';
import { PageRefreshButton } from '~/components/ui/page-refresh-button';
import { CompareButton } from '~/features/compare/CompareButton';
import { FilterPills } from '~/components/ui/filter-pills';
import { ToolbarFiltersCollapsible } from '~/components/ui/toolbar-filters-collapsible';
import { PageSearchControl } from '~/components/ui/page-search-control';
import { FormSelect } from '~/components/ui/form-select';
import { SearchableSelect } from '~/components/ui/searchable-select';
import { useCurrencyFilterOptions } from '~/contexts/currencies-catalog-context';
import {
  CompactTable,
  CompactTableActionButton,
  type CompactTableColumn,
  type CompactTableMobileCardHelpers,
} from '~/components/ui/compact-table';
import { NairaPrice } from '~/components/ui/naira-price';
import { ORDER_TABLE_PANEL_CLASS } from '~/lib/order-table';
import { OrderIdBadge } from '~/components/ui/order-id-badge';
import { OrderTimeText } from '~/components/ui/order-time-text';
import { OrderSourceTag } from '~/components/ui/order-source-tag';
import { ExternalFormTag } from '~/components/ui/external-form-tag';
import { TypedInTag } from '~/components/ui/typed-in-tag';
import { DuplicatePill } from '~/components/ui/duplicate-pill';
import { Pagination } from '~/components/ui/pagination';
import { OrdersChartView } from '~/components/ui/orders-chart-view-lazy';
import { ExportModal, type ExportModalPicklists } from '~/components/ui/export-modal';
import { STATUS_OPTIONS, formatStatus } from '~/features/shared/order-status';
import { EXPORT_CONFIGS } from '~/lib/export-config';
import type { Order } from '~/features/orders/types';
import type { PendingCart } from '~/features/cs/types';
import { AbandonedCartDetailModal } from '~/features/cs/AbandonedCartDetailModal';
import { orderDetailHref } from '~/lib/order-detail-return';
import { CsCommentIcon, MobileCommentPreview } from '~/components/ui/cs-comment-icon';
import { DeferredError } from '~/components/ui/deferred-section';
import {
  OrdersChartViewShellSkeleton,
  StatValuePulse,
  TableCellTextPulse,
} from '~/components/ui/deferred-skeletons';

import { InlineFilter } from '~/components/ui/inline-filter';
import { FilterField } from '~/components/ui/filter-field';
import { useDraftFilters } from '~/hooks/useDraftFilters';

const DEFERRED_PLACEHOLDER_ROW_COUNT = 10;
const DEFERRED_PLACEHOLDER_ROWS: Order[] = Array.from(
  { length: DEFERRED_PLACEHOLDER_ROW_COUNT },
  (_, i) => ({
    id: `__marketing_orders_deferred_${i}`,
    customerName: '',
    customerPhoneDisplay: '',
    status: 'UNPROCESSED',
    totalAmount: null,
    createdAt: '1970-01-01T00:00:00.000Z',
    assignedCsId: null,
  }),
);

/**
 * Status filter list for the Marketing orders page: the shared CS-funnel buckets
 * plus Deleted, minus Cash Remitted — remittance is accountant-only and never
 * relevant to a marketing view of the funnel.
 * CEO directive 2026-05-23: CANCELLED replaced by DELETED.
 */
const MARKETING_ORDERS_STATUSES = [
  ...STATUS_OPTIONS.filter((status) => status !== 'REMITTED'),
  'DELETED',
];

/** Status dropdown labels before streamed counts hydrate (same order as full options). */
const MARKETING_ORDERS_STATUS_OPTIONS_BASE = MARKETING_ORDERS_STATUSES.map((status) => ({
  value: status,
  label: status === 'ALL' ? 'All Statuses' : formatStatus(status),
}));

/** Sentinel — not a real order status. Selecting it activates the `?fromCart=1` view. */
const FROM_CART_STATUS_VALUE = '__from_cart__';
const OFFLINE_STATUS_VALUE = '__offline__';
const TEST_ORDERS_STATUS_VALUE = '__test_orders__';
const CARRY_OVER_STATUS_VALUE = '__carry_over__';

/** Marketing performance metrics — same shape as `marketing.metrics` / dashboard. */
export interface MarketingMetrics {
  totalOrders: number;
  deliveredOrders: number;
  /** Carry-over delivered: delivered this period but generated in a prior month. Display-only. */
  deliveredThisMonth?: number;
  deliveredRevenue: number;
  confirmedOrders: number;
  confirmationRate: number;
  cpa: number;
  trueRoas: number;
  deliveryRate: number;
  totalSpend: number;
}

/** Streamed after `orders.list`: counts, metrics, chart series, export picklists + buyer filter options. */
export type MarketingOrdersSecondaryPayload = {
  statusCounts: Record<string, number>;
  cpa: number | null;
  totalAdSpend: number | null;
  /** Full marketing KPIs from `getPerformanceMetrics` — used for the stat strip
   *  so Total Orders / Delivered / CR / DR match the dashboard, not raw statusCounts. */
  metrics: MarketingMetrics;
  dailyCounts: Array<{ date: string; orderCount: number; deliveredCount?: number }>;
  marketingExportPicklists?: Partial<ExportModalPicklists>;
  mediaBuyersForFilter: Array<{ id: string; name: string }>;
  /** Always populated — Media Buyers + HoM/admin filter by Product on this table. */
  productsForFilter: Array<{ id: string; name: string }>;
  /** Always populated — Form (campaign) filter so a Media Buyer can isolate a single funnel. */
  campaignsForFilter: Array<{ id: string; name: string }>;
  /** Open (un-recovered) abandoned-cart count, scoped to the viewer's media buyer / branch. */
  /** null = not applicable to the current filter (External form: no carts in our system). */
  abandonedCartCount: number | null;
  formEntryBreakdown?: { converted: number; pending: number; abandoned: number; blocked: number; cleared?: number; total: number } | null;
  offlineCount: number;
  duplicateCount: number;
  /** Status counts for cart-graduated orders (orderSource='online') — separate strip. */
  cartStatusCounts?: Record<string, number>;
  /** Carry-over delivered: delivered this period but generated in a prior month (orders + cart). Display-only. */
  deliveredThisMonth?: number;
};

interface MarketingOrdersPageProps {
  orders: Order[];
  total: number;
  totalPages: number;
  page: number;
  limit: number;
  secondary: MarketingOrdersSecondaryPayload;
  statusFilter?: string;
  searchFilter?: string;
  sortBy?: string;
  sortOrder?: string;
  isMediaBuyer: boolean;
  /** True when the viewer is a marketing-team supervisor. */
  isMarketingSupervisor?: boolean;
  /** Pre-fetched personal stats for the supervisor's "My Performance" tab.
   *  When present, the stat strip toggles between team (secondary) and personal
   *  (this) data instantly — no network round-trip on tab switch. */
  personalSecondary?: MarketingOrdersSecondaryPayload;
  /** Show Media buyer column (HoM and SuperAdmin only). */
  showMediaBuyerColumn?: boolean;
  filters?: { startDate: string; endDate: string; startTime?: string; endTime?: string; periodAllTime: boolean };
  /** When provided, shows the Live indicator and subscribes to these events for "just received" state. */
  liveEvents?: string[];
  /**
   * When false (default), the Generate report button is hidden. Server still
   * enforces `orders.export` on the actual download.
   */
  canExport?: boolean;
  /** The current viewer's user ID — used for supervisor My/Team tab toggle. */
  viewerUserId?: string;
  /** Active mediaBuyerId filter from the URL (null = all team). */
  activeMediaBuyerFilter?: string | null;
  /**
   * Adds a "Cart abandonment" pseudo-option to the status dropdown. Maps to
   * `?fromCart=1`, which swaps the table to the abandoned-cart backlog.
   */
  enableFromCartStatusOption?: boolean;
  /** Show "Test orders" filter option. Admin only. */
  enableTestOrdersOption?: boolean;
  /** When true, shows the "System (unattributed)" option in the MB filter dropdown. Admin only. */
  isAdminUser?: boolean;
  /**
   * Cart-abandonment mode — true when `?fromCart=1` is active and `orders`
   * has been populated with abandoned CARTS (synthetic status `'CART'`).
   */
  isCartAbandonmentView?: boolean;
  /**
   * The list request failed, as opposed to returning no rows. Without this a
   * failed fetch rendered the ordinary empty state, so a rejected page size
   * read as "Every captured cart has been recovered or cleared" while the stat
   * tile showed 35.
   */
  listFailed?: boolean;
  /**
   * When true, the page renders its real chrome but swaps row data + pagination
   * for pulse skeletons — used as the route-level Suspense fallback so the layout
   * stays mounted while the orders list streams in.
   */
  deferredLoading?: boolean;
}


/** Teal external-form icon + info modal for orders sent in by an MB's external form. */
function renderExternalTag(order: Order, className?: string) {
  return (
    <ExternalFormTag
      captureSource={order.captureSource}
      orderLabel={<OrderIdBadge id={order.id} orderNumber={order.orderNumber} currencyCode={order.currencyCode} hideCopy />}
      mediaBuyerName={order.mediaBuyerName}
      createdAt={order.createdAt}
      className={className}
    />
  );
}

/** Red "Typed in" icon + info modal for orders submitted from a device that ordered for many customers. */
function renderTypedInTag(order: Order, className?: string) {
  return (
    <TypedInTag
      orderId={order.id}
      typedInCustomers={order.typedInCustomers}
      orderLabel={<OrderIdBadge id={order.id} orderNumber={order.orderNumber} currencyCode={order.currencyCode} hideCopy />}
      className={className}
    />
  );
}

/** Form type filter: our CRM order form vs an MB's external form (Google Sheet → External Order API). */
const FORM_TYPE_FILTER_OPTIONS = [
  { value: 'ALL', label: 'All form types' },
  { value: 'crm', label: 'CRM form' },
  { value: 'external', label: 'External form' },
];

export function MarketingOrdersPage({
  orders,
  total,
  totalPages,
  page,
  limit,
  secondary,
  personalSecondary,
  statusFilter,
  searchFilter,
  sortBy: sortByProp = 'createdAt',
  sortOrder: sortOrderProp = 'desc',
  isMediaBuyer,
  isMarketingSupervisor = false,
  showMediaBuyerColumn = false,
  filters,
  liveEvents,
  canExport = false,
  viewerUserId,
  activeMediaBuyerFilter,
  enableFromCartStatusOption = false,
  enableTestOrdersOption = false,
  isAdminUser = false,
  isCartAbandonmentView = false,
  listFailed = false,
  deferredLoading = false,
}: MarketingOrdersPageProps) {
  const dateFilters = filters ?? { startDate: '', endDate: '', periodAllTime: false };

  // On pagination-only loads (page > 1) the loader skips the secondary bundle
  // to cut response time in half. Keep the previous secondary data so stats,
  // charts, and filter picklists don't flash empty.
  const secondaryRef = useRef(secondary);
  const personalSecondaryRef = useRef(personalSecondary);
  const isSecondaryEmpty = Object.keys(secondary.statusCounts).length === 0
    && secondary.mediaBuyersForFilter.length === 0;
  if (!isSecondaryEmpty) {
    secondaryRef.current = secondary;
    personalSecondaryRef.current = personalSecondary;
  }
  secondary = secondaryRef.current;
  personalSecondary = personalSecondaryRef.current;

  const { busy: isLoaderRefetchBusy, primeSamePathRefetch } = useLoaderRefetchBusy();
  // Treat both the initial Suspense fallback AND any same-path loader refetch
  // (filter / pagination / status change) as "loading" — the table swaps to
  // skeleton rows in both cases instead of dimming with the overlay spinner.
  const showSkeletonRows = deferredLoading || isLoaderRefetchBusy;
  const liveState = useLiveIndicator(liveEvents ?? []);
  const [searchParams, remixSetSearchParams] = useSearchParams();
  const setSearchParams = useCallback(
    (...args: Parameters<typeof remixSetSearchParams>) => {
      primeSamePathRefetch();
      remixSetSearchParams(...args);
    },
    [remixSetSearchParams, primeSamePathRefetch],
  );
  // Draft-until-Apply for the independent filter params. Selections stage locally
  // and only commit (one navigation) when the user presses Apply in the sheet /
  // desktop Filters modal. Status stays immediate (below): its dropdown maps to
  // several params and its values are also driven by stat-strip tile clicks.
  const df = useDraftFilters(['mediaBuyerId', 'productId', 'campaignId', 'formType', 'currency', 'sortBy', 'sortOrder'], {
    beforeApply: primeSamePathRefetch,
  });
  const draftMediaBuyerId = df.get('mediaBuyerId') || 'ALL';
  const draftProductId = df.get('productId') || 'ALL';
  const draftCampaignId = df.get('campaignId') || 'ALL';
  const draftFormType = df.get('formType') || 'ALL';
  // Multi-currency filter — dormant (null) until the company adds a 2nd currency.
  const currencyFilterOptions = useCurrencyFilterOptions();
  const draftCurrency = df.get('currency') || 'ALL';
  const draftSortValue = `${df.get('sortBy') || 'createdAt'}:${df.get('sortOrder') || 'desc'}`;
  const setDraftSort = useCallback(
    (v: string) => {
      const [by, order] = v.split(':');
      df.setMany({
        sortBy: by && by !== 'createdAt' ? by : null,
        sortOrder: order && order !== 'desc' ? order : null,
      });
    },
    [df],
  );
  // The "Cart abandonment" pseudo-status is selected whenever `?fromCart=1` is on.
  const fromCartUrlActive = searchParams.get('fromCart') === '1';
  const testOrdersUrlActive = searchParams.get('testOrders') === '1';
  const offlineUrlActive = searchParams.get('orderSource') === 'offline';
  const carryOverUrlActive = searchParams.get('carryOver') === '1';
  const [selectedStatus, setSelectedStatus] = useState(
    offlineUrlActive
      ? OFFLINE_STATUS_VALUE
      : carryOverUrlActive
        ? CARRY_OVER_STATUS_VALUE
        : enableTestOrdersOption && testOrdersUrlActive
          ? TEST_ORDERS_STATUS_VALUE
          : enableFromCartStatusOption && fromCartUrlActive
            ? FROM_CART_STATUS_VALUE
            : statusFilter || 'ALL',
  );
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const [entriesBreakdownOpen, setEntriesBreakdownOpen] = useState(false);
  const [myTeamTab, setMyTeamTab] = useState<'personal' | 'team'>(
    activeMediaBuyerFilter === viewerUserId ? 'personal' : 'team',
  );
  const [showChartView, setShowChartView] = useState(false);
  const [showExportModal, setShowExportModal] = useState(false);
  const [peekOrder, setPeekOrder] = useState<Order | null>(null);
  const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false);
  const purgeFetcher = useFetcher<{ success?: boolean; deleted?: number; skipped?: number; error?: string }>();
  const isTestOrdersView = selectedStatus === TEST_ORDERS_STATUS_VALUE;
  useFetcherToast(purgeFetcher.data, {
    successMessage: `${purgeFetcher.data?.deleted ?? 0} cancelled${(purgeFetcher.data?.skipped ?? 0) > 0 ? `, ${purgeFetcher.data?.skipped} skipped (stock moved)` : ''}`,
  });

  useEffect(() => {
    setSelectedStatus(
      offlineUrlActive
        ? OFFLINE_STATUS_VALUE
        : carryOverUrlActive
          ? CARRY_OVER_STATUS_VALUE
          : enableTestOrdersOption && testOrdersUrlActive
            ? TEST_ORDERS_STATUS_VALUE
            : enableFromCartStatusOption && fromCartUrlActive
              ? FROM_CART_STATUS_VALUE
              : statusFilter || 'ALL',
    );
    setMyTeamTab(activeMediaBuyerFilter === viewerUserId ? 'personal' : 'team');
  }, [statusFilter, enableFromCartStatusOption, fromCartUrlActive, enableTestOrdersOption, testOrdersUrlActive, offlineUrlActive, carryOverUrlActive, activeMediaBuyerFilter, viewerUserId]);

  // Quick-detail modal for an abandoned cart row — fetched on demand from the
  // marketing cart-detail resource route (scoped server-side to the viewer).
  const cartDetailFetcher = useFetcher<{ cart: PendingCart | null }>();
  const [viewCartOrderId, setViewCartOrderId] = useState<string | null>(null);
  const openCartDetail = useCallback(
    (order: Order) => {
      if (!order.cartId) return;
      setViewCartOrderId(order.id);
      cartDetailFetcher.load(`/admin/sales/queue/carts?cartId=${order.cartId}`);
    },
    [cartDetailFetcher],
  );

  const handleStatusChange = (status: string) => {
    setSelectedStatus(status);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('page', '1');
      if (status === FROM_CART_STATUS_VALUE) {
        next.delete('status');
        next.delete('testOrders');
        next.delete('orderSource');
        next.delete('carryOver');
        next.set('fromCart', '1');
      } else if (status === TEST_ORDERS_STATUS_VALUE) {
        next.delete('status');
        next.delete('fromCart');
        next.delete('orderSource');
        next.delete('carryOver');
        next.set('testOrders', '1');
      } else if (status === OFFLINE_STATUS_VALUE) {
        next.delete('status');
        next.delete('fromCart');
        next.delete('testOrders');
        next.delete('carryOver');
        next.set('orderSource', 'offline');
      } else if (status === CARRY_OVER_STATUS_VALUE) {
        // Carry-over is not a real status — it swaps the list to delivered-this-
        // period-but-generated-earlier orders (created_at filter replaced server-side).
        next.delete('status');
        next.delete('fromCart');
        next.delete('testOrders');
        next.delete('orderSource');
        next.set('carryOver', '1');
      } else {
        next.delete('fromCart');
        next.delete('testOrders');
        next.delete('orderSource');
        next.delete('carryOver');
        if (status === 'ALL' || !status) next.delete('status');
        else next.set('status', status);
      }
      return next;
    });
  };

  const applySearch = useCallback(
    (query: string) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set('page', '1');
        if (query) next.set('search', query);
        else next.delete('search');
        return next;
      });
    },
    [setSearchParams],
  );

  // Status dropdown options shown before streamed counts hydrate — with the
  // "Cart abandonment" pseudo-option appended when the viewer may use it.
  const statusOptionsBase = useMemo(
    () => [
      ...MARKETING_ORDERS_STATUS_OPTIONS_BASE,
      ...(enableFromCartStatusOption
        ? [{ value: FROM_CART_STATUS_VALUE, label: 'Cart abandonment' }]
        : []),
      ...(enableTestOrdersOption
        ? [{ value: TEST_ORDERS_STATUS_VALUE, label: 'Test orders' }]
        : []),
    ],
    [enableFromCartStatusOption, enableTestOrdersOption],
  );

  const ordersToolbarFilterBadge = useMemo(() => {
    let n = 0;
    if (selectedStatus !== 'ALL') n += 1;
    const mb = searchParams.get('mediaBuyerId') || 'ALL';
    if (showMediaBuyerColumn && mb !== 'ALL') n += 1;
    if ((searchParams.get('productId') || '').length > 0) n += 1;
    if ((searchParams.get('campaignId') || '').length > 0) n += 1;
    if ((searchParams.get('formType') || '').length > 0) n += 1;
    if ((searchParams.get('orderSource') || '').length > 0) n += 1;
    if ((searchParams.get('currency') || '').length > 0) n += 1;
    return n;
  }, [selectedStatus, showMediaBuyerColumn, searchParams]);


  const marketingOrderColumns: CompactTableColumn<Order>[] = useMemo(() => {
    const cols: CompactTableColumn<Order>[] = [
      {
        key: 'id',
        header: 'Order ID',
        nowrap: true,
        hideable: false,
        render: showSkeletonRows
          ? () => <TableCellTextPulse className="w-[7rem]" />
          : (order) =>
              order.isExternalCart || order.status === 'CART' || order.status === 'ABANDONED' || order.status === 'RECOVERED' ? (
                // Cart / abandoned rows have no order detail page — copyable id only.
                <OrderIdBadge id={order.id} orderNumber={order.orderNumber} currencyCode={order.currencyCode} />
              ) : (
                <OrderIdBadge id={order.id} orderNumber={order.orderNumber} currencyCode={order.currencyCode} linkTo={orderDetailHref('/admin/orders', order.id, 'marketing')} />
              ),
      },
      {
        key: 'customer',
        header: 'Customer',
        render: showSkeletonRows
          ? () => <TableCellTextPulse className="w-[9rem] max-w-[min(10rem,100%)]" />
          : (order) => (
              // One line: the name ellipses, tags stay visible beside it.
              <span className="flex min-w-0 max-w-[10rem] items-center 2xl:max-w-[16rem] gap-1.5" title={order.customerName ?? undefined}>
                <span className="min-w-0 truncate font-medium text-app-fg">{clipName(order.customerName, 15)}</span>
                {/\btest\b/i.test(order.customerName?.trim() ?? '') && (
                  <span className="inline-flex shrink-0 items-center rounded-full border border-danger-300 bg-danger-50 px-1.5 py-0.5 text-micro font-semibold uppercase tracking-wide text-danger-600 dark:border-danger-700 dark:bg-danger-900/30 dark:text-danger-400">Test</span>
                )}
                <DuplicatePill order={order} />
                <OrderSourceTag orderSource={order.orderSource} />
                {!showMediaBuyerColumn && renderExternalTag(order)}
                {!showMediaBuyerColumn && renderTypedInTag(order)}
              </span>
            ),
      },
      {
        key: 'phone',
        header: 'Phone',
        render: showSkeletonRows
          ? () => <TableCellTextPulse className="w-[7rem]" />
          : (order) =>
              order.customerPhoneDisplay ? (
                <span className="whitespace-nowrap font-mono text-app-fg">{order.customerPhoneDisplay.replace(/\s+/g, '')}</span>
              ) : (
                <span className="text-app-fg-muted">—</span>
              ),
      },
    ];
    if (showMediaBuyerColumn) {
      cols.push({
        key: 'mediaBuyer',
        header: 'Media buyer',
        render: showSkeletonRows
          ? () => <TableCellTextPulse className="w-[7rem]" />
          : (order) =>
              order.mediaBuyerId ? (
                <span className="flex min-w-0 items-center gap-1.5">
                  <Link
                    to={`/hr/users/${order.mediaBuyerId}`}
                    title={order.mediaBuyerName ?? undefined}
                    className="block max-w-[8rem] truncate text-app-fg font-semibold hover:underline"
                  >
                    {order.mediaBuyerName ? firstName(order.mediaBuyerName) : 'View user'}
                  </Link>
                  {renderExternalTag(order)}
                  {renderTypedInTag(order)}
                </span>
              ) : (
                <span className="text-app-fg-muted">—</span>
              ),
      });
    }
    cols.push(
      {
        key: 'product',
        header: 'Product',
        render: showSkeletonRows
          ? () => <TableCellTextPulse className="w-[10rem] max-w-[min(16rem,100%)]" />
          : (order) => {
              const name = order.primaryProductName?.trim();
              const qty = order.primaryQuantity ?? 0;
              // Show the offer/pack size next to the product, e.g. "BCG-35 · qty 3".
              const packLabel = qty >= 1 ? ` · qty ${qty}` : '';
              const extra =
                (order.itemCount ?? 0) > 1 ? ` · +${(order.itemCount ?? 0) - 1} more` : '';
              return name ? (
                <span className="block max-w-[9rem] truncate 2xl:max-w-[14rem] text-sm text-app-fg" title={`${name}${packLabel}${extra}`}>
                  {name}
                  {packLabel ? <span className="text-app-fg-muted">{packLabel}</span> : null}
                  {extra ? <span className="text-app-fg-muted">{extra}</span> : null}
                </span>
              ) : (
                <span className="text-app-fg-muted">—</span>
              );
            },
      },
      {
        key: 'amount',
        header: 'Amount',
        align: 'right',
        render: showSkeletonRows
          ? () => (
              <span className="inline-flex w-full justify-start md:justify-end">
                <TableCellTextPulse className="w-[4.5rem]" />
              </span>
            )
          : (order) => (
              <span className="font-medium">
                <NairaPrice amount={order.totalAmount ? Number(order.totalAmount) : null} currencyCode={order.currencyCode} />
              </span>
            ),
      },
      {
        key: 'status',
        header: 'Status',
        nowrap: true,
        render: showSkeletonRows
          ? () => <TableCellTextPulse className="w-[5.5rem]" />
          : (order) =>
              order.status === 'CART' ? (
                <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-700 dark:bg-amber-900/30 dark:text-amber-400">
                  Cart
                </span>
              ) : order.status === 'CART_RECOVERED' ? (
                <span className="inline-flex items-center rounded-full bg-success-100 px-2 py-0.5 text-xs font-semibold text-success-700 dark:bg-success-900/30 dark:text-success-400">
                  Recovering
                </span>
              ) : order.status === 'DUPLICATE_CART' ? (
                <span className="inline-flex items-center rounded-full bg-warning-100 px-2 py-0.5 text-xs font-semibold text-warning-700 dark:bg-warning-900/30 dark:text-warning-400">
                  Duplicate
                </span>
              ) : (
                <OrderStatusBadge status={order.status} />
              ),
      },
      {
        key: 'created',
        header: 'Created',
        nowrap: true,
        render: showSkeletonRows
          ? () => <TableCellTextPulse className="w-[9rem]" />
          : (order) => (
              <OrderTimeText value={order.createdAt} />
            ),
      },
      {
        key: 'actions',
        header: '',
        align: 'right',
        tight: true,
        mobileShowLabel: false,
        hideable: false,
        render: showSkeletonRows
          ? () => <CompactTableActionButton disabled>View</CompactTableActionButton>
          : (order) =>
              order.status === 'CART' ? (
                <CompactTableActionButton
                  onClick={() => openCartDetail(order)}
                  disabled={cartDetailFetcher.state !== 'idle' && viewCartOrderId === order.id}
                >
                  View cart
                </CompactTableActionButton>
              ) : (
                <div className="inline-flex flex-nowrap items-center justify-end gap-1.5">
                  {order.lastCsComment && (
                    <CsCommentIcon comment={order.lastCsComment.comment} actorName={order.lastCsComment.actorName} />
                  )}
                  {order.isExternalCart ? (
                    // External form row: CS works it from Cart Orders; nothing to open here.
                    <span className="text-xs text-app-fg-muted whitespace-nowrap">In Cart Orders</span>
                  ) : order.status === 'ABANDONED' || order.status === 'RECOVERED' || order.status === 'DUPLICATE_CART' ? (
                    <CompactTableActionButton onClick={() => openCartDetail(order)}>View</CompactTableActionButton>
                  ) : (
                    <CompactTableActionButton to={orderDetailHref('/admin/orders', order.id, 'marketing')}>View</CompactTableActionButton>
                  )}
                </div>
              ),
      },
    );
    return cols;
  }, [showMediaBuyerColumn, showSkeletonRows, openCartDetail, cartDetailFetcher.state, viewCartOrderId]);

  // Mobile card — deliberately minimal: order ID (with copy), customer name,
  // status, and created time. The full label:value stack the default CompactTable
  // mobile card produces is too noisy here. The whole card is a tap target that
  // opens the order detail page; the copy button inside OrderIdBadge stops
  // propagation so copying never triggers the card navigation.
  const renderMarketingOrderMobileCard = useCallback(
    (order: Order, _index: number, _helpers: CompactTableMobileCardHelpers<Order>) => {
      if (showSkeletonRows) {
        return (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <TableCellTextPulse className="w-[9rem]" />
              <TableCellTextPulse className="w-[7rem]" />
            </div>
            <div className="flex items-center justify-between gap-2">
              <TableCellTextPulse className="w-[5.5rem]" />
              <TableCellTextPulse className="w-[8rem]" />
            </div>
          </div>
        );
      }
      const body = (
        <>
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate text-sm font-medium text-app-fg" title={order.customerName ?? undefined}>
              {clipName(order.customerName, 15)}
              {/\btest\b/i.test(order.customerName?.trim() ?? '') && (
                <span className="ml-1.5 inline-flex shrink-0 items-center rounded-full border border-danger-300 bg-danger-50 px-1.5 py-0.5 text-micro font-semibold uppercase tracking-wide text-danger-600 dark:border-danger-700 dark:bg-danger-900/30 dark:text-danger-400">Test</span>
              )}
              <DuplicatePill order={order} className="ml-1.5" />
              {order.isDuplicate === 'POSSIBLY_DUPLICATE' && (
                <span className="ml-1.5 inline-flex shrink-0 items-center rounded-full border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-micro font-semibold uppercase tracking-wide text-amber-700 dark:border-amber-700 dark:bg-amber-900/30 dark:text-amber-400">Possible dup</span>
              )}
              <OrderSourceTag orderSource={order.orderSource} />
              {renderExternalTag(order, 'ml-1.5')}
              {renderTypedInTag(order, 'ml-1.5')}
            </span>
            <OrderIdBadge id={order.id} orderNumber={order.orderNumber} currencyCode={order.currencyCode} textClassName="text-sm font-medium text-app-fg" />
          </div>
          <div className="flex items-center justify-between gap-2">
            {order.status === 'CART' ? (
              <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-700 dark:bg-amber-900/30 dark:text-amber-400">
                Cart
              </span>
            ) : order.status === 'CART_RECOVERED' ? (
              <span className="inline-flex items-center rounded-full bg-success-100 px-2 py-0.5 text-xs font-semibold text-success-700 dark:bg-success-900/30 dark:text-success-400">
                Recovering
              </span>
            ) : order.status === 'DUPLICATE_CART' ? (
              <span className="inline-flex items-center rounded-full bg-warning-100 px-2 py-0.5 text-xs font-semibold text-warning-700 dark:bg-warning-900/30 dark:text-warning-400">
                Duplicate
              </span>
            ) : (
              <OrderStatusBadge status={order.status} />
            )}
            <span className="whitespace-nowrap text-xs text-app-fg-muted">
              {formatOrderTimestamp(order.createdAt)}
            </span>
          </div>
          {order.customerPhoneDisplay && (
            <p className="font-mono text-xs text-app-fg-muted">{order.customerPhoneDisplay.replace(/\s+/g, '')}</p>
          )}
          {order.lastCsComment && (
            <MobileCommentPreview comment={order.lastCsComment.comment} />
          )}
        </>
      );

      // Cart / abandoned / recovered / duplicate rows open the quick-detail modal;
      // real orders open the peek modal.
      if (order.isExternalCart) {
        return <div className="space-y-1.5">{body}</div>;
      }
      if (order.status === 'CART' || order.status === 'ABANDONED' || order.status === 'RECOVERED' || order.status === 'DUPLICATE_CART') {
        return (
          <button
            type="button"
            onClick={() => openCartDetail(order)}
            className="-mx-3 -my-2.5 block w-full space-y-1.5 px-3 py-2.5 text-left"
          >
            {body}
          </button>
        );
      }
      return (
        <button
          type="button"
          onClick={() => setPeekOrder(order)}
          className="-mx-3 -my-2.5 block w-[calc(100%+1.5rem)] space-y-1.5 px-3 py-2.5 text-left"
        >
          {body}
        </button>
      );
    },
    [showSkeletonRows, openCartDetail, setPeekOrder],
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title={isMediaBuyer ? 'My Orders' : 'Marketing Orders'}
        mobileInlineActions
        description={
          isMediaBuyer
            ? 'Track your campaign orders.'
            : 'View orders by media buyer.'
        }
        actions={
          <PageHeaderMobileTools
            sheetTitle="Actions"
            triggerAriaLabel="Marketing orders tools"
            saveFilterKey
            mobileLeading={
              liveEvents != null && liveEvents.length > 0 ? (
                <LiveIndicator isConnected={liveState.isConnected} showGreen={liveState.showGreen} />
              ) : null
            }
            desktopActions
            desktopActionsLabel="Actions"
            desktop={
              // Quick actions only — Live, Refresh, and the date filter stay
              // inline; everything else moves to the Actions sheet (below).
              <>
                {liveEvents != null && liveEvents.length > 0 && (
                  <LiveIndicator isConnected={liveState.isConnected} showGreen={liveState.showGreen} />
                )}
                <PageRefreshButton />
                <DateFilterBar
                    startDate={dateFilters.startDate}
                    endDate={dateFilters.endDate}
                    startTime={dateFilters.startTime}
                    endTime={dateFilters.endTime}
                    periodAllTime={dateFilters.periodAllTime} chrome="pill" />
              </>
            }
            filtersBadgeCount={ordersToolbarFilterBadge}
            onApply={df.apply}
            applyDisabled={!df.dirty}
            onSheetOpen={df.reseed}
            filters={
              <>
                {/* Status stays immediate (not draft): it maps to several params
                    and is also driven by stat-strip tile clicks. */}
                {/* Currency filter — available to everyone on this page. Defaults
                    to "All currencies" and can override the global country switcher
                    to slice this mixed-currency order list by currency. */}
                {currencyFilterOptions ? (
                  <FilterField onClear={draftCurrency !== 'ALL' ? () => df.set('currency', null) : undefined}>
                    <FormSelect
                      value={draftCurrency}
                      onChange={(e) => df.set('currency', e.target.value !== 'ALL' ? e.target.value : null)}
                      options={currencyFilterOptions}
                      controlSize="sm"
                      className="!bg-transparent !border-transparent !text-center" inlineChevron
                      openAs="modal"
                      wrapperClassName="w-full"
                    />
                  </FilterField>
                ) : null}
                <FilterField>
                  <FormSelect
                    value={selectedStatus}
                    onChange={(e) => handleStatusChange(e.target.value)}
                    options={statusOptionsBase}
                    controlSize="sm"
                    className="!bg-transparent !border-transparent !text-center" inlineChevron
                    openAs="modal"
                    wrapperClassName="w-full"
                  />
                </FilterField>
                {showMediaBuyerColumn && secondary.mediaBuyersForFilter.length > 0 ? (
                  <FilterField onClear={draftMediaBuyerId !== 'ALL' ? () => df.set('mediaBuyerId', null) : undefined}>
                    <SearchableSelect
                      id="marketing-orders-filter-buyer-sheet"
                      value={draftMediaBuyerId}
                      onChange={(v) => df.set('mediaBuyerId', v && v !== 'ALL' ? v : null)}
                      options={[
                        { value: 'ALL', label: 'All media buyers' },
                        ...(isAdminUser ? [{ value: '__system__', label: 'System (unattributed)' }] : []),
                        ...secondary.mediaBuyersForFilter.map((b) => ({ value: b.id, label: b.name })),
                      ]}
                      triggerClassName="!bg-transparent !border-transparent !text-center" inlineChevron
                      wrapperClassName="w-full"
                      placeholder="All media buyers"
                      searchPlaceholder="Search buyers…"
                    />
                  </FilterField>
                ) : null}
                {secondary.productsForFilter.length > 0 ? (
                  <FilterField onClear={draftProductId !== 'ALL' ? () => df.set('productId', null) : undefined}>
                    <SearchableSelect
                      id="marketing-orders-filter-product-sheet"
                      value={draftProductId}
                      onChange={(v) => df.set('productId', v && v !== 'ALL' ? v : null)}
                      options={[
                        { value: 'ALL', label: 'All products' },
                        ...secondary.productsForFilter.map((p) => ({ value: p.id, label: p.name })),
                      ]}
                      triggerClassName="!bg-transparent !border-transparent !text-center" inlineChevron
                      wrapperClassName="w-full"
                      placeholder="All products"
                      searchPlaceholder="Search products…"
                    />
                  </FilterField>
                ) : null}
                {secondary.campaignsForFilter.length > 0 ? (
                  <FilterField onClear={draftCampaignId !== 'ALL' ? () => df.set('campaignId', null) : undefined}>
                    <SearchableSelect
                      id="marketing-orders-filter-form-sheet"
                      value={draftCampaignId}
                      onChange={(v) => df.set('campaignId', v && v !== 'ALL' ? v : null)}
                      options={[
                        { value: 'ALL', label: 'All forms' },
                        ...secondary.campaignsForFilter.map((c) => ({ value: c.id, label: c.name })),
                      ]}
                      triggerClassName="!bg-transparent !border-transparent !text-center" inlineChevron
                      wrapperClassName="w-full"
                      placeholder="All forms"
                      searchPlaceholder="Search forms…"
                    />
                  </FilterField>
                ) : null}
                <FilterField onClear={draftFormType !== 'ALL' ? () => df.set('formType', null) : undefined}>
                  <SearchableSelect
                    id="marketing-orders-filter-form-type-sheet"
                    value={draftFormType}
                    onChange={(v) => df.set('formType', v && v !== 'ALL' ? v : null)}
                    options={FORM_TYPE_FILTER_OPTIONS}
                    triggerClassName="!bg-transparent !border-transparent !text-center" inlineChevron
                    wrapperClassName="w-full"
                    placeholder="All form types"
                  />
                </FilterField>
              </>
            }
            sheet={({ closeSheet }) => (
              <>
                <CompareButton source="marketing-orders" />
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
                {canExport && (
                  <Button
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
                )}
                {isTestOrdersView && (
                  <Button
                    variant="danger"
                    size="sm"
                    className="h-12 w-full justify-center"
                    disabled={purgeFetcher.state !== 'idle'}
                    onClick={() => {
                      closeSheet();
                      setPurgeConfirmOpen(true);
                    }}
                  >
                    Delete all test orders
                  </Button>
                )}
              </>
            )}
          />
        }
      />

      <MobileDateFilterRow
        startDate={dateFilters.startDate}
        endDate={dateFilters.endDate}
        startTime={dateFilters.startTime}
        endTime={dateFilters.endTime}
        periodAllTime={dateFilters.periodAllTime}
      />

      {isMarketingSupervisor && viewerUserId && (
        <FilterPills
          variant="tab"
          options={[
            { label: 'My Team', value: 'team' },
            { label: 'My Performance', value: 'personal' },
          ]}
          value={myTeamTab}
          onChange={(v) => {
            setMyTeamTab(v as 'personal' | 'team');
            setSearchParams((p) => {
              const next = new URLSearchParams(p);
              next.set('page', '1');
              if (v === 'personal') {
                next.set('mediaBuyerId', viewerUserId);
              } else {
                next.delete('mediaBuyerId');
              }
              return next;
            });
          }}
        />
      )}

      {(() => {
            const ins = secondary;
            // When the supervisor/HoM toggles to "My Performance", use the
            // pre-fetched personal stats for the stat strip instead of the
            // team stats. Picklists + chart always come from the team bundle.
            const activeSecondary =
              myTeamTab === 'personal' && personalSecondary ? personalSecondary : ins;
            const mediaBuyerFilterOptions = [
              { value: 'ALL', label: 'All media buyers' },
              ...(isAdminUser ? [{ value: '__system__', label: 'System (unattributed)' }] : []),
              ...ins.mediaBuyersForFilter.map((b) => ({ value: b.id, label: b.name })),
            ];
            // KPI tiles use `metrics` from `getPerformanceMetrics` so Total /
            // Delivered / CR / DR match the dashboard (which uses the same source).
            // `statusCounts` is still used for the status filter dropdown and for
            // per-status click-through counts (Unassigned, Assigned, etc.).
            const defaultMetrics: MarketingMetrics = { totalOrders: 0, deliveredOrders: 0, deliveredRevenue: 0, confirmedOrders: 0, confirmationRate: 0, cpa: 0, trueRoas: 0, deliveryRate: 0, totalSpend: 0 };
            const m = activeSecondary.metrics ?? defaultMetrics;
            // statusCounts from the active bundle so My/Team stat strips match
            // the respective scope. The status dropdown options still use team
            // counts so all filter options are reachable.
            const statusCounts = activeSecondary.statusCounts ?? ins.statusCounts;
            const statusTotal = Object.entries(statusCounts).filter(([k]) => k !== 'DELETED').reduce((sum, [, n]) => sum + n, 0);
            // Cart orders: only DELIVERED/REMITTED count toward the marketing total
            // (those are the ones that graduated into real orders).
            const cartSc = activeSecondary.cartStatusCounts ?? {};
            const cartGraduatedDelivered = (cartSc['DELIVERED'] ?? 0) + (cartSc['REMITTED'] ?? 0);
            const grandTotal = statusTotal + cartGraduatedDelivered;
            const unprocessedCount = statusCounts['UNPROCESSED'] ?? 0;
            const csAssignedCount = statusCounts['CS_ASSIGNED'] ?? 0;
            const deliveredCount = (statusCounts['DELIVERED'] ?? 0) + (statusCounts['REMITTED'] ?? 0) + cartGraduatedDelivered;
            // Confirmed tile = narrow bucket (excluding delivered) so tiles tally to total
            const confirmedCount =
              (statusCounts['CONFIRMED'] ?? 0) +
              (statusCounts['AGENT_ASSIGNED'] ?? 0) +
              (statusCounts['DISPATCHED'] ?? 0) +
              (statusCounts['IN_TRANSIT'] ?? 0);
            // Confirmed-or-beyond for CR rate calc (includes delivered)
            const confirmedOrBeyond = confirmedCount + deliveredCount;
            // Unconfirmed = CS_ENGAGED only (Unassigned + Assigned shown as separate tiles)
            const unconfirmedCount = statusCounts['CS_ENGAGED'] ?? 0;
            const deletedCount = statusCounts['DELETED'] ?? 0;
            // Collapsed counts matching the stat strip tiles so dropdown and strip stay aligned.
            const collapsedCounts: Record<string, number> = {
              UNPROCESSED: unprocessedCount,
              CS_ASSIGNED: csAssignedCount,
              CS_ENGAGED: unconfirmedCount,
              CONFIRMED: confirmedCount,
              DELIVERED: deliveredCount,
              DELETED: deletedCount,
            };
            const statusOptions = [
              ...MARKETING_ORDERS_STATUSES.map((status) => ({
                value: status,
                label:
                  status === 'ALL'
                    ? `All Statuses (${grandTotal})`
                    : `${formatStatus(status)} (${collapsedCounts[status] ?? statusCounts[status] ?? 0})`,
              })),
              ...(enableFromCartStatusOption
                ? [{ value: FROM_CART_STATUS_VALUE, label: 'Cart abandonment' }]
                : []),
              ...(enableTestOrdersOption
                ? [{ value: TEST_ORDERS_STATUS_VALUE, label: 'Test orders' }]
                : []),
            ];

            return (
              <>
                <OverviewStatStrip
                  liveFlash={liveState.showGreen}
                  loading={deferredLoading}
                  items={[
                    {
                      label: (
                        <span className="inline-flex items-center gap-1">
                          Total
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); setBreakdownOpen(true); }}
                            className="text-app-fg-muted hover:text-app-fg transition-colors"
                            title="View order breakdown"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" />
                            </svg>
                          </button>
                        </span>
                      ),
                      value: grandTotal,
                      valueClassName: 'text-app-fg',
                      active: selectedStatus === 'ALL',
                      onClick: () => handleStatusChange('ALL'),
                    },
                    {
                      label: 'Unassigned',
                      value: unprocessedCount,
                      valueClassName: 'text-warning-600 dark:text-warning-400',
                      active: selectedStatus === 'UNPROCESSED',
                      onClick: () => handleStatusChange('UNPROCESSED'),
                    },
                    {
                      label: 'Assigned',
                      value: csAssignedCount,
                      valueClassName: 'text-info-600 dark:text-info-400',
                      active: selectedStatus === 'CS_ASSIGNED',
                      onClick: () => handleStatusChange('CS_ASSIGNED'),
                    },
                    {
                      label: 'Unconfirmed',
                      value: unconfirmedCount,
                      valueClassName: 'text-cyan-600 dark:text-cyan-400',
                      active: selectedStatus === 'CS_ENGAGED',
                      onClick: () => handleStatusChange('CS_ENGAGED'),
                    },
                    {
                      label: 'Confirmed',
                      value: confirmedCount,
                      valueClassName: 'text-brand-600 dark:text-brand-400',
                      active: selectedStatus === 'CONFIRMED',
                      onClick: () => handleStatusChange('CONFIRMED'),
                    },
                    {
                      label: 'Delivered',
                      value: deliveredCount,
                      valueClassName: 'text-success-600 dark:text-success-400',
                      active: selectedStatus === 'DELIVERED',
                      onClick: () => handleStatusChange('DELIVERED'),
                    },
                    ...(() => {
                      const cr = grandTotal > 0 ? (confirmedOrBeyond / grandTotal) * 100 : 0;
                      const dr = grandTotal > 0 ? (deliveredCount / grandTotal) * 100 : 0;
                      return [
                        {
                          label: 'CR',
                          value: `${cr.toFixed(1)}%`,
                          valueClassName: confirmationRateColorClass(cr),
                          title: 'Confirmation Rate: confirmed-or-beyond / total (DELETED excluded)',
                        },
                        {
                          label: 'DR',
                          value: <>{dr.toFixed(1)}%</>,
                          valueClassName: deliveryRateColorClass(dr),
                          title: 'Delivery Rate: delivered / total orders',
                        },
                      ];
                    })(),
                    {
                      label: 'Cart Abandonment',
                      value: activeSecondary.abandonedCartCount ?? '–',
                      valueClassName:
                        (activeSecondary.abandonedCartCount ?? 0) > 0
                          ? 'text-amber-600 dark:text-amber-400'
                          : 'text-app-fg',
                      title: 'Abandoned forms: our forms plus external form (Sheet) cart rows',
                      active: selectedStatus === FROM_CART_STATUS_VALUE,
                      ...(enableFromCartStatusOption
                        ? { onClick: () => handleStatusChange(FROM_CART_STATUS_VALUE) }
                        : {}),
                    },
                    {
                      // Everyone who entered the form in this period, whatever
                      // they became. Marketing otherwise only ever sees the
                      // survivors; the breakdown shows where the rest went.
                      label: (
                        <span className="inline-flex items-center gap-1">
                          Form Entries
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); setEntriesBreakdownOpen(true); }}
                            className="text-app-fg-muted hover:text-app-fg transition-colors"
                            title="View form entry breakdown"
                          >
                            <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M11.25 11.25l.041-.02a.75.75 0 011.063.852l-.708 2.836a.75.75 0 001.063.853l.041-.021M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9-3.75h.008v.008H12V8.25z" />
                            </svg>
                          </button>
                        </span>
                      ),
                      value:
                        activeSecondary.formEntryBreakdown === null
                          ? '–'
                          : activeSecondary.formEntryBreakdown?.total ?? 0,
                      valueClassName: 'text-app-fg',
                      title: 'Everyone who started the form in this period',
                    },
                    {
                      // Carry-over: orders delivered this period but generated in
                      // a prior month. Clickable — swaps the list to those orders
                      // (a created_at-based subset, not a status). Still excluded
                      // from the DR calc above.
                      label: carryOverTileLabel(dateFilters.startDate, dateFilters.endDate),
                      value: activeSecondary.deliveredThisMonth ?? 0,
                      valueClassName: 'text-success-600 dark:text-success-400',
                      title: 'Carry-over delivered: orders delivered this period but generated in a prior month. Click to view them. Does not affect Delivery Rate.',
                      active: selectedStatus === CARRY_OVER_STATUS_VALUE,
                      onClick: () => handleStatusChange(CARRY_OVER_STATUS_VALUE),
                    },
                    {
                      label: 'Deleted',
                      value: deletedCount,
                      valueClassName: deletedCount > 0
                        ? 'text-danger-600 dark:text-danger-400'
                        : 'text-app-fg',
                      active: selectedStatus === 'DELETED',
                      onClick: () => handleStatusChange('DELETED'),
                    },
                  ]}
                />

                <div className="list-panel">
                <ToolbarFiltersCollapsible
                  className="!border-0"
                  hideMobileSheet
                  badgeCount={ordersToolbarFilterBadge}
                  onApply={df.apply}
                  applyDisabled={!df.dirty}
                  onOpen={df.reseed}
                  searchRow={
                    <PageSearchControl
                      value={searchFilter || ''}
                      placeholder="Search by name, order number, or ID..."
                      title="Search orders"
                      onApply={applySearch}
                    />
                  }
                  desktopInlineFilters={
                    <>
                      {/* Currency filter — available to everyone (see toolbar note). */}
                      {currencyFilterOptions ? (
                        <InlineFilter
                          type="select"
                          value={draftCurrency}
                          defaultValue="ALL"
                          onChange={(v) => df.set('currency', v && v !== 'ALL' ? v : null)}
                          onClear={() => df.set('currency', null)}
                          options={currencyFilterOptions}
                          width="w-auto min-w-[9rem]"
                        />
                      ) : null}
                      {/* Status stays immediate (multi-param + tile-driven). */}
                      <InlineFilter
                        type="select"
                        value={selectedStatus}
                        onChange={handleStatusChange}
                        options={statusOptions}
                        width="w-auto min-w-[11rem]"
                      />
                      {showMediaBuyerColumn && ins.mediaBuyersForFilter.length > 0 ? (
                        <InlineFilter
                          type="searchable"
                          id="marketing-orders-filter-buyer"
                          value={draftMediaBuyerId}
                          defaultValue="ALL"
                          onChange={(v) => df.set('mediaBuyerId', v && v !== 'ALL' ? v : null)}
                          onClear={() => df.set('mediaBuyerId', null)}
                          options={mediaBuyerFilterOptions}
                          width="user"
                          placeholder="All media buyers"
                          searchPlaceholder="Search buyers…"
                        />
                      ) : null}
                      {ins.productsForFilter.length > 0 ? (
                        <InlineFilter
                          type="searchable"
                          id="marketing-orders-filter-product"
                          value={draftProductId}
                          defaultValue="ALL"
                          onChange={(v) => df.set('productId', v && v !== 'ALL' ? v : null)}
                          onClear={() => df.set('productId', null)}
                          options={[
                            { value: 'ALL', label: 'All products' },
                            ...ins.productsForFilter.map((p) => ({ value: p.id, label: p.name })),
                          ]}
                          width="product"
                          placeholder="All products"
                          searchPlaceholder="Search products…"
                        />
                      ) : null}
                      {ins.campaignsForFilter.length > 0 ? (
                        <InlineFilter
                          type="searchable"
                          id="marketing-orders-filter-form"
                          value={draftCampaignId}
                          defaultValue="ALL"
                          onChange={(v) => df.set('campaignId', v && v !== 'ALL' ? v : null)}
                          onClear={() => df.set('campaignId', null)}
                          options={[
                            { value: 'ALL', label: 'All forms' },
                            ...ins.campaignsForFilter.map((c) => ({ value: c.id, label: c.name })),
                          ]}
                          width="product"
                          placeholder="All forms"
                          searchPlaceholder="Search forms…"
                        />
                      ) : null}
                      <InlineFilter
                        type="select"
                        value={draftFormType}
                        defaultValue="ALL"
                        onChange={(v) => df.set('formType', v && v !== 'ALL' ? v : null)}
                        onClear={() => df.set('formType', null)}
                        options={FORM_TYPE_FILTER_OPTIONS}
                        width="sort"
                      />
                      <InlineFilter
                        type="select"
                        value={draftSortValue}
                        defaultValue="createdAt:desc"
                        onChange={setDraftSort}
                        onClear={() => df.setMany({ sortBy: null, sortOrder: null })}
                        options={[
                          { value: 'createdAt:desc', label: 'Newest first' },
                          { value: 'createdAt:asc', label: 'Oldest first' },
                          { value: 'totalAmount:desc', label: 'Highest amount' },
                          { value: 'totalAmount:asc', label: 'Lowest amount' },
                          { value: 'updatedAt:desc', label: 'Recently updated' },
                        ]}
                        width="sort"
                      />
                    </>
                  }
                  sheetFilterBody={null}
                />
                </div>
              </>
            );
      })()}

      {showChartView ? (
        showSkeletonRows ? (
          <OrdersChartViewShellSkeleton />
        ) : (
          <OrdersChartView
            statusCounts={secondary.statusCounts}
            total={Object.values(secondary.statusCounts).reduce((sum, n) => sum + n, 0)}
            scopeLabel="Marketing orders"
            dailyCounts={secondary.dailyCounts}
            collapseForCS
          />
        )
      ) : (
      <>
      <div className={`list-panel scroll-mt-4 ${ORDER_TABLE_PANEL_CLASS}`}>
        <CompactTable<Order>
          withCard={false}
          columnVisibilityKey="admin.marketing.orders"
          columns={marketingOrderColumns}
          rows={showSkeletonRows ? DEFERRED_PLACEHOLDER_ROWS : orders}
          rowKey={(order) => order.id}
          rowClassName={() => liveState.showGreen ? 'animate-live-flash-row' : ''}
          renderMobileCard={renderMarketingOrderMobileCard}
          emptyTitle={
            listFailed
              ? 'This list could not be loaded'
              : isCartAbandonmentView
                ? 'No abandoned carts'
                : 'No orders match your filters'
          }
          emptyDescription={
            listFailed
              ? 'The request failed, so these rows are missing rather than absent. Refresh, or try a smaller page size.'
              : isCartAbandonmentView
                ? 'Every captured cart has been recovered or cleared.'
                : 'Try adjusting your status filter or search query'
          }
        />
      </div>
      {/* Pagination — same layout as Sales Orders list; page size is fixed at 20 in the route loader.
          We deliberately gate the skeleton on `deferredLoading` (initial Suspense fallback) NOT
          `showSkeletonRows` (which also goes true on `isLoaderRefetchBusy`). Reason: the pointerdown
          handler in `useLoaderRefetchBusy` calls `flushSync(setArmed(true))` synchronously, which
          would re-render this section between the click's pointerdown and click events. If the real
          `<Pagination>` is replaced with non-interactive skeleton bars in that gap, the browser
          loses its click target and the navigation never fires — pagination clicks silently no-op.
          Keep Pagination mounted across refetches so click handlers stay alive. */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-3">
        {deferredLoading ? (
          <>
            <p className="text-sm m-0 min-h-[1.25rem] flex items-center">
              <span
                className="inline-block h-4 w-52 max-w-[90vw] rounded-md bg-app-border/75 dark:bg-app-border/60 animate-pulse sm:w-72"
                aria-hidden
              />
            </p>
            <div className="flex items-center gap-2 shrink-0" aria-hidden>
              <span className="inline-block h-8 w-[4.5rem] rounded-lg bg-app-border/65 dark:bg-app-border/55 animate-pulse" />
              <span className="inline-block h-8 w-28 rounded-lg bg-app-border/65 dark:bg-app-border/55 animate-pulse" />
              <span className="inline-block h-8 w-[4.5rem] rounded-lg bg-app-border/65 dark:bg-app-border/55 animate-pulse" />
            </div>
          </>
        ) : (
          <>
            <p className="text-sm text-app-fg-muted">
              {(() => {
                const noun = isCartAbandonmentView ? 'carts' : 'orders';
                return total > 0
                  ? `Showing ${(page - 1) * limit + 1}–${Math.min(page * limit, total)} of ${total} ${noun}`
                  : `No ${noun}`;
              })()}
            </p>
            <Pagination page={page} totalPages={totalPages} pageParam="page" pageSize={limit} pageSizeParam="perPage" />
          </>
        )}
      </div>
      </>
      )}

      <ExportModal
        open={showExportModal}
        onClose={() => setShowExportModal(false)}
        config={EXPORT_CONFIGS.marketing_orders}
        picklists={secondary.marketingExportPicklists}
        initialFilters={{
          status: selectedStatus !== 'ALL' ? selectedStatus : undefined,
          search: searchFilter || undefined,
          mediaBuyerId: searchParams.get('mediaBuyerId') || undefined,
          ...(dateFilters.periodAllTime
            ? { periodAllTime: true as const }
            : dateFilters.startDate && dateFilters.endDate
              ? { startDate: dateFilters.startDate, endDate: dateFilters.endDate }
              : {}),
        }}
      />

      {/* Quick-detail modal for an abandoned cart row (read-only on the Marketing
          page — recover / clear / phone-reveal stay CS-side). */}
      <AbandonedCartDetailModal
        cart={
          viewCartOrderId && cartDetailFetcher.state === 'idle'
            ? cartDetailFetcher.data?.cart ?? null
            : null
        }
        canReveal={false}
        cartStatus="ABANDONED"
        onClose={() => setViewCartOrderId(null)}
      />

      {purgeConfirmOpen && (
        <Modal open onClose={() => { if (purgeFetcher.state === 'idle') setPurgeConfirmOpen(false); }} maxWidth="max-w-sm" contentClassName="p-6">
          <h3 className="text-lg font-semibold text-app-fg mb-2">Delete all test orders</h3>
          <p className="text-sm text-app-fg-muted mb-4">
            This will delete all orders where the customer name contains &ldquo;test&rdquo;. Deleted orders are removed from metrics but stay in the database. Pre-confirmation and cancelled orders are affected &mdash; stock-moved orders are skipped.
          </p>
          {purgeFetcher.state === 'idle' && purgeFetcher.data ? (
            <div className="mb-4">
              {purgeFetcher.data.success ? (
                <div className="rounded-lg border border-success-300 bg-success-50 dark:border-success-700 dark:bg-success-900/20 px-4 py-3">
                  <p className="text-sm font-semibold text-success-700 dark:text-success-300">
                    {purgeFetcher.data.deleted ?? 0} test order{(purgeFetcher.data.deleted ?? 0) !== 1 ? 's' : ''} deleted
                  </p>
                  {(purgeFetcher.data.skipped ?? 0) > 0 && (
                    <p className="text-xs text-success-600 dark:text-success-400 mt-0.5">
                      {purgeFetcher.data.skipped} skipped (stock already moved)
                    </p>
                  )}
                </div>
              ) : (
                <div className="rounded-lg border border-danger-300 bg-danger-50 dark:border-danger-700 dark:bg-danger-900/20 px-4 py-3">
                  <p className="text-sm font-semibold text-danger-700 dark:text-danger-300">
                    {purgeFetcher.data.error ?? 'Failed to delete test orders'}
                  </p>
                </div>
              )}
            </div>
          ) : null}
          <div className="flex gap-2 justify-end">
            <Button variant="secondary" onClick={() => setPurgeConfirmOpen(false)} disabled={purgeFetcher.state !== 'idle'}>
              {purgeFetcher.data?.success ? 'Done' : 'Cancel'}
            </Button>
            {!purgeFetcher.data?.success && (
              <Button
                variant="danger"
                disabled={purgeFetcher.state !== 'idle'}
                loading={purgeFetcher.state !== 'idle'}
                loadingText="Cancelling..."
                onClick={() => {
                  purgeFetcher.submit({ intent: 'purgeTestOrders' }, { method: 'post' });
                }}
              >
                Delete all test orders
              </Button>
            )}
          </div>
        </Modal>
      )}

      {/* Mobile peek modal — shows order details + actions */}
      <Modal
        open={!!peekOrder}
        onClose={() => setPeekOrder(null)}
        maxWidth="max-w-sm"
        contentClassName="p-5"
      >
        {peekOrder && (() => {
          const o = peekOrder;
          return (
            <div className="space-y-4">
              {/* Header: customer + order ID */}
              <div className="flex items-center justify-between gap-2">
                <p className="text-sm font-semibold text-app-fg truncate min-w-0" title={o.customerName ?? undefined}>{clipName(o.customerName)}</p>
                <OrderIdBadge id={o.id} orderNumber={o.orderNumber} currencyCode={o.currencyCode} textClassName="text-sm font-medium text-app-fg" />
              </div>

              {/* Details */}
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-app-fg-muted">Status</span>
                  <OrderStatusBadge status={o.status} />
                </div>
                <div className="flex justify-between">
                  <span className="text-app-fg-muted">Product</span>
                  <span className="text-app-fg text-right truncate max-w-[60%]">
                    {o.primaryProductName?.trim() || '—'}
                    {(o.primaryQuantity ?? 0) >= 1 ? <span className="text-app-fg-muted"> · qty {o.primaryQuantity}</span> : null}
                    {(o.itemCount ?? 0) > 1 ? <span className="text-app-fg-muted"> +{(o.itemCount ?? 0) - 1}</span> : null}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-app-fg-muted">Amount</span>
                  <span className="font-medium">
                    <NairaPrice amount={o.totalAmount ? Number(o.totalAmount) : null} currencyCode={o.currencyCode} />
                  </span>
                </div>
                {o.campaignName?.trim() && (
                  <div className="flex justify-between">
                    <span className="text-app-fg-muted">Form</span>
                    <span className="text-app-fg text-right truncate max-w-[60%]">{o.campaignName}</span>
                  </div>
                )}
                {o.mediaBuyerName && (
                  <div className="flex justify-between">
                    <span className="text-app-fg-muted">Media buyer</span>
                    <span className="text-app-fg text-right truncate max-w-[60%]">{o.mediaBuyerName}</span>
                  </div>
                )}
                <div className="flex justify-between">
                  <span className="text-app-fg-muted">Created</span>
                  <span className="text-app-fg">{formatOrderTimestamp(o.createdAt)}</span>
                </div>
              </div>

              {/* Actions */}
              {o.status !== 'ABANDONED' && o.status !== 'RECOVERED' && (
              <div className="flex items-center gap-2 pt-1 border-t border-app-border">
                <Link
                  to={orderDetailHref('/admin/orders', o.id, 'marketing')}
                  prefetch="intent"
                  className="btn-primary btn-sm inline-flex flex-1 items-center justify-center"
                  onClick={() => setPeekOrder(null)}
                >
                  View order
                </Link>
              </div>
              )}
            </div>
          );
        })()}
      </Modal>
      {/* Order breakdown modal */}
      <Modal open={breakdownOpen} onClose={() => setBreakdownOpen(false)} maxWidth="max-w-xs">
        <div className="p-5 space-y-3">
          <h3 className="text-base font-semibold text-app-fg">Order Breakdown</h3>
          {(() => {
            const cartSc = secondary.cartStatusCounts ?? {};
            const funnelTotal = Object.entries(secondary.statusCounts ?? {}).filter(([k]) => k !== 'DELETED').reduce((s, [, n]) => s + n, 0);
            const cartDelivered = (cartSc['DELIVERED'] ?? 0) + (cartSc['REMITTED'] ?? 0);
            return (
              <div className="space-y-2 text-sm">
                <div className="flex justify-between">
                  <span className="text-app-fg-muted">Funnel orders</span>
                  <span className="font-semibold text-app-fg">{funnelTotal.toLocaleString()}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-app-fg-muted">Delivered cart orders</span>
                  <span className="font-semibold text-app-fg">{cartDelivered.toLocaleString()}</span>
                </div>
                <div className="flex justify-between pt-2 border-t border-app-border">
                  <span className="font-semibold text-app-fg">Total</span>
                  <span className="font-bold text-app-fg">{(funnelTotal + cartDelivered).toLocaleString()}</span>
                </div>
              </div>
            );
          })()}
        </div>
      </Modal>

      <Modal open={entriesBreakdownOpen} onClose={() => setEntriesBreakdownOpen(false)} maxWidth="max-w-xs">
        <div className="p-5 space-y-3">
          <h3 className="text-base font-semibold text-app-fg">Form Entries Breakdown</h3>
          {(() => {
            const fe = secondary.formEntryBreakdown ?? { converted: 0, pending: 0, abandoned: 0, blocked: 0, cleared: 0, total: 0 };
            // Carry the active period so a drill-down lands on the same window
            // the tile counted, not that page's own default range.
            // Both destinations read `period=all_time` (not periodAllTime) and
            // fall back to TODAY when no dates are present — so an all-time tile
            // must say so explicitly or the drill-down silently shows one day.
            const period = dateFilters.periodAllTime
              ? 'period=all_time'
              : `startDate=${encodeURIComponent(dateFilters.startDate)}&endDate=${encodeURIComponent(dateFilters.endDate)}`;
            // Each destination already lists ITS OWN record type with the right
            // columns and permissions. The total is deliberately NOT a link:
            // no single table legitimately holds orders, carts and blocked
            // attempts together, and forcing them into one view is how a
            // number starts meaning something other than its label.
            //
            // "Became an order" has no link: ?fromCart=1 lists the cart backlog
            // with includeRecovered, so it cannot isolate the converted subset.
            // Sending it there would show the same rows as "Abandoned", which is
            // worse than no link at all.
            const rows: Array<[string, number, string | null]> = [
              ['Became an order', fe.converted, null],
              ['Still in cart pipeline', fe.pending, `/admin/sales/cart-orders?${period}`],
              ['Abandoned, no order', fe.abandoned, `/admin/marketing/orders?fromCart=1&${period}`],
              // A repeat ORDER the hourly clean-up removed was created, flagged and
              // shown first: never call it "blocked" (CEO 2026-12-17).
              ['Repeat order, cleared at clean-up', fe.cleared ?? 0, `/admin/marketing/cross-funnel?${period}`],
              // Only a submit that never became an order. Hidden at 0.
              ...(fe.blocked > 0
                ? [['Blocked as duplicate', fe.blocked, `/admin/marketing/cross-funnel?${period}`] as [string, number, string | null]]
                : []),
            ];
            return (
              <div className="space-y-2 text-sm">
                {rows.map(([label, value, href]) => (
                  <div key={label} className="flex justify-between">
                    {href && value > 0 ? (
                      <Link
                        to={href}
                        onClick={() => setEntriesBreakdownOpen(false)}
                        className="text-info-600 hover:underline dark:text-info-400"
                      >
                        {label}
                      </Link>
                    ) : (
                      <span className="text-app-fg-muted">{label}</span>
                    )}
                    <span className="font-semibold text-app-fg">{value.toLocaleString()}</span>
                  </div>
                ))}
                <div className="flex justify-between pt-2 border-t border-app-border">
                  <span className="font-semibold text-app-fg">Total entries</span>
                  <span className="font-bold text-app-fg">{fe.total.toLocaleString()}</span>
                </div>
              </div>
            );
          })()}
        </div>
      </Modal>
    </div>
  );
}
