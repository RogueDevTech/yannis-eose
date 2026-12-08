import { useCallback, useEffect, useMemo, useState } from 'react';
import { generateInvoicePdf } from '~/lib/invoice-pdf';
import { InvoicePreviewModal } from '~/components/ui/invoice-preview-modal';
import { Modal } from '~/components/ui/modal';
import type { OrderInvoice } from '~/features/orders/types';
import { formatOrderNumber } from '@yannis/shared';
import { Link, useFetcher, useLocation, useNavigation, useSearchParams } from '@remix-run/react';
import {
  CompactTable,
  CompactTableActionButton,
  type CompactTableColumn,
} from '~/components/ui/compact-table';
import { useLoaderRefetchBusy } from '~/hooks/use-loader-refetch-busy';
import { usePersistedRemittanceSelection } from '~/hooks/usePersistedRemittanceSelection';
import { Button } from '~/components/ui/button';
import { DateFilterBar } from '~/components/ui/date-filter-bar';
import { DateInput } from '~/components/ui/date-input';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import { PageRefreshButton } from '~/components/ui/page-refresh-button';
import { PageHeader } from '~/components/ui/page-header';
import { PageHeaderMobileTools } from '~/components/ui/page-header-mobile-tools';
import { CompareButton } from '~/features/compare/CompareButton';
import { FilterDismiss } from '~/components/ui/filter-dismiss';
import { InlineFilter } from '~/components/ui/inline-filter';
import { useBaseCurrency } from '~/contexts/currencies-catalog-context';
import { ToolbarFiltersCollapsible } from '~/components/ui/toolbar-filters-collapsible';
import { SearchableSelect } from '~/components/ui/searchable-select';
import { StatusBadge } from '~/components/ui/status-badge';
import { NairaPrice } from '~/components/ui/naira-price';
import { Tabs } from '~/components/ui/tabs';
import { PaidOnlinePanel, type PaidOnlineOrder } from './PaidOnlinePanel';
import { FormSelect } from '~/components/ui/form-select';
import { OverviewStatStrip } from '~/components/ui/overview-stat-strip';
import { RemittanceInfoIcon, FormulaBreakdownModal } from './remittance-info-modals';
import { LocalExportModal } from '~/components/ui/local-export-modal';
import { PageSearchControl } from '~/components/ui/page-search-control';
import { SortMenu } from '~/components/ui/sort-menu';
import { TableActionButton } from '~/components/ui/table-action-button';
import { TableRowActionsSheet } from '~/components/ui/table-row-actions-sheet';
import { useNavigate } from '@remix-run/react';
import { invalidateCachedLoader } from '~/lib/loader-cache';
import { getBrowserApiBaseUrl } from '~/lib/browser-api-base';
import type { EligibleOrder } from './eligible-order';
import { CashStatementExportModal } from './CashStatementExportModal';
import { useActiveCompanyOrderPrefix } from '~/contexts/branches-catalog-context';

export interface DeliveryRemittanceListItem {
  id: string;
  logisticsLocationId: string;
  sentBy: string;
  /** Resolved on the server — avoids "Unknown user" when the accountant is outside the first page of `users.list`. */
  sentByName?: string | null;
  receiptUrls: string[];
  status: string;
  sentAt: string;
  locationName: string | null;
  locationProviderName: string | null;
  orderCount: number;
  disputeReason?: string | null;
  outcomeStatus?: 'APPROVED' | 'DISPUTED' | 'SENT' | string;
  outcomeAmount?: string;
  outcomeOrderCount?: number;
  outcomeReason?: string | null;
  receivedAt?: string | null;
  duplicateOrderCount?: number;
  /** Frozen currency of the batch (single-currency per batch). NGN/absent → ₦. */
  currencyCode?: string | null;
  deliveryFeeTotal?: string | null;
}

export interface DeliveryRemittanceDetail extends DeliveryRemittanceListItem {
  notes?: string | null;
  receivedAt?: string | null;
  receivedBy?: string | null;
  receivedByName?: string | null;
  commitmentFee?: string | null;
  posFee?: string | null;
  failedDeliveryCost?: string | null;
  discount?: string | null;
  waybillCost?: string | null;
  orders: Array<{
    id: string;
    orderNumber: number | null;
    customerName: string;
    totalAmount: string | null;
    currencyCode?: string;
    deliveryFee: string | null;
    deliveredAt: string | null;
    status: string;
    invoice: OrderInvoice | null;
    isDuplicate?: string | null;
    duplicateOfId?: string | null;
  }>;
}

export interface DeliveryRemittanceSummary {
  /** Delivered orders not yet on a cash remittance batch (same scope as Awaiting tab, ignores batch date filter). */
  awaitingAmount: string;
  awaitingCount: string;
  awaitingGrossAmount?: string;
  awaitingDeliveryFees?: string;
  awaitingDeliveryFeeCount?: string;
  totalRemitted: string;
  pendingAmount: string;
  receivedAmount: string;
  disputedAmount: string;
  totalCount: string;
  batchedOrderCount?: string;
  pendingCount: string;
  receivedCount: string;
  disputedCount: string;
  deliveredCount?: string;
  deliveredAmount?: string;
  deliveredNetAmount?: string;
  grossOrderValue?: string;
  totalDeliveryFees?: string;
  deliveryFeeCount?: string;
  totalCommitmentFees?: string;
  commitmentFeeCount?: string;
  totalPosFees?: string;
  posFeeCount?: string;
  totalFailedDeliveryCosts?: string;
  failedDeliveryCount?: string;
}

export interface DeliveryRemittancesPageProps {
  remittances: DeliveryRemittanceListItem[];
  pagination: { total: number; totalPages: number; page: number; pageSize: number; pageSizeOptions?: number[] };
  locations: Array<{ id: string; name: string; providerId?: string | null; providerName?: string | null }>;
  filters: {
    status: string;
    location: string;
    /** Phase 18 — sent-by filter (accountant who recorded the remittance). */
    sentBy: string;
    startDate: string;
    endDate: string;
    periodAllTime: boolean;
    /** Server-side search for the Awaiting remittance tab (`q` query param). */
    eligibleQ: string;
    /** Server-side search for the Remitted tab (`rq` query param). */
    remittanceSearch: string;
    /** Controls which date column stat strip uses. 'createdAt' matches dashboard (default). */
    dateScope?: 'createdAt' | 'deliveredAt';
  };
  userMap: Record<string, string>;
  /** Phase 18 — accountants (Finance / admin / Finance hat) for the Sent by select. */
  sentByOptions: Array<{ id: string; name: string }>;
  /** Delivered orders not yet on a remittance — current page (server-paginated). */
  eligibleOrders: EligibleOrder[];
  eligiblePagination: { total: number; totalPages: number; page: number; pageSize: number };
  /** Phase 18 — total eligible on server (modal shows this when only a slice is fetched). */
  eligibleTotal: number;
  summary: DeliveryRemittanceSummary;
  /** Phase 21 — true when the actor can record a new cash remittance. */
  canCreateRemittance: boolean;
  /** Phase 21 — true when the actor can mark a remittance Received (cascades DELIVERED→REMITTED). */
  canMarkReceived: boolean;
  viewMode?: 'batches' | 'orders';
  remittanceOrders?: RemittanceOrderRow[];
  remittanceOrdersPagination?: { total: number; totalPages: number };
  /** Delivered, paid online (Paystack) orders waiting for finance to confirm. */
  paidOnline?: { orders: PaidOnlineOrder[]; total: number; totalAmount: string };
}

export interface RemittanceOrderRow {
  id: string;
  customerName: string;
  orderNumber: string | null;
  totalAmount: string;
  currencyCode?: string;
  deliveryFee: string | null;
  deliveredAt: string | null;
  status: string;
  remittanceId: string;
  remittanceStatus: string;
  sentAt: string;
  locationName: string | null;
  providerName: string | null;
  isDuplicate: string | null;
  duplicateOfId: string | null;
  csName: string | null;
  branchName: string | null;
  category: 'marketing' | 'cart' | 'follow-up' | 'offline';
}

