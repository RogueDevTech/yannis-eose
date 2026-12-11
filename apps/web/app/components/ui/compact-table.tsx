/**
 * CompactTable — **canonical list table** for the Yannis web app (dense rows, optional pagination,
 * loading overlay, mobile card rows).
 *
 * Prefer **`CompactTable`** over raw `<table>` or legacy `DataTable` for any tabular list so mobile
 * layout, alignment, and action density stay consistent platform-wide.
 *
 * **Responsive:** Below `md`, each row is a **card**. Default: label beside value (`<dl>`).
 * Pass **`renderMobileCard`** to replace the card body with a fully custom layout (funding, finance).
 *
 * **Tight / actions:** `tight: true` columns keep **one horizontal row** on desktop and mobile (no
 * wrapping that grows row height). Use **`CompactTableActions`** to group custom controls; avoid
 * `flex-wrap` in action cells.
 *
 * **Selection:** Optional **`selection`** adds a leading checkbox column (desktop) and exposes
 * **`rowSelection`** to **`renderMobileCard`** helpers for bespoke card headers.
 *
 * **Long text:** Use **`CompactTableTruncatedValue`** (`~/components/ui/compact-table-truncated-value`)
 * inside column `render` for variable-length strings — single line with ellipsis + optional info
 * popover. Pair with column `nowrap` / `minWidth` / `max-w-*` as needed; avoid duplicate **`cellTitle`**
 * when the popover already exposes the full value.
 *
 * Usage:
 *   <CompactTable
 *     columns={[ ... ]}
 *     rows={items}
 *     rowKey={(r) => r.id}
 *     pagination={{ page, totalPages, summary: <span>Showing …</span>, showWhenSinglePage: true }}
 *     emptyTitle="No items yet"
 *   />
 */

