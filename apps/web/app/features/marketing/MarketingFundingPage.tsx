import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useFetcher, useNavigation, useSearchParams, useLocation } from '@remix-run/react';
import { useFetcherToast, useToast } from '~/components/ui/toast';
import { useCloseOnFetcherSuccess } from '~/hooks/useCloseOnFetcherSuccess';
import { useFetcherActionSurface, ModalFetcherInlineError } from '~/hooks/use-fetcher-action-surface';
import {
  applyOptimisticPatches,
  useOptimisticListPatches,
} from '~/hooks/useOptimisticListPatches';
import { createFundingSchema, approveFundingRequestSchema } from '@yannis/shared/validators';
import { PageNotification } from '~/components/ui/page-notification';
import { AmountInput } from '~/components/ui/amount-input';
import { Button } from '~/components/ui/button';
import { TableActionButton } from '~/components/ui/table-action-button';
import { TableRowActionsSheet } from '~/components/ui/table-row-actions-sheet';
import { Modal } from '~/components/ui/modal';
import { FileUpload } from '~/components/ui/file-upload';
import { OverviewStatStrip } from '~/components/ui/overview-stat-strip';
import { DateFilterBar } from '~/components/ui/date-filter-bar';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import {
  CompactTable,
  CompactTableActionButton,
  type CompactTableColumn,
  type CompactTableSelection,
} from '~/components/ui/compact-table';
import { useLoaderRefetchBusy } from '~/hooks/use-loader-refetch-busy';
import { ASSET_FOLDERS } from '~/lib/object-storage';
import { NairaPrice } from '~/components/ui/naira-price';
import { PageHeader } from '~/components/ui/page-header';
import { PageHeaderMobileTools } from '~/components/ui/page-header-mobile-tools';
import { PageRefreshButton } from '~/components/ui/page-refresh-button';
import { FilterDismiss } from '~/components/ui/filter-dismiss';
import { ToolbarFiltersCollapsible } from '~/components/ui/toolbar-filters-collapsible';
import { Tabs } from '~/components/ui/tabs';
import { PageSearchControl } from '~/components/ui/page-search-control';
import { FormSelect } from '~/components/ui/form-select';
import { SearchableSelect } from '~/components/ui/searchable-select';
import { StatusBadge } from '~/components/ui/status-badge';
import { Textarea } from '~/components/ui/textarea';
import { useBranchScopeActionGuard } from '~/contexts/branch-scope-action-guard';
import { isAdminLevel } from '~/lib/rbac';
import { useBulkAction } from '~/hooks/useBulkAction';
import { BulkProgressModal } from '~/components/ui/bulk-progress-modal';
import {
  postVerifyFunding,
  postApproveFundingRequest,
  postRejectFundingRequest,
} from '~/lib/trpc-browser';
import type { FileUploadUploadState } from '~/components/ui/file-upload';
import { PeerTransfersPanel } from '~/features/marketing/MbFundTransfersPage';
import type {
  DistributingFundingEntry,
  DistributingFundingRequestEntry,
  DistributingFundingTransferEntry,
  FundingBalanceRow,
  FundingRecord,
  FundingRequestRecord,
  FundingSection,
  FundingTab,
  FundingSliceData,
  FundingRequestsSliceData,
  MarketingFundingLoaderData,
  User,
} from './types';
import { FundingFlowTimeline } from './FundingFlowTimeline';
import { MARKETING_FUNDING_PAGE_SIZE_OPTIONS } from '~/lib/page-size-options';

const FUNDING_STATUS_OPTIONS: { value: string; label: string }[] = [
  { value: 'ALL', label: 'All Status' },
  { value: 'SENT', label: 'Pending (sent)' },
  { value: 'COMPLETED', label: 'Received' },
  { value: 'DISPUTED', label: 'Disputed' },
];

const REQUEST_STATUS_OPTIONS: { value: string; label: string }[] = [
  { value: 'ALL', label: 'All Status' },
  { value: 'PENDING', label: 'Pending approval' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
];

const DISTRIBUTING_TYPE_OPTIONS: { value: 'all' | 'transfer' | 'request'; label: string }[] = [
  { value: 'all', label: 'All Type' },
  { value: 'transfer', label: 'Transfers' },
  { value: 'request', label: 'Requests' },
];

/** Non-default type/status picks — shown as a count badge on the mobile Filters control. */
function ledgerFilterBadgeCount(typeFilter: string, statusFilter: string | undefined): number {
  let n = 0;
  if (typeFilter !== 'all') n += 1;
  if (statusFilter && statusFilter !== 'ALL') n += 1;
  return n;
}

function FundingFiltersFunnelIcon({ className = 'h-4 w-4 shrink-0' }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M8 12h8M10 18h4" />
    </svg>
  );
}

function parseSectionTab(
  search: string,
  canDistribute: boolean,
): { section: FundingSection; tab: FundingTab } {
  const u = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  const sectionParam = u.get('section');
  // Default section is `distributing` for users who can distribute (HoM / Admin)
  // — that's their primary working surface. MBs (no canDistribute) still
  // default to `received`. Explicit `?section=received` / `peer` always wins.
  const section: FundingSection =
    sectionParam === 'peer'
      ? 'peer'
      : sectionParam === 'received'
        ? 'received'
        : sectionParam === 'balances' && canDistribute
          ? 'balances'
          : canDistribute
            ? 'distributing'
            : 'received';
  if (section === 'distributing' || section === 'balances' || section === 'peer') {
    return { section, tab: 'transfers' };
  }
  const tabParam = u.get('tab');
  const tab: FundingTab = tabParam === 'requests' ? 'requests' : 'transfers';
  return { section, tab };
}

/**
 * `/admin/marketing/funding` — two-tier funding model as **primary tabs** + **sub-tabs**:
 *
 *   Primary — "Funds Received" / "Incoming Funding" | "Funds Distributed" (HoM)
 *   Sub — Transfers | My Requests (received) or MB Requests (distribute)
 *
 * Admin-level viewers sit at the top of the funding chain — they only disburse,
 * never receive — so they get a single "Funds Disbursed" section with no tabs.
 *
 * URL: `?section=received|distributing&tab=transfers|requests` — loader revalidates on change.
 * Tabs read the **pending** URL from `navigation.location` so they update immediately; the ledger
 * table area shows an inline loading state until the new slice data is ready.
 */