function formatDeliveredAt(iso: string | null): string {
  if (!iso) return '—';
  try {
    // Date + time (12-hour) — finance ops want to see WHEN a delivery landed
    // not just the day, especially when reconciling same-day batches.
    return new Date(iso).toLocaleString('en-NG', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return iso;
  }
}

/**
 * The amount to remit for an eligible order = the ORDER total, not the invoice
 * total. The order header (and its line items) is authoritative; the auto-
 * generated invoice can hold a STALE value — e.g. a DRAFT invoice created at
 * order time that was never re-synced after a value correction / retrack.
 * (Real case: order 69269 header ₦29,500 / line items ₦29,500, but its DRAFT
 * invoice still read ₦58,000, inflating the batch total by ₦28,500 vs the
 * "Awaiting · Period" tile which correctly sums order totals.) Using the order
 * total keeps the row amount, the selection total, and the stat tile in sync.
 */
function eligibleLineAmount(o: EligibleOrder): number {
  const raw = o.totalAmount;
  return raw != null && raw !== '' ? Number(raw) : 0;
}

const STATUS_LABEL: Record<string, string> = {
  SENT: 'Pending',
  RECEIVED: 'Received',
  DISPUTED: 'Disputed',
};

export function DeliveryRemittancesPage({
  remittances,
  pagination,
  locations,
  filters,
  userMap,
  sentByOptions,
  eligibleOrders,
  eligiblePagination,
  eligibleTotal,
  summary,
  canCreateRemittance,
  canMarkReceived,
  viewMode = 'batches',
  remittanceOrders = [],
  remittanceOrdersPagination,
  paidOnline,
}: DeliveryRemittancesPageProps) {
  const companyPrefix = useActiveCompanyOrderPrefix();
  const [searchParams, setSearchParams] = useSearchParams();
  const baseCurrency = useBaseCurrency();
  // The currency all stat totals + summary amounts display in. The API reports
  // it: the one country in scope (top-bar switcher), or NGN when several
  // countries were converted at current FX rates (never a 1:1 mix).
  const activeCurrencyCode =
    ((summary as unknown as { summaryCurrencyCode?: string } | null)?.summaryCurrencyCode) ?? baseCurrency.code;
  const location = useLocation();
  const navigation = useNavigation();
  const { busy: isLoaderRefetchBusy, primeSamePathRefetch } = useLoaderRefetchBusy();
  // Also treat same-page navigation as loading so skeleton stays visible
  // while deferred data resolves (prevents empty-state flash on filter change).
  const isNavigatingOnPage =
    navigation.state === 'loading' &&
    navigation.location?.pathname === location.pathname;
  const isPageLoading = isLoaderRefetchBusy || isNavigatingOnPage;
  const { totalPages, page, pageSize, pageSizeOptions } = pagination;
  const {
    totalPages: eligibleTotalPages,
    page: eligiblePage,
    pageSize: eligiblePageSize,
  } = eligiblePagination;
  const navigateTo = useNavigate();
  const [showExportModal, setShowExportModal] = useState(false);
  // In-modal export filters (batches view). Prefilled from the page's active
  // filters when the modal opens, then editable independently. `fetchAllRows`
  // reads these so the generated report reflects exactly what the user picked.
  const [exportFilters, setExportFilters] = useState({
    status: filters.status ?? '',
    location: filters.location ?? '',
    sentBy: filters.sentBy ?? '',
    startDate: filters.startDate ?? '',
    endDate: filters.endDate ?? '',
    dateScope: (filters.dateScope ?? 'createdAt') as 'createdAt' | 'deliveredAt',
  });
  useEffect(() => {
    if (!showExportModal) return;
    setExportFilters({
      status: filters.status ?? '',
      location: filters.location ?? '',
      sentBy: filters.sentBy ?? '',
      startDate: filters.startDate ?? '',
      endDate: filters.endDate ?? '',
      dateScope: (filters.dateScope ?? 'createdAt') as 'createdAt' | 'deliveredAt',
    });
  }, [showExportModal, filters.status, filters.location, filters.sentBy, filters.startDate, filters.endDate, filters.dateScope]);
  const [showCashStatementModal, setShowCashStatementModal] = useState(false);
  const [eligibleInvoicePreview, setEligibleInvoicePreview] = useState<OrderInvoice | null>(null);
  const generateInvoiceFetcher = useFetcher<{ success?: boolean; error?: string }>();
  const [generatingOrderId, setGeneratingOrderId] = useState<string | null>(null);
  const isGeneratingInvoice = generateInvoiceFetcher.state !== 'idle';
  // Clear generating state + reload on success
  useEffect(() => {
    if (generateInvoiceFetcher.state === 'idle' && generateInvoiceFetcher.data?.success) {
      setGeneratingOrderId(null);
      primeSamePathRefetch();
      window.location.reload();
    }
  }, [generateInvoiceFetcher.state, generateInvoiceFetcher.data, primeSamePathRefetch]);
  // Selection persists to localStorage so a finance user can check a batch of
  // orders, navigate away to verify something, and return without re-checking.
  const {
    selectedIds: eligibleSelectedIds,
    setSelectedIds: setEligibleSelectedIds,
    selectedById: selectedEligibleById,
    setSelectedById: setSelectedEligibleById,
  } = usePersistedRemittanceSelection<EligibleOrder>();
  const [infoModal, setInfoModal] = useState<string | null>(null);
  const [dateScopeModalOpen, setDateScopeModalOpen] = useState(false);

  /**
   * Default: Awaiting remittance; `?tab=remittances` is the batch list.
   * While the loader refetches after a tab click, read `tab` from the **pending** URL so the
   * underline switches immediately; tables keep using stale rows + `loading` overlay until idle.
   */
  const tabSearch =
    navigation.state === 'loading' &&
    navigation.location &&
    navigation.location.pathname === location.pathname
      ? navigation.location.search
      : location.search;
  const viewTab = useMemo(() => {
    const p = new URLSearchParams(tabSearch);
    const t = p.get('tab');
    return t === 'remittances' ? 'remittances' : t === 'paid-online' ? 'paid-online' : 'eligible';
  }, [tabSearch]);

  /**
   * Same trick as `viewTab` — read the status pill value from the *pending*
   * URL during loader revalidation, so the pill snaps to the clicked value
   * on the same React tick instead of waiting for the server response.
   * CEO directive: no sluggish UI feedback.
   */
  const pendingStatus = useMemo(() => {
    const p = new URLSearchParams(tabSearch);
    return p.get('status') ?? '';
  }, [tabSearch]);

  const setViewTab = useCallback(
    (tab: 'remittances' | 'eligible') => {
      primeSamePathRefetch();
      setSearchParams(
        (p) => {
          const next = new URLSearchParams(p);
          next.set('page', '1');
          if (tab === 'remittances') next.set('tab', 'remittances');
          else next.delete('tab');
          return next;
        },
        { replace: true },
      );
    },
    [primeSamePathRefetch, setSearchParams],
  );

  const handleLocationChange = (locationId: string) => {
    primeSamePathRefetch();
    setSearchParams((p) => {
      const next = new URLSearchParams(p);
      next.set('page', '1');
      next.set('eligiblePage', '1');
      if (!locationId || locationId === 'ALL') next.delete('location');
      else next.set('location', locationId);
      return next;
    });
  };

  const handleEligibleSearchChange = (value: string) => {
    const trimmed = value.trim();
    primeSamePathRefetch();
    setSearchParams((p) => {
      const next = new URLSearchParams(p);
      next.set('eligiblePage', '1');
      if (!trimmed) next.delete('q');
      else next.set('q', trimmed);
      return next;
    });
  };

  const handleRemittanceSearchChange = (value: string) => {
    const trimmed = value.trim();
    primeSamePathRefetch();
    setSearchParams((p) => {
      const next = new URLSearchParams(p);
      next.set('page', '1');
      if (!trimmed) next.delete('rq');
      else next.set('rq', trimmed);
      return next;
    });
  };

  const handleSentByChange = (userId: string) => {
    primeSamePathRefetch();
    setSearchParams((p) => {
      const next = new URLSearchParams(p);
      next.set('page', '1');
      if (!userId) next.delete('sentBy');
      else next.set('sentBy', userId);
      return next;
    });
  };

  const handleStatusChange = (status: string) => {
    // Paint the table overlay on the SAME frame as the click — without this,
    // `isLoaderRefetchBusy` only goes true once Remix has scheduled the
    // navigation, which can look unresponsive on fast networks.
    primeSamePathRefetch();
    setSearchParams((p) => {
      const next = new URLSearchParams(p);
      next.set('page', '1');
      if (!status) next.delete('status');
      else next.set('status', status);
      return next;
    });
  };

  const s = summary as unknown as Record<string, unknown>;
  // Use remittedOnlyCount (orders with status=REMITTED in the orders table) as the
  // canonical count for both the tab pill and stat strip so the numbers always match.
  const receivedOrderCount = Number(s.remittedOnlyCount ?? s.receivedOrderCount ?? s.grossOrderCount ?? summary.receivedCount ?? 0);
  const disputedOrderCount = Number(s.disputedOrderCount ?? summary.disputedCount ?? 0);
  const remittedOrderCount = Number(summary.batchedOrderCount ?? 0) || (receivedOrderCount + Number(summary.pendingCount ?? 0) + disputedOrderCount);
  const hasFilters = !!filters.location || !!filters.sentBy;
  const hasEligibleFilters = !!filters.location || !!filters.eligibleQ;

  /** So the detail page can link “Back” / breadcrumb to the same list URL (tab, page, filters). */
  const remittanceDetailLinkState = useMemo(
    () => ({ from: `${location.pathname}${location.search}` }),
    [location.pathname, location.search],
  );

  const remittanceToolbarFilterBadge = useMemo(() => {
    let n = 0;
    if (filters.location) n += 1;
    if (filters.sentBy) n += 1;
    if (filters.remittanceSearch) n += 1;
    return n;
  }, [filters.location, filters.sentBy, filters.remittanceSearch]);

  const remittanceColumns: CompactTableColumn<DeliveryRemittanceListItem>[] = useMemo(
    () => [
      {
        key: 'sn',
        header: 'S/N',
        hideable: false,
        render: (_r, i) => (
          <span className="text-xs font-mono text-app-fg-muted">
            {(page - 1) * pageSize + i + 1}
          </span>
        ),
      },
      {
        key: 'location',
        header: 'Location',
        render: (r) => (
          <span className="text-sm text-app-fg">
            {r.locationName
              ? r.locationProviderName
                ? `${r.locationName}: ${r.locationProviderName}`
                : r.locationName
              : '—'}
          </span>
        ),
      },
      {
        key: 'sentBy',
        header: 'Sent by',
        render: (r) => (
          <span className="text-sm text-app-fg-muted">
            {r.sentByName?.trim() || userMap[r.sentBy] || `${r.sentBy.slice(0, 8)}…`}
          </span>
        ),
      },
      {
        key: 'orderCount',
        header: 'Orders',
        align: 'right',
        render: (r) => (
          <div className="flex items-center justify-end gap-1.5">
            <span className="tabular-nums">{r.orderCount}</span>
            {(r.duplicateOrderCount ?? 0) > 0 && (
              <span className="shrink-0 rounded bg-warning-100 dark:bg-warning-900/30 px-1.5 py-0.5 text-[10px] font-semibold text-warning-700 dark:text-warning-300" title={`${r.duplicateOrderCount} duplicate order${r.duplicateOrderCount === 1 ? '' : 's'} in this batch`}>
                {r.duplicateOrderCount} dup
              </span>
            )}
          </div>
        ),
      },
      {
        key: 'amount',
        header: 'Batch total',
        align: 'right',
        nowrap: true,
        render: (r) => (
          <NairaPrice
            amount={Number(r.outcomeAmount ?? 0)}
            currencyCode={r.currencyCode ?? activeCurrencyCode}
            className="text-sm font-medium text-app-fg tabular-nums"
          />
        ),
      },
      {
        key: 'deliveryFee',
        header: 'Del. Fee',
        align: 'right',
        nowrap: true,
        render: (r) => (
          <NairaPrice
            amount={Number((r as any).deliveryFeeTotal ?? 0)}
            currencyCode={r.currencyCode ?? activeCurrencyCode}
            className="text-sm tabular-nums text-app-fg-muted"
          />
        ),
      },
      {
        key: 'sentAt',
        header: 'Sent at',
        nowrap: true,
        render: (r) => (
          <span className="text-sm text-app-fg-muted">
            {new Date(r.sentAt).toLocaleDateString('en-NG', {
              month: 'short',
              day: 'numeric',
              year: 'numeric',
            })}
          </span>
        ),
      },
      {
        key: 'receivedAt',
        header: 'Received at',
        nowrap: true,
        render: (r) => r.receivedAt ? (
          <span className="text-sm text-app-fg-muted">
            {new Date(r.receivedAt).toLocaleString('en-NG', {
              month: 'short',
              day: 'numeric',
              year: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            })}
          </span>
        ) : (
          <span className="text-sm text-app-fg-muted">—</span>
        ),
      },
      {
        key: 'actions',
        header: '',
        mobileLabel: 'Actions',
        align: 'right',
        tight: true,
        hideable: false,
        render: (r) => (
          <div className="flex items-center gap-1">
            <CompactTableActionButton
              to={`/admin/finance/delivery-remittances/${r.id}/edit`}
              state={remittanceDetailLinkState}
            >
              Edit
            </CompactTableActionButton>
            <CompactTableActionButton
              to={`/admin/finance/delivery-remittances/${r.id}`}
              state={remittanceDetailLinkState}
            >
              {(r.outcomeStatus ?? r.status) === 'SENT' ? 'Review' : 'View'}
            </CompactTableActionButton>
          </div>
        ),
      },
    ],
    [userMap, remittanceDetailLinkState, page, pageSize, activeCurrencyCode],
  );

  const remittanceSelectedOrders = useMemo(() => {
    return [...eligibleSelectedIds]
      .map((id) => selectedEligibleById.get(id) ?? eligibleOrders.find((o) => o.id === id))
      .filter((o): o is EligibleOrder => !!o);
  }, [eligibleSelectedIds, selectedEligibleById, eligibleOrders]);

  const remittanceSelectionComplete =
    eligibleSelectedIds.size > 0 && remittanceSelectedOrders.length === eligibleSelectedIds.size;

  const eligibleMultiLocation =
    new Set(remittanceSelectedOrders.map((o) => o.logisticsLocationId ?? '')).size > 1;

  // A remittance batch is single-currency (spec): block selecting orders of
  // different currencies together, mirroring the single-location rule. The
  // selection total would otherwise sum ₦ + GH₵ into one meaningless number.
  const eligibleMultiCurrency =
    new Set(remittanceSelectedOrders.map((o) => (o.currencyCode ?? 'NGN').toUpperCase())).size > 1;

  // The batch's currency = the shared currency of the selected orders.
  const eligibleSelectedCurrency =
    remittanceSelectedOrders[0]?.currencyCode ?? activeCurrencyCode;

  const eligibleSelectedTotal = useMemo(
    () => remittanceSelectedOrders.reduce((acc, o) => acc + eligibleLineAmount(o), 0),
    [remittanceSelectedOrders],
  );

  const eligibleColumns: CompactTableColumn<EligibleOrder>[] = useMemo(
    () => [
      {
        key: 'orderNumber',
        header: 'Order',
        nowrap: true,
        render: (o) => (
          <span className="font-mono text-sm text-app-fg">
            {o.orderNumber ? formatOrderNumber(o.orderNumber, companyPrefix) : '—'}
          </span>
        ),
      },
      {
        key: 'invoiceRef',
        header: 'Invoice',
        render: (o) =>
          o.invoice ? (
            // Clickable invoice reference — opens the same preview modal as the
            // explicit "View Invoice" button, just discoverable inline. Brand
            // colour signals clickability the way standard hyperlinks do.
            <button
              type="button"
              onClick={() => o.invoice && setEligibleInvoicePreview(o.invoice)}
              className="font-mono text-sm font-medium text-brand-600 dark:text-brand-400 hover:text-brand-700 dark:hover:text-brand-300 hover:underline whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-1 rounded-sm"
            >
              {o.invoice.referenceFormatted}
            </button>
          ) : (
            <span className="text-xs text-app-fg-muted">No invoice</span>
          ),
      },
      {
        key: 'billTo',
        header: 'Bill to',
        render: (o) => (
          <div className="flex items-center gap-1.5">
            <span className="text-sm text-app-fg truncate max-w-[10rem] inline-block align-bottom">
              {o.invoice?.recipientInfo?.name ?? o.customerName}
            </span>
            {o.isDuplicate && (
              <span className="shrink-0 rounded bg-warning-100 dark:bg-warning-900/30 px-1.5 py-0.5 text-[10px] font-semibold text-warning-700 dark:text-warning-300" title="This order has a similar order for the same customer and product">
                Duplicate
              </span>
            )}
          </div>
        ),
      },
      {
        key: 'amount',
        header: 'Amount',
        align: 'right',
        nowrap: true,
        render: (o) => {
          // Order total (authoritative) — matches the selection total + stat tile.
          return o.totalAmount != null && o.totalAmount !== ''
            ? <NairaPrice amount={eligibleLineAmount(o)} currencyCode={o.currencyCode} /> : '—';
        },
      },
      {
        key: 'location',
        header: 'Location',
        render: (o) =>
          o.logisticsLocationName
            ? o.logisticsLocationProviderName
              ? `${o.logisticsLocationName}: ${o.logisticsLocationProviderName}`
              : o.logisticsLocationName
            : '—',
      },
      {
        key: 'delivered',
        header: 'Delivered',
        nowrap: true,
        render: (o) => <span className="text-app-fg-muted">{formatDeliveredAt(o.deliveredAt)}</span>,
      },
      {
        key: 'invoiceActions',
        header: '',
        align: 'right',
        tight: true,
        nowrap: true,
        render: (o) => (
          <TableRowActionsSheet
            ariaLabel={`Actions for ${o.customerName}`}
            sheetTitle={o.customerName}
            actions={[
              ...(o.isDuplicate ? [{
                key: 'compare',
                kind: 'link' as const,
                label: 'Compare',
                to: `/admin/finance/delivery-remittances/duplicates/${(o as EligibleOrder & { duplicateOfId?: string | null }).duplicateOfId ?? o.id}`,
              }] : []),
              {
                key: 'order',
                kind: 'link' as const,
                label: 'Order',
                to: `/admin/orders/${o.id}`,
              },
              ...(o.invoice ? [
                {
                  key: 'invoice',
                  kind: 'button' as const,
                  label: 'Invoice',
                  onClick: () => o.invoice && setEligibleInvoicePreview(o.invoice),
                },
                {
                  key: 'download',
                  kind: 'button' as const,
                  label: 'Download invoice',
                  onClick: () => { if (o.invoice) void generateInvoicePdf(o.invoice); },
                },
              ] : []),
            ]}
          />
        ),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [generateInvoiceFetcher, isGeneratingInvoice, generatingOrderId, navigateTo],
  );

  const onEligibleToggle = useCallback((id: string, checked: boolean) => {
    setEligibleSelectedIds((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
    setSelectedEligibleById((prev) => {
      const next = new Map(prev);
      if (checked) {
        const row = eligibleOrders.find((o) => o.id === id);
        if (row) next.set(id, row);
      } else {
        next.delete(id);
      }
      return next;
    });
  }, [eligibleOrders]);

  const onEligibleToggleAll = useCallback(
    (selectAll: boolean) => {
      if (!selectAll) {
        setEligibleSelectedIds(new Set());
        setSelectedEligibleById(new Map());
        return;
      }
      setEligibleSelectedIds(new Set(eligibleOrders.map((o) => o.id)));
      setSelectedEligibleById(new Map(eligibleOrders.map((o) => [o.id, o])));
    },
    [eligibleOrders],
  );

  const openCreateFromEligibleTab = useCallback(() => {
    if (
      eligibleSelectedIds.size === 0 ||
      eligibleMultiLocation ||
      eligibleMultiCurrency ||
      !remittanceSelectionComplete
    ) {
      return;
    }
    const ids = [...eligibleSelectedIds].join(',');
    navigateTo(`/admin/finance/delivery-remittances/create?orders=${ids}`);
  }, [eligibleSelectedIds, eligibleMultiLocation, eligibleMultiCurrency, remittanceSelectionComplete, navigateTo]);

  // Single SortMenu instance shared by the desktop toolbar and the mobile
  // Actions sheet, so mobile never silently loses a sort the desktop offers.
  // `w-full justify-center` matches the sheet's other full-width controls; the
  // desktop toolbar sits in a flex row where it keeps its natural width.
  const remittanceSortMenu = (
    <SortMenu
      className="w-full justify-center sm:w-auto sm:justify-start"
      value={{
        sortBy: new URLSearchParams(location.search).get('sortBy') ?? 'sentAt',
        sortDir: (new URLSearchParams(location.search).get('sortDir') as 'asc' | 'desc') ?? 'desc',
      }}
      onChange={(next) => {
        primeSamePathRefetch();
        setSearchParams((p) => {
          const params = new URLSearchParams(p);
          if (next.sortBy !== 'sentAt') params.set('sortBy', next.sortBy);
          else params.delete('sortBy');
          if (next.sortDir !== 'desc') params.set('sortDir', next.sortDir);
          else params.delete('sortDir');
          params.set('page', '1');
          return params;
        });
      }}
      options={viewMode === 'orders'
        ? [
            { value: 'sentAt', label: 'Sent date', defaultDir: 'desc', ascLabel: 'Oldest first', descLabel: 'Newest first' },
            { value: 'deliveredAt', label: 'Delivered date', defaultDir: 'desc', ascLabel: 'Oldest first', descLabel: 'Newest first' },
            { value: 'totalAmount', label: 'Amount', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
            { value: 'deliveryFee', label: 'Delivery fee', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
            { value: 'orderNumber', label: 'Order #', defaultDir: 'desc', ascLabel: 'Oldest first', descLabel: 'Newest first' },
          ]
        : [
            { value: 'sentAt', label: 'Sent date', defaultDir: 'desc', ascLabel: 'Oldest first', descLabel: 'Newest first' },
            { value: 'orderCount', label: 'Order count', defaultDir: 'desc', ascLabel: 'Fewest first', descLabel: 'Most first' },
            { value: 'batchTotal', label: 'Batch total', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
            { value: 'deliveryFee', label: 'Delivery fee', defaultDir: 'desc', ascLabel: 'Lowest first', descLabel: 'Highest first' },
          ]
      }
      defaultValue={{ sortBy: 'sentAt', sortDir: 'desc' }}
    />
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title="Cash Remittances"
        mobileInlineActions
        description="Review and record cash remittances."
        actions={
          <PageHeaderMobileTools
            sheetTitle="Actions"
            triggerAriaLabel="Cash remittances toolbar and date range"
            saveFilterKey
            filtersBadgeCount={viewTab === 'remittances' ? remittanceToolbarFilterBadge : 0}
            filters={
              <>
                {viewTab === 'remittances' && (
                  <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                    <SearchableSelect
                      id="delivery-remittance-status-filter-kebab"
                      value={pendingStatus}
                      onChange={handleStatusChange}
                      triggerClassName="!bg-transparent !border-transparent !text-center" inlineChevron
                      wrapperClassName="w-full"
                      placeholder="All statuses"
                      options={[
                        { value: '', label: 'All statuses' },
                        { value: 'SENT', label: 'Pending' },
                        { value: 'RECEIVED', label: 'Received' },
                        { value: 'DISPUTED', label: 'Disputed' },
                      ]}
                    />
                  </div>
                )}
                <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                  {!!filters.location && (
                    <FilterDismiss onClear={() => handleLocationChange('')} />
                  )}
                  <SearchableSelect
                    id="delivery-remittance-location-filter-kebab"
                    value={filters.location}
                    onChange={handleLocationChange}
                    triggerClassName="!bg-transparent !border-transparent !text-center" inlineChevron
                    wrapperClassName="w-full"
                    placeholder="All locations"
                    searchPlaceholder="Search locations..."
                    options={[
                      { value: '', label: 'All locations' },
                      ...locations.map((loc) => ({
                        value: loc.id,
                        label: loc.providerName ? `${loc.name} ● ${loc.providerName}` : loc.name,
                      })),
                    ]}
                  />
                </div>
                {viewTab === 'remittances' && (
                  <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                    {!!filters.sentBy && (
                      <FilterDismiss onClear={() => handleSentByChange('')} />
                    )}
                    <SearchableSelect
                      id="delivery-remittance-sent-by-filter-kebab"
                      value={filters.sentBy}
                      onChange={handleSentByChange}
                      triggerClassName="!bg-transparent !border-transparent !text-center" inlineChevron
                      wrapperClassName="w-full"
                      placeholder="Sent by anyone"
                      searchPlaceholder="Search accountants..."
                      options={[
                        { value: '', label: 'Sent by anyone' },
                        ...sentByOptions.map((u) => ({ value: u.id, label: u.name })),
                      ]}
                    />
                  </div>
                )}
                {/* Sort lives in the desktop toolbar, which is rendered with
                    `hideMobileSheet` — without this the mobile sheet has no sort at all. */}
                {viewTab === 'remittances' && remittanceSortMenu}
              </>
            }
            desktopActions
            desktop={
              <>
                {/* Country scope now lives as the FIRST item in the Actions
                    sheet below (not a standalone header pill). */}
                <PageRefreshButton />
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => setDateScopeModalOpen(true)}
                  title={`Stats scoped by ${(filters.dateScope ?? 'createdAt') === 'createdAt' ? 'order creation date' : 'delivery date'}`}
                >
                  <svg className="h-4 w-4 mr-1.5 -ml-0.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M3 4a1 1 0 011-1h16a1 1 0 011 1v2.586a1 1 0 01-.293.707l-6.414 6.414a1 1 0 00-.293.707V17l-4 4v-6.586a1 1 0 00-.293-.707L3.293 7.293A1 1 0 013 6.586V4z" />
                  </svg>
                  {(filters.dateScope ?? 'createdAt') === 'createdAt' ? 'By order date' : 'By delivery date'}
                </Button>
                <DateFilterBar
                    startDate={filters.startDate}
                    endDate={filters.endDate}
                    periodAllTime={filters.periodAllTime} chrome="pill" />
              </>
            }
            sheet={({ closeSheet }) => (
              <>
                <CompareButton source="delivery-remittances" />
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
                <Button
                  variant="secondary"
                  size="sm"
                  className="h-12 w-full justify-center"
                  onClick={() => {
                    closeSheet();
                    setShowCashStatementModal(true);
                  }}
                >
                  Cash statement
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

      <InvoicePreviewModal
        invoice={eligibleInvoicePreview}
        onClose={() => setEligibleInvoicePreview(null)}
      />

      {/* Date scope selector modal */}
      <Modal open={dateScopeModalOpen} onClose={() => setDateScopeModalOpen(false)} maxWidth="max-w-xs" contentClassName="p-5 space-y-3">
        <h3 className="text-base font-semibold text-app-fg">Stats date scope</h3>
        <p className="text-sm text-app-fg-muted">
          Choose which date the stat strip uses for period filtering.
        </p>
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => {
              setDateScopeModalOpen(false);
              invalidateCachedLoader('/admin/finance/delivery-remittances');
              const p = new URLSearchParams(window.location.search);
              p.set('dateScope', 'createdAt');
              p.set('page', '1');
              navigateTo(`${window.location.pathname}?${p.toString()}`);
            }}
            className={`w-full rounded-lg border px-3 py-2.5 text-left text-sm transition-colors ${
              (filters.dateScope ?? 'createdAt') === 'createdAt'
                ? 'border-brand-500 bg-brand-50 dark:bg-brand-950/30 text-brand-700 dark:text-brand-300'
                : 'border-app-border bg-app-elevated text-app-fg hover:border-brand-400'
            }`}
          >
            <span className="font-medium">By order date</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setDateScopeModalOpen(false);
              invalidateCachedLoader('/admin/finance/delivery-remittances');
              const p = new URLSearchParams(window.location.search);
              p.set('dateScope', 'deliveredAt');
              p.set('page', '1');
              navigateTo(`${window.location.pathname}?${p.toString()}`);
            }}
            className={`w-full rounded-lg border px-3 py-2.5 text-left text-sm transition-colors ${
              filters.dateScope === 'deliveredAt'
                ? 'border-brand-500 bg-brand-50 dark:bg-brand-950/30 text-brand-700 dark:text-brand-300'
                : 'border-app-border bg-app-elevated text-app-fg hover:border-brand-400'
            }`}
          >
            <span className="font-medium">By delivery date</span>
          </button>
        </div>
      </Modal>

      <CashStatementExportModal
        open={showCashStatementModal}
        onClose={() => setShowCashStatementModal(false)}
        locations={locations}
        initialLocationId={filters.location || null}
        startDate={filters.startDate}
        endDate={filters.endDate}
        periodAllTime={filters.periodAllTime}
        dateScope={filters.dateScope ?? 'createdAt'}
      />

      <LocalExportModal
        open={showExportModal}
        onClose={() => setShowExportModal(false)}
        title={viewMode === 'orders' ? 'Export Remittance Orders' : 'Export Delivery Remittances'}
        description={viewMode === 'orders' ? 'Export individual orders with category breakdown.' : 'Choose format and columns for delivery remittances export.'}
        filenamePrefix={viewMode === 'orders' ? 'remittance-orders' : 'cash-remittances'}
        totalRows={viewMode === 'orders' ? (remittanceOrdersPagination?.total ?? 0) : undefined}
        filters={viewMode === 'orders' ? undefined : (
          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <DateInput
                kind="date"
                label="Start date"
                value={exportFilters.startDate}
                max={exportFilters.endDate || undefined}
                onChange={(e) => setExportFilters((p) => ({ ...p, startDate: e.target.value }))}
              />
              <DateInput
                kind="date"
                label="End date"
                value={exportFilters.endDate}
                min={exportFilters.startDate || undefined}
                onChange={(e) => setExportFilters((p) => ({ ...p, endDate: e.target.value }))}
              />
            </div>
            <FormSelect
              label="Date basis"
              value={exportFilters.dateScope}
              onChange={(e) => setExportFilters((p) => ({ ...p, dateScope: e.target.value as 'createdAt' | 'deliveredAt' }))}
              options={[
                { value: 'createdAt', label: 'By order date' },
                { value: 'deliveredAt', label: 'By delivery date' },
              ]}
            />
            <FormSelect
              label="Status"
              value={exportFilters.status}
              onChange={(e) => setExportFilters((p) => ({ ...p, status: e.target.value }))}
              options={[
                { value: '', label: 'All statuses' },
                { value: 'SENT', label: 'Pending' },
                { value: 'RECEIVED', label: 'Received' },
                { value: 'DISPUTED', label: 'Disputed' },
              ]}
            />
            <SearchableSelect
              id="export-location-filter"
              label="Location"
              value={exportFilters.location}
              onChange={(v) => setExportFilters((p) => ({ ...p, location: v }))}
              placeholder="All locations"
              searchPlaceholder="Search locations..."
              options={[
                { value: '', label: 'All locations' },
                ...locations.map((loc) => ({
                  value: loc.id,
                  label: loc.providerName ? `${loc.name} ● ${loc.providerName}` : loc.name,
                })),
              ]}
            />
            <SearchableSelect
              id="export-sent-by-filter"
              label="Sent by"
              value={exportFilters.sentBy}
              onChange={(v) => setExportFilters((p) => ({ ...p, sentBy: v }))}
              placeholder="Sent by anyone"
              searchPlaceholder="Search accountants..."
              options={[
                { value: '', label: 'Sent by anyone' },
                ...sentByOptions.map((u) => ({ value: u.id, label: u.name })),
              ]}
            />
          </div>
        )}
        rows={viewMode === 'orders'
          ? remittanceOrders.map((r) => ({
              orderNumber: r.orderNumber ? formatOrderNumber(Number(r.orderNumber), companyPrefix) : '',
              category: r.category,
              customerName: r.customerName,
              totalAmount: Number(r.totalAmount || 0),
              deliveryFee: Number(r.deliveryFee || 0),
              netAmount: Number(r.totalAmount || 0) - Number(r.deliveryFee || 0),
              location: r.locationName ?? '',
              provider: r.providerName ?? '',
              deliveredAt: r.deliveredAt ? new Date(r.deliveredAt).toLocaleString() : '',
              sentAt: new Date(r.sentAt).toLocaleString(),
              status: r.remittanceStatus,
              isDuplicate: r.isDuplicate ? 'Yes' : 'No',
            }))
          : remittances.map((r) => ({
              id: r.id,
              location: r.locationName ?? '',
              sentBy: r.sentByName?.trim() || userMap[r.sentBy] || r.sentBy,
              orderCount: r.orderCount,
              batchTotal: Number(r.outcomeAmount ?? 0),
              deliveryFee: Number((r as any).deliveryFeeTotal ?? 0),
              status:
                STATUS_LABEL[r.outcomeStatus === 'APPROVED' ? 'RECEIVED' : (r.outcomeStatus ?? r.status)] ??
                (r.outcomeStatus ?? r.status),
              sentAt: new Date(r.sentAt).toLocaleString(),
              receivedAt: r.receivedAt ? new Date(r.receivedAt).toLocaleString() : '',
            }))
        }
        fetchAllRows={(() => {
          if (viewMode === 'orders') {
            const ordersTotal = remittanceOrdersPagination?.total ?? 0;
            if (ordersTotal <= remittanceOrders.length) return undefined;
            return async () => {
              const params: Record<string, unknown> = { page: 1, limit: 10000 };
              if (filters.status) params.status = filters.status;
              if (filters.location) params.logisticsLocationId = filters.location;
              if (filters.sentBy) params.sentBy = filters.sentBy;
              if (filters.startDate) params.startDate = filters.startDate;
              if (filters.endDate) params.endDate = filters.endDate;
              if (filters.remittanceSearch) params.search = filters.remittanceSearch;
              const base = getBrowserApiBaseUrl();
              const res = await fetch(
                `${base}/trpc/logistics.listDeliveryRemittanceOrders?input=${encodeURIComponent(JSON.stringify(params))}`,
                { credentials: 'include' },
              );
              if (!res.ok) throw new Error(`Export failed (${res.status}). Please try again.`);
              const json = await res.json();
              const allOrders: RemittanceOrderRow[] = json?.result?.data?.orders ?? [];
              return allOrders.map((r) => ({
                orderNumber: r.orderNumber ? formatOrderNumber(Number(r.orderNumber), companyPrefix) : '',
                category: r.category,
                customerName: r.customerName,
                totalAmount: Number(r.totalAmount || 0),
                deliveryFee: Number(r.deliveryFee || 0),
                netAmount: Number(r.totalAmount || 0) - Number(r.deliveryFee || 0),
                location: r.locationName ?? '',
                provider: r.providerName ?? '',
                deliveredAt: r.deliveredAt ? new Date(r.deliveredAt).toLocaleString() : '',
                sentAt: new Date(r.sentAt).toLocaleString(),
                status: r.remittanceStatus,
                isDuplicate: r.isDuplicate ? 'Yes' : 'No',
              }));
            };
          }
          // Batches view always re-fetches so the export honours the in-modal
          // filters (which may differ from the page's active filters) and so it
          // works on the "Awaiting" tab where the loader fetched summaryOnly=true
          // (empty client-side records). If truly nothing matches, the re-fetch
          // returns [] and the CSV is legitimately empty.
          return async () => {
            const params: Record<string, unknown> = { page: 1, limit: 10000 };
            if (exportFilters.status) params.status = exportFilters.status;
            if (exportFilters.location) params.logisticsLocationId = exportFilters.location;
            if (exportFilters.sentBy) params.sentBy = exportFilters.sentBy;
            if (exportFilters.startDate) params.startDate = exportFilters.startDate;
            if (exportFilters.endDate) params.endDate = exportFilters.endDate;
            params.dateScope = exportFilters.dateScope;
            if (filters.remittanceSearch) params.search = filters.remittanceSearch;
            const base = getBrowserApiBaseUrl();
            const res = await fetch(
              `${base}/trpc/logistics.deliveryRemittancesPageBundle?input=${encodeURIComponent(JSON.stringify(params))}`,
              { credentials: 'include' },
            );
            if (!res.ok) throw new Error(`Export failed (${res.status}). Please try again.`);
            const json = await res.json();
            const allRemittances: DeliveryRemittanceListItem[] = json?.result?.data?.remittances?.records ?? [];
            return allRemittances.map((r) => ({
              id: r.id,
              location: r.locationName ?? '',
              sentBy: r.sentByName?.trim() || userMap[r.sentBy] || r.sentBy,
              orderCount: r.orderCount,
              batchTotal: Number(r.outcomeAmount ?? 0),
              deliveryFee: Number((r as any).deliveryFeeTotal ?? 0),
              status:
                STATUS_LABEL[r.outcomeStatus === 'APPROVED' ? 'RECEIVED' : (r.outcomeStatus ?? r.status)] ??
                (r.outcomeStatus ?? r.status),
              sentAt: new Date(r.sentAt).toLocaleString(),
              receivedAt: r.receivedAt ? new Date(r.receivedAt).toLocaleString() : '',
            }));
          };
        })()}
        columns={viewMode === 'orders'
          ? [
              { key: 'orderNumber', label: 'Order #' },
              { key: 'category', label: 'Category' },
              { key: 'customerName', label: 'Customer' },
              { key: 'totalAmount', label: 'Gross (₦)' },
              { key: 'deliveryFee', label: 'Delivery fee (₦)' },
              { key: 'netAmount', label: 'Net (₦)' },
              { key: 'location', label: 'Location' },
              { key: 'provider', label: 'Provider' },
              { key: 'deliveredAt', label: 'Delivered at' },
              { key: 'sentAt', label: 'Sent at' },
              { key: 'status', label: 'Status' },
              { key: 'isDuplicate', label: 'Duplicate' },
            ]
          : [
              { key: 'id', label: 'ID' },
              { key: 'location', label: 'Location' },
              { key: 'sentBy', label: 'Sent by' },
              { key: 'orderCount', label: 'Orders' },
              { key: 'batchTotal', label: 'Batch total (₦)' },
              { key: 'deliveryFee', label: 'Delivery fee (₦)' },
              { key: 'status', label: 'Status' },
              { key: 'sentAt', label: 'Sent at' },
              { key: 'receivedAt', label: 'Received at' },
            ]
        }
        defaultColumns={viewMode === 'orders'
          ? ['orderNumber', 'category', 'customerName', 'totalAmount', 'deliveryFee', 'netAmount', 'location', 'deliveredAt', 'sentAt', 'status']
          : ['id', 'location', 'sentBy', 'orderCount', 'batchTotal', 'status', 'sentAt', 'receivedAt']
        }
      />

      {(() => {
        const s = summary as unknown as Record<string, unknown>;
        // Remitted tile and Gross Order Value share one source: orders.status = REMITTED.
        const remittedGross = Number(s.remittedOnlyAmount ?? summary.grossOrderValue ?? 0);
        const remittedCount = Number(s.remittedOnlyCount ?? s.grossOrderCount ?? summary.receivedCount ?? 0);
        const grossVal = remittedGross;
        const deliveryFees = Number(summary.totalDeliveryFees ?? 0);
        const commitmentFees = Number(summary.totalCommitmentFees ?? 0);
        const posFees = Number(summary.totalPosFees ?? 0);
        const failedDelivery = Number(summary.totalFailedDeliveryCosts ?? 0);
        const discounts = Number((summary as unknown as Record<string, string>).totalDiscounts ?? 0);
        const waybillCosts = Number((summary as unknown as Record<string, string>).totalWaybillCosts ?? 0);
        const netRemittable = grossVal - deliveryFees - commitmentFees - posFees - failedDelivery - discounts - waybillCosts;
        return (
        <>
        {/* Info row — awaiting all time (view-only, not filterable) */}
        {Number(summary.awaitingCount) > 0 && (
          <div className="card flex flex-wrap items-center gap-x-4 gap-y-1 !px-3 !py-2.5 text-sm text-app-fg-muted">
            <span>
              Awaiting remittance (all time): <span className="font-medium tabular-nums text-info-600 dark:text-info-400">{Number(summary.awaitingCount).toLocaleString()}</span> orders
              {' '}(<NairaPrice amount={summary.awaitingGrossAmount ?? summary.awaitingAmount} currencyCode={activeCurrencyCode} className="inline font-medium tabular-nums text-info-600 dark:text-info-400" />)
            </span>
          </div>
        )}

        {/* Main stats: Total Delivered = Awaiting Period + Remitted + Pending + Disputed + Paid online */}
        {(() => {
          const pendingGross = Number((summary as unknown as Record<string, unknown>).pendingGrossAmount ?? 0);
          const disputedGross = Number((summary as unknown as Record<string, unknown>).disputedGrossAmount ?? 0);
          // Delivered and not on any remittance yet: the same orders as the Awaiting remittance tab and
          // the Finance overview. (Delivered orders already sent on a batch are in Pending / Disputed.)
          const awaitingPeriodCount = Number(s.awaitingPeriodCount ?? s.deliveredOnlyCount ?? 0);
          return (
            <OverviewStatStrip
              mobileGrid
              mobileGridCols={1}
              matrixCols={3}
              loading={isPageLoading}
              items={[
                {
                  label: `Total Delivered (${Number(summary.deliveredCount ?? 0)})`,
                  value: <NairaPrice amount={summary.deliveredAmount ?? '0'} currencyCode={activeCurrencyCode} />,
                  valueClassName: 'text-app-fg tabular-nums',
                  title: 'All delivered orders in the selected period (DELIVERED + REMITTED)',
                },
                {
                  label: `Awaiting · Period (${awaitingPeriodCount})`,
                  value: <NairaPrice amount={s.awaitingPeriodGrossAmount as string ?? s.deliveredOnlyAmount as string ?? '0'} currencyCode={activeCurrencyCode} />,
                  valueClassName: 'text-blue-600 dark:text-blue-400 tabular-nums',
                  title: 'Delivered in the selected period and not on any remittance yet',
                  onClick: () => { primeSamePathRefetch(); setSearchParams((p) => { const n = new URLSearchParams(p); n.delete('tab'); n.delete('status'); n.set('page', '1'); return n; }, { replace: true }); },
                  active: viewTab === 'eligible' && !pendingStatus,
                },
                {
                  label: <span className="flex items-center">Remitted ({remittedCount})<RemittanceInfoIcon onClick={() => setInfoModal('remitted')} /></span>,
                  value: <NairaPrice amount={remittedGross} currencyCode={activeCurrencyCode} />,
                  valueClassName: 'text-success-600 dark:text-success-400 tabular-nums',
                  title: 'Cash collected and confirmed by Finance',
                  onClick: () => { primeSamePathRefetch(); setSearchParams((p) => { const n = new URLSearchParams(p); n.set('tab', 'remittances'); n.set('status', 'RECEIVED'); n.set('page', '1'); return n; }, { replace: true }); },
                  active: viewTab === 'remittances' && pendingStatus === 'RECEIVED',
                },
                {
                  label: <span className="flex items-center">Pending Confirmation ({Number(summary.pendingCount ?? 0)})<RemittanceInfoIcon onClick={() => setInfoModal('pending')} /></span>,
                  value: <NairaPrice amount={pendingGross} currencyCode={activeCurrencyCode} />,
                  valueClassName: 'text-warning-600 dark:text-warning-400 tabular-nums',
                  title: 'Sent but not yet confirmed by Finance',
                  onClick: () => { primeSamePathRefetch(); setSearchParams((p) => { const n = new URLSearchParams(p); n.set('tab', 'remittances'); n.set('status', 'SENT'); n.set('page', '1'); return n; }, { replace: true }); },
                  active: viewTab === 'remittances' && pendingStatus === 'SENT',
                },
                {
                  label: <span className="flex items-center">Disputed ({Number(summary.disputedCount ?? 0)})<RemittanceInfoIcon onClick={() => setInfoModal('disputed')} /></span>,
                  value: <NairaPrice amount={disputedGross} currencyCode={activeCurrencyCode} />,
                  valueClassName: 'text-danger-600 dark:text-danger-400 tabular-nums' as const,
                  title: 'Needs resolution',
                  onClick: () => { primeSamePathRefetch(); setSearchParams((p: URLSearchParams) => { const n = new URLSearchParams(p); n.set('tab', 'remittances'); n.set('status', 'DISPUTED'); n.set('page', '1'); return n; }, { replace: true }); },
                  active: viewTab === 'remittances' && pendingStatus === 'DISPUTED',
                },
                {
                  label: `Paid online (${Number(s.paidOnlineToConfirmCount ?? 0)})`,
                  value: <NairaPrice amount={(s.paidOnlineToConfirmAmount as string) ?? '0'} currencyCode={activeCurrencyCode} />,
                  valueClassName: 'text-success-600 dark:text-success-400 tabular-nums',
                  title: 'Delivered and paid through Paystack: finance confirms, then they count as remitted',
                  onClick: () => { primeSamePathRefetch(); setSearchParams((p) => { const n = new URLSearchParams(p); n.set('tab', 'paid-online'); n.delete('status'); n.set('page', '1'); return n; }, { replace: true }); },
                  active: viewTab === 'paid-online',
                },
              ]}
            />
          );
        })()}

        {/* Deductions — received batches only */}
        {grossVal > 0 && (
          <OverviewStatStrip
            mobileGrid
            mobileGridCols={1}
            loading={isPageLoading}
            tileClassName="!py-2"
            items={[
              {
                label: <span className="flex items-center">Gross Order Value ({remittedCount})<RemittanceInfoIcon onClick={() => setInfoModal('gross')} /></span>,
                value: <NairaPrice amount={grossVal} currencyCode={activeCurrencyCode} />,
                valueClassName: 'text-app-fg tabular-nums',
                onClick: () => { primeSamePathRefetch(); setSearchParams((p) => { const n = new URLSearchParams(p); n.set('tab', 'remittances'); n.set('status', 'RECEIVED'); n.set('view', 'orders'); n.delete('deduction'); n.set('page', '1'); return n; }, { replace: true }); },
                active: viewTab === 'remittances' && pendingStatus === 'RECEIVED' && !new URLSearchParams(location.search).get('deduction'),
              },
              {
                label: `Delivery Fees (${Number(summary.deliveryFeeCount ?? 0)})`,
                value: <NairaPrice amount={summary.totalDeliveryFees ?? '0'} currencyCode={activeCurrencyCode} />,
                valueClassName: 'text-red-500 tabular-nums',
                onClick: () => { primeSamePathRefetch(); setSearchParams((p) => { const n = new URLSearchParams(p); n.set('tab', 'remittances'); n.set('status', 'RECEIVED'); n.set('view', 'orders'); n.set('deduction', 'deliveryFee'); n.set('page', '1'); return n; }, { replace: true }); },
                active: new URLSearchParams(location.search).get('deduction') === 'deliveryFee',
              },
              {
                label: `Commitment Fees (${Number(summary.commitmentFeeCount ?? 0)})`,
                value: <NairaPrice amount={summary.totalCommitmentFees ?? '0'} currencyCode={activeCurrencyCode} />,
                valueClassName: 'text-red-500 tabular-nums',
                onClick: () => { primeSamePathRefetch(); setSearchParams((p) => { const n = new URLSearchParams(p); n.set('tab', 'remittances'); n.set('status', 'RECEIVED'); n.set('view', 'orders'); n.set('deduction', 'commitmentFee'); n.set('page', '1'); return n; }, { replace: true }); },
                active: new URLSearchParams(location.search).get('deduction') === 'commitmentFee',
              },
              {
                label: `POS Fees (${Number(summary.posFeeCount ?? 0)})`,
                value: <NairaPrice amount={summary.totalPosFees ?? '0'} currencyCode={activeCurrencyCode} />,
                valueClassName: 'text-red-500 tabular-nums',
                onClick: () => { primeSamePathRefetch(); setSearchParams((p) => { const n = new URLSearchParams(p); n.set('tab', 'remittances'); n.set('status', 'RECEIVED'); n.set('view', 'orders'); n.set('deduction', 'posFee'); n.set('page', '1'); return n; }, { replace: true }); },
                active: new URLSearchParams(location.search).get('deduction') === 'posFee',
              },
              {
                label: `Failed Delivery (${Number(summary.failedDeliveryCount ?? 0)})`,
                value: <NairaPrice amount={summary.totalFailedDeliveryCosts ?? '0'} currencyCode={activeCurrencyCode} />,
                valueClassName: 'text-red-500 tabular-nums',
                onClick: () => { primeSamePathRefetch(); setSearchParams((p) => { const n = new URLSearchParams(p); n.set('tab', 'remittances'); n.set('status', 'RECEIVED'); n.set('view', 'orders'); n.set('deduction', 'failedDeliveryCost'); n.set('page', '1'); return n; }, { replace: true }); },
                active: new URLSearchParams(location.search).get('deduction') === 'failedDeliveryCost',
              },
              {
                label: `Discount (${Number((summary as unknown as Record<string, string>).discountCount ?? 0)})`,
                value: <NairaPrice amount={(summary as unknown as Record<string, string>).totalDiscounts ?? '0'} currencyCode={activeCurrencyCode} />,
                valueClassName: 'text-red-500 tabular-nums',
              },
              {
                label: `Waybill (${Number((summary as unknown as Record<string, string>).waybillCostCount ?? 0)})`,
                value: <NairaPrice amount={(summary as unknown as Record<string, string>).totalWaybillCosts ?? '0'} currencyCode={activeCurrencyCode} />,
                valueClassName: 'text-red-500 tabular-nums',
              },
              {
                label: <span className="flex items-center">Expected Net<RemittanceInfoIcon onClick={() => setInfoModal('net')} /></span>,
                value: <NairaPrice amount={netRemittable} currencyCode={activeCurrencyCode} />,
                valueClassName: 'text-success-600 dark:text-success-400 tabular-nums',
              },
            ]}
          />
        )}

        {/* Info modals */}
        <FormulaBreakdownModal
          currencyCode={activeCurrencyCode}
          open={infoModal === 'delivered'}
          onClose={() => setInfoModal(null)}
          title="Delivered"
          description="Total gross value of all delivered orders. Equals Awaiting + Remitted + Pending + Disputed."
          lines={[
            { label: 'Awaiting', amount: Number(summary.awaitingGrossAmount ?? summary.awaitingAmount ?? 0), type: 'value', count: Number(summary.awaitingCount ?? 0) },
            { label: 'Remitted (received)', amount: remittedGross, type: 'value', count: remittedCount },
            { label: 'Pending confirmation', amount: Number((summary as unknown as Record<string, unknown>).pendingGrossAmount ?? 0), type: 'value', count: Number(summary.pendingCount ?? 0) },
            ...(Number(summary.disputedCount ?? 0) > 0 ? [{ label: 'Disputed', amount: Number((summary as unknown as Record<string, unknown>).disputedGrossAmount ?? 0), type: 'value' as const, count: Number(summary.disputedCount ?? 0) }] : []),
            { label: 'Delivered', amount: Number(summary.deliveredAmount ?? 0), type: 'result', count: Number(summary.deliveredCount ?? 0) },
          ]}
        />
        <FormulaBreakdownModal
          currencyCode={activeCurrencyCode}
          open={infoModal === 'remitted'}
          onClose={() => setInfoModal(null)}
          title="Remitted"
          description="Orders with status REMITTED (cash confirmed). Same total as Gross Order Value. Gross before deductions."
          lines={[
            { label: 'Gross order value', amount: remittedGross, type: 'value', count: remittedCount },
            { label: 'After deductions (Expected Net)', amount: netRemittable, type: 'result' },
          ]}
        />
        <FormulaBreakdownModal
          currencyCode={activeCurrencyCode}
          open={infoModal === 'awaiting'}
          onClose={() => setInfoModal(null)}
          title="Awaiting Remittance"
          description="Gross value of delivered orders not yet placed on any remittance batch. These orders are waiting for an accountant to create a remittance."
          lines={[
            { label: 'Gross order value', amount: Number(summary.awaitingGrossAmount ?? 0), type: 'value', count: Number(summary.awaitingCount ?? 0) },
            { label: 'Delivery fees (deducted on batch)', amount: Number(summary.awaitingDeliveryFees ?? 0), type: 'deduction', count: Number(summary.awaitingDeliveryFeeCount ?? 0) },
            { label: 'Net when batched', amount: Number(summary.awaitingAmount ?? 0), type: 'result', count: Number(summary.awaitingCount ?? 0) },
          ]}
        />
        <FormulaBreakdownModal
          currencyCode={activeCurrencyCode}
          open={infoModal === 'pending'}
          onClose={() => setInfoModal(null)}
          title="Pending"
          description="Net value of orders on remittance batches that have been sent but not yet marked as received by Finance. Delivery fees are already deducted."
          lines={[
            { label: 'Orders on SENT batches (net)', amount: Number(summary.pendingAmount ?? 0), type: 'value', count: Number(summary.pendingCount ?? 0) },
          ]}
        />
        <FormulaBreakdownModal
          currencyCode={activeCurrencyCode}
          open={infoModal === 'disputed'}
          onClose={() => setInfoModal(null)}
          title="Disputed"
          description="Net value of orders on remittance batches that have been flagged as disputed. The amount was not received as expected."
          lines={[
            { label: 'Orders on DISPUTED batches', amount: Number(summary.disputedAmount ?? 0), type: 'value', count: Number(summary.disputedCount ?? 0) },
          ]}
        />
        <FormulaBreakdownModal
          currencyCode={activeCurrencyCode}
          open={infoModal === 'gross'}
          onClose={() => setInfoModal(null)}
          title="Gross Order Value"
          description="Same as Remitted: gross value of orders with status REMITTED, before any deductions."
          lines={[
            { label: 'Remitted orders', amount: grossVal, type: 'value', count: remittedCount },
          ]}
        />
        <FormulaBreakdownModal
          currencyCode={activeCurrencyCode}
          open={infoModal === 'net'}
          onClose={() => setInfoModal(null)}
          title="Expected Net"
          description="Remitted gross minus every deduction on received batches. Compare this to Actual Received to spot variances."
          lines={[
            { label: 'Gross Order Value', amount: grossVal, type: 'value', count: remittedCount },
            { label: 'Delivery Fees', amount: deliveryFees, type: 'deduction', count: Number(summary.deliveryFeeCount ?? 0) },
            { label: 'Commitment Fees', amount: commitmentFees, type: 'deduction', count: Number(summary.commitmentFeeCount ?? 0) },
            { label: 'POS Fees', amount: posFees, type: 'deduction', count: Number(summary.posFeeCount ?? 0) },
            { label: 'Failed Delivery', amount: failedDelivery, type: 'deduction', count: Number(summary.failedDeliveryCount ?? 0) },
            { label: 'Discount', amount: discounts, type: 'deduction', count: Number((summary as unknown as Record<string, string>).discountCount ?? 0) },
            { label: 'Waybill', amount: waybillCosts, type: 'deduction', count: Number((summary as unknown as Record<string, string>).waybillCostCount ?? 0) },
            { label: 'Expected Net', amount: netRemittable, type: 'result' },
          ]}
        />
        </>
        );
      })()}

      <Tabs
        variant="underline"
        value={viewTab === 'eligible' ? 'eligible' : viewTab === 'paid-online' ? 'PAID_ONLINE' : (pendingStatus || 'RECEIVED')}
        onChange={(v) => {
          primeSamePathRefetch();
          if (v === 'PAID_ONLINE') {
            setSearchParams((p) => {
              const next = new URLSearchParams(p);
              next.set('tab', 'paid-online');
              next.delete('status');
              next.set('page', '1');
              return next;
            }, { replace: true });
          } else if (v === 'eligible') {
            setSearchParams((p) => {
              const next = new URLSearchParams(p);
              next.delete('tab');
              next.delete('status');
              next.set('page', '1');
              return next;
            }, { replace: true });
          } else {
            setSearchParams((p) => {
              const next = new URLSearchParams(p);
              next.set('tab', 'remittances');
              next.set('status', v);
              next.set('page', '1');
              return next;
            }, { replace: true });
          }
        }}
        tabs={[
          {
            value: 'eligible',
            label: 'Awaiting remittance',
            badge:
              eligibleTotal > 0 ? (
                <span className="inline-flex h-5 min-w-[1.25rem] items-center justify-center rounded-full border border-app-border bg-app-hover px-1.5 text-micro font-semibold tabular-nums text-app-fg-muted">
                  {eligibleTotal}
                </span>
              ) : null,
          },
          { value: 'RECEIVED', label: `Remitted (${receivedOrderCount})` },
          { value: 'SENT', label: `Pending Confirmation (${Number(summary.pendingCount)})` },
          { value: 'DISPUTED', label: `Disputed (${disputedOrderCount})` },
          { value: 'PAID_ONLINE', label: `Paid online (${paidOnline?.total ?? 0})` },
        ]}
      />

      {viewTab === 'paid-online' && (
        <PaidOnlinePanel
          orders={paidOnline?.orders ?? []}
          total={paidOnline?.total ?? 0}
          totalAmount={paidOnline?.totalAmount ?? '0'}
          canConfirm={canMarkReceived}
        />
      )}

      {viewTab === 'remittances' && (
        <>
          <div className="list-panel">
            <ToolbarFiltersCollapsible
              className="!border-0"
              hideMobileSheet
              badgeCount={remittanceToolbarFilterBadge}
              searchRow={
                <PageSearchControl
                  value={filters.remittanceSearch}
                  placeholder="Search customer or order #"
                  title="Search remittances"
                  onApply={handleRemittanceSearchChange}
                />
              }
              desktopInlineFilters={
                <>
                  <InlineFilter
                    type="searchable"
                    id="delivery-remittance-location-filter"
                    value={filters.location}
                    defaultValue=""
                    onChange={handleLocationChange}
                    options={[
                      { value: '', label: 'All locations' },
                      ...locations.map((loc) => ({
                        value: loc.id,
                        label: loc.providerName ? `${loc.name} ● ${loc.providerName}` : loc.name,
                      })),
                    ]}
                    width="location"
                    placeholder="All locations"
                    searchPlaceholder="Search locations..."
                  />
                  <InlineFilter
                    type="searchable"
                    id="delivery-remittance-sent-by-filter"
                    value={filters.sentBy}
                    defaultValue=""
                    onChange={handleSentByChange}
                    options={[
                      { value: '', label: 'Sent by anyone' },
                      ...sentByOptions.map((u) => ({ value: u.id, label: u.name })),
                    ]}
                    width="user"
                    placeholder="Sent by anyone"
                    searchPlaceholder="Search accountants..."
                  />
                  <InlineFilter
                    type="select"
                    value={viewMode}
                    defaultValue="batches"
                    onChange={(v) => {
                      const params = new URLSearchParams(location.search);
                      if (v === 'orders') params.set('view', 'orders');
                      else params.delete('view');
                      params.set('page', '1');
                      setSearchParams(params);
                    }}
                    options={[
                      { value: 'batches', label: 'Batches' },
                      { value: 'orders', label: 'Orders' },
                    ]}
                    width="w-full sm:w-32"
                  />
                  {viewMode === 'orders' && (
                    <InlineFilter
                      type="select"
                      value={new URLSearchParams(location.search).get('category') ?? ''}
                      defaultValue=""
                      onChange={(v) => {
                        setSearchParams((p) => {
                          const next = new URLSearchParams(p);
                          if (v) next.set('category', v);
                          else next.delete('category');
                          next.set('page', '1');
                          return next;
                        });
                      }}
                      options={[
                        { value: '', label: 'All categories' },
                        { value: 'marketing', label: 'Marketing orders' },
                        { value: 'cart', label: 'Cart orders' },
                        { value: 'follow-up', label: 'Follow-up orders' },
                        { value: 'offline', label: 'Offline orders' },
                      ]}
                      width="sort"
                    />
                  )}
                  {viewMode === 'orders' && (
                    <InlineFilter
                      type="select"
                      value={new URLSearchParams(location.search).get('retracked') ?? ''}
                      defaultValue=""
                      onChange={(v) => {
                        setSearchParams((p) => {
                          const next = new URLSearchParams(p);
                          if (v === 'any') next.set('retracked', 'any');
                          else next.delete('retracked');
                          next.set('page', '1');
                          return next;
                        });
                      }}
                      options={[
                        { value: '', label: 'All orders' },
                        { value: 'any', label: 'Retracked only' },
                      ]}
                      width="sort"
                    />
                  )}
                  {remittanceSortMenu}
                </>
              }
              sheetFilterBody={null}
            />
          </div>

          {viewMode === 'orders' ? (
            <CompactTable<RemittanceOrderRow>
              className="[&_td]:py-[3px] [&_th]:py-[3px]"
              columnVisibilityKey="admin.finance.delivery-remittances.orders"
              columns={[
                {
                  key: 'sn',
                  header: 'S/N',
                  hideable: false,
                  render: (_r, i) => (
                    <span className="text-xs font-mono text-app-fg-muted">
                      {(page - 1) * pageSize + i + 1}
                    </span>
                  ),
                },
                {
                  key: 'orderNumber',
                  header: 'Order',
                  render: (r) => (
                    <span className="text-xs font-mono text-app-fg-muted">
                      {r.orderNumber ? formatOrderNumber(Number(r.orderNumber), companyPrefix) : `${r.id.slice(0, 10)}…`}
                    </span>
                  ),
                },
                {
                  key: 'customerName',
                  header: 'Customer',
                  render: (r) => {
                    const dotColors: Record<string, string> = {
                      marketing: 'bg-blue-500',
                      cart: 'bg-purple-500',
                      'follow-up': 'bg-amber-500',
                      offline: 'bg-gray-400',
                    };
                    const dotLabels: Record<string, string> = {
                      marketing: 'Marketing order',
                      cart: 'Cart order',
                      'follow-up': 'Follow-up order',
                      offline: 'Offline order',
                    };
                    return (
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm text-app-fg truncate max-w-[10rem] inline-block align-bottom">{r.customerName}</span>
                        <span className={`ml-1 inline-flex shrink-0 w-2 h-2 rounded-full ${dotColors[r.category] ?? 'bg-blue-500'}`} title={dotLabels[r.category] ?? 'Marketing order'} />
                        {r.isDuplicate && (
                          <span className="shrink-0 rounded bg-warning-100 dark:bg-warning-900/30 px-1.5 py-0.5 text-[10px] font-semibold text-warning-700 dark:text-warning-300" title="This order has a similar order for the same customer and product">
                            Duplicate
                          </span>
                        )}
                      </div>
                    );
                  },
                },
                {
                  key: 'locationName',
                  header: 'Location',
                  defaultVisible: false,
                  className: 'max-w-[10rem] overflow-hidden text-ellipsis whitespace-nowrap',
                  cellTitle: (r) =>
                    r.locationName
                      ? r.providerName
                        ? `${r.locationName}: ${r.providerName}`
                        : r.locationName
                      : undefined,
                  render: (r) => (
                    <span className="text-sm text-app-fg-muted">
                      {r.locationName
                        ? r.providerName
                          ? `${r.locationName}: ${r.providerName}`
                          : r.locationName
                        : '—'}
                    </span>
                  ),
                },
                {
                  key: 'totalAmount',
                  header: 'Net Amount',
                  headerClassName: 'text-right',
                  className: 'text-right',
                  render: (r) => {
                    const net = Number(r.totalAmount || 0) - Number(r.deliveryFee || 0);
                    return <NairaPrice amount={net} currencyCode={r.currencyCode} className="text-sm font-medium tabular-nums" />;
                  },
                },
                {
                  key: 'deliveryFee',
                  header: 'Del. Fee',
                  headerClassName: 'text-right',
                  className: 'text-right',
                  render: (r) => (
                    <NairaPrice amount={Number(r.deliveryFee || 0)} currencyCode={r.currencyCode} className="text-sm tabular-nums text-app-fg-muted" />
                  ),
                },
                {
                  key: 'deliveredAt',
                  header: 'Delivered',
                  defaultVisible: false,
                  render: (r) => (
                    <span className="text-sm text-app-fg-muted">{formatDeliveredAt(r.deliveredAt)}</span>
                  ),
                },
                {
                  key: 'sentAt',
                  header: 'Remitted',
                  render: (r) => (
                    <span className="text-sm text-app-fg-muted">
                      {new Date(r.sentAt).toLocaleDateString('en-NG', { month: 'short', day: 'numeric', year: 'numeric' })}
                    </span>
                  ),
                },
                {
                  key: 'actions',
                  header: '',
                  hideable: false,
                  align: 'right',
                  tight: true,
                  render: (r) => (
                    <div className="flex items-center gap-1">
                      {r.isDuplicate && (
                        <CompactTableActionButton to={`/admin/finance/delivery-remittances/duplicates/${r.duplicateOfId ?? r.id}`}>
                          Compare
                        </CompactTableActionButton>
                      )}
                      <CompactTableActionButton to={`/admin/orders/${r.id}`}>
                        Order
                      </CompactTableActionButton>
                      <CompactTableActionButton to={`/admin/finance/delivery-remittances/${r.remittanceId}/edit`}>
                        Edit
                      </CompactTableActionButton>
                      <CompactTableActionButton to={`/admin/finance/delivery-remittances/${r.remittanceId}`}>
                        Batch
                      </CompactTableActionButton>
                    </div>
                  ),
                },
              ]}
              rows={remittanceOrders}
              rowKey={(r) => r.id}
              rowClassName={(r) => r.isDuplicate ? 'bg-warning-50/50 dark:bg-warning-950/20' : ''}
              loading={isPageLoading}
              loadingVariant="skeleton"
              emptyTitle="No remitted orders found"
              emptyDescription={hasFilters ? 'Try adjusting your filters' : 'Orders will appear here once remittances are created'}
              pagination={{
                page,
                totalPages: remittanceOrdersPagination?.totalPages ?? 1,
                pageParam: 'page',
                pageSize,
                pageSizeOptions,
                showWhenSinglePage: true,
                wrapperClassName: 'mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between',
                controlsClassName: 'sm:justify-end',
                summary: (
                  <span className="text-app-fg-muted">
                    {(remittanceOrdersPagination?.total ?? 0) === 0
                      ? '0 orders'
                      : `Showing ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, remittanceOrdersPagination?.total ?? 0)} of ${remittanceOrdersPagination?.total ?? 0} orders`}
                  </span>
                ),
              }}
              renderMobileCard={(r) => {
                const statusLabel = r.remittanceStatus === 'SENT' ? 'Pending' : r.remittanceStatus === 'RECEIVED' ? 'Received' : r.remittanceStatus === 'DISPUTED' ? 'Disputed' : r.remittanceStatus;
                const net = Number(r.totalAmount || 0) - Number(r.deliveryFee || 0);
                return (
                  <div className="-mx-3 -my-2.5 w-[calc(100%+1.5rem)] px-3 py-2.5 space-y-1.5">
                    <Link
                      to={`/admin/finance/delivery-remittances/${r.remittanceId}`}
                      prefetch="intent"
                      className="block space-y-1.5"
                    >
                    {r.isDuplicate && (
                      <span className="mb-1 inline-block rounded bg-warning-100 dark:bg-warning-900/30 px-1.5 py-0.5 text-[10px] font-semibold text-warning-700 dark:text-warning-300">
                        Duplicate order
                      </span>
                    )}
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-app-fg truncate">{r.customerName}</p>
                        <p className="text-xs text-app-fg-muted truncate">
                          {r.orderNumber ? formatOrderNumber(Number(r.orderNumber), companyPrefix) : `${r.id.slice(0, 10)}…`} ·{' '}
                          {r.locationName
                            ? r.providerName
                              ? `${r.locationName}: ${r.providerName}`
                              : r.locationName
                            : '—'}
                        </p>
                      </div>
                      <div className="shrink-0 text-right">
                        <NairaPrice amount={net} currencyCode={r.currencyCode} className="text-sm font-semibold text-app-fg tabular-nums" />
                        <p className="text-mini text-app-fg-muted">
                          {new Date(r.sentAt).toLocaleDateString('en-NG', { month: 'short', day: 'numeric' })}
                        </p>
                      </div>
                    </div>
                    <StatusBadge status={r.remittanceStatus} label={statusLabel} />
                    </Link>
                    {/* Secondary actions sit OUTSIDE the Link — desktop rows expose
                        Compare/Order/Edit/Batch, and the card tap alone reached only
                        the batch page. Rendered as a wrapping row so the card stays
                        tappable while the rest of the desktop actions stay reachable. */}
                    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                      {r.isDuplicate && (
                        <CompactTableActionButton to={`/admin/finance/delivery-remittances/duplicates/${r.duplicateOfId ?? r.id}`}>
                          Compare
                        </CompactTableActionButton>
                      )}
                      <CompactTableActionButton to={`/admin/orders/${r.id}`}>
                        Order
                      </CompactTableActionButton>
                      <CompactTableActionButton to={`/admin/finance/delivery-remittances/${r.remittanceId}/edit`}>
                        Edit
                      </CompactTableActionButton>
                    </div>
                  </div>
                );
              }}
            />
          ) : (
          <CompactTable<DeliveryRemittanceListItem>
            className="[&_td]:py-[3px] [&_th]:py-[3px]"
            columnVisibilityKey="admin.finance.delivery-remittances"
            columns={remittanceColumns}
            rows={remittances}
            rowKey={(r) => r.id}
            // Clicking a row opens View (the detail page), not Edit. Without an
            // explicit rowHref the table auto-navigates to the first <a> in the
            // row, which is the Edit action — so a plain row click landed on Edit.
            // Carry the same `from` state the View button uses so the detail
            // page's back button returns to this exact filtered list.
            rowHref={(r) => `/admin/finance/delivery-remittances/${r.id}`}
            rowState={() => remittanceDetailLinkState}
            loading={isPageLoading}
            loadingVariant="skeleton"
            emptyTitle="No cash remittances found"
            emptyDescription={
              hasFilters
                ? 'Try adjusting your filters'
                : 'Cash remittances will appear here once Finance records them'
            }
            pagination={{
              page,
              totalPages,
              pageParam: 'page',
              pageSize,
              pageSizeOptions,
              showWhenSinglePage: true,
              wrapperClassName: 'mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between',
              controlsClassName: 'sm:justify-end',
              summary: (
                <span className="text-app-fg-muted">
                  {pagination.total === 0
                    ? `0 remittances`
                    : `Showing ${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, pagination.total)} of ${pagination.total}`}
                </span>
              ),
            }}
            renderMobileCard={(r) => {
              const status =
                r.outcomeStatus === 'APPROVED' ? 'RECEIVED' : (r.outcomeStatus ?? r.status);
              return (
                <div className="space-y-1.5">
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-app-fg truncate">
                        {r.locationName
                          ? r.locationProviderName
                            ? `${r.locationName}: ${r.locationProviderName}`
                            : r.locationName
                          : '—'}
                      </p>
                      <p className="text-xs text-app-fg-muted truncate">
                        {r.orderCount} order{r.orderCount === 1 ? '' : 's'} ·{' '}
                        {r.sentByName?.trim() || userMap[r.sentBy] || `${r.sentBy.slice(0, 8)}…`}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <NairaPrice
                        amount={Number(r.outcomeAmount ?? 0)}
                        currencyCode={r.currencyCode ?? activeCurrencyCode}
                        className="text-sm font-semibold text-app-fg tabular-nums"
                      />
                      <p className="text-mini text-app-fg-muted">
                        {r.receivedAt
                          ? new Date(r.receivedAt).toLocaleDateString('en-NG', { month: 'short', day: 'numeric' })
                          : new Date(r.sentAt).toLocaleDateString('en-NG', { month: 'short', day: 'numeric' })}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <StatusBadge status={status} label={STATUS_LABEL[status]} />
                    {/* Desktop rows expose Edit + View/Review; mobile was missing Edit. */}
                    <div className="flex items-center gap-1.5">
                      <CompactTableActionButton
                        to={`/admin/finance/delivery-remittances/${r.id}/edit`}
                        state={remittanceDetailLinkState}
                      >
                        Edit
                      </CompactTableActionButton>
                      <CompactTableActionButton
                        to={`/admin/finance/delivery-remittances/${r.id}`}
                        state={remittanceDetailLinkState}
                      >
                        {(r.outcomeStatus ?? r.status) === 'SENT' ? 'Review' : 'View'}
                      </CompactTableActionButton>
                    </div>
                  </div>
                </div>
              );
            }}
          />
          )}
        </>
      )}

      {viewTab === 'eligible' && (
        <div className="space-y-3">
          {eligibleTotal > eligibleOrders.length ? (
            <p className="text-xs text-warning-600 dark:text-warning-400">
              Showing {eligibleOrders.length} of {eligibleTotal} matching orders — refine search or page.
            </p>
          ) : null}

          <div className="list-panel">
            <ToolbarFiltersCollapsible
              className="!border-0"
              hideMobileSheet
              badgeCount={filters.location ? 1 : 0}
              searchRow={
                <PageSearchControl
                  value={filters.eligibleQ}
                  placeholder="Search customer, order ID, invoice ref, or bill-to name"
                  title="Search eligible orders"
                  onApply={handleEligibleSearchChange}
                />
              }
              desktopInlineFilters={
                <>
                  <InlineFilter
                    type="searchable"
                    id="eligible-remittance-location"
                    value={filters.location}
                    defaultValue=""
                    onChange={handleLocationChange}
                    options={[
                      { value: '', label: 'All locations' },
                      ...locations.map((loc) => ({
                        value: loc.id,
                        label: loc.providerName ? `${loc.name} ● ${loc.providerName}` : loc.name,
                      })),
                    ]}
                    width="location"
                    placeholder="All locations"
                    searchPlaceholder="Search locations..."
                  />
                  <InlineFilter
                    type="select"
                    value={new URLSearchParams(location.search).get('retracked') ?? ''}
                    defaultValue=""
                    onChange={(v) => {
                      setSearchParams((p) => {
                        const next = new URLSearchParams(p);
                        if (v === 'any') next.set('retracked', 'any');
                        else next.delete('retracked');
                        next.set('eligiblePage', '1');
                        return next;
                      });
                    }}
                    options={[
                      { value: '', label: 'All orders' },
                      { value: 'any', label: 'Retracked only' },
                    ]}
                    width="sort"
                  />
                </>
              }
              sheetFilterBody={null}
            />
          </div>

          {eligibleSelectedIds.size > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-brand-300 bg-brand-50 px-2.5 py-2 dark:border-brand-800 dark:bg-brand-950/40 sm:px-3">
              <p className="text-xs text-brand-800 dark:text-brand-200 sm:text-sm">
                <span className="font-semibold">Batch creation ongoing</span>
                {' · '}
                {eligibleSelectedIds.size} order{eligibleSelectedIds.size === 1 ? '' : 's'} selected. Check more rows to add, or continue.
              </p>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => onEligibleToggleAll(false)}
                >
                  Discard batch
                </Button>
                {canCreateRemittance && (
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    onClick={openCreateFromEligibleTab}
                    disabled={
                      eligibleMultiLocation ||
                      eligibleMultiCurrency ||
                      eligibleTotal === 0 ||
                      !remittanceSelectionComplete
                    }
                    title={
                      eligibleMultiLocation
                        ? 'All selected orders must share the same logistics location'
                        : eligibleMultiCurrency
                          ? 'All selected orders must share the same currency'
                          : !remittanceSelectionComplete
                            ? 'Could not resolve every selected order — clear selection and select again'
                            : undefined
                    }
                  >
                    Continue
                  </Button>
                )}
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-md bg-app-hover px-2.5 py-1.5 sm:px-3">
            <div className="text-xs text-app-fg-muted sm:text-sm">
              <span className="font-medium text-app-fg">{eligibleSelectedIds.size}</span> selected
              {eligibleTotal > 0 ? (
                <>
                  {' '}
                  · <span className="font-medium text-app-fg">{eligibleTotal}</span> total
                </>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2 sm:gap-3">
              <span className="text-xs font-semibold text-app-fg sm:text-sm">
                {/* When currencies are mixed, a single total is meaningless — the
                    guard below blocks Confirm; show a dash instead of a wrong ₦ sum. */}
                {eligibleMultiCurrency ? (
                  <span className="text-warning-600 dark:text-warning-400">Mixed currencies</span>
                ) : (
                  <NairaPrice amount={eligibleSelectedTotal} currencyCode={eligibleSelectedCurrency} />
                )}
              </span>
              {canCreateRemittance && (
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={openCreateFromEligibleTab}
                  disabled={
                    eligibleSelectedIds.size === 0 ||
                    eligibleMultiLocation ||
                    eligibleMultiCurrency ||
                    eligibleTotal === 0 ||
                    !remittanceSelectionComplete
                  }
                  title={
                    eligibleMultiLocation
                      ? 'All selected orders must share the same logistics location'
                      : eligibleMultiCurrency
                        ? 'All selected orders must share the same currency'
                        : eligibleSelectedIds.size === 0
                          ? 'Select at least one order'
                          : !remittanceSelectionComplete
                            ? 'Could not resolve every selected order — clear selection and select again'
                            : undefined
                  }
                >
                  Confirm Selection
                </Button>
              )}
            </div>
          </div>

          {eligibleMultiLocation && eligibleSelectedIds.size > 0 && (
            <p className="text-xs text-warning-700 dark:text-warning-300">
              All selected orders must share the same logistics location. Clear the selection or remove orders from
              other locations.
            </p>
          )}

          {eligibleMultiCurrency && eligibleSelectedIds.size > 0 && (
            <p className="text-xs text-warning-700 dark:text-warning-300">
              All selected orders must share the same currency. A remittance batch is single-currency. Clear the
              selection or remove orders in a different currency.
            </p>
          )}

          <CompactTable<EligibleOrder>
            caption="Delivered orders awaiting remittance"
            className="[&_thead]:sticky [&_thead]:top-0 [&_thead]:z-[1] [&_thead]:bg-app-hover [&_td]:py-[2px] [&_th]:py-[2px] [&_td]:text-[13px]"
            columns={eligibleColumns}
            rows={eligibleOrders}
            rowKey={(o) => o.id}
            rowClassName={(o) => o.isDuplicate ? 'bg-warning-50/50 dark:bg-warning-950/20' : ''}
            loading={isPageLoading}
            loadingVariant="skeleton"
            selection={{
              selectedIds: eligibleSelectedIds,
              onToggle: onEligibleToggle,
              onToggleAll: onEligibleToggleAll,
              getRowId: (o) => o.id,
            }}
            emptyTitle={
              eligibleTotal === 0
                ? 'No delivered orders awaiting remittance'
                : 'No orders match the current filter'
            }
            emptyDescription={
              eligibleTotal === 0
                ? 'When riders or CS mark orders delivered, they appear here until Finance records cash against them.'
                : hasEligibleFilters
                  ? 'Try clearing search or the location filter.'
                  : 'Adjust filters or date range in the header.'
            }
            pagination={{
              page: eligiblePage,
              totalPages: eligibleTotalPages,
              pageParam: 'eligiblePage',
              pageSize: eligiblePageSize,
              pageSizeOptions,
              pageSizeParam: 'eligiblePerPage',
              showWhenSinglePage: true,
              wrapperClassName: 'mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between',
              controlsClassName: 'sm:justify-end',
              summary: (
                <span className="text-app-fg-muted">
                  {eligibleTotal === 0
                    ? `0 orders · ${eligiblePageSize} per page`
                    : `Showing ${(eligiblePage - 1) * eligiblePageSize + 1}–${Math.min(eligiblePage * eligiblePageSize, eligibleTotal)} of ${eligibleTotal} · ${eligiblePageSize} per page`}
                </span>
              ),
            }}
            renderMobileCard={(o, _i, { rowSelection }) => (
              <div className="space-y-1.5">
                <div className="flex items-start gap-2">
                  {rowSelection}
                  <button
                    type="button"
                    onClick={() => o.invoice && setEligibleInvoicePreview(o.invoice)}
                    disabled={!o.invoice}
                    className="min-w-0 flex-1 text-left disabled:cursor-default"
                  >
                    {/* Order number first, as on desktop: Finance matches the delivery company's
                        statement by order, and "No invoice" cards were otherwise indistinguishable. */}
                    <p className="font-mono text-sm font-medium text-app-fg truncate">
                      {o.orderNumber ? formatOrderNumber(o.orderNumber, companyPrefix) : '—'}
                    </p>
                    <p className="text-xs text-app-fg-muted truncate">
                      {o.invoice?.recipientInfo?.name ?? o.customerName}
                      {' · '}
                      <span className={o.invoice ? 'font-mono text-brand-600 dark:text-brand-400' : undefined}>
                        {o.invoice?.referenceFormatted ?? 'No invoice'}
                      </span>
                    </p>
                  </button>
                  <div className="shrink-0 text-right">
                    {o.totalAmount != null ? (
                      <NairaPrice
                        amount={eligibleLineAmount(o)}
                        currencyCode={o.currencyCode}
                        className="text-sm font-semibold text-app-fg tabular-nums"
                      />
                    ) : (
                      <span className="text-sm text-app-fg-muted">—</span>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2 text-mini text-app-fg-muted">
                  <span className="truncate">
                    {o.logisticsLocationName
                      ? o.logisticsLocationProviderName
                        ? `${o.logisticsLocationName}: ${o.logisticsLocationProviderName}`
                        : o.logisticsLocationName
                      : '—'}
                  </span>
                  <span className="shrink-0">{formatDeliveredAt(o.deliveredAt)}</span>
                </div>
                <div className="flex items-center justify-end gap-1.5 pt-0.5">
                  <TableActionButton
                    variant="neutral"
                    onClick={() => navigateTo(`/admin/orders/${o.id}`)}
                    title="Order"
                  >
                    Order
                  </TableActionButton>
                  {o.invoice ? (
                    <>
                      <TableActionButton
                        variant="primary"
                        title="Invoice"
                        onClick={() => o.invoice && setEligibleInvoicePreview(o.invoice)}
                      >
                        Invoice
                      </TableActionButton>
                      <TableActionButton
                        variant="neutral"
                        title="Download"
                        onClick={() => {
                          if (o.invoice) void generateInvoicePdf(o.invoice);
                        }}
                      >
                        Download
                      </TableActionButton>
                    </>
                  ) : (
                    <generateInvoiceFetcher.Form method="post">
                      <input type="hidden" name="intent" value="generateInvoice" />
                      <input type="hidden" name="orderId" value={o.id} />
                      <TableActionButton
                        variant="primary"
                        type="submit"
                        disabled={isGeneratingInvoice && generatingOrderId === o.id}
                        onClick={() => setGeneratingOrderId(o.id)}
                      >
                        {isGeneratingInvoice && generatingOrderId === o.id ? 'Generating…' : 'Generate Invoice'}
                      </TableActionButton>
                    </generateInvoiceFetcher.Form>
                  )}
                </div>
              </div>
            )}
          />
        </div>
      )}
    </div>
  );
}