import { Fragment, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from '@remix-run/react';
import type { LinkProps } from '@remix-run/react';
import { Checkbox } from '~/components/ui/checkbox';
import { EmptyState } from '~/components/ui/empty-state';
import { Pagination } from '~/components/ui/pagination';
import { Spinner } from '~/components/ui/spinner';
import { TableLoadingOverlay } from '~/components/ui/table-loading-overlay';
import { FilterPrefsContext } from '~/hooks/useFilterPreferences';
import {
  HIDDEN_COLUMNS_KEY,
  LEGACY_COLUMNS_KEY,
  SHOWN_COLUMNS_KEY,
  resolveVisibleColumnKeys,
  withColumnVisibility,
} from '~/components/ui/column-visibility-prefs';

export type CompactTableAlign = 'left' | 'right' | 'center';

export type CompactTableLoadingVariant = 'replace' | 'overlay' | 'skeleton';

export interface CompactTableColumn<T> {
  /** Stable key — used as React key for cells/headers */
  key: string;
  /** Header label (string or any node — e.g. icon + text). Empty string uses `mobileLabel` or a title-cased `key` on mobile cards. */
  header: ReactNode;
  /** Mobile card label when `header` is empty (e.g. `"Actions"`). Desktop `<th>` stays empty. */
  mobileLabel?: ReactNode;
  /**
   * When false, the mobile stacked card shows only the cell content (no left label column).
   * Use for action columns so buttons sit on the card without an "Actions" heading.
   */
  mobileShowLabel?: boolean;
  /** Column alignment. Default 'left'. Action columns usually use 'right'. */
  align?: CompactTableAlign;
  /** Mobile-card value alignment override. Defaults to `align` (with `amount` keys forced left). */
  mobileAlign?: CompactTableAlign;
  /** Tight column for icons / actions — applies w-px + whitespace-nowrap */
  tight?: boolean;
  /** Force whitespace-nowrap on cells in this column */
  nowrap?: boolean;
  /** Render the cell value from the row */
  render: (row: T, index: number) => ReactNode;
  /** Optional className applied to <td>. May be a string OR function of row. */
  cellClassName?: string | ((row: T) => string);
  /** Optional className override for <th> */
  headerClassName?: string;
  /** Applied to &lt;th&gt;, &lt;td&gt;, and mobile value wrapper */
  className?: string;
  /** On the desktop table only, cell is `hidden sm:table-cell` (still shown on mobile cards with a label). */
  hideOnMobile?: boolean;
  /** Minimum width utility on desktop (e.g. `min-w-[160px]`) */
  minWidth?: string;
  /** Optional tooltip on the cell (e.g. full text for truncated content) */
  cellTitle?: (row: T) => string | undefined;
  /** When false, pins this column so it cannot be toggled off. Default true (all columns hideable). */
  hideable?: boolean;
  /** Whether this column is visible by default. Default true. */
  defaultVisible?: boolean;
}

export interface CompactTablePagination {
  page: number;
  totalPages: number;
  /** URL search-param key. Default 'page'. Ignored if onPageChange is set. */
  pageParam?: string;
  /** Switch from URL-driven to callback-driven pagination */
  onPageChange?: (page: number) => void;
  /** Line above the pager (e.g. “Showing 1–20 of 45”). */
  summary?: ReactNode;
  /** Forwarded to `Pagination` — show Prev/Next chrome when `totalPages === 1`. */
  showWhenSinglePage?: boolean;
  /** Wrapper around summary + pager (e.g. `flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between`). */
  wrapperClassName?: string;
  /** Forwarded to `Pagination` `className` (e.g. `sm:justify-end`). */
  controlsClassName?: string;
  /** Forwarded to `Pagination` — opts in to the per-page picker. */
  pageSizeOptions?: readonly number[];
  pageSize?: number;
  pageSizeParam?: string;
  onPageSizeChange?: (size: number) => void;
}

export interface CompactTableSelection<T> {
  selectedIds: ReadonlySet<string>;
  /** When false, row has no checkbox (desktop) / no control (mobile). Default: all rows selectable. */
  isSelectable?: (row: T) => boolean;
  onToggle: (rowId: string, selected: boolean) => void;
  /** Enables header “select all” checkbox on desktop. */
  onToggleAll?: (selectAll: boolean) => void;
  /** Stable string id for selection keys; defaults to `String(rowKey(row, index))`. */
  getRowId?: (row: T) => string;
}

export interface CompactTableMobileCardHelpers<T> {
  columns: CompactTableColumn<T>[];
  /** Present when `selection` is set — place in your card header/toolbar. */
  rowSelection: ReactNode;
}

export interface CompactTableProps<T> {
  columns: CompactTableColumn<T>[];
  rows: T[];
  rowKey: (row: T, index: number) => string | number;
  /** Per-row className (e.g. 'opacity-60' for soft-disabled rows) */
  rowClassName?: (row: T, index: number) => string;
  pagination?: CompactTablePagination;
  /** Empty state shown when rows.length === 0 */
  emptyTitle?: string;
  emptyDescription?: string;
  emptyIcon?: ReactNode;
  emptyAction?: ReactNode;
  /** Custom empty state node — overrides emptyTitle/emptyDescription/icon/action */
  emptyState?: ReactNode;
  /** Wrap the table in `card p-0 overflow-hidden`. Default true. */
  withCard?: boolean;
  className?: string;
  loading?: boolean;
  /**
   * `replace`: spinner only while loading (legacy).
   * `overlay`: keep rows/empty visible under {@link TableLoadingOverlay} (dark scrim + spinner; filter refetch UX).
   */
  loadingVariant?: CompactTableLoadingVariant;
  /** Accessible caption for the desktop `<table>` */
  caption?: string;
  /** Replace default mobile `<dl>` card body (label:value rows). Receives `rowSelection` when `selection` is set. */
  renderMobileCard?: (row: T, index: number, helpers: CompactTableMobileCardHelpers<T>) => ReactNode;
  /** Bulk row selection — adds a leading checkbox column on desktop. */
  selection?: CompactTableSelection<T>;
  /** `<tfoot>` content — single row spanning all columns (e.g. order line totals). */
  footer?: ReactNode;
  /** Optional second row under each data row (e.g. payroll adjustments sub-list). */
  renderRowDetail?: (row: T) => ReactNode;
  /**
   * Makes each desktop row clickable with hover effect + cursor pointer.
   * Return a URL string to navigate on click, or return undefined/null to
   * skip that row. Clicks on interactive elements (buttons, links, inputs,
   * checkboxes, selects) are ignored — they keep their own behaviour.
   */
  rowHref?: (row: T, index: number) => string | undefined | null;
  /**
   * Optional React Router link state to attach when navigating via `rowHref`
   * (e.g. `{ from: currentUrl }` so the detail page's back button can return to
   * the exact filtered list). Ignored for auto-discovered row links.
   */
  rowState?: (row: T, index: number) => unknown;
  /**
   * Enable per-user column visibility. Pass a stable page key (e.g. 'hr.users')
   * and the table self-manages column toggling with persistence via filter
   * preferences. All columns are hideable by default; pin a column with
   * `hideable: false`. Desktop-only — mobile cards always show all columns.
   */
  columnVisibilityKey?: string;
  /**
   * Left side of the desktop Columns toolbar (and a compact strip above mobile
   * cards). Use for filtered totals / record previews so they share the row
   * with the Columns control instead of a separate bar above the table.
   */
  toolbarLeading?: ReactNode;
  /**
   * Row/cell padding. `dense` halves vertical padding for long list pages
   * (e.g. staff directories) where default `py-[5px]` still feels tall.
   */
  density?: 'default' | 'dense';
  /**
   * Desktop horizontal-scroll wrapper. Defaults to `true` (wraps the table in an
   * `overflow-x-auto` div so wide tables scroll sideways). Set `false` for tables
   * that fit desktop width but are very long: the `overflow-x-auto` box computes
   * to `overflow-y: auto` too (CSS spec), which under a height-constraining
   * ancestor turns into a phantom INNER vertical scrollbar. Dropping the wrapper
   * lets the table sit in normal page flow, so the whole page scrolls as one.
   */
  scrollX?: boolean;
  /**
   * Desktop-only: pin the header row so column labels stay visible while the
   * page scrolls down a long table. **On by default** for every table.
   *
   * The `<thead>` sticks at `top: var(--table-sticky-top, var(--header-height))`,
   * i.e. just below the fixed app topbar in normal page flow. Any scroll-container
   * context that isn't the page (e.g. a `<Modal>` body) sets `--table-sticky-top`
   * to `0px` so the header pins flush to that container's top instead of 56px down.
   *
   * Pass `stickyHeader={false}` to opt a specific table out (e.g. tiny tables
   * where a pinned header adds nothing).
   *
   * Note: enabling this drops the desktop `overflow-x-auto` wrapper (that wrapper
   * would become the scroll container and defeat page-relative sticky). Wide,
   * min-width tables therefore scroll horizontally at the page/card level.
   */
  stickyHeader?: boolean;
}

const ALIGN_CLASS: Record<CompactTableAlign, string> = {
  left: 'text-left',
  right: 'text-right',
  center: 'text-center',
};

/** Desktop tight cells: single-row actions; nested flex rows from consumers get nowrap via [&>*]. */
function wrapTightDesktopCellContent(content: ReactNode, align: CompactTableAlign | undefined): ReactNode {
  const a = align ?? 'left';
  const justify =
    a === 'right' ? 'justify-end' : a === 'center' ? 'justify-center' : 'justify-start';
  return (
    <div
      className={[
        'flex min-w-0 w-full max-w-full flex-nowrap items-center gap-x-1.5',
        justify,
        // Override consumer `flex-wrap` on a single wrapper div (e.g. funding tables)
        '[&>*]:!flex-nowrap [&>*]:min-w-0',
      ].join(' ')}
    >
      {content}
    </div>
  );
}

/**
 * Canonical horizontal action cluster for `CompactTable` (and dense tables). Always one row —
 * use inside `tight` columns so row height stays compact; pair with `overflow-x-auto` on the cell
 * if many actions must scroll on very narrow viewports.
 */
export function CompactTableActions({
  children,
  className = '',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={['inline-flex max-w-full flex-nowrap items-center gap-x-1.5', className].filter(Boolean).join(' ')}>
      {children}
    </div>
  );
}

function showColumnHeaderLabel(header: ReactNode): boolean {
  if (header == null) return false;
  if (typeof header === 'string') return header.trim().length > 0;
  return true;
}

/** Title-case column key for mobile when there is no table header (e.g. `reserved_count` → "Reserved Count"). */
function humanizeColumnKey(key: string): string {
  const spaced = key.replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2');
  return spaced.replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function mobileCardFieldLabel<T>(col: CompactTableColumn<T>): ReactNode {
  if (showColumnHeaderLabel(col.header)) return col.header;
  if (col.mobileLabel != null) {
    if (typeof col.mobileLabel === 'string' && col.mobileLabel.trim() === '') {
      return humanizeColumnKey(col.key);
    }
    return col.mobileLabel;
  }
  return humanizeColumnKey(col.key);
}

function resolveSelectionRowId<T>(
  row: T,
  index: number,
  rowKey: CompactTableProps<T>['rowKey'],
  getRowId: CompactTableSelection<T>['getRowId'],
): string {
  return getRowId?.(row) ?? String(rowKey(row, index));
}

// ── Column Visibility Popover ────────────────────────────────────────────────

function ColumnsIcon({ className = 'h-4 w-4' }: { className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.5} aria-hidden>
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 4v16M15 4v16M3 8h18M3 16h18" />
    </svg>
  );
}

function ColumnVisibilityPopover<T>({
  columns,
  visibleKeys,
  onChange,
}: {
  columns: CompactTableColumn<T>[];
  visibleKeys: string[];
  onChange: (nextKeys: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function handleClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  // All columns that have a meaningful label (skip empty-header action cols without mobileLabel)
  const listableColumns = columns.filter((c) => {
    if (typeof c.header === 'string' && c.header.trim()) return true;
    if (typeof c.mobileLabel === 'string' && c.mobileLabel.trim()) return true;
    return false;
  });
  const hideableColumns = listableColumns.filter((c) => c.hideable !== false);
  if (hideableColumns.length === 0) return null;

  const visibleSet = new Set(visibleKeys);
  const visibleCount = hideableColumns.filter((c) => visibleSet.has(c.key)).length;

  const toggle = (key: string) => {
    const next = visibleSet.has(key)
      ? visibleKeys.filter((k) => k !== key)
      : [...visibleKeys, key];
    onChange(next);
  };

  const columnLabel = (col: CompactTableColumn<T>): string => {
    if (typeof col.header === 'string' && col.header.trim()) return col.header;
    if (typeof col.mobileLabel === 'string' && col.mobileLabel.trim()) return col.mobileLabel;
    return humanizeColumnKey(col.key);
  };

  return (
    <div ref={ref} className="relative inline-flex" data-no-row-click>
      <button
        type="button"
        onClick={() => setOpen((p) => !p)}
        className="inline-flex h-7 items-center gap-1.5 rounded px-2 text-xs text-app-fg-muted transition-colors hover:bg-app-hover hover:text-app-fg"
        title="Displayed columns"
        aria-label="Displayed columns"
      >
        <ColumnsIcon className="h-3.5 w-3.5" />
        <span>Columns</span>
      </button>
      {open && (
        <div className="absolute right-0 top-full z-[100] mt-1 w-56 rounded-md border border-app-border bg-app-elevated shadow-lg">
          <div className="border-b border-app-border px-3 py-2">
            <p className="text-xs font-semibold text-app-fg">Displayed columns</p>
            <p className="text-[11px] text-app-fg-muted">
              {visibleCount} of {hideableColumns.length} selected
            </p>
          </div>
          <div className="max-h-64 overflow-y-auto p-1.5">
            {listableColumns.map((col) => {
              const pinned = col.hideable === false;
              const checked = pinned || visibleSet.has(col.key);
              return (
                <label
                  key={col.key}
                  className={[
                    'flex items-center gap-2.5 rounded px-2.5 py-1.5 text-sm',
                    pinned
                      ? 'text-app-fg-muted cursor-default'
                      : 'text-app-fg cursor-pointer hover:bg-app-hover',
                  ].join(' ')}
                >
                  <Checkbox
                    checked={checked}
                    disabled={pinned}
                    onChange={() => { if (!pinned) toggle(col.key); }}
                  />
                  {columnLabel(col)}
                </label>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * CompactTableActionButton — canonical row actions inside CompactTable cells.
 * For tables outside CompactTable, use `TableActionButton` per CLAUDE.md.
 */
export interface CompactTableActionButtonProps {
  children: ReactNode;
  onClick?: (e?: React.MouseEvent) => void;
  to?: string;
  /** Passed through to Remix `<Link state>` when `to` is set (e.g. return URL for detail pages). */
  state?: LinkProps['state'];
  disabled?: boolean;
  tone?: 'brand' | 'danger' | 'success';
  className?: string;
  /** HTML button type — defaults to `'button'`. */
  type?: 'button' | 'submit' | 'reset';
  /** Tooltip / accessible label. */
  title?: string;
}

const TONE_CLASSES: Record<'brand' | 'danger' | 'success', string> = {
  brand:
    'text-brand-500 hover:text-brand-600 dark:text-brand-400 dark:hover:text-brand-300',
  danger:
    'text-danger-600 hover:text-danger-700 dark:text-danger-400 dark:hover:text-danger-300',
  success:
    'text-success-600 hover:text-success-700 dark:text-success-400 dark:hover:text-success-300',
};

export function CompactTableActionButton({
  children,
  onClick,
  to,
  state,
  disabled = false,
  tone = 'brand',
  className = '',
  type = 'button',
  title,
}: CompactTableActionButtonProps) {
  const toneClass = TONE_CLASSES[tone];
  // Dense text link on desktop; large tap target on mobile only.
  // Do not use `.btn` / `.btn-ghost` — those enforce min-h-9/10 and blow up row height.
  const sharedClass = [
    toneClass,
    'inline-flex items-center font-medium',
    'min-h-10 px-4 py-2 text-sm',
    'md:min-h-0 md:h-auto md:px-0 md:py-0 md:text-xs',
    disabled ? 'opacity-50 pointer-events-none' : '',
    className,
  ]
    .filter(Boolean)
    .join(' ');

  if (to && !disabled) {
    return (
      <Link to={to} state={state} className={sharedClass} title={title}>
        {children}
      </Link>
    );
  }

  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={sharedClass}
      title={title}
    >
      {children}
    </button>
  );
}

export function CompactTable<T>({
  columns,
  rows,
  rowKey,
  rowClassName,
  pagination,
  emptyTitle = 'No data',
  emptyDescription,
  emptyIcon,
  emptyAction,
  emptyState,
  withCard = true,
  className = '',
  loading = false,
  loadingVariant = 'replace',
  caption,
  renderMobileCard,
  selection,
  footer,
  renderRowDetail,
  rowHref,
  rowState,
  columnVisibilityKey,
  toolbarLeading,
  density = 'default',
  scrollX = true,
  stickyHeader = true,
}: CompactTableProps<T>) {
  const navigate = useNavigate();
  const hasRows = rows.length > 0;
  const showOverlay = loading && loadingVariant === 'overlay';
  const cellPad = density === 'dense' ? 'px-2.5 py-0.5' : 'px-3 py-[5px]';
  const headPad = density === 'dense' ? 'px-2.5 py-1' : 'px-3 py-[5px]';
  const selectPad = density === 'dense' ? 'px-1.5 py-0.5' : 'px-2 py-[5px]';

  // ── Column Visibility (self-managed) ─────────────────────────────
  // When `columnVisibilityKey` is provided, the table reads/writes column
  // preferences via the filter-preferences context. All columns default to
  // hideable unless explicitly pinned with `hideable: false`.
  const { prefs: colPrefs, setPagePrefs: setColPagePrefs } = useContext(FilterPrefsContext);
  const hideableColumns = columnVisibilityKey
    ? columns.filter((c) => c.hideable !== false)
    : [];
  const hasColumnToggler = hideableColumns.length > 0;

  // Derive default visible keys from column definitions
  const defaultVisibleKeys = hideableColumns
    .filter((c) => c.defaultVisible !== false)
    .map((c) => c.key);

  // Read saved column prefs from context (saved as exceptions to each
  // column's default, so columns added later show up; see column-visibility-prefs).
  const colSavedRef = useRef(false);
  const [visibleKeys, setVisibleKeysState] = useState<string[]>(() => {
    if (!columnVisibilityKey) return defaultVisibleKeys;
    return resolveVisibleColumnKeys(hideableColumns, colPrefs[columnVisibilityKey]);
  });

  // Sync when context hydrates
  const savedColumnPrefs = columnVisibilityKey ? colPrefs[columnVisibilityKey] : undefined;
  const savedColumnSig = savedColumnPrefs
    ? [savedColumnPrefs[LEGACY_COLUMNS_KEY], savedColumnPrefs[HIDDEN_COLUMNS_KEY], savedColumnPrefs[SHOWN_COLUMNS_KEY]].join('|')
    : '';
  useEffect(() => {
    if (colSavedRef.current || !columnVisibilityKey || !savedColumnPrefs) return;
    setVisibleKeysState(resolveVisibleColumnKeys(hideableColumns, savedColumnPrefs));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedColumnSig, columnVisibilityKey]);

  const handleColumnVisibilityChange = useCallback(
    (nextKeys: string[]) => {
      if (!columnVisibilityKey) return;
      colSavedRef.current = true;
      setVisibleKeysState(nextKeys);
      const merged = withColumnVisibility(colPrefs[columnVisibilityKey], hideableColumns, nextKeys);
      setColPagePrefs(columnVisibilityKey, merged);
      fetch('/api/filter-preferences', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intent: 'upsert', pageKey: columnVisibilityKey, filters: merged }),
      }).catch(() => {});
    },
    [columnVisibilityKey, colPrefs, setColPagePrefs, hideableColumns],
  );

  const visibleKeySet = hasColumnToggler ? new Set(visibleKeys) : null;
  const desktopColumns = visibleKeySet
    ? columns.filter((c) => c.hideable === false || visibleKeySet.has(c.key))
    : columns;
  const colCount = desktopColumns.length + (selection ? 1 : 0);

  const showPaginationFooter =
    pagination &&
    pagination.totalPages >= 1 &&
    (pagination.totalPages > 1 || pagination.showWhenSinglePage);

  const paginationWrapClass = ['mt-3', pagination?.wrapperClassName].filter(Boolean).join(' ');
  const paginationEl =
    pagination && showPaginationFooter ? (
      <div className={[paginationWrapClass, !pagination.wrapperClassName ? 'space-y-2' : ''].filter(Boolean).join(' ')}>
        {pagination.summary ? <div className="text-sm text-app-fg-muted">{pagination.summary}</div> : null}
        <Pagination
          page={pagination.page}
          totalPages={pagination.totalPages}
          pageParam={pagination.pageParam}
          onPageChange={pagination.onPageChange}
          showWhenSinglePage={pagination.showWhenSinglePage ?? false}
          className={pagination.controlsClassName ?? ''}
          pageSizeOptions={pagination.pageSizeOptions}
          pageSize={pagination.pageSize}
          pageSizeParam={pagination.pageSizeParam}
          onPageSizeChange={pagination.onPageSizeChange}
        />
      </div>
    ) : pagination?.summary ? (
      <div className={paginationWrapClass}>
        <div className="text-sm text-app-fg-muted">{pagination.summary}</div>
      </div>
    ) : null;

  if (loading && loadingVariant === 'replace') {
    return (
      <>
        <div className="flex items-center justify-center py-16">
          <Spinner size="lg" />
        </div>
        {paginationEl}
      </>
    );
  }

  if (loading && loadingVariant === 'skeleton') {
    const skeletonCount = Math.min(rows.length || 8, 12);
    return (
      <>
        {/* Desktop skeleton */}
        <div className={['hidden md:block', scrollX ? 'overflow-x-auto' : '', className].filter(Boolean).join(' ')}>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-app-border bg-app-hover">
                {desktopColumns.map((col) => (
                  <th key={col.key} className="px-3 py-2 text-left text-xs font-medium text-app-fg-muted">
                    {typeof col.header === 'string' ? col.header : col.key}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Array.from({ length: skeletonCount }, (_, i) => (
                <tr key={i} className="border-b border-app-border/50">
                  {desktopColumns.map((col) => (
                    <td key={col.key} className="px-3 py-2.5">
                      <div className="h-4 w-3/4 rounded bg-app-hover animate-pulse" />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {/* Mobile skeleton */}
        <div className="md:hidden space-y-2 px-1">
          {Array.from({ length: Math.min(skeletonCount, 6) }, (_, i) => (
            <div key={i} className="rounded-lg border border-app-border bg-app-bg p-3 space-y-2.5">
              <div className="h-4 w-2/3 rounded bg-app-hover animate-pulse" />
              <div className="h-3.5 w-1/2 rounded bg-app-hover animate-pulse" />
              <div className="h-3.5 w-1/3 rounded bg-app-hover animate-pulse" />
            </div>
          ))}
        </div>
        {paginationEl}
      </>
    );
  }

  const emptyInner = (
    <div className="p-4">
      {emptyState ?? (
        <EmptyState
          icon={emptyIcon}
          title={emptyTitle}
          description={emptyDescription}
          action={emptyAction}
          variant="card"
        />
      )}
    </div>
  );

  const emptyWrapped = withCard ? (
    <div className={['list-panel', className].filter(Boolean).join(' ')}>{emptyInner}</div>
  ) : (
    <div className={className}>{emptyInner}</div>
  );

  if (!hasRows) {
    return (
      <>
        {showOverlay ? <TableLoadingOverlay show>{emptyWrapped}</TableLoadingOverlay> : emptyWrapped}
        {paginationEl}
      </>
    );
  }

  const selectableIndices = rows
    .map((row, i) => ({ row, i }))
    .filter(({ row }) => selection?.isSelectable?.(row) !== false);
  const selectableIds = selectableIndices.map(({ row, i }) =>
    resolveSelectionRowId(row, i, rowKey, selection?.getRowId),
  );
  const allSelectableSelected =
    selectableIds.length > 0 && selectableIds.every((id) => selection?.selectedIds.has(id));

  function renderSelectionCell(row: T, index: number): ReactNode {
    if (!selection) return null;
    const id = resolveSelectionRowId(row, index, rowKey, selection.getRowId);
    const canSelect = selection.isSelectable?.(row) !== false;
    if (!canSelect) {
      return <span className="inline-block w-4" aria-hidden />;
    }
    return (
      <Checkbox
        checked={selection.selectedIds.has(id)}
        onChange={(e) => selection.onToggle(id, e.target.checked)}
        aria-label="Select row"
      />
    );
  }

  function renderHeaderSelection(): ReactNode {
    if (!selection?.onToggleAll) return null;
    return (
      <th
        scope="col"
        className={[
          `w-px ${selectPad}`,
          stickyHeader
            ? 'sticky top-[var(--table-sticky-top,var(--header-height))] z-20 bg-app-elevated shadow-[inset_0_-1px_0_0_rgb(var(--app-border))]'
            : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <Checkbox
          checked={allSelectableSelected}
          onChange={(e) => selection.onToggleAll!(e.target.checked)}
          aria-label="Select all rows"
        />
      </th>
    );
  }

  const mobileCards = (
    <div className="space-y-3 bg-app-canvas py-3 md:hidden">
      {rows.map((row, i) => {
        const rowExtra = rowClassName?.(row, i) ?? '';
        const rowSelection = selection ? renderSelectionCell(row, i) : null;
        const helpers: CompactTableMobileCardHelpers<T> = { columns, rowSelection };

        return (
          <article
            key={rowKey(row, i)}
            className={[
              'rounded-xl border border-app-border-strong bg-app-elevated px-3 py-2.5 shadow-card dark:shadow-lg dark:shadow-black/40',
              rowExtra,
            ]
              .filter(Boolean)
              .join(' ')}
          >
            {selection && !renderMobileCard ? (
              <div className="mb-2 flex justify-end border-b border-app-border/80 pb-2">{rowSelection}</div>
            ) : null}
            {renderMobileCard ? (
              renderMobileCard(row, i, helpers)
            ) : (
              <dl className="m-0 divide-y divide-app-border/80">
                {columns.map((col) => {
                  const cellExtra =
                    typeof col.cellClassName === 'function'
                      ? col.cellClassName(row)
                      : col.cellClassName ?? '';
                  const title = col.cellTitle?.(row);
                  const valueUsesTabularNums = (col.align ?? 'left') === 'right' && !col.tight;
                  const align = col.align ?? 'left';
                  const mobileAlign = col.mobileAlign ?? (col.key === 'amount' ? 'left' : align);
                  const valueShellClass = [
                    'min-w-0 w-full overflow-hidden whitespace-nowrap text-ellipsis',
                    mobileAlign === 'right'
                      ? col.tight
                        ? 'flex flex-nowrap justify-end gap-x-2 overflow-x-auto'
                        : 'text-right'
                      : mobileAlign === 'center'
                        ? 'text-center'
                        : 'text-left',
                    valueUsesTabularNums ? 'tabular-nums' : '',
                  ]
                    .filter(Boolean)
                    .join(' ');

                  if (col.mobileShowLabel === false) {
                    /** Headerless mobile row — tight = actions in one horizontal row (scroll if needed). */
                    const mobileHeaderlessShell = [
                      cellExtra,
                      'min-w-0 w-full text-left',
                      col.tight ? 'flex flex-nowrap justify-start gap-x-2 overflow-x-auto' : '',
                    ]
                      .filter(Boolean)
                      .join(' ');
                    return (
                      <div
                        key={col.key}
                        className={[
                          'py-2.5 first:pt-0 last:pb-0',
                          col.className ?? '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                      >
                        <div className={mobileHeaderlessShell} title={title}>
                          {col.render(row, i)}
                        </div>
                      </div>
                    );
                  }

                  const labelRaw = mobileCardFieldLabel(col);
                  const labelForMobile =
                    typeof labelRaw === 'string' ? <span>{labelRaw}:</span> : labelRaw;
                  return (
                    <div
                      key={col.key}
                      className={[
                        'grid grid-cols-[45%_calc(55%-0.75rem)] items-start gap-x-3 py-2.5 first:pt-0 last:pb-0',
                        col.className ?? '',
                      ]
                        .filter(Boolean)
                        .join(' ')}
                    >
                      <dt className="m-0 min-w-0 overflow-hidden pt-0.5 text-left text-mini font-semibold uppercase leading-snug tracking-wide text-app-fg-muted whitespace-nowrap text-ellipsis [&_svg]:inline [&_svg]:h-3.5 [&_svg]:w-3.5 [&_svg]:shrink-0">
                        {labelForMobile}
                      </dt>
                      <dd
                        className="m-0 min-w-0 max-w-full overflow-hidden text-sm text-app-fg"
                        title={title}
                      >
                        <div className={[cellExtra, valueShellClass].filter(Boolean).join(' ')}>
                          {col.render(row, i)}
                        </div>
                      </dd>
                    </div>
                  );
                })}
              </dl>
            )}
          </article>
        );
      })}
    </div>
  );

  const showToolbar = Boolean(toolbarLeading) || hasColumnToggler;

  const desktopTable = (
    <div className="hidden md:block">
      {showToolbar && (
        <div className="relative flex items-center justify-between gap-3 border-b border-app-border bg-app-elevated px-2 py-1">
          <div className="min-w-0 flex-1">{toolbarLeading}</div>
          {hasColumnToggler ? (
            <ColumnVisibilityPopover
              columns={columns}
              visibleKeys={visibleKeys}
              onChange={handleColumnVisibilityChange}
            />
          ) : null}
        </div>
      )}
      {/* `overflow-x-auto` makes this div the scroll container, which pins a
          sticky <thead> to the div (not the page) — so it scrolls off-screen.
          When stickyHeader is on we drop the wrapper: the table sits in page
          flow, sticky pins against the page, and any horizontal overflow of a
          min-width table is handled by the page/card instead. */}
      <div className={scrollX && !stickyHeader ? 'overflow-x-auto' : ''}>
      <table className="w-full text-sm">
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        <thead className="border-b border-app-border bg-app-elevated">
          <tr>
            {renderHeaderSelection()}
            {desktopColumns.map((col) => {
              const alignClass = ALIGN_CLASS[col.align ?? 'left'];
              return (
                <th
                  key={col.key}
                  className={[
                    `${headPad} font-semibold text-xs text-app-fg-muted uppercase tracking-wide whitespace-nowrap`,
                    alignClass,
                    // Sticky header: pin each cell just below the fixed app topbar.
                    // Background lives on the cell (not just <thead>) so rows don't
                    // bleed through, plus a bottom border that scrolls with the pin.
                    stickyHeader
                      ? 'sticky top-[var(--table-sticky-top,var(--header-height))] z-20 bg-app-elevated shadow-[inset_0_-1px_0_0_rgb(var(--app-border))]'
                      : '',
                    col.tight ? 'w-px' : '',
                    col.hideOnMobile ? 'hidden sm:table-cell' : '',
                    col.minWidth ?? '',
                    col.headerClassName ?? '',
                    col.className ?? '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                >
                  {col.header}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="divide-y divide-app-border bg-app-canvas">
          {rows.map((row, i) => {
            const rowExtra = rowClassName?.(row, i) ?? '';
            const detailContent = renderRowDetail?.(row);
            const explicitHref = rowHref?.(row, i);
            // Auto-clickable: if rowHref is provided use it; otherwise the row
            // auto-discovers the first <a> inside it on click. Every row gets
            // the hover treatment so the UX is consistent across all tables.
            const hasExplicitHref = !!explicitHref;
            return (
              <Fragment key={String(rowKey(row, i))}>
                <tr
                  className={[
                    'bg-transparent transition-opacity cursor-pointer hover:opacity-80',
                    rowExtra,
                  ].filter(Boolean).join(' ')}
                  onClick={(e) => {
                    // Don't navigate when clicking interactive elements inside the row
                    const target = e.target as HTMLElement;
                    if (target.closest('a, button, input, select, textarea, [role="button"], [data-no-row-click]')) return;

                    // Explicit rowHref takes precedence
                    if (hasExplicitHref) {
                      const state = rowState?.(row, i);
                      navigate(explicitHref!, state != null ? { state } : undefined);
                      return;
                    }

                    // Auto-discover: find the first <a> with an href in the row
                    const tr = (e.currentTarget as HTMLElement);
                    const firstLink = tr.querySelector('a[href]') as HTMLAnchorElement | null;
                    if (firstLink?.href) {
                      // Use pathname + search to stay within the SPA
                      const url = new URL(firstLink.href, window.location.origin);
                      navigate(url.pathname + url.search);
                    }
                  }}
                >
                  {selection ? (
                    <td className={`${selectPad} align-middle`}>{renderSelectionCell(row, i)}</td>
                  ) : null}
                  {desktopColumns.map((col) => {
                    const alignClass = ALIGN_CLASS[col.align ?? 'left'];
                    const cellExtra =
                      typeof col.cellClassName === 'function'
                        ? col.cellClassName(row)
                        : col.cellClassName ?? '';
                    const title = col.cellTitle?.(row);
                    const cellBody = col.tight
                      ? wrapTightDesktopCellContent(col.render(row, i), col.align)
                      : col.render(row, i);
                    return (
                      <td
                        key={col.key}
                        className={[
                          cellPad,
                          'align-middle',
                          alignClass,
                          col.nowrap || col.tight ? 'whitespace-nowrap' : '',
                          col.hideOnMobile ? 'hidden sm:table-cell' : '',
                          col.minWidth ?? '',
                          cellExtra,
                          col.className ?? '',
                        ]
                          .filter(Boolean)
                          .join(' ')}
                        title={title}
                      >
                        {cellBody}
                      </td>
                    );
                  })}
                </tr>
                {detailContent != null && detailContent !== false ? (
                  <tr className="border-t border-app-border bg-app-hover/40">
                    <td colSpan={colCount} className={`${cellPad} text-sm text-app-fg`}>
                      {detailContent}
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
        {footer ? (
          <tfoot>
            <tr className="border-t border-app-border-strong bg-app-elevated">
              <td colSpan={colCount} className={`${cellPad} text-sm`}>
                {footer}
              </td>
            </tr>
          </tfoot>
        ) : null}
      </table>
      </div>
    </div>
  );

  const body = (
    <>
      {toolbarLeading ? (
        <div className="md:hidden border-b border-app-border bg-app-elevated px-3 py-2">
          {toolbarLeading}
        </div>
      ) : null}
      {mobileCards}
      {desktopTable}
    </>
  );

  // `withCard` chrome is desktop-only — on mobile each row already renders as
  // its own elevated card, so a wrapping card would just double the chrome
  // and waste width (CEO mobile-density directive 2026-05-19).
  // `list-panel` no longer sets `overflow-hidden`, so it is not a vertical
  // scroll container and a sticky <thead> pins to the page as intended. See the
  // `.list-panel` note in tailwind.css. Pages that wrap the table in their own
  // `list-panel` (with `withCard={false}`) get the same behaviour for free.
  const wrapped = withCard ? (
    <div className={['list-panel', className].filter(Boolean).join(' ')}>{body}</div>
  ) : (
    <div className={className}>{body}</div>
  );

  return (
    <>
      {showOverlay ? <TableLoadingOverlay show>{wrapped}</TableLoadingOverlay> : wrapped}
      {paginationEl}
    </>
  );
}