export function MarketingFundingPage(props: MarketingFundingLoaderData) {
  const {
    viewMode,
    currentUserId,
    currentUserRole,
    canSendFunding,
    canReverseFunding = false,
    canRefundFunding = false,
    canPeerTransfer = false,
    canApprovePeerTransfers = false,
    canReconcileFunding = false,
    canRequestFunding,
    canDistribute,
    activeSection,
    activeTab,
    filters,
    receivedTransfers,
    myRequests,
    outgoingTransfers,
    mbRequests,
    distributingEntries,
    directionSummary,
    fundingBalance,
    balancesList,
    users,
    activeBranchName,
    fundingRequestRecipients = [],
    peerTransfers,
  } = props;

  const isMediaBuyer = viewMode === 'media_buyer';
  // Admin-level viewers sit at the top of the funding chain — they only
  // disburse, never receive — so the "received" tab is hidden for them and
  // their distribute section reads "Funds Disbursed". Peer transfers stay available.
  const isAdminViewer = isAdminLevel({ role: currentUserRole });
  const fetcher = useFetcher();
  const { toast } = useToast();
  const { ensureBranchForAction, requiresBranchSelection } = useBranchScopeActionGuard();
  const navigation = useNavigation();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [showPeerSendForm, setShowPeerSendForm] = useState(false);
  /** Loader revalidation for this route (date range, section/tab, filters, pagination). */
  const isFundingRouteLoading = useLoaderRefetchBusy().busy;

  const { section: rawDisplaySection, tab: displayTab } = useMemo(() => {
    const pending =
      navigation.state === 'loading' && navigation.location?.pathname.includes('/admin/marketing/funding');
    const search = (pending && navigation.location ? navigation.location.search : location.search) || '';
    return parseSectionTab(search, canDistribute);
  }, [navigation.state, navigation.location, location.search, canDistribute]);
  // Admin-level viewers only disburse (never receive), so they're pinned to the
  // distribute section — EXCEPT for the sections they can legitimately view:
  // Peer transfers and Recipient balances. Without the `balances` exemption the
  // pin snapped admins straight back to "Funds Disbursed" when they clicked the
  // Recipient balances tab.
  const displaySection: FundingSection =
    isAdminViewer && rawDisplaySection !== 'peer' && rawDisplaySection !== 'balances'
      ? 'distributing'
      : rawDisplaySection;

  // ── Modal state ─────────────────────────────────────────
  const [showSendForm, setShowSendForm] = useState(false);
  const [showRequestForm, setShowRequestForm] = useState(false);
  // Migration 0106 — chosen recipient for the Request Funding modal. Defaulted
  // from the loader's `fundingRequestRecipients` (HoM in branch is preferred for
  // MBs; first Finance Officer for HoMs). Re-syncs when the modal opens so the
  // preselect is always fresh.
  const preferredRequestRecipient = useMemo(() => {
    const preferred = fundingRequestRecipients.find((r) => r.isPreferred);
    if (preferred) return preferred.id;
    return fundingRequestRecipients[0]?.id ?? '';
  }, [fundingRequestRecipients]);
  const [requestTargetUserId, setRequestTargetUserId] = useState<string>('');
  useEffect(() => {
    if (showRequestForm) setRequestTargetUserId(preferredRequestRecipient);
  }, [showRequestForm, preferredRequestRecipient]);
  const [disputingFundingId, setDisputingFundingId] = useState<string | null>(null);
  const [markReceivedTarget, setMarkReceivedTarget] = useState<FundingRecord | null>(null);
  const [notReceivedTarget, setNotReceivedTarget] = useState<FundingRecord | null>(null);
  const [approvingRequestId, setApprovingRequestId] = useState<string | null>(null);
  const [rejectingRequestId, setRejectingRequestId] = useState<string | null>(null);
  const [fundingReceiptModal, setFundingReceiptModal] = useState<FundingRecord | null>(null);
  const [requestDetailsEntry, setRequestDetailsEntry] = useState<DistributingFundingEntry | null>(null);

  // ── Bulk selection ─────────────────────────────────────
  const [distribSelectedIds, setDistribSelectedIds] = useState<Set<string>>(new Set());
  const [receivedSelectedIds, setReceivedSelectedIds] = useState<Set<string>>(new Set());
  const bulkAction = useBulkAction();
  const [confirmBulkApprove, setConfirmBulkApprove] = useState(false);
  const [confirmBulkReject, setConfirmBulkReject] = useState(false);
  const [bulkRejectReason, setBulkRejectReason] = useState('');
  const [confirmBulkMarkReceived, setConfirmBulkMarkReceived] = useState(false);
  const [confirmBulkNotReceived, setConfirmBulkNotReceived] = useState(false);
  const [bulkNotReceivedReason, setBulkNotReceivedReason] = useState('');

  const toggleDistribSelect = useCallback((id: string, selected: boolean) => {
    setDistribSelectedIds((prev) => {
      const next = new Set(prev);
      if (selected) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  const toggleReceivedSelect = useCallback((id: string, selected: boolean) => {
    setReceivedSelectedIds((prev) => {
      const next = new Set(prev);
      if (selected) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  // The request being approved — looked up across Section 1 (mine), Section 2 (MBs'),
  // AND the unified distributing slice so the Approve modal can pre-fill amount /
  // requester reason regardless of which feed the row was clicked from. Without
  // distributingEntries here the lookup returns null on the distributing tab and
  // the auto-reset effect below silently clears `approvingRequestId`, making
  // the Approve button look broken.
  const approvingRequest = useMemo(() => {
    if (!approvingRequestId) return null;
    const fromMyRequests = myRequests.records.find((r) => r.id === approvingRequestId);
    if (fromMyRequests) return fromMyRequests;
    const fromMbRequests = mbRequests?.records.find((r) => r.id === approvingRequestId);
    if (fromMbRequests) return fromMbRequests;
    const fromDistributing = distributingEntries?.records.find(
      (entry): entry is DistributingFundingRequestEntry =>
        entry.entryType === 'request' && entry.id === approvingRequestId,
    );
    if (fromDistributing) {
      return {
        id: fromDistributing.id,
        requesterId: fromDistributing.requesterId,
        amount: fromDistributing.amount,
        reason: fromDistributing.reason,
        status: fromDistributing.status,
        receiptUrl: fromDistributing.receiptUrl,
        createdAt: fromDistributing.createdAt,
        resolvedAt: fromDistributing.resolvedAt,
        resolvedBy: fromDistributing.resolvedBy,
        requesterName: fromDistributing.requesterName,
      } satisfies FundingRequestRecord;
    }
    return null;
  }, [approvingRequestId, myRequests.records, mbRequests?.records, distributingEntries?.records]);

  useEffect(() => {
    if (approvingRequestId && !approvingRequest) setApprovingRequestId(null);
  }, [approvingRequestId, approvingRequest]);

  const [createFundingReceiptUrl, setCreateFundingReceiptUrl] = useState('');
  const [createFundingUploadState, setCreateFundingUploadState] = useState<FileUploadUploadState>('idle');
  const [createFundingReceiverId, setCreateFundingReceiverId] = useState('');
  const [approveFundingReceiptUrl, setApproveFundingReceiptUrl] = useState('');
  const [approveFundingUploadState, setApproveFundingUploadState] = useState<FileUploadUploadState>('idle');

  useEffect(() => {
    if (!showSendForm) {
      setCreateFundingReceiptUrl('');
      setCreateFundingUploadState('idle');
    }
  }, [showSendForm]);

  useEffect(() => {
    if (!approvingRequestId) {
      setApproveFundingReceiptUrl('');
      setApproveFundingUploadState('idle');
    }
  }, [approvingRequestId]);

  // ── Action results ──────────────────────────────────────
  const actionError = (fetcher.data as { error?: string } | undefined)?.error;
  const fundingSurface = useFetcherActionSurface(fetcher);
  const fundingFetcherModalOpen =
    showRequestForm ||
    showSendForm ||
    markReceivedTarget != null ||
    disputingFundingId != null ||
    approvingRequest != null ||
    rejectingRequestId != null;
  const [dismissedError, setDismissedError] = useState(false);
  useFetcherToast(fetcher.data, {
    successMessage: 'Action completed',
    skipErrorToast: fundingFetcherModalOpen,
  });

  useEffect(() => {
    if (actionError) setDismissedError(false);
  }, [actionError]);
  useEffect(() => {
    if (!actionError) return;
    if (!requiresBranchSelection) return;
    if (!actionError.toLowerCase().includes('branch context required')) return;
    ensureBranchForAction({ actionLabel: 'this funding action' });
  }, [actionError, requiresBranchSelection, ensureBranchForAction]);

  // Captures the intent of the most recent fetcher submission so the
  // success handler can do intent-specific follow-up (e.g. switch tabs to the
  // "My Requests" slice after a `requestFunding` submission so the new row is
  // visible in the same tick the modal closes).
  const lastSubmittedIntentRef = useRef<string | null>(null);

  // Edge-triggered close-on-success — see CLAUDE.md → "Modal + Optimistic UI Pattern".
  // One callback resets every modal/sheet on this page in one go; React skips
  // state updates whose value already matches (so calling setShowSendForm(false)
  // when it's already false is a no-op). The hook revalidates the loader.
  const handleFundingFetcherSuccess = useCallback(() => {
    setShowSendForm(false);
    setShowRequestForm(false);
    setDisputingFundingId(null);
    setApprovingRequestId(null);
    setRejectingRequestId(null);
    setMarkReceivedTarget(null);
    // After a successful funding REQUEST, jump to the tab where the new row
    // lives (Received → My Requests) so the user sees their submission land
    // immediately instead of a blank "Transfers" tab. Inlined (rather than
    // calling `navigateToSlice`) to avoid a TDZ reference — `navigateToSlice`
    // is declared further down in the file.
    if (lastSubmittedIntentRef.current === 'requestFunding') {
      const params = new URLSearchParams(searchParams);
      params.set('section', 'received');
      params.set('tab', 'requests');
      params.delete('page');
      params.delete('status');
      params.delete('requestStatus');
      params.delete('search');
      setSearchParams(params, { preventScrollReset: true });
    }
    lastSubmittedIntentRef.current = null;
  }, [searchParams, setSearchParams]);
  useCloseOnFetcherSuccess(fetcher, handleFundingFetcherSuccess);

  /** Optimistic-edit overlay for the funding LEDGER (FundingRecord rows).
   *  - verifyFunding: SENT → COMPLETED (mark received) or DISPUTED (not received).
   *  Status badge flips the same tick as the toast; revalidation drops the
   *  overlay; failures snap back via `useFetcherToast`. */
  const buildFundingPatches = useCallback<
    (fd: FormData, intent: string) => { id: string; patch: Partial<FundingRecord> }[] | null
  >((fd, intent) => {
    if (intent !== 'verifyFunding') return null;
    const fundingId = fd.get('fundingId')?.toString();
    const action = fd.get('action')?.toString();
    if (!fundingId || !action) return null;
    const status = action === 'received' ? 'COMPLETED' : action === 'not_received' ? 'DISPUTED' : null;
    if (!status) return null;
    return [{ id: fundingId, patch: { status } }];
  }, []);
  const fundingPatches = useOptimisticListPatches<FundingRecord>(fetcher, buildFundingPatches);

  /** Optimistic-edit overlay for funding REQUESTS (FundingRequestRecord rows).
   *  - approveFundingRequest: PENDING → APPROVED.
   *  - rejectFundingRequest: PENDING → REJECTED. */
  const buildFundingRequestPatches = useCallback<
    (fd: FormData, intent: string) => { id: string; patch: Partial<FundingRequestRecord> }[] | null
  >((fd, intent) => {
    if (intent === 'approveFundingRequest') {
      const id = fd.get('requestId')?.toString();
      if (!id) return null;
      const amt = Number(fd.get('amount')?.toString() ?? '');
      const patch: Partial<FundingRequestRecord> = { status: 'APPROVED' };
      if (Number.isFinite(amt) && amt > 0) {
        patch.amount = String(amt);
      }
      return [{ id, patch }];
    }
    if (intent === 'rejectFundingRequest') {
      const id = fd.get('requestId')?.toString();
      if (!id) return null;
      return [{ id, patch: { status: 'REJECTED' } }];
    }
    return null;
  }, []);
  const fundingRequestPatches = useOptimisticListPatches<FundingRequestRecord>(
    fetcher,
    buildFundingRequestPatches,
  );

  // ── URL helpers ─────────────────────────────────────────
  /**
   * Switch active section + tab. Drops `page` / `status` / `requestStatus` / `search` because
   * those are scoped per (section, tab) — keeping them around when switching context applies a
   * filter that doesn't make sense in the new slice.
   */
  const navigateToSlice = (nextSection: FundingSection, nextTab: FundingTab) => {
    const params = new URLSearchParams(searchParams);
    params.set('section', nextSection);
    params.set('tab', nextTab);
    params.delete('page');
    params.delete('status');
    params.delete('requestStatus');
    params.delete('search');
    // Drop unified type/status filters too — defaults are "All" on every fresh slice so
    // a stale "Transfers only" filter from another tab doesn't quietly hide rows here.
    params.delete('entryType');
    params.delete('entryStatus');
    params.delete('mediaBuyerId');
    params.delete('direction');
    // Peer transfers defaults to "All" so the tab isn't empty when nothing is
    // pending approval. Approvers can still filter to Pending approval via the
    // status dropdown.
    setSearchParams(params, { preventScrollReset: true });
  };

  const updateSliceParam = (
    key: 'status' | 'requestStatus' | 'search' | 'entryType' | 'entryStatus' | 'senderId' | 'mediaBuyerId',
    value: string | undefined,
  ) => {
    const params = new URLSearchParams(searchParams);
    if (!value || value === 'ALL') params.delete(key);
    else params.set(key, value);
    params.delete('page');
    setSearchParams(params, { preventScrollReset: true });
  };

  // ── Clear bulk selection on section/tab/filter change ──
  useEffect(() => {
    setDistribSelectedIds(new Set());
    setReceivedSelectedIds(new Set());
  }, [displaySection, displayTab]);

  // ── Bulk action handlers ───────────────────────────────
  const handleBulkApproveRequests = useCallback(async () => {
    setConfirmBulkApprove(false);
    const ids = [...distribSelectedIds];
    const amountById = new Map<string, number>();
    for (const entry of distributingEntries?.records ?? []) {
      if (entry.entryType === 'request' && ids.includes(entry.id)) {
        amountById.set(entry.id, Number(entry.amount));
      }
    }
    setDistribSelectedIds(new Set());
    await bulkAction.run({
      label: 'Approving funding requests',
      items: ids,
      processFn: async (id) => {
        const amount = amountById.get(id);
        if (!amount) throw new Error('Amount not found');
        await postApproveFundingRequest(id, amount);
        return true;
      },
    });
  }, [distribSelectedIds, distributingEntries, bulkAction]);

  const handleBulkRejectRequests = useCallback(async () => {
    const reason = bulkRejectReason.trim() || undefined;
    setConfirmBulkReject(false);
    setBulkRejectReason('');
    const ids = [...distribSelectedIds];
    setDistribSelectedIds(new Set());
    await bulkAction.run({
      label: 'Rejecting funding requests',
      items: ids,
      processFn: async (id) => {
        await postRejectFundingRequest(id, reason);
        return true;
      },
    });
  }, [distribSelectedIds, bulkAction, bulkRejectReason]);

  const handleBulkMarkReceived = useCallback(async () => {
    setConfirmBulkMarkReceived(false);
    const ids = [...receivedSelectedIds];
    setReceivedSelectedIds(new Set());
    await bulkAction.run({
      label: 'Marking as received',
      items: ids,
      processFn: async (id) => {
        await postVerifyFunding(id, 'COMPLETED');
        return true;
      },
    });
  }, [receivedSelectedIds, bulkAction]);

  const handleBulkNotReceived = useCallback(async () => {
    const reason = bulkNotReceivedReason.trim();
    setConfirmBulkNotReceived(false);
    setBulkNotReceivedReason('');
    const ids = [...receivedSelectedIds];
    setReceivedSelectedIds(new Set());
    await bulkAction.run({
      label: 'Marking as not received',
      items: ids,
      processFn: async (id) => {
        await postVerifyFunding(id, 'DISPUTED', reason || 'Bulk marked as not received');
        return true;
      },
    });
  }, [receivedSelectedIds, bulkAction, bulkNotReceivedReason]);

  // ── Role-aware copy ─────────────────────────────────────
  const receivedTitle = isMediaBuyer ? 'Incoming Funding' : 'Funds Received';

  // ── Search local state ────────────────
  const appliedSearch = searchParams.get('search') ?? '';
  const userNameById = (id: string) => users.find((u) => u.id === id)?.name ?? 'Unknown user';
  const applySearch = (query: string) => {
    updateSliceParam('search', query || undefined);
  };

  const handleCreateFundingSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const formEl = e.currentTarget;
    const fdRead = new FormData(formEl);
    const parsed = createFundingSchema.safeParse({
      receiverId: fdRead.get('receiverId')?.toString() ?? '',
      amount: fdRead.get('amount')?.toString() ?? '',
      receiptUrl: createFundingReceiptUrl.trim(),
    });
    if (!parsed.success) {
      toast.error('Cannot send funding', parsed.error.issues[0]?.message ?? 'Check the form.');
      return;
    }
    const fd = new FormData(formEl);
    fd.set('receiptUrl', parsed.data.receiptUrl ?? '');
    ensureBranchForAction({
      actionLabel: 'sending funding',
      onProceed: (branchId) => {
        fd.set('branchId', branchId);
        fetcher.submit(fd, { method: 'post' });
      },
    });
  };

  const handleApproveFundingRequestSubmit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!approvingRequest) return;
    const formEl = e.currentTarget;
    const fdRead = new FormData(formEl);
    const approvedAmt = Number(fdRead.get('amount')?.toString() ?? '');
    const requestedAmt = Number(approvingRequest.amount);
    if (!Number.isFinite(approvedAmt) || approvedAmt <= 0) {
      toast.error('Cannot approve request', 'Enter a valid approved amount.');
      return;
    }
    if (Math.round(approvedAmt * 100) > Math.round(requestedAmt * 100)) {
      toast.error('Cannot approve request', 'Approved amount cannot exceed the requested amount.');
      return;
    }
    const parsed = approveFundingRequestSchema.safeParse({
      requestId: approvingRequest.id,
      amount: approvedAmt,
      receiptUrl: approveFundingReceiptUrl.trim(),
    });
    if (!parsed.success) {
      toast.error('Cannot approve request', parsed.error.issues[0]?.message ?? 'Check the form fields.');
      return;
    }
    const fd = new FormData(formEl);
    fd.set('receiptUrl', parsed.data.receiptUrl ?? '');
    fd.set('amount', String(parsed.data.amount));
    ensureBranchForAction({
      actionLabel: 'approving funding request',
      onProceed: (branchId) => {
        fd.set('branchId', branchId);
        fetcher.submit(fd, { method: 'post' });
      },
    });
  };

  const createFundingSubmitDisabled =
    createFundingUploadState === 'uploading';
  const approveFundingSubmitDisabled =
    approveFundingUploadState === 'uploading';

  const rawTransfersSlice: FundingSliceData =
    activeSection === 'distributing' && outgoingTransfers ? outgoingTransfers : receivedTransfers;
  const rawRequestsSlice: FundingRequestsSliceData =
    activeSection === 'distributing' && mbRequests ? mbRequests : myRequests;

  // Apply optimistic status overlays to the visible slices so verify / approve /
  // reject actions flip the badge instantly while the server processes.
  const transfersSlice: FundingSliceData = useMemo(
    () =>
      fundingPatches.length === 0
        ? rawTransfersSlice
        : { ...rawTransfersSlice, records: applyOptimisticPatches(rawTransfersSlice.records, fundingPatches) },
    [rawTransfersSlice, fundingPatches],
  );
  const requestsSlice: FundingRequestsSliceData = useMemo(
    () =>
      fundingRequestPatches.length === 0
        ? rawRequestsSlice
        : { ...rawRequestsSlice, records: applyOptimisticPatches(rawRequestsSlice.records, fundingRequestPatches) },
    [rawRequestsSlice, fundingRequestPatches],
  );
  // Sender filter — lets admin/SuperAdmin scope the distributing tab to a specific HoM.
  const senderFilter = searchParams.get('senderId') ?? 'ALL';
  // Media Buyer filter — lets HoM / team supervisor scope the distributing tab to a specific MB.
  const mediaBuyerFilter = searchParams.get('mediaBuyerId') ?? 'ALL';
  const unifiedDistributingSlice = useMemo(() => {
    if (!distributingEntries) return distributingEntries;
    const hasSender = senderFilter !== 'ALL';
    const hasMB = mediaBuyerFilter !== 'ALL';
    if (!hasSender && !hasMB) return distributingEntries;
    const filtered = distributingEntries.records.filter((e) => {
      if (hasSender && e.entryType === 'transfer' && e.senderId !== senderFilter) return false;
      if (hasMB) {
        const subjectId = e.entryType === 'transfer' ? e.receiverId : e.requesterId;
        if (subjectId !== mediaBuyerFilter) return false;
      }
      return true;
    });
    return { ...distributingEntries, records: filtered, total: filtered.length };
  }, [distributingEntries, senderFilter, mediaBuyerFilter]);

  // Unique senders for the filter dropdown (from unfiltered data).
  const distributingSenders = useMemo(() => {
    if (!distributingEntries) return [];
    const seen = new Map<string, string>();
    for (const e of distributingEntries.records) {
      if (e.entryType === 'transfer' && e.senderId && !seen.has(e.senderId)) {
        seen.set(e.senderId, e.senderName ?? e.senderId);
      }
    }
    return [...seen.entries()]
      .map(([id, name]) => ({ value: id, label: name }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [distributingEntries]);

  // Unique media buyers (receivers of transfers / requesters of requests) for the filter dropdown.
  const distributingMediaBuyers = useMemo(() => {
    if (!distributingEntries) return [];
    const seen = new Map<string, string>();
    for (const e of distributingEntries.records) {
      if (e.entryType === 'transfer') {
        if (e.receiverId && !seen.has(e.receiverId)) {
          seen.set(e.receiverId, e.receiverName ?? e.receiverId);
        }
      } else {
        if (e.requesterId && !seen.has(e.requesterId)) {
          seen.set(e.requesterId, e.requesterName ?? e.requesterId);
        }
      }
    }
    return [...seen.entries()]
      .map(([id, name]) => ({ value: id, label: name }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [distributingEntries]);

  /**
   * Section 1 ("Funds I've Received") merged slice — incoming transfers plus
   * my outbound requests in one feed. Mirrors the shape of
   * `unifiedDistributingSlice` so it can drive the same filter-bar component
   * and a sister table component. URL filter keys (`entryType`, `entryStatus`,
   * `search`) are reused — only one section is visible at a time so they don't
   * conflict.
   */
  const unifiedReceivedSlice = useMemo(() => {
    // Default both filters to "All" when the URL param is missing OR carries a value
    // we don't recognise. This keeps fresh / deep-linked navigations on a clean slate.
    const rawType = searchParams.get('entryType');
    const typeFilter: 'all' | 'transfer' | 'request' =
      rawType === 'transfer' || rawType === 'request' ? rawType : 'all';
    const rawStatus = searchParams.get('entryStatus');
    const VALID_STATUSES = ['SENT', 'COMPLETED', 'DISPUTED', 'PENDING', 'APPROVED', 'REJECTED'] as const;
    const statusFilter = (VALID_STATUSES as readonly string[]).includes(rawStatus ?? '') ? rawStatus! : 'ALL';
    const searchTerm = (searchParams.get('search') ?? '').trim().toLowerCase();

    // Source from the optimistically-patched slices so verify / approve / reject
    // flips status badges in real time, just like the distributing variant.
    const patchedTransfers =
      activeSection === 'received'
        ? applyOptimisticPatches(receivedTransfers.records, fundingPatches)
        : receivedTransfers.records;
    const patchedRequests =
      activeSection === 'received'
        ? applyOptimisticPatches(myRequests.records, fundingRequestPatches)
        : myRequests.records;

    // Pre-build a request-id → requester name lookup so the "from request" chip on a
    // dedup'd transfer can show who originally asked, even though we drop the request row.
    const requestById = new Map(patchedRequests.map((r) => [r.id, r] as const));

    const transferEntries: DistributingFundingTransferEntry[] = patchedTransfers.map((t) => ({
      id: t.id,
      entryType: 'transfer' as const,
      status: t.status as 'SENT' | 'COMPLETED' | 'DISPUTED' | 'REVERSED',
      amount: t.amount,
      createdAt: t.sentAt,
      senderId: t.senderId,
      senderName: t.senderName ?? null,
      receiverId: t.receiverId,
      receiverName: t.receiverName ?? null,
      receiptUrl: t.receiptUrl,
      sourceFundingRequestId: t.sourceFundingRequestId ?? null,
      sourceRequesterName: t.sourceFundingRequestId
        ? requestById.get(t.sourceFundingRequestId)?.requesterName ?? null
        : null,
    }));

    // Deduplicate: any request that has been approved INTO a transfer (i.e. the transfer
    // carries `sourceFundingRequestId = request.id`) is now represented by that transfer
    // in the unified feed. Drop the request row so we don't double-render the same money.
    // Pending / rejected requests have no matching transfer and pass through unchanged.
    const linkedRequestIds = new Set(
      patchedTransfers
        .map((t) => t.sourceFundingRequestId)
        .filter((id): id is string => Boolean(id)),
    );

    const requestEntries: DistributingFundingRequestEntry[] = patchedRequests
      .filter((r) => !linkedRequestIds.has(r.id))
      .map((r) => ({
        id: r.id,
        entryType: 'request' as const,
        status: r.status as 'PENDING' | 'APPROVED' | 'REJECTED',
        amount: r.amount,
        createdAt: r.createdAt,
        requesterId: r.requesterId,
        requesterName: r.requesterName ?? null,
        targetUserId: r.targetUserId ?? null,
        targetUserName: r.targetUserName ?? null,
        reason: r.reason,
        resolvedAt: r.resolvedAt,
        resolvedBy: r.resolvedBy,
        receiptUrl: r.receiptUrl,
      }));

    const allEntries: DistributingFundingEntry[] = [...transferEntries, ...requestEntries].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    );

    const passesType = (entry: DistributingFundingEntry) =>
      typeFilter === 'all' || entry.entryType === typeFilter;
    const passesStatus = (entry: DistributingFundingEntry) =>
      statusFilter === 'ALL' || entry.status === statusFilter;
    const passesSearch = (entry: DistributingFundingEntry) => {
      if (!searchTerm) return true;
      const haystack: string[] = [];
      if (entry.entryType === 'transfer') {
        haystack.push(entry.senderName ?? '', entry.receiverName ?? '');
      } else {
        haystack.push(entry.requesterName ?? '', entry.reason ?? '');
      }
      return haystack.some((s) => s.toLowerCase().includes(searchTerm));
    };

    const filtered = allEntries.filter((e) => passesType(e) && passesStatus(e) && passesSearch(e));

    const typeCounts = {
      all: allEntries.length,
      transfer: transferEntries.length,
      request: requestEntries.length,
    };
    const statusCounts = {
      ALL: allEntries.length,
      SENT: transferEntries.filter((t) => t.status === 'SENT').length,
      COMPLETED: transferEntries.filter((t) => t.status === 'COMPLETED').length,
      DISPUTED: transferEntries.filter((t) => t.status === 'DISPUTED').length,
      PENDING: requestEntries.filter((r) => r.status === 'PENDING').length,
      APPROVED: requestEntries.filter((r) => r.status === 'APPROVED').length,
      REJECTED: requestEntries.filter((r) => r.status === 'REJECTED').length,
    };

    return {
      records: filtered,
      total: filtered.length,
      page: 1,
      totalPages: 1,
      typeFilter,
      statusFilter,
      searchFilter: searchTerm || undefined,
      typeCounts,
      statusCounts,
    };
  }, [
    activeSection,
    receivedTransfers.records,
    myRequests.records,
    fundingPatches,
    fundingRequestPatches,
    searchParams,
  ]);
  const transferEmptyMessage =
    activeSection === 'received'
      ? isMediaBuyer
        ? 'Head of Marketing has not sent funding to you yet.'
        : 'Finance has not sent funding to you in this period. Tap Request Funds to ask.'
      : 'You have not disbursed funding to any Media Buyer in this period. Tap Send Funding to start.';
  const requestsEmptyMessage =
    activeSection === 'received'
      ? canRequestFunding
        ? 'No outbound funding requests yet. Tap Request Funds to start one.'
        : 'No outbound funding requests.'
      : 'No pending requests from your Media Buyers.';

  const renderFundingHeaderToolbar = (
    closeMobileSheet: () => void,
    opts?: {
      showRefresh?: boolean;
      dateTriggerLayout?: 'inline' | 'blockCenter';
      includeDateFilter?: boolean;
    },
  ) => {
    const showRefresh = opts?.showRefresh !== false;
    const dateTriggerLayout = opts?.dateTriggerLayout ?? 'inline';
    const includeDateFilter = opts?.includeDateFilter !== false;
    return (
      <>
        {showRefresh && (
          <div className="flex w-full justify-center md:inline-flex md:w-auto">
            <PageRefreshButton className="justify-center py-2 md:py-1" />
          </div>
        )}
        {includeDateFilter && (
          <DateFilterBar
              startDate={filters.startDate}
              endDate={filters.endDate}
              periodAllTime={filters.periodAllTime}
              triggerLayout={dateTriggerLayout} chrome="pill" />
        )}
        {canRequestFunding && (
          <Button
            variant={canSendFunding ? 'secondary' : 'primary'}
            size="sm"
            className="h-12 md:h-auto md:inline-flex w-full justify-center md:w-auto"
            onClick={() => {
              closeMobileSheet();
              setShowRequestForm(true);
            }}
          >
            Request Funds
          </Button>
        )}
        {canSendFunding && (
          <Button
            variant="primary"
            size="sm"
            className="h-12 md:h-auto md:inline-flex w-full justify-center md:w-auto"
            onClick={() => {
              closeMobileSheet();
              setShowSendForm(true);
            }}
          >
            Send Funding
          </Button>
        )}
        {canReverseFunding && (
          <Link
            to="/admin/marketing/funding/disputes"
            className="btn-secondary btn-sm h-12 md:h-auto inline-flex w-full justify-center md:w-auto"
          >
            Disputes
          </Link>
        )}
        {(canRefundFunding || canDistribute || canSendFunding) && (
          <Link
            to="/admin/marketing/funding/refunds"
            className="btn-secondary btn-sm h-12 md:h-auto inline-flex w-full justify-center md:w-auto"
          >
            Refunds
          </Link>
        )}
        {(canReconcileFunding || viewMode === 'media_buyer') && (
          <Link
            to="/admin/marketing/funding/reconciliation"
            className="btn-secondary btn-sm h-12 md:h-auto inline-flex w-full justify-center md:w-auto"
          >
            Reconciliation
          </Link>
        )}
        {/* Peer send: Media Buyers and team supervisors; HoM/Admin use Send Funding. */}
        {(isMediaBuyer || canPeerTransfer) && (
          <Button
            variant={displaySection === 'peer' ? 'primary' : 'secondary'}
            size="sm"
            className="h-12 md:h-auto md:inline-flex w-full justify-center md:w-auto"
            onClick={() => {
              closeMobileSheet();
              if (displaySection !== 'peer') {
                navigateToSlice('peer', 'transfers');
              }
              setShowPeerSendForm(true);
            }}
          >
            Send to peer
          </Button>
        )}
      </>
    );
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Funding"
        mobileInlineActions
        description="Track funds received and sent."
        actions={
          <PageHeaderMobileTools
            sheetTitle="Actions"
            triggerAriaLabel="Filters and funding actions"
            saveFilterKey
            filtersBadgeCount={(() => {
              const s =
                displaySection === 'distributing' ? unifiedDistributingSlice : unifiedReceivedSlice;
              let n = s ? ledgerFilterBadgeCount(s.typeFilter, s.statusFilter) : 0;
              if (displaySection === 'distributing' && mediaBuyerFilter !== 'ALL') n += 1;
              if (displaySection === 'distributing' && senderFilter !== 'ALL') n += 1;
              return n;
            })()}
            filters={(() => {
              const s =
                displaySection === 'distributing' ? unifiedDistributingSlice : unifiedReceivedSlice;
              if (!s) return undefined;
              return (
                <>
                  <FundingFilterControls
                    slice={s}
                    sentLabel={displaySection === 'distributing' ? 'Sent' : 'Pending mark-received'}
                    onTypeChange={(v) => updateSliceParam('entryType', v)}
                    onStatusChange={(v) => updateSliceParam('entryStatus', v)}
                  />
                  {displaySection === 'distributing' && distributingMediaBuyers.length > 1 && (
                    <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
                      {mediaBuyerFilter !== 'ALL' && <FilterDismiss onClear={() => updateSliceParam('mediaBuyerId', undefined)} />}
                      <SearchableSelect
                        id="distributing-mb-filter-mobile"
                        value={mediaBuyerFilter}
                        onChange={(v) => updateSliceParam('mediaBuyerId', v === 'ALL' ? '' : v)}
                        options={[
                          { value: 'ALL', label: 'All media buyers' },
                          ...distributingMediaBuyers,
                        ]}
                        placeholder="All media buyers"
                        searchPlaceholder="Search media buyer..."
                        wrapperClassName="w-full"
                        triggerClassName="!bg-transparent !border-transparent" inlineChevron
                      />
                    </div>
                  )}
                </>
              );
            })()}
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
            sheet={({ closeSheet }) =>
              renderFundingHeaderToolbar(closeSheet, {
                showRefresh: false,
                includeDateFilter: false,
              })
            }
          />
        }
      />

      <MobileDateFilterRow
        startDate={filters.startDate}
        endDate={filters.endDate}
        periodAllTime={filters.periodAllTime}
      />

      {actionError && !dismissedError && !fundingFetcherModalOpen && (
        <PageNotification
          variant="error"
          message={fundingSurface.friendlyError || actionError}
          durationMs={5000}
          onDismiss={() => setDismissedError(true)}
        />
      )}

      {/* Top metric strip — funding-relevant numbers (replaces the old marketing-perf strip
          of CPA / ROAS / Delivery Rate / Confirmation Rate which didn't speak to funding). */}
      <FundingMetricsStrip
        summary={directionSummary}
        canDistribute={canDistribute}
        fundingBalance={fundingBalance}
        balancesList={balancesList}
        pendingRequestsByMe={myRequests.statusCounts.PENDING}
        pendingRequestsByMeAmount={myRequests.statusCounts.PENDING_AMOUNT ?? '0'}
        pendingRequestsToMe={mbRequests?.statusCounts.PENDING ?? 0}
        pendingRequestsToMeAmount={mbRequests?.statusCounts.PENDING_AMOUNT ?? '0'}
        activeSection={displaySection}
        activeEntryType={searchParams.get('entryType') ?? undefined}
        activeEntryStatus={searchParams.get('entryStatus') ?? undefined}
        onFilter={({ section, entryType, entryStatus }) => {
          const params = new URLSearchParams(searchParams);
          params.set('section', section);
          params.delete('page');
          params.delete('search');
          // Strip stats are all-time — clear date filters so the list matches.
          params.delete('startDate');
          params.delete('endDate');
          if (entryType) params.set('entryType', entryType);
          else params.delete('entryType');
          if (entryStatus) params.set('entryStatus', entryStatus);
          else params.delete('entryStatus');
          setSearchParams(params, { preventScrollReset: true });
        }}
      />

      {/* ─── Ledger: primary tabs (received | distribute | peer) ─ */}
      <div className="list-panel" id="funding-ledger">
        <div className="px-4 pt-2">
          <Tabs
            variant="underline"
            value={displaySection}
            onChange={(v) => navigateToSlice(v as FundingSection, 'transfers')}
            tabs={[
              ...(canDistribute
                ? [
                    {
                      value: 'distributing' as const,
                      label: isAdminViewer ? 'Funds Disbursed' : 'Funds Distributed',
                    },
                    ...(!isAdminViewer
                      ? [{ value: 'received' as const, label: receivedTitle }]
                      : []),
                    ...(balancesList && balancesList.length > 0
                      ? [
                          {
                            value: 'balances' as const,
                            label: 'Recipient balances',
                            badge: balancesList.filter((b) => b.role === 'MEDIA_BUYER').length,
                          },
                        ]
                      : []),
                  ]
                : [{ value: 'received' as const, label: receivedTitle }]),
              {
                value: 'peer' as const,
                label: 'Peer transfers',
                badge:
                  (peerTransfers?.pendingApprovalCount ?? 0) > 0
                    ? peerTransfers!.pendingApprovalCount
                    : undefined,
              },
            ]}
          />
        </div>

        {displaySection === 'peer' && peerTransfers ? (
          <PeerTransfersPanel
            embedded
            transfers={peerTransfers.transfers}
            total={peerTransfers.total}
            page={peerTransfers.page}
            totalPages={peerTransfers.totalPages}
            limit={peerTransfers.limit}
            currentUserId={currentUserId}
            currentUserRole={currentUserRole}
            canApprove={canApprovePeerTransfers}
            mediaBuyers={peerTransfers.mediaBuyers}
            filters={filters}
            direction={peerTransfers.direction}
            statusCounts={peerTransfers.statusCounts}
            createOpen={showPeerSendForm}
            onCreateOpenChange={setShowPeerSendForm}
          />
        ) : displaySection === 'balances' && balancesList ? (
          <RecipientBalancesPanel balancesList={balancesList} filters={filters} canSendFunding={canSendFunding} onSendFunding={() => setShowSendForm(true)} />
        ) : displaySection === 'distributing' && unifiedDistributingSlice ? (
          <>
            <UnifiedDistributingFilterBar
              slice={unifiedDistributingSlice}
              searchQuery={appliedSearch}
              onSearchApply={applySearch}
              onTypeChange={(v) => updateSliceParam('entryType', v)}
              onStatusChange={(v) => updateSliceParam('entryStatus', v)}
              senders={distributingSenders}
              senderFilter={senderFilter}
              onSenderChange={(v) => updateSliceParam('senderId', v === 'ALL' ? '' : v)}
              mediaBuyers={distributingMediaBuyers}
              mediaBuyerFilter={mediaBuyerFilter}
              onMediaBuyerChange={(v) => updateSliceParam('mediaBuyerId', v === 'ALL' ? '' : v)}
            />
            {canSendFunding && distribSelectedIds.size > 0 && (
              <div className="flex items-center gap-2 px-2.5 py-1.5 bg-brand-50 dark:bg-brand-900/20 border border-brand-200 dark:border-brand-700/50 rounded-lg mx-4 mt-2">
                <span className="text-xs md:text-sm font-semibold text-brand-700 dark:text-brand-300 shrink-0">
                  {distribSelectedIds.size} selected
                </span>
                <button onClick={() => setDistribSelectedIds(new Set())} className="text-xs text-brand-500 hover:text-brand-600 underline shrink-0">
                  Clear
                </button>
                <div className="flex-1" />
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button variant="danger" size="sm" className="text-xs md:text-sm" onClick={() => setConfirmBulkReject(true)} disabled={bulkAction.isRunning}>
                    Reject
                  </Button>
                  <Button variant="primary" size="sm" className="text-xs md:text-sm" onClick={() => setConfirmBulkApprove(true)} disabled={bulkAction.isRunning}>
                    Approve
                  </Button>
                </div>
              </div>
            )}
            <UnifiedDistributingTable
              slice={unifiedDistributingSlice}
              users={users}
              balancesList={balancesList}
              filters={filters}
              onViewReceipt={setFundingReceiptModal}
              onOpenDetails={setRequestDetailsEntry}
              onApprove={setApprovingRequestId}
              onReject={setRejectingRequestId}
              emptyMessage={transferEmptyMessage}
              canApproveFunding={canSendFunding}
              canResolveDispute={(entry) =>
                canReverseFunding &&
                entry.entryType === 'transfer' &&
                (isAdminViewer
                  ? entry.status !== 'REVERSED'
                  : entry.senderId === currentUserId && (entry.status === 'DISPUTED' || entry.status === 'SENT'))
              }
              loading={isFundingRouteLoading}
              selection={canSendFunding ? {
                selectedIds: distribSelectedIds,
                isSelectable: (entry) => entry.entryType === 'request' && entry.status === 'PENDING',
                onToggle: toggleDistribSelect,
                getRowId: (entry) => entry.id,
              } : undefined}
            />
          </>
        ) : (
          <>
            <UnifiedReceivedFilterBar
              slice={unifiedReceivedSlice}
              searchQuery={appliedSearch}
              onSearchApply={applySearch}
              onTypeChange={(v) => updateSliceParam('entryType', v)}
              onStatusChange={(v) => updateSliceParam('entryStatus', v)}
            />
            {receivedSelectedIds.size > 0 && (
              <div className="flex items-center gap-2 px-2.5 py-1.5 bg-brand-50 dark:bg-brand-900/20 border border-brand-200 dark:border-brand-700/50 rounded-lg mx-4 mt-2">
                <span className="text-xs md:text-sm font-semibold text-brand-700 dark:text-brand-300 shrink-0">
                  {receivedSelectedIds.size} selected
                </span>
                <button onClick={() => setReceivedSelectedIds(new Set())} className="text-xs text-brand-500 hover:text-brand-600 underline shrink-0">
                  Clear
                </button>
                <div className="flex-1" />
                <div className="flex items-center gap-1.5 shrink-0">
                  <Button variant="danger" size="sm" className="text-xs md:text-sm" onClick={() => setConfirmBulkNotReceived(true)} disabled={bulkAction.isRunning}>
                    Not Received
                  </Button>
                  <Button variant="primary" size="sm" className="text-xs md:text-sm" onClick={() => setConfirmBulkMarkReceived(true)} disabled={bulkAction.isRunning}>
                    Mark Received
                  </Button>
                </div>
              </div>
            )}
            <UnifiedReceivedTable
              slice={unifiedReceivedSlice}
              users={users}
              currentUserId={currentUserId}
              fetcher={fetcher}
              onViewReceipt={setFundingReceiptModal}
              onOpenMarkReceived={setMarkReceivedTarget}
              onOpenNotReceived={setNotReceivedTarget}
              onOpenDetails={setRequestDetailsEntry}
              emptyMessage={
                unifiedReceivedSlice.typeFilter === 'request'
                  ? requestsEmptyMessage
                  : transferEmptyMessage
              }
              emptyAction={
                canRequestFunding ? (
                  <Button type="button" variant="primary" size="sm" onClick={() => setShowRequestForm(true)}>
                    Request Funds
                  </Button>
                ) : undefined
              }
              loading={isFundingRouteLoading}
              selection={{
                selectedIds: receivedSelectedIds,
                isSelectable: (entry) =>
                  entry.entryType === 'transfer' &&
                  entry.status === 'SENT' &&
                  entry.receiverId === currentUserId,
                onToggle: toggleReceivedSelect,
                getRowId: (entry) => entry.id,
              }}
            />
          </>
        )}
      </div>

      {/* ─── Modals ───────────────────────────────────────────────────────────────── */}

      {/* Request Funding — MB / branch supervisor → HoM, or HoM → Finance (accounts) */}
      {canRequestFunding && showRequestForm && (
        <Modal open onClose={() => setShowRequestForm(false)} maxWidth="max-w-md" contentClassName="p-6 space-y-4 bg-app-elevated">
          <h3 className="text-lg font-semibold text-app-fg">Request Funding</h3>
          <p className="text-sm text-app-fg-muted">
            Pick the person you want to ask. Only that recipient sees and can act on this request.
          </p>
          <ModalFetcherInlineError message={fundingSurface.errorMatchingIntent('requestFunding')} />
          <fetcher.Form
            method="post"
            className="space-y-3"
            onSubmit={() => { lastSubmittedIntentRef.current = 'requestFunding'; }}
          >
            <input type="hidden" name="intent" value="requestFunding" />
            <input type="hidden" name="targetUserId" value={requestTargetUserId} />
            <div>
              <label className="block text-sm font-medium text-app-fg-muted mb-1">Request from</label>
              <SearchableSelect
                value={requestTargetUserId}
                onChange={setRequestTargetUserId}
                options={fundingRequestRecipients.map((r) => {
                  // Label maps to role / supervisor relationship — supervisor
                  // takes precedence over the underlying MEDIA_BUYER role so
                  // the picker reads "Jane Doe — Team supervisor (default)"
                  // instead of "Jane Doe — Media Buyer".
                  const roleLabel = r.isSupervisor
                    ? 'Team supervisor'
                    : r.isFinance
                      ? 'Finance'
                      : isAdminLevel(r)
                        ? 'Admin'
                        : 'Head of Marketing';
                  return {
                    value: r.id,
                    label: `${r.name}: ${roleLabel}${r.isPreferred ? ' (default)' : ''}`,
                  };
                })}
                placeholder={fundingRequestRecipients.length === 0 ? 'No recipients available' : 'Select recipient'}
                searchPlaceholder="Search recipients..."
              />
              {fundingRequestRecipients.length === 0 && (
                <p className="mt-1 text-xs text-warning-600 dark:text-warning-400">
                  No eligible recipient found. Contact an admin.
                </p>
              )}
            </div>
            <div>
              <label htmlFor="request-funding-amount" className="block text-sm font-medium text-app-fg-muted mb-1">Amount ({'₦'})</label>
              <AmountInput id="request-funding-amount" name="amount" required placeholder="e.g. 50,000.00" className="input" />
            </div>
            <Textarea
              label="Reason (optional)"
              name="reason"
              rows={2}
              maxLength={500}
              placeholder="What do you need the funds for?"
              defaultValue="Ads spend"
            />
            <div className="flex gap-2">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={fetcher.state === 'submitting'}
                loadingText="Submitting..."
                disabled={!requestTargetUserId}
              >
                Submit Request
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => setShowRequestForm(false)}>
                Cancel
              </Button>
            </div>
          </fetcher.Form>
        </Modal>
      )}

      {/* Send Funding — HoM/Admin disbursing to MB */}
      {canSendFunding && showSendForm && (
        <Modal open onClose={() => setShowSendForm(false)} maxWidth="max-w-md" contentClassName="p-6 space-y-4 bg-app-elevated">
          <h3 className="text-lg font-semibold text-app-fg">Send Funding to Media Buyer</h3>
          <p className="text-sm text-app-fg-muted">
            Select the recipient, amount, and upload the receipt. The Media Buyer will be notified and can mark as received.
          </p>
          <ModalFetcherInlineError message={fundingSurface.errorMatchingIntent('createFunding')} />
          <fetcher.Form method="post" className="space-y-4" onSubmit={handleCreateFundingSubmit} noValidate>
            <input type="hidden" name="intent" value="createFunding" />
            <input type="hidden" name="receiverId" value={createFundingReceiverId} />
            <div>
              <label className="block text-sm font-medium text-app-fg-muted mb-1">Media Buyer</label>
              <SearchableSelect
                id="marketing-funding-receiver"
                value={createFundingReceiverId}
                onChange={setCreateFundingReceiverId}
                placeholder="Select recipient..."
                searchPlaceholder="Search media buyers..."
                options={users
                  .filter((u: User) => u.role === 'MEDIA_BUYER')
                  .map((u: User) => ({ value: u.id, label: `${u.name} (${u.email})` }))}
              />
              {activeBranchName && (
                <p className="mt-1 text-xs text-app-fg-muted">
                  Showing Media Buyers in <span className="font-medium text-app-fg">{activeBranchName}</span>.
                  Switch branches in the header to send to a buyer in another branch.
                </p>
              )}
            </div>
            <div>
              <label htmlFor="send-funding-amount" className="block text-sm font-medium text-app-fg-muted mb-1">Amount ({'₦'})</label>
              <AmountInput id="send-funding-amount" name="amount" required placeholder="e.g. 50,000.00" className="input w-full" />
            </div>
            <div className="flex gap-2 pt-1">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={fetcher.state === 'submitting'}
                loadingText="Sending..."
                disabled={createFundingSubmitDisabled}
              >
                Send Funding
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => setShowSendForm(false)}>
                Cancel
              </Button>
            </div>
          </fetcher.Form>
        </Modal>
      )}

      {/* Confirm mark as received (transfer tab, incoming SENT) */}
      {markReceivedTarget && (
        <Modal
          open
          onClose={() => setMarkReceivedTarget(null)}
          maxWidth="max-w-md"
          contentClassName="p-6 space-y-4 bg-app-elevated"
        >
          <h3 className="text-lg font-semibold text-app-fg">Mark as received?</h3>
          <p className="text-sm text-app-fg-muted">
            This confirms the funds arrived. You can only do this once for this transfer.
          </p>
          <ModalFetcherInlineError message={fundingSurface.errorMatchingIntent('verifyFunding')} />
          <div className="rounded-lg border border-app-border bg-app-hover p-3 text-sm">
            <p className="font-medium text-app-fg">
              <NairaPrice amount={Number(markReceivedTarget.amount)} />
            </p>
            <p className="text-app-fg-muted text-xs mt-1">
              {markReceivedTarget.senderName ?? userNameById(markReceivedTarget.senderId)}
              {' → '}
              {markReceivedTarget.receiverName ?? userNameById(markReceivedTarget.receiverId)}
            </p>
            <p className="text-xs text-app-fg-muted mt-1">
              {new Date(markReceivedTarget.sentAt).toLocaleDateString('en-NG', { month: 'short', day: 'numeric', year: 'numeric' })}
            </p>
          </div>
          {markReceivedTarget.receiptUrl && (
            <div>
              <p className="text-xs font-medium text-app-fg-muted mb-1">Receipt</p>
              <div className="rounded-lg border border-app-border overflow-hidden bg-app-canvas max-h-48">
                <img
                  src={markReceivedTarget.receiptUrl}
                  alt="Transfer receipt"
                  className="w-full h-full max-h-48 object-contain"
                />
              </div>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => setMarkReceivedTarget(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="success"
              size="sm"
              loading={fetcher.state === 'submitting' && markReceivedTarget !== null}
              loadingText="Submitting…"
              onClick={() => {
                if (!markReceivedTarget) return;
                const fd = new FormData();
                fd.set('intent', 'verifyFunding');
                fd.set('fundingId', markReceivedTarget.id);
                fd.set('action', 'COMPLETED');
                ensureBranchForAction({
                  actionLabel: 'marking funding as received',
                  onProceed: (branchId) => {
                    fd.set('branchId', branchId);
                    fetcher.submit(fd, { method: 'post' });
                  },
                });
              }}
            >
              Mark as received
            </Button>
          </div>
        </Modal>
      )}

      {/* Confirm not received — then dispute reason (transfer tab) */}
      {notReceivedTarget && (
        <Modal
          open
          onClose={() => setNotReceivedTarget(null)}
          maxWidth="max-w-md"
          contentClassName="p-6 space-y-4 bg-app-elevated"
        >
          <h3 className="text-lg font-semibold text-app-fg">Not received?</h3>
          <p className="text-sm text-app-fg-muted">
            You are about to flag this transfer as not received. The CEO and Head of Marketing will be notified. You will be asked for a short reason next.
          </p>
          <div className="rounded-lg border border-app-border bg-app-hover p-3 text-sm">
            <p className="font-medium text-app-fg">
              <NairaPrice amount={Number(notReceivedTarget.amount)} />
            </p>
            <p className="text-app-fg-muted text-xs mt-1">
              {notReceivedTarget.senderName ?? userNameById(notReceivedTarget.senderId)}
              {' → '}
              {notReceivedTarget.receiverName ?? userNameById(notReceivedTarget.receiverId)}
            </p>
          </div>
          {notReceivedTarget.receiptUrl && (
            <div>
              <p className="text-xs font-medium text-app-fg-muted mb-1">Sender receipt (reference)</p>
              <div className="rounded-lg border border-app-border overflow-hidden bg-app-canvas max-h-48">
                <img
                  src={notReceivedTarget.receiptUrl}
                  alt="Transfer receipt"
                  className="w-full h-full max-h-48 object-contain"
                />
              </div>
            </div>
          )}
          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => setNotReceivedTarget(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              onClick={() => {
                const id = notReceivedTarget.id;
                setNotReceivedTarget(null);
                setDisputingFundingId(id);
              }}
            >
              Continue
            </Button>
          </div>
        </Modal>
      )}

      {/* Dispute funding (mark Not Received) */}
      {disputingFundingId && (
        <Modal open onClose={() => setDisputingFundingId(null)} maxWidth="max-w-md" contentClassName="p-6 space-y-4 bg-app-elevated">
          <h3 className="text-lg font-semibold text-app-fg">Dispute Funding</h3>
          <p className="text-sm text-app-fg-muted">This will alert the CEO and Head of Marketing.</p>
          <ModalFetcherInlineError message={fundingSurface.errorMatchingIntent('verifyFunding')} />
          <fetcher.Form method="post" className="space-y-3">
            <input type="hidden" name="intent" value="verifyFunding" />
            <input type="hidden" name="fundingId" value={disputingFundingId} />
            <input type="hidden" name="action" value="DISPUTED" />
            <Textarea label="Dispute Reason" name="disputeReason" required minLength={10} rows={3} placeholder="Explain why (min 10 chars)..." />
            <div className="flex gap-2">
              <Button type="submit" variant="danger" size="sm" loading={fetcher.state === 'submitting'} loadingText="Submitting...">
                Submit Dispute
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => setDisputingFundingId(null)}>
                Cancel
              </Button>
            </div>
          </fetcher.Form>
        </Modal>
      )}

      {/* Approve a funding request */}
      {approvingRequest && (
        <Modal open onClose={() => setApprovingRequestId(null)} maxWidth="max-w-md" contentClassName="p-6 space-y-4 bg-app-elevated">
          <h3 className="text-lg font-semibold text-app-fg">Approve funding request</h3>
          <p className="text-sm text-app-fg-muted">
            Send the money manually (e.g. bank transfer). You can optionally attach a receipt. The requester will be notified.
          </p>
          <ModalFetcherInlineError message={fundingSurface.errorMatchingIntent('approveFundingRequest')} />
          <fetcher.Form method="post" className="space-y-3" onSubmit={handleApproveFundingRequestSubmit} noValidate>
            <input type="hidden" name="intent" value="approveFundingRequest" />
            <input type="hidden" name="requestId" value={approvingRequest.id} />
            <div>
              <label htmlFor="approve-request-amount" className="block text-sm font-medium text-app-fg-muted mb-1">
                Amount ({'₦'})<span className="text-app-fg-muted/70"> · requested <NairaPrice amount={Number(approvingRequest.amount)} /></span>
              </label>
              <AmountInput
                id="approve-request-amount"
                name="amount"
                defaultValue={String(approvingRequest.amount)}
                className="input w-full"
              />
            </div>
            <Textarea
              label="Reason (optional)"
              name="reason"
              rows={2}
              maxLength={500}
              placeholder="Optional note for the requester (e.g. why the amount was adjusted)"
            />
            <div className="flex gap-2">
              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={fetcher.state === 'submitting'}
                loadingText="Approving..."
                disabled={approveFundingSubmitDisabled}
              >
                Approve & notify
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => setApprovingRequestId(null)}>
                Cancel
              </Button>
            </div>
          </fetcher.Form>
        </Modal>
      )}

      {/* Reject a funding request */}
      {rejectingRequestId && (
        <Modal open onClose={() => setRejectingRequestId(null)} maxWidth="max-w-md" contentClassName="p-6 space-y-4 bg-app-elevated">
          <h3 className="text-lg font-semibold text-app-fg">Reject funding request</h3>
          <p className="text-sm text-app-fg-muted">The requester will be notified that their request was not approved.</p>
          <ModalFetcherInlineError message={fundingSurface.errorMatchingIntent('rejectFundingRequest')} />
          <fetcher.Form method="post" className="space-y-3">
            <input type="hidden" name="intent" value="rejectFundingRequest" />
            <input type="hidden" name="requestId" value={rejectingRequestId} />
            <Textarea label="Reason (optional)" name="reason" rows={2} maxLength={500} placeholder="Optional note for records..." />
            <div className="flex gap-2">
              <Button type="submit" variant="danger" size="sm" loading={fetcher.state === 'submitting'} loadingText="Rejecting...">
                Reject
              </Button>
              <Button type="button" variant="secondary" size="sm" onClick={() => setRejectingRequestId(null)}>
                Cancel
              </Button>
            </div>
          </fetcher.Form>
        </Modal>
      )}

      {/* Receipt preview for a transfer */}
      {fundingReceiptModal?.receiptUrl && (
        <Modal
          open
          onClose={() => setFundingReceiptModal(null)}
          maxWidth="max-w-lg"
          role="dialog"
          contentClassName="p-0 flex flex-col overflow-hidden min-h-0 max-h-[90dvh]"
        >
          <div className="flex items-center justify-between pb-3 border-b border-app-border shrink-0 px-4 pt-4 sm:px-5 sm:pt-5">
            <h3 className="text-lg font-semibold text-app-fg">Funding receipt</h3>
            <button type="button" onClick={() => setFundingReceiptModal(null)} className="text-app-fg-muted hover:text-app-fg" aria-label="Close">
              <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto space-y-4 py-4 px-4 sm:px-5">
            <div className="rounded-lg bg-brand-50 dark:bg-brand-900/20 border border-brand-200 dark:border-brand-800 p-4">
              <p className="text-xs font-medium text-brand-600 dark:text-brand-400 uppercase tracking-wider">Amount</p>
              <p className="text-2xl font-bold text-brand-700 dark:text-brand-300 mt-1">
                <NairaPrice amount={Number(fundingReceiptModal.amount)} />
              </p>
              <div className="flex items-center gap-2 mt-2 text-xs text-brand-500 dark:text-brand-400 flex-wrap">
                <span>
                  {fundingReceiptModal.senderName ?? userNameById(fundingReceiptModal.senderId)}
                  {' → '}
                  {fundingReceiptModal.receiverName ?? userNameById(fundingReceiptModal.receiverId)}
                </span>
                <span>·</span>
                <span>{new Date(fundingReceiptModal.sentAt).toLocaleDateString('en-NG', { month: 'short', day: 'numeric', year: 'numeric' })}</span>
                <span>·</span>
                <StatusBadge status={fundingReceiptModal.status} />
              </div>
            </div>
            <div className="rounded-lg border border-app-border overflow-hidden bg-app-hover">
              <img src={fundingReceiptModal.receiptUrl} alt="Funding receipt" className="w-full max-h-[400px] object-contain" />
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 pt-3 border-t border-app-border shrink-0 px-4 sm:px-5 pb-4">
            <a href={fundingReceiptModal.receiptUrl} target="_blank" rel="noopener noreferrer" className="btn-secondary btn-sm inline-flex items-center gap-1.5">
              Open in new tab
            </a>
            <Button variant="secondary" size="sm" onClick={() => setFundingReceiptModal(null)}>
              Close
            </Button>
          </div>
        </Modal>
      )}

      {requestDetailsEntry && (
        <Modal
          open
          onClose={() => setRequestDetailsEntry(null)}
          maxWidth="max-w-md"
          contentClassName="p-6 space-y-4 bg-app-elevated"
        >
          <h3 className="text-lg font-semibold text-app-fg">
            {requestDetailsEntry.entryType === 'request' ? 'Funding flow' : 'Transfer flow'}
          </h3>
          <FundingFlowTimeline
            {...(requestDetailsEntry.entryType === 'request'
              ? { requestId: requestDetailsEntry.id }
              : { transferId: requestDetailsEntry.id })}
          />
          <div className="flex flex-wrap gap-2 pt-2 border-t border-app-border">
            {/* Approve / Reject for pending funding requests */}
            {requestDetailsEntry.entryType === 'request' && requestDetailsEntry.status === 'PENDING' && canSendFunding && (
              <>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    const id = requestDetailsEntry.id;
                    setRequestDetailsEntry(null);
                    setApprovingRequestId(id);
                  }}
                >
                  Approve
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  onClick={() => {
                    const id = requestDetailsEntry.id;
                    setRequestDetailsEntry(null);
                    setRejectingRequestId(id);
                  }}
                >
                  Reject
                </Button>
              </>
            )}
            {/* Receipt for transfers */}
            {requestDetailsEntry.entryType === 'transfer' && requestDetailsEntry.receiptUrl && (
              <Button
                type="button"
                variant="primary"
                size="sm"
                onClick={() => {
                  const entry = requestDetailsEntry;
                  setRequestDetailsEntry(null);
                  setFundingReceiptModal({
                    id: entry.id,
                    senderId: entry.senderId,
                    receiverId: entry.receiverId,
                    amount: entry.amount,
                    receiptUrl: entry.receiptUrl,
                    status: entry.status,
                    sentAt: entry.createdAt,
                    verifiedAt: null,
                    senderName: entry.senderName,
                    receiverName: entry.receiverName,
                  });
                }}
              >
                Receipt
              </Button>
            )}
            {/* Mark received / Not received for received transfers */}
            {requestDetailsEntry.entryType === 'transfer' && requestDetailsEntry.status === 'SENT' && requestDetailsEntry.receiverId === currentUserId && (
              <>
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    const entry = requestDetailsEntry;
                    setRequestDetailsEntry(null);
                    setMarkReceivedTarget({
                      id: entry.id,
                      senderId: entry.senderId,
                      receiverId: entry.receiverId,
                      amount: entry.amount,
                      receiptUrl: entry.receiptUrl,
                      status: entry.status,
                      sentAt: entry.createdAt,
                      verifiedAt: null,
                      senderName: entry.senderName,
                      receiverName: entry.receiverName,
                    });
                  }}
                >
                  Mark received
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  onClick={() => {
                    const entry = requestDetailsEntry;
                    setRequestDetailsEntry(null);
                    setNotReceivedTarget({
                      id: entry.id,
                      senderId: entry.senderId,
                      receiverId: entry.receiverId,
                      amount: entry.amount,
                      receiptUrl: entry.receiptUrl,
                      status: entry.status,
                      sentAt: entry.createdAt,
                      verifiedAt: null,
                      senderName: entry.senderName,
                      receiverName: entry.receiverName,
                    });
                  }}
                >
                  Not received
                </Button>
              </>
            )}
            <Button type="button" variant="secondary" size="sm" onClick={() => setRequestDetailsEntry(null)}>
              Close
            </Button>
          </div>
        </Modal>
      )}

      {/* ─── Bulk action modals ──────────────────────────────────────────────── */}

      {/* Confirm bulk approve requests */}
      {confirmBulkApprove && (() => {
        const n = distribSelectedIds.size;
        const totalAmount = [...distribSelectedIds].reduce((sum, id) => {
          const entry = distributingEntries?.records.find(
            (e) => e.entryType === 'request' && e.id === id,
          );
          return sum + (entry ? Number(entry.amount) : 0);
        }, 0);
        return (
          <Modal open onClose={() => setConfirmBulkApprove(false)} maxWidth="max-w-sm">
            <div className="p-5 space-y-4">
              <h3 className="text-base font-semibold text-app-fg">Approve {n} request{n > 1 ? 's' : ''}?</h3>
              <p className="text-sm text-app-fg-muted">
                Total: <span className="font-semibold text-app-fg"><NairaPrice amount={totalAmount} /></span>
              </p>
              <p className="text-sm text-app-fg-muted">
                Each request will be approved for its full requested amount. This cannot be undone.
              </p>
              <div className="flex items-center justify-end gap-2 pt-2">
                <Button variant="secondary" size="sm" onClick={() => setConfirmBulkApprove(false)}>Cancel</Button>
                <Button variant="primary" size="sm" onClick={handleBulkApproveRequests}>Approve all</Button>
              </div>
            </div>
          </Modal>
        );
      })()}

      {/* Confirm bulk reject requests */}
      {confirmBulkReject && (() => {
        const n = distribSelectedIds.size;
        return (
          <Modal open onClose={() => { setConfirmBulkReject(false); setBulkRejectReason(''); }} maxWidth="max-w-sm">
            <div className="p-5 space-y-4">
              <h3 className="text-base font-semibold text-app-fg">Reject {n} request{n > 1 ? 's' : ''}?</h3>
              <p className="text-sm text-app-fg-muted">
                All {n} selected pending request{n > 1 ? 's' : ''} will be rejected.
              </p>
              <Textarea
                id="bulk-reject-reason"
                label="Reason (optional)"
                value={bulkRejectReason}
                onChange={(e) => setBulkRejectReason(e.target.value)}
                placeholder="Why are these requests being rejected?"
                rows={2}
                maxLength={500}
              />
              <div className="flex items-center justify-end gap-2 pt-1">
                <Button variant="secondary" size="sm" onClick={() => { setConfirmBulkReject(false); setBulkRejectReason(''); }}>Cancel</Button>
                <Button variant="danger" size="sm" onClick={handleBulkRejectRequests}>Reject all</Button>
              </div>
            </div>
          </Modal>
        );
      })()}

      {/* Confirm bulk mark received */}
      {confirmBulkMarkReceived && (() => {
        const n = receivedSelectedIds.size;
        const totalAmount = [...receivedSelectedIds].reduce((sum, id) => {
          const rSlice = receivedTransfers;
          const entry = rSlice?.records.find((r) => r.id === id);
          return sum + (entry ? Number(entry.amount) : 0);
        }, 0);
        return (
          <Modal open onClose={() => setConfirmBulkMarkReceived(false)} maxWidth="max-w-sm">
            <div className="p-5 space-y-4">
              <h3 className="text-base font-semibold text-app-fg">Mark {n} transfer{n > 1 ? 's' : ''} as received?</h3>
              {totalAmount > 0 && (
                <p className="text-sm text-app-fg-muted">
                  Total: <span className="font-semibold text-app-fg"><NairaPrice amount={totalAmount} /></span>
                </p>
              )}
              <p className="text-sm text-app-fg-muted">
                All {n} selected transfer{n > 1 ? 's' : ''} will be marked as received and added to your balance.
              </p>
              <div className="flex items-center justify-end gap-2 pt-2">
                <Button variant="secondary" size="sm" onClick={() => setConfirmBulkMarkReceived(false)}>Cancel</Button>
                <Button variant="primary" size="sm" onClick={handleBulkMarkReceived}>Confirm</Button>
              </div>
            </div>
          </Modal>
        );
      })()}

      {/* Confirm bulk not received */}
      {confirmBulkNotReceived && (() => {
        const n = receivedSelectedIds.size;
        return (
          <Modal open onClose={() => { setConfirmBulkNotReceived(false); setBulkNotReceivedReason(''); }} maxWidth="max-w-sm">
            <div className="p-5 space-y-4">
              <h3 className="text-base font-semibold text-app-fg">Mark {n} transfer{n > 1 ? 's' : ''} as not received?</h3>
              <p className="text-sm text-app-fg-muted">
                All {n} selected transfer{n > 1 ? 's' : ''} will be disputed. The senders will be notified.
              </p>
              <Textarea
                id="bulk-not-received-reason"
                label="Reason"
                value={bulkNotReceivedReason}
                onChange={(e) => setBulkNotReceivedReason(e.target.value)}
                placeholder="Why were these transfers not received?"
                rows={2}
                maxLength={500}
              />
              <div className="flex items-center justify-end gap-2 pt-1">
                <Button variant="secondary" size="sm" onClick={() => { setConfirmBulkNotReceived(false); setBulkNotReceivedReason(''); }}>Cancel</Button>
                <Button variant="danger" size="sm" onClick={handleBulkNotReceived} disabled={bulkNotReceivedReason.trim().length < 10}>
                  Dispute all
                </Button>
              </div>
            </div>
          </Modal>
        );
      })()}

      {/* Bulk progress */}
      <BulkProgressModal state={bulkAction.progress} onDone={bulkAction.reset} />
    </div>
  );
}

// ─── Reusable internals ───────────────────────────────────────────────────────────────

function CountPill({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <span
      className={[
        'rounded-full px-1.5 py-0.5 text-micro font-semibold',
        active ? 'bg-brand-100 dark:bg-brand-900/40 text-brand-700 dark:text-brand-300' : 'bg-app-hover text-app-fg-muted',
      ].join(' ')}
    >
      {children}
    </span>
  );
}

/** Recipient balances panel — shows each MB's received / spent / balance. */
function RecipientBalancesPanel({
  balancesList,
  filters,
  canSendFunding,
  onSendFunding,
}: {
  balancesList: FundingBalanceRow[];
  filters: MarketingFundingLoaderData['filters'];
  canSendFunding: boolean;
  onSendFunding: () => void;
}) {
  const mbRows = useMemo(
    () => balancesList.filter((b) => b.role === 'MEDIA_BUYER'),
    [balancesList],
  );
  const [search, setSearch] = useState('');
  const filtered = useMemo(
    () => search ? mbRows.filter((b) => b.name.toLowerCase().includes(search.toLowerCase())) : mbRows,
    [mbRows, search],
  );
  const columns = useMemo((): CompactTableColumn<FundingBalanceRow>[] => [
    {
      key: 'name',
      header: 'Recipient',
      hideable: false,
      render: (b) => <span className="font-medium text-sm text-app-fg">{b.name}</span>,
    },
    {
      key: 'received',
      header: 'Received',
      align: 'right',
      headerClassName: 'text-right',
      render: (b) => {
        const received = Number(b.totalReceived);
        return <span className={`text-sm tabular-nums ${received > 0 ? 'text-success-600 dark:text-success-400' : 'text-app-fg-muted'}`}><NairaPrice amount={received} /></span>;
      },
    },
    {
      key: 'spent',
      header: 'Spent',
      align: 'right',
      headerClassName: 'text-right',
      render: (b) => {
        const spent = Number(b.totalDistributed || '0') + Number(b.totalSpend || '0');
        return <span className={`text-sm tabular-nums ${spent > 0 ? 'text-danger-600 dark:text-danger-400' : 'text-app-fg-muted'}`}><NairaPrice amount={spent} /></span>;
      },
    },
    {
      key: 'balance',
      header: 'Balance',
      align: 'right',
      headerClassName: 'text-right',
      render: (b) => (
        <span className={`text-sm font-semibold tabular-nums ${Number(b.balance) > 0 ? 'text-success-600 dark:text-success-400' : 'text-app-fg'}`}>
          <NairaPrice amount={Number(b.balance)} />
        </span>
      ),
    },
    {
      key: 'actions' as const,
      header: '',
      align: 'right' as const,
      hideable: false,
      render: (b) => (
        <div className="inline-flex items-center gap-1.5">
          <CompactTableActionButton
            to={`/admin/marketing/funding/ledger?userId=${b.userId}${filters.periodAllTime ? '&period=all_time' : filters.startDate && filters.endDate ? `&startDate=${filters.startDate}&endDate=${filters.endDate}` : ''}`}
          >
            Ledger
          </CompactTableActionButton>
          <CompactTableActionButton to={`/admin/marketing/funding/reconciliation?userId=${b.userId}`}>
            Reconcile
          </CompactTableActionButton>
          {canSendFunding && (
            <CompactTableActionButton tone="brand" onClick={onSendFunding}>
              Send funds
            </CompactTableActionButton>
          )}
        </div>
      ),
    },
  ], [canSendFunding, onSendFunding, filters]);

  // Mobile cards
  const mobileRow = useCallback(
    (b: FundingBalanceRow) => {
      const spent = Number(b.totalDistributed || '0') + Number(b.totalSpend || '0');
      return (
        <div className="px-4 py-3 border-b border-app-border">
          <div className="flex items-center justify-between mb-1">
            <span className="font-medium text-sm text-app-fg">{b.name}</span>
            <span className={`text-sm font-semibold tabular-nums ${Number(b.balance) > 0 ? 'text-success-600 dark:text-success-400' : 'text-app-fg'}`}>
              <NairaPrice amount={Number(b.balance)} />
            </span>
          </div>
          <div className="flex gap-3 text-xs">
            <span className={Number(b.totalReceived) > 0 ? 'text-success-600 dark:text-success-400' : 'text-app-fg-muted'}>Received: <NairaPrice amount={Number(b.totalReceived)} /></span>
            <span className={spent > 0 ? 'text-danger-600 dark:text-danger-400' : 'text-app-fg-muted'}>Spent: <NairaPrice amount={spent} /></span>
          </div>
        </div>
      );
    },
    [],
  );

  return (
    <div>
      <div className="flex items-center px-4 py-3 border-b border-app-border">
        <PageSearchControl
          value={search}
          placeholder="Search recipient name..."
          title="Search recipients"
          onApply={setSearch}
        />
      </div>
      {/* Desktop */}
      <div className="hidden md:block">
        <CompactTable rows={filtered} columns={columns} rowKey={(b) => b.userId} columnVisibilityKey="admin.marketing.funding" emptyTitle="No recipient balances found." />
      </div>
      {/* Mobile */}
      <div className="md:hidden">
        {filtered.length === 0 ? (
          <p className="px-4 py-8 text-center text-sm text-app-fg-muted">No recipient balances found.</p>
        ) : (
          filtered.map((b) => <div key={b.userId}>{mobileRow(b)}</div>)
        )}
      </div>
    </div>
  );
}

/**
 * Top metric strip — funding-relevant numbers. Replaces the old marketing-perf strip
 * (CPA / ROAS / Delivery Rate / Confirmation Rate) which didn't speak to funding.
 * MBs don't see "Distributed" since they never disburse downstream.
 */
function FundingMetricsStrip({
  summary,
  canDistribute,
  fundingBalance,
  balancesList,
  pendingRequestsByMe,
  pendingRequestsByMeAmount,
  pendingRequestsToMe,
  pendingRequestsToMeAmount,
  onFilter,
  activeSection,
  activeEntryType,
  activeEntryStatus,
}: {
  summary: MarketingFundingLoaderData['directionSummary'];
  canDistribute: boolean;
  fundingBalance?: MarketingFundingLoaderData['fundingBalance'];
  balancesList?: MarketingFundingLoaderData['balancesList'];
  pendingRequestsByMe: number;
  pendingRequestsByMeAmount: string;
  pendingRequestsToMe: number;
  pendingRequestsToMeAmount: string;
  onFilter: (opts: { section: FundingSection; entryType?: string; entryStatus?: string }) => void;
  activeSection?: FundingSection;
  activeEntryType?: string;
  activeEntryStatus?: string;
}) {
  const isActive = (section: FundingSection, entryType?: string, entryStatus?: string) =>
    activeSection === section
    && (entryType ? activeEntryType === entryType : !activeEntryType)
    && (entryStatus ? activeEntryStatus === entryStatus : !activeEntryStatus);
  // Aggregate balances when the viewer can see the full list (Admin/Finance/HoM).
  // Media Buyer Balance = money parked with MBs not yet spent.
  const mbRows = balancesList?.filter((row) => row.role === 'MEDIA_BUYER') ?? [];
  const mbBalance = balancesList ? mbRows.reduce((acc, row) => acc + Number(row.balance), 0) : null;
  const mbCount = mbRows.length;

  const items = [
    ...(fundingBalance
      ? [
          {
            label: 'Current balance',
            value: <NairaPrice amount={Number(fundingBalance.balance)} />,
            valueClassName: Number(fundingBalance.balance) > 0
              ? 'text-success-600 dark:text-success-400'
              : Number(fundingBalance.balance) < 0
                ? 'text-danger-600 dark:text-danger-400'
                : 'text-app-fg',
            title: `Received ₦${Number(fundingBalance.totalReceived).toLocaleString()} − distributed ₦${Number(fundingBalance.totalDistributed).toLocaleString()} − expenses ₦${Number(fundingBalance.totalSpend).toLocaleString()} (pending + approved).`,
          },
          {
            label: 'Total Expenses',
            value: <NairaPrice amount={Number(fundingBalance.totalSpend)} />,
            valueClassName: Number(fundingBalance.totalSpend) > 0
              ? 'text-orange-600 dark:text-orange-400'
              : 'text-app-fg',
            title: 'Ad spend + other expenses (pending + approved, excluding rejected)',
          },
        ]
      : []),
    ...(mbBalance != null
      ? [
          {
            label: `MB Balance · all-time (${mbCount})`,
            value: <NairaPrice amount={mbBalance} />,
            valueClassName: mbBalance > 0
              ? 'text-blue-600 dark:text-blue-400'
              : 'text-app-fg',
            title: `Cumulative unspent funding across ${mbCount} Media Buyer${mbCount !== 1 ? 's' : ''} (all-time received − expenses).`,
          },
        ]
      : []),
    {
      label: summary.receivedCount ? `Total Received (${summary.receivedCount})` : 'Total Received',
      value: <NairaPrice amount={Number(summary.totalReceived)} />,
      valueClassName: Number(summary.totalReceived) > 0
        ? 'text-success-600 dark:text-success-400'
        : 'text-app-fg',
      title: `Sum of confirmed (mark-received) incoming transfers${summary.receivedCount ? `: ${summary.receivedCount} transfer${summary.receivedCount !== 1 ? 's' : ''}` : ''}`,
      onClick: () => onFilter({ section: 'received', entryType: 'transfer' }),
      active: isActive('received', 'transfer'),
    },
    ...(canDistribute
      ? [
          {
            label: summary.distributedCount ? `Total Distributed (${summary.distributedCount})` : 'Total Distributed',
            value: <NairaPrice amount={Number(summary.totalDistributed)} />,
            valueClassName: Number(summary.totalDistributed) > 0
              ? 'text-orange-600 dark:text-orange-400'
              : 'text-app-fg',
            title: `Sum of all transfers you have sent${summary.distributedCount ? `: ${summary.distributedCount} transfer${summary.distributedCount !== 1 ? 's' : ''}` : ''}`,
            onClick: () => onFilter({ section: 'distributing', entryType: 'transfer' }),
            active: isActive('distributing', 'transfer'),
          },
        ]
      : Number(fundingBalance?.totalDistributed ?? '0') > 0
        ? [
            {
              label: summary.distributedCount ? `Total Sent (${summary.distributedCount})` : 'Total Sent',
              value: <NairaPrice amount={Number(fundingBalance!.totalDistributed)} />,
              valueClassName: 'text-orange-600 dark:text-orange-400',
              title: `Funds sent to other media buyers: ${summary.distributedCount} transfer${summary.distributedCount !== 1 ? 's' : ''}. Deducted from your balance.`,
            },
          ]
        : []),
    {
      label: `Pending Mark-Received (${summary.pendingMarkReceived})`,
      value: <NairaPrice amount={Number(summary.pendingMarkReceivedAmount ?? '0')} />,
      valueClassName:
        summary.pendingMarkReceived > 0
          ? 'text-warning-600 dark:text-warning-400'
          : 'text-app-fg',
      title: `${summary.pendingMarkReceived} incoming transfer${summary.pendingMarkReceived !== 1 ? 's' : ''} awaiting your confirmation`,
      onClick: () => onFilter({ section: 'received', entryType: 'transfer', entryStatus: 'SENT' }),
      active: isActive('received', 'transfer', 'SENT'),
    },
    ...(canDistribute
      ? [
          {
            label: `Pending Requests (${pendingRequestsToMe})`,
            value: <NairaPrice amount={Number(pendingRequestsToMeAmount)} />,
            valueClassName:
              pendingRequestsToMe > 0
                ? 'text-warning-600 dark:text-warning-400'
                : 'text-app-fg',
            title: `${pendingRequestsToMe} funding request${pendingRequestsToMe !== 1 ? 's' : ''} from your team waiting for approval`,
            onClick: () => onFilter({ section: 'distributing', entryType: 'request', entryStatus: 'PENDING' }),
            active: isActive('distributing', 'request', 'PENDING'),
          },
        ]
      : []),
    {
      label: canDistribute ? `My Requests Out (${pendingRequestsByMe})` : `Pending Requests (${pendingRequestsByMe})`,
      value: <NairaPrice amount={Number(pendingRequestsByMeAmount)} />,
      valueClassName:
        pendingRequestsByMe > 0
          ? 'text-warning-600 dark:text-warning-400'
          : 'text-app-fg',
      title: canDistribute
        ? `${pendingRequestsByMe} funding request${pendingRequestsByMe !== 1 ? 's' : ''} you sent to Finance / SuperAdmin. Still awaiting approval.`
        : `${pendingRequestsByMe} funding request${pendingRequestsByMe !== 1 ? 's' : ''} still awaiting approval from Head of Marketing`,
      onClick: () => onFilter({ section: 'received', entryType: 'request', entryStatus: 'PENDING' }),
      active: isActive('received', 'request', 'PENDING'),
    },
    // Refunds (mig 0361): completed in the period, never counted as funding received / distributed.
    ...(Number(summary.refundsMade ?? '0') > 0 || !canDistribute
      ? [
          {
            label: `Refunds Made (${summary.refundsMadeCount ?? 0})`,
            value: <NairaPrice amount={Number(summary.refundsMade ?? '0')} />,
            valueClassName: 'text-app-fg',
            title: 'Unspent funding returned to the original funder (completed refunds)',
            to: '/admin/marketing/funding/refunds?view=mine&status=COMPLETED',
          },
        ]
      : []),
    ...(Number(summary.refundsReceived ?? '0') > 0 || canDistribute
      ? [
          {
            label: `Refunds Received (${summary.refundsReceivedCount ?? 0})`,
            value: <NairaPrice amount={Number(summary.refundsReceived ?? '0')} />,
            valueClassName: Number(summary.refundsReceived ?? '0') > 0 ? 'text-success-600 dark:text-success-400' : 'text-app-fg',
            title: 'Money returned to you by people you funded (completed refunds)',
            to: '/admin/marketing/funding/refunds?view=to_review&status=COMPLETED',
          },
        ]
      : []),
    ...((summary.refundsToReview ?? 0) > 0
      ? [
          {
            label: 'Refunds to review',
            value: String(summary.refundsToReview),
            valueClassName: 'text-warning-600 dark:text-warning-400',
            title: 'Refunds waiting for approval or for you to confirm the money arrived',
            to: '/admin/marketing/funding/refunds?view=to_review',
          },
        ]
      : []),
    {
      label: 'Disputed',
      value: (summary.disputedAsReceiver + summary.disputedAsSender).toString(),
      valueClassName:
        summary.disputedAsReceiver + summary.disputedAsSender > 0
          ? 'text-danger-600 dark:text-danger-400'
          : 'text-app-fg',
      title: 'Transfers flagged as Not Received (you or counterparty)',
      onClick: () => onFilter({ section: 'received', entryType: 'transfer', entryStatus: 'DISPUTED' }),
      active: isActive('received', 'transfer', 'DISPUTED'),
    },
  ];
  return <OverviewStatStrip mobileGrid items={items} />;
}

/**
 * Per-slice filter bar — search + status dropdown. Identical layout for transfers/requests;
 * only the dropdown options + active value differ.
 */
function SliceFilterBar({
  tab,
  transfers,
  requests,
  searchQuery,
  onSearchApply,
  onStatusChange,
  onRequestStatusChange,
}: {
  tab: FundingTab;
  transfers: FundingSliceData;
  requests: FundingRequestsSliceData;
  searchQuery: string;
  onSearchApply: (query: string) => void;
  onStatusChange: (val: string) => void;
  onRequestStatusChange: (val: string) => void;
}) {
  const isTransfers = tab === 'transfers';
  const placeholder = isTransfers
    ? 'Search by sender, receiver, or funding ID...'
    : 'Search by requester or reason...';

  return (
    <div className="flex flex-col sm:flex-row gap-3 flex-wrap items-stretch sm:items-center px-4 py-3 border-b border-app-border">
      <PageSearchControl
        value={searchQuery}
        placeholder={placeholder}
        title="Search funding"
        onApply={onSearchApply}
      />
      {isTransfers ? (
        <FormSelect
          value={transfers.statusFilter ?? 'ALL'}
          onChange={(e) => onStatusChange(e.target.value)}
          options={FUNDING_STATUS_OPTIONS.map((opt) => ({
            value: opt.value,
            label: `${opt.label}${opt.value === 'ALL' ? ` (${transfers.statusCounts.ALL})` : opt.value === 'SENT' ? ` (${transfers.statusCounts.SENT})` : opt.value === 'COMPLETED' ? ` (${transfers.statusCounts.COMPLETED})` : opt.value === 'DISPUTED' ? ` (${transfers.statusCounts.DISPUTED})` : ''}`,
          }))}
          wrapperClassName="w-auto min-w-[11rem]"
        />
      ) : (
        <FormSelect
          value={requests.statusFilter ?? 'ALL'}
          onChange={(e) => onRequestStatusChange(e.target.value)}
          options={REQUEST_STATUS_OPTIONS.map((opt) => ({
            value: opt.value,
            label: `${opt.label}${opt.value === 'ALL' ? ` (${requests.statusCounts.ALL})` : opt.value === 'PENDING' ? ` (${requests.statusCounts.PENDING})` : opt.value === 'APPROVED' ? ` (${requests.statusCounts.APPROVED})` : opt.value === 'REJECTED' ? ` (${requests.statusCounts.REJECTED})` : ''}`,
          }))}
          wrapperClassName="w-auto min-w-[11rem]"
        />
      )}
    </div>
  );
}

/**
 * Type + Status selects for funding ledger filters. Shared by the two filter
 * bars (desktop inline) and the page-header kebab (mobile actions group), so
 * the same controls render in one place no matter the viewport.
 */
function FundingFilterControls({
  slice,
  sentLabel,
  onTypeChange,
  onStatusChange,
}: {
  slice: {
    typeFilter: string;
    statusFilter?: string | null;
    typeCounts: { all: number; transfer: number; request: number };
    statusCounts: {
      ALL: number;
      SENT: number;
      COMPLETED: number;
      DISPUTED: number;
      PENDING: number;
      APPROVED: number;
      REJECTED: number;
    };
  };
  /** Label for the SENT bucket — "Sent" (distributing) vs "Pending mark-received" (received). */
  sentLabel: string;
  onTypeChange: (val: string) => void;
  onStatusChange: (val: string) => void;
}) {
  const typeOptions = DISTRIBUTING_TYPE_OPTIONS.map((opt) => ({
    value: opt.value,
    label:
      opt.value === 'all'
        ? `${opt.label} (${slice.typeCounts.all})`
        : opt.value === 'transfer'
          ? `${opt.label} (${slice.typeCounts.transfer})`
          : `${opt.label} (${slice.typeCounts.request})`,
  }));
  const statusOptions = [
    { value: 'ALL', label: `All Status (${slice.statusCounts.ALL})` },
    { value: 'SENT', label: `${sentLabel} (${slice.statusCounts.SENT})` },
    { value: 'COMPLETED', label: `Received (${slice.statusCounts.COMPLETED})` },
    { value: 'DISPUTED', label: `Disputed (${slice.statusCounts.DISPUTED})` },
    { value: 'PENDING', label: `Pending requests (${slice.statusCounts.PENDING})` },
    { value: 'APPROVED', label: `Approved requests (${slice.statusCounts.APPROVED})` },
    { value: 'REJECTED', label: `Rejected requests (${slice.statusCounts.REJECTED})` },
  ];
  const typeActive = slice.typeFilter !== 'all';
  const statusActive = !!slice.statusFilter && slice.statusFilter !== 'ALL';
  return (
    <>
      <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
        {typeActive && <FilterDismiss onClear={() => onTypeChange('all')} />}
        <FormSelect
          value={slice.typeFilter}
          onChange={(e) => onTypeChange(e.target.value)}
          options={typeOptions}
          className="!bg-transparent !border-transparent !text-center" inlineChevron
          controlSize="sm"
          openAs="modal"
          wrapperClassName="w-full"
        />
      </div>
      <div className="relative flex h-12 w-full items-center justify-center rounded-md border border-app-border bg-app-hover px-2.5">
        {statusActive && <FilterDismiss onClear={() => onStatusChange('ALL')} />}
        <FormSelect
          value={slice.statusFilter ?? 'ALL'}
          onChange={(e) => onStatusChange(e.target.value)}
          options={statusOptions}
          className="!bg-transparent !border-transparent !text-center" inlineChevron
          controlSize="sm"
          openAs="modal"
          wrapperClassName="w-full"
        />
      </div>
    </>
  );
}

function UnifiedDistributingFilterBar({
  slice,
  searchQuery,
  onSearchApply,
  onTypeChange,
  onStatusChange,
  senders,
  senderFilter,
  onSenderChange,
  mediaBuyers,
  mediaBuyerFilter,
  onMediaBuyerChange,
}: {
  slice: NonNullable<MarketingFundingLoaderData['distributingEntries']>;
  searchQuery: string;
  onSearchApply: (query: string) => void;
  onTypeChange: (val: string) => void;
  onStatusChange: (val: string) => void;
  senders?: Array<{ value: string; label: string }>;
  senderFilter?: string;
  onSenderChange?: (val: string) => void;
  mediaBuyers?: Array<{ value: string; label: string }>;
  mediaBuyerFilter?: string;
  onMediaBuyerChange?: (val: string) => void;
}) {
  const filterBadge = ledgerFilterBadgeCount(slice.typeFilter, slice.statusFilter);

  const statusOptions = [
    { value: 'ALL', label: `All Status (${slice.statusCounts.ALL})` },
    { value: 'SENT', label: `Sent (${slice.statusCounts.SENT})` },
    { value: 'COMPLETED', label: `Received (${slice.statusCounts.COMPLETED})` },
    { value: 'DISPUTED', label: `Disputed (${slice.statusCounts.DISPUTED})` },
    { value: 'PENDING', label: `Pending requests (${slice.statusCounts.PENDING})` },
    { value: 'APPROVED', label: `Approved requests (${slice.statusCounts.APPROVED})` },
    { value: 'REJECTED', label: `Rejected requests (${slice.statusCounts.REJECTED})` },
  ];

  const typeOptions = DISTRIBUTING_TYPE_OPTIONS.map((opt) => ({
    value: opt.value,
    label:
      opt.value === 'all'
        ? `${opt.label} (${slice.typeCounts.all})`
        : opt.value === 'transfer'
          ? `${opt.label} (${slice.typeCounts.transfer})`
          : `${opt.label} (${slice.typeCounts.request})`,
  }));

  return (
    <ToolbarFiltersCollapsible
      hideMobileSheet
      badgeCount={filterBadge}
      searchRow={
        <PageSearchControl
          value={searchQuery}
          placeholder="Search by requester, sender, receiver, or reason..."
          title="Search funding"
          onApply={onSearchApply}
        />
      }
      desktopInlineFilters={
        <>
          <div className="relative">
            {slice.typeFilter !== 'all' && (
              <FilterDismiss onClear={() => onTypeChange('all')} />
            )}
            <FormSelect
              value={slice.typeFilter}
              onChange={(e) => onTypeChange(e.target.value)}
              options={typeOptions}
              wrapperClassName="w-auto min-w-[10rem]"
            />
          </div>
          <div className="relative">
            {!!slice.statusFilter && slice.statusFilter !== 'ALL' && (
              <FilterDismiss onClear={() => onStatusChange('ALL')} />
            )}
            <FormSelect
              value={slice.statusFilter ?? 'ALL'}
              onChange={(e) => onStatusChange(e.target.value)}
              options={statusOptions}
              wrapperClassName="w-auto min-w-[13rem]"
            />
          </div>
          {senders && senders.length > 1 && onSenderChange && (
            <div className="relative">
              {senderFilter && senderFilter !== 'ALL' && (
                <FilterDismiss onClear={() => onSenderChange('ALL')} />
              )}
              <SearchableSelect
                id="distributing-sender-filter"
                value={senderFilter ?? 'ALL'}
                onChange={onSenderChange}
                options={[
                  { value: 'ALL', label: 'All senders' },
                  ...senders,
                ]}
                placeholder="All senders"
                searchPlaceholder="Search sender..."
                wrapperClassName="w-auto min-w-[12rem]"
              />
            </div>
          )}
          {mediaBuyers && mediaBuyers.length > 1 && onMediaBuyerChange && (
            <div className="relative">
              {mediaBuyerFilter && mediaBuyerFilter !== 'ALL' && (
                <FilterDismiss onClear={() => onMediaBuyerChange('ALL')} />
              )}
              <SearchableSelect
                id="distributing-mb-filter"
                value={mediaBuyerFilter ?? 'ALL'}
                onChange={onMediaBuyerChange}
                options={[
                  { value: 'ALL', label: 'All media buyers' },
                  ...mediaBuyers,
                ]}
                placeholder="All media buyers"
                searchPlaceholder="Search media buyer..."
                wrapperClassName="w-auto min-w-[12rem]"
              />
            </div>
          )}
        </>
      }
      sheetFilterBody={null}
    />
  );
}

function UnifiedDistributingTable({
  slice,
  users,
  balancesList,
  filters,
  onViewReceipt,
  onOpenDetails,
  onApprove,
  onReject,
  emptyMessage,
  canApproveFunding,
  canResolveDispute,
  loading = false,
  selection,
}: {
  slice: NonNullable<MarketingFundingLoaderData['distributingEntries']>;
  users: User[];
  balancesList?: MarketingFundingLoaderData['balancesList'];
  filters: MarketingFundingLoaderData['filters'];
  onViewReceipt: (rec: FundingRecord) => void;
  onOpenDetails: (entry: DistributingFundingEntry) => void;
  onApprove: (id: string) => void;
  onReject: (id: string) => void;
  emptyMessage: string;
  /** Phase 21 — gate Approve/Reject on `marketing.funding.approve` or legacy admin/HoM/Finance role. */
  canApproveFunding: boolean;
  /** Row may be reversed from the Disputes page (mirrors the API's reversal rule). */
  canResolveDispute: (entry: DistributingFundingEntry) => boolean;
  loading?: boolean;
  selection?: CompactTableSelection<DistributingFundingEntry>;
}) {
  const userNameById = (id: string) => users.find((u) => u.id === id)?.name ?? 'Unknown user';

  const balanceByUserId = useMemo(() => {
    if (!balancesList) return new Map<string, number>();
    return new Map(balancesList.map((b) => [b.userId, Number(b.balance)]));
  }, [balancesList]);

  /** Resolve the "subject" user id — the person whose balance matters for this row. */
  const subjectUserId = (entry: DistributingFundingEntry) =>
    entry.entryType === 'request' ? entry.requesterId : entry.receiverId;

  const columns = useMemo<CompactTableColumn<DistributingFundingEntry>[]>(
    () => [
      {
        key: 'type',
        header: 'Type',
        render: (entry) => {
          const fromRequestChip =
            entry.entryType === 'transfer' && entry.sourceFundingRequestId ? (
              <span
                className="ml-1.5 inline-flex items-center gap-1 rounded-md bg-app-hover px-1.5 py-0.5 text-micro font-medium text-app-fg-muted normal-case"
                title={
                  entry.sourceRequesterName
                    ? `Created from a request by ${entry.sourceRequesterName}`
                    : 'Created from an approved funding request'
                }
              >
                <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 14l-4-4 4-4M5 10h11a4 4 0 014 4v3" />
                </svg>
                from request
              </span>
            ) : null;
          // Inline selection checkbox when selection is enabled
          const canSelect = selection?.isSelectable?.(entry) !== false;
          const rowId = selection?.getRowId?.(entry) ?? entry.id;
          const checkbox = selection && canSelect ? (
            <input
              type="checkbox"
              checked={selection.selectedIds.has(rowId)}
              onChange={(e) => { e.stopPropagation(); selection.onToggle(rowId, e.target.checked); }}
              className="rounded border-app-border text-brand-600 focus:ring-brand-500 shrink-0"
              aria-label="Select row"
              onClick={(e) => e.stopPropagation()}
            />
          ) : null;
          return (
            <span className="inline-flex items-center gap-2 text-app-fg-muted text-xs uppercase tracking-wide">
              {checkbox}
              {entry.entryType === 'request' ? 'Request' : 'Transfer'}
              {fromRequestChip}
            </span>
          );
        },
      },
      {
        key: 'from',
        header: 'From',
        nowrap: true,
        render: (entry) => (
          <span className="text-app-fg text-sm truncate max-w-[10rem] inline-block">
            {entry.entryType === 'request'
              ? (entry.requesterName ?? userNameById(entry.requesterId))
              : (entry.senderName ?? userNameById(entry.senderId))}
          </span>
        ),
      },
      {
        key: 'to',
        header: 'To',
        nowrap: true,
        render: (entry) => (
          <span className="text-app-fg text-sm truncate max-w-[10rem] inline-block">
            {entry.entryType === 'request'
              ? (entry.targetUserName ?? '—')
              : (entry.receiverName ?? userNameById(entry.receiverId))}
          </span>
        ),
      },
      {
        key: 'amount',
        header: 'Amount',
        align: 'right',
        render: (entry) => (
          <span className="font-medium">
            <NairaPrice amount={Number(entry.amount)} />
          </span>
        ),
      },
      ...(balancesList
        ? [
            {
              key: 'balance' as const,
              header: 'Balance',
              align: 'right' as const,
              render: (entry: DistributingFundingEntry) => {
                const bal = balanceByUserId.get(subjectUserId(entry));
                if (bal == null) return <span className="text-app-fg-muted text-sm">—</span>;
                return (
                  <span
                    className={`text-sm font-medium tabular-nums ${
                      bal <= 0
                        ? 'text-danger-600 dark:text-danger-400'
                        : 'text-success-600 dark:text-success-400'
                    }`}
                  >
                    <NairaPrice amount={bal} />
                  </span>
                );
              },
            },
          ]
        : []),
      {
        key: 'status',
        header: 'Status',
        render: (entry) => <StatusBadge status={entry.status} />,
      },
      {
        key: 'date',
        header: 'Date',
        nowrap: true,
        render: (entry) => {
          const d = new Date(entry.createdAt);
          return (
            <span className="text-app-fg-muted text-sm">
              {d.toLocaleDateString('en-NG', { day: '2-digit', month: 'short', year: 'numeric' })}
              {' '}
              <span className="text-app-fg-muted/60">{d.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: true })}</span>
            </span>
          );
        },
      },
      {
        key: 'actions',
        header: '',
        align: 'right',
        tight: true,
        mobileShowLabel: false,
        render: (entry) => {
          const isPendingRequest = entry.entryType === 'request' && entry.status === 'PENDING';
          const entryLabel = entry.entryType === 'request'
            ? (entry.requesterName ?? 'Request')
            : (entry.receiverName ?? userNameById(entry.receiverId) ?? 'Transfer');
          const userId = subjectUserId(entry);
          return (
            <TableRowActionsSheet
              ariaLabel={`Actions for ${entryLabel}`}
              sheetTitle={entryLabel}
              actions={[
                {
                  key: 'view',
                  kind: 'button',
                  label: entry.entryType === 'request' ? 'View' : 'Flow',
                  onClick: () => onOpenDetails(entry),
                },
                {
                  key: 'approve',
                  kind: 'button',
                  label: 'Approve',
                  tone: 'success',
                  onClick: () => onApprove(entry.id),
                  show: isPendingRequest && canApproveFunding,
                },
                {
                  key: 'reject',
                  kind: 'button',
                  label: 'Reject',
                  tone: 'danger',
                  onClick: () => onReject(entry.id),
                  show: isPendingRequest && canApproveFunding,
                },
                {
                  key: 'resolve-dispute',
                  kind: 'link',
                  label: entry.status === 'DISPUTED' ? 'Resolve dispute' : 'Reverse',
                  tone: 'danger',
                  to: `/admin/marketing/funding/disputes?status=${entry.status}&search=${entry.id}&reverse=${entry.id}`,
                  show: canResolveDispute(entry),
                },
                {
                  key: 'ledger',
                  kind: 'link',
                  label: 'Ledger',
                  to: `/admin/marketing/funding/ledger?userId=${userId}${filters.periodAllTime ? '&period=all_time' : filters.startDate && filters.endDate ? `&startDate=${filters.startDate}&endDate=${filters.endDate}` : ''}`,
                },
                {
                  key: 'expenses',
                  kind: 'link',
                  label: 'Expenses',
                  to: `/admin/marketing/expenses?mediaBuyerId=${userId}${filters.periodAllTime ? '&period=all_time' : filters.startDate && filters.endDate ? `&startDate=${filters.startDate}&endDate=${filters.endDate}` : ''}`,
                },
                {
                  key: 'receipt',
                  kind: 'button',
                  label: 'Receipt',
                  onClick: () => {
                    if (entry.entryType !== 'transfer') return;
                    onViewReceipt({
                      id: entry.id,
                      senderId: entry.senderId,
                      receiverId: entry.receiverId,
                      amount: entry.amount,
                      receiptUrl: entry.receiptUrl,
                      status: entry.status,
                      sentAt: entry.createdAt,
                      verifiedAt: null,
                      senderName: entry.senderName,
                      receiverName: entry.receiverName,
                    });
                  },
                  show: entry.entryType === 'transfer' && !!entry.receiptUrl,
                },
              ]}
            />
          );
        },
      },
    ],
    [users, balancesList, balanceByUserId, canApproveFunding, onViewReceipt, onOpenDetails, onApprove, onReject, selection],
  );

  return (
    <CompactTable
      withCard={false}
      columns={columns}
      rows={slice.records}
      rowKey={(entry) => `${entry.entryType}-${entry.id}`}
      loading={loading}
      loadingVariant="overlay"
      emptyTitle="No entries"
      emptyDescription={emptyMessage}
      renderMobileCard={(entry, _i, _helpers) => (
        <>
          <button
            type="button"
            onClick={() => onOpenDetails(entry)}
            className="-mx-3 -my-2.5 block w-[calc(100%+1.5rem)] px-3 py-2.5 space-y-1.5 text-left"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-app-fg truncate">
                {entry.entryType === 'transfer'
                  ? (entry.receiverName ?? userNameById(entry.receiverId))
                  : (entry.requesterName ?? userNameById(entry.requesterId))}
              </span>
              <StatusBadge status={entry.status} />
            </div>
            <div className="flex items-center justify-between gap-2 text-xs text-app-fg-muted">
              <span className="uppercase tracking-wide">{entry.entryType}</span>
              <span className="font-medium tabular-nums text-app-fg">
                <NairaPrice amount={Number(entry.amount)} />
              </span>
            </div>
            {balancesList && (() => {
              const bal = balanceByUserId.get(subjectUserId(entry));
              return bal != null ? (
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="text-app-fg-muted">Balance</span>
                  <span className={`font-medium tabular-nums ${bal <= 0 ? 'text-danger-600 dark:text-danger-400' : 'text-success-600 dark:text-success-400'}`}>
                    <NairaPrice amount={bal} />
                  </span>
                </div>
              ) : null;
            })()}
            <div className="text-xs text-app-fg-muted">
              {new Date(entry.createdAt).toLocaleDateString('en-NG', { month: 'short', day: 'numeric', year: 'numeric' })}
              {' '}
              <span className="opacity-60">{new Date(entry.createdAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: true })}</span>
            </div>
          </button>
        </>
      )}
      pagination={{
        page: slice.page,
        totalPages: slice.totalPages,
        pageParam: 'page',
        pageSize: slice.limit,
        pageSizeParam: 'perPage',
        pageSizeOptions: MARKETING_FUNDING_PAGE_SIZE_OPTIONS,
        wrapperClassName: 'mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between',
        controlsClassName: 'sm:justify-end',
        summary: (
          <span className="text-app-fg-muted">
            {slice.total > 0
              ? `Showing ${slice.records.length} of ${slice.total} entries`
              : 'No entries'}
          </span>
        ),
      }}
    />
  );
}

/** Slice shape produced by the inline `unifiedReceivedSlice` useMemo. */
type UnifiedReceivedSlice = {
  records: DistributingFundingEntry[];
  total: number;
  page: number;
  limit?: number;
  totalPages: number;
  typeFilter: 'all' | 'transfer' | 'request';
  statusFilter: string;
  searchFilter?: string;
  typeCounts: { all: number; transfer: number; request: number };
  statusCounts: {
    ALL: number;
    SENT: number;
    COMPLETED: number;
    DISPUTED: number;
    PENDING: number;
    APPROVED: number;
    REJECTED: number;
  };
};

/**
 * Section-1 unified filter bar — mirrors `UnifiedDistributingFilterBar` but
 * frames the status options around the **incoming** direction (received,
 * pending mark-received, etc.) so the dropdown reads naturally.
 */
function UnifiedReceivedFilterBar({
  slice,
  searchQuery,
  onSearchApply,
  onTypeChange,
  onStatusChange,
}: {
  slice: UnifiedReceivedSlice;
  searchQuery: string;
  onSearchApply: (query: string) => void;
  onTypeChange: (val: string) => void;
  onStatusChange: (val: string) => void;
}) {
  const filterBadge = ledgerFilterBadgeCount(slice.typeFilter, slice.statusFilter);

  const statusOptions = [
    { value: 'ALL', label: `All Status (${slice.statusCounts.ALL})` },
    { value: 'SENT', label: `Pending mark-received (${slice.statusCounts.SENT})` },
    { value: 'COMPLETED', label: `Received (${slice.statusCounts.COMPLETED})` },
    { value: 'DISPUTED', label: `Disputed (${slice.statusCounts.DISPUTED})` },
    { value: 'PENDING', label: `Pending requests (${slice.statusCounts.PENDING})` },
    { value: 'APPROVED', label: `Approved requests (${slice.statusCounts.APPROVED})` },
    { value: 'REJECTED', label: `Rejected requests (${slice.statusCounts.REJECTED})` },
  ];

  const typeOptions = DISTRIBUTING_TYPE_OPTIONS.map((opt) => ({
    value: opt.value,
    label:
      opt.value === 'all'
        ? `${opt.label} (${slice.typeCounts.all})`
        : opt.value === 'transfer'
          ? `${opt.label} (${slice.typeCounts.transfer})`
          : `${opt.label} (${slice.typeCounts.request})`,
  }));

  return (
    <ToolbarFiltersCollapsible
      hideMobileSheet
      badgeCount={filterBadge}
      searchRow={
        <PageSearchControl
          value={searchQuery}
          placeholder="Search by sender, requester, or reason..."
          title="Search funding"
          onApply={onSearchApply}
        />
      }
      desktopInlineFilters={
        <>
          <div className="relative">
            {slice.typeFilter !== 'all' && (
              <FilterDismiss onClear={() => onTypeChange('all')} />
            )}
            <FormSelect
              value={slice.typeFilter}
              onChange={(e) => onTypeChange(e.target.value)}
              options={typeOptions}
              wrapperClassName="w-auto min-w-[10rem]"
            />
          </div>
          <div className="relative">
            {!!slice.statusFilter && slice.statusFilter !== 'ALL' && (
              <FilterDismiss onClear={() => onStatusChange('ALL')} />
            )}
            <FormSelect
              value={slice.statusFilter ?? 'ALL'}
              onChange={(e) => onStatusChange(e.target.value)}
              options={statusOptions}
              wrapperClassName="w-auto min-w-[13rem]"
            />
          </div>
        </>
      }
      sheetFilterBody={null}
    />
  );
}

/**
 * Section-1 unified table — incoming transfers + my outbound requests in one
 * feed. Action column is incoming-direction:
 *   - SENT transfer where receiver=me → Mark Received / Not Received
 *   - PENDING request where requester=me → Resend reminder
 *   - Receipt-bearing transfer → View receipt; pending request → View details
 */
function UnifiedReceivedTable({
  slice,
  users,
  currentUserId,
  fetcher,
  onViewReceipt,
  onOpenMarkReceived,
  onOpenNotReceived,
  onOpenDetails,
  emptyMessage,
  emptyAction,
  loading = false,
  selection,
}: {
  slice: UnifiedReceivedSlice;
  users: User[];
  currentUserId: string;
  fetcher: ReturnType<typeof useFetcher>;
  onViewReceipt: (rec: FundingRecord) => void;
  onOpenMarkReceived: (rec: FundingRecord) => void;
  onOpenNotReceived: (rec: FundingRecord) => void;
  onOpenDetails: (entry: DistributingFundingEntry) => void;
  emptyMessage: string;
  emptyAction?: ReactNode;
  loading?: boolean;
  selection?: CompactTableSelection<DistributingFundingEntry>;
}) {
  const userNameById = (id: string) => users.find((u) => u.id === id)?.name ?? 'Unknown user';

  const transferToFundingRecord = (entry: DistributingFundingTransferEntry): FundingRecord => ({
    id: entry.id,
    senderId: entry.senderId,
    receiverId: entry.receiverId,
    amount: entry.amount,
    receiptUrl: entry.receiptUrl,
    status: entry.status,
    sentAt: entry.createdAt,
    verifiedAt: null,
    senderName: entry.senderName,
    receiverName: entry.receiverName,
  });

  const columns = useMemo<CompactTableColumn<DistributingFundingEntry>[]>(
    () => [
      {
        key: 'type',
        header: 'Type',
        render: (entry) => {
          const isTransfer = entry.entryType === 'transfer';
          const fromRequestChip =
            isTransfer && entry.sourceFundingRequestId ? (
              <span
                className="ml-1.5 inline-flex items-center gap-1 rounded-md bg-app-hover px-1.5 py-0.5 text-micro font-medium text-app-fg-muted normal-case"
                title={
                  entry.sourceRequesterName
                    ? `Created from a request by ${entry.sourceRequesterName}`
                    : 'Created from an approved funding request'
                }
              >
                <svg className="h-3 w-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M9 14l-4-4 4-4M5 10h11a4 4 0 014 4v3" />
                </svg>
                from request
              </span>
            ) : null;
          const canSelect = selection?.isSelectable?.(entry) !== false;
          const rowId = selection?.getRowId?.(entry) ?? entry.id;
          const checkbox = selection && canSelect ? (
            <input
              type="checkbox"
              checked={selection.selectedIds.has(rowId)}
              onChange={(e) => { e.stopPropagation(); selection.onToggle(rowId, e.target.checked); }}
              className="rounded border-app-border text-brand-600 focus:ring-brand-500 shrink-0"
              aria-label="Select row"
              onClick={(e) => e.stopPropagation()}
            />
          ) : null;
          return (
            <span className="inline-flex items-center gap-2 text-app-fg-muted text-xs uppercase tracking-wide">
              {checkbox}
              {isTransfer ? 'Transfer' : 'Request'}
              {fromRequestChip}
            </span>
          );
        },
      },
      {
        key: 'from',
        header: 'From',
        nowrap: true,
        render: (entry) => (
          <span className="text-app-fg text-sm truncate max-w-[10rem] inline-block">
            {entry.entryType === 'transfer'
              ? (entry.senderName ?? userNameById(entry.senderId))
              : (entry.requesterName ?? userNameById(entry.requesterId))}
          </span>
        ),
      },
      {
        key: 'amount',
        header: 'Amount',
        align: 'right',
        render: (entry) => (
          <span className="font-medium">
            <NairaPrice amount={Number(entry.amount)} />
          </span>
        ),
      },
      {
        key: 'reason',
        header: 'Reason / Receipt',
        render: (entry) => {
          if (entry.entryType === 'transfer') {
            return entry.receiptUrl ? (
              <button
                type="button"
                className="text-brand-500 hover:text-brand-600 text-xs"
                onClick={() => onViewReceipt(transferToFundingRecord(entry))}
              >
                View receipt
              </button>
            ) : (
              '—'
            );
          }
          return (
            <span className="text-app-fg-muted text-sm max-w-[220px] truncate block" title={entry.reason ?? undefined}>
              {entry.reason ?? '—'}
            </span>
          );
        },
      },
      {
        key: 'status',
        header: 'Status',
        render: (entry) => <StatusBadge status={entry.status} />,
      },
      {
        key: 'date',
        header: 'Date',
        nowrap: true,
        render: (entry) => {
          const d = new Date(entry.createdAt);
          return (
            <span className="text-app-fg-muted text-sm">
              {d.toLocaleDateString('en-NG', { day: '2-digit', month: 'short', year: 'numeric' })}
              {' '}
              <span className="text-app-fg-muted/60">{d.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: true })}</span>
            </span>
          );
        },
      },
      {
        key: 'actions',
        header: '',
        align: 'right',
        tight: true,
        mobileShowLabel: false,
        render: (entry) => {
          const isTransfer = entry.entryType === 'transfer';
          const canMarkReceived =
            isTransfer && entry.status === 'SENT' && entry.receiverId === currentUserId;
          const entryLabel = isTransfer
            ? (entry.senderName ?? userNameById(entry.senderId) ?? 'Transfer')
            : (entry.requesterName ?? 'Request');

          return (
            <TableRowActionsSheet
              ariaLabel={`Actions for ${entryLabel}`}
              sheetTitle={entryLabel}
              actions={[
                {
                  key: 'view',
                  kind: 'button',
                  label: 'Flow',
                  onClick: () => onOpenDetails(entry),
                },
                {
                  key: 'received',
                  kind: 'button',
                  label: 'Received',
                  tone: 'success',
                  onClick: () => onOpenMarkReceived(transferToFundingRecord(entry as DistributingFundingTransferEntry)),
                  show: canMarkReceived,
                },
                {
                  key: 'not-received',
                  kind: 'button',
                  label: 'Dispute',
                  tone: 'danger',
                  onClick: () => onOpenNotReceived(transferToFundingRecord(entry as DistributingFundingTransferEntry)),
                  show: canMarkReceived,
                },
              ]}
            />
          );
        },
      },
    ],
    [users, currentUserId, fetcher, onViewReceipt, onOpenMarkReceived, onOpenNotReceived, onOpenDetails, selection],
  );

  return (
    <CompactTable
      withCard={false}
      columns={columns}
      rows={slice.records}
      rowKey={(entry) => `${entry.entryType}-${entry.id}`}
      loading={loading}
      loadingVariant="overlay"
      emptyTitle="No entries"
      emptyDescription={emptyMessage}
      emptyAction={emptyAction}
      renderMobileCard={(entry, _i, _helpers) => (
        <>
          <button
            type="button"
            onClick={() => onOpenDetails(entry)}
            className="-mx-3 -my-2.5 block w-[calc(100%+1.5rem)] px-3 py-2.5 space-y-1.5 text-left"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-app-fg truncate">
                {entry.entryType === 'transfer'
                  ? (entry.senderName ?? userNameById(entry.senderId))
                  : (entry.requesterName ?? userNameById(entry.requesterId))}
              </span>
              <StatusBadge status={entry.status} />
            </div>
            <div className="flex items-center justify-between gap-2 text-xs text-app-fg-muted">
              <span className="uppercase tracking-wide">{entry.entryType}</span>
              <span className="font-medium tabular-nums text-app-fg">
                <NairaPrice amount={Number(entry.amount)} />
              </span>
            </div>
            <div className="text-xs text-app-fg-muted">
              {new Date(entry.createdAt).toLocaleDateString('en-NG', { month: 'short', day: 'numeric', year: 'numeric' })}
              {' '}
              <span className="opacity-60">{new Date(entry.createdAt).toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: true })}</span>
            </div>
          </button>
        </>
      )}
      pagination={{
        page: slice.page,
        totalPages: slice.totalPages,
        pageParam: 'page',
        pageSize: slice.limit,
        pageSizeParam: 'perPage',
        pageSizeOptions: MARKETING_FUNDING_PAGE_SIZE_OPTIONS,
        wrapperClassName: 'mt-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between',
        controlsClassName: 'sm:justify-end',
        summary: (
          <span className="text-app-fg-muted">
            {slice.total > 0
              ? `Showing ${slice.records.length} of ${slice.total} entries`
              : 'No entries'}
          </span>
        ),
      }}
    />
  );
}
