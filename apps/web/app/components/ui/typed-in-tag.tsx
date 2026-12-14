import { useEffect, useState, type ReactNode } from 'react';
import { useFetcher } from '@remix-run/react';
import { Modal } from '~/components/ui/modal';
import { Button } from '~/components/ui/button';
import { formatOrderTimestamp } from '~/lib/format-date';

/** A browser that ordered for this many different customers is someone typing orders in. */
export const TYPED_IN_MIN_CUSTOMERS = 3;

export interface TypedInDetails {
  customers: number;
  orders: number;
  firstOrderAt: string | null;
  lastOrderAt: string | null;
  within2Min: number;
  shortestGapSeconds: number | null;
  forms: number;
  mediaBuyers: number;
  device: string | null;
  /** External form with the tracking script: typing signals over this device's rows. */
  external?: {
    rows: number;
    medianFillSeconds: number | null;
    pastedRows: number;
    noTypingRows: number;
    maxTries: number | null;
    deviceSubmits: number | null;
  } | null;
}

function KeyboardIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8} aria-hidden>
      <rect x="1.5" y="4" width="13" height="8" rx="1.5" />
      <path d="M4 6.5h.01M6.5 6.5h.01M9 6.5h.01M11.5 6.5h.01M5 9.5h6" strokeLinecap="round" />
    </svg>
  );
}

function formatGap(seconds: number | null): string {
  if (seconds == null) return '-';
  if (seconds < 60) return `${seconds} seconds`;
  const m = Math.round(seconds / 60);
  return m < 60 ? `${m} min` : `${Math.round(m / 60)} h`;
}

function Row({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="flex justify-between gap-3">
      <span className="text-app-fg-muted">{label}</span>
      <span className="text-right text-app-fg">{value}</span>
    </div>
  );
}

/**
 * Small red icon (owner 2026-12-11) on an order submitted from a browser that
 * also ordered for other customers (typedInCustomers >= TYPED_IN_MIN_CUSTOMERS):
 * someone typing orders into the form, not the customer. Works for our form
 * and for an external form that runs our tracking script. Tapping it opens an
 * info modal with what that device did. A flag only: nothing is blocked.
 */
export function TypedInTag({
  orderId,
  typedInCustomers,
  orderLabel,
  className = '',
}: {
  orderId: string;
  typedInCustomers?: number | null;
  orderLabel?: ReactNode;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const fetcher = useFetcher<{ details: TypedInDetails | null; error: string | null }>();
  useEffect(() => {
    if (open && fetcher.state === 'idle' && !fetcher.data) {
      fetcher.load(`/api/order-typed-in?orderId=${encodeURIComponent(orderId)}`);
    }
  }, [open, fetcher, orderId]);
  if ((typedInCustomers ?? 0) < TYPED_IN_MIN_CUSTOMERS) return null;
  const d = fetcher.data?.details ?? null;

  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        title="Typed in"
        aria-label="Typed in: see why"
        className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-danger-500/50 bg-danger-500/15 text-danger-600 hover:bg-danger-500/25 dark:text-danger-400 ${className}`}
      >
        <KeyboardIcon className="h-2.5 w-2.5" />
      </button>
      {/* Portalled modal: stop its clicks bubbling to the row or card link. */}
      <span className="contents" onClick={(e) => e.stopPropagation()}>
        <Modal open={open} onClose={() => setOpen(false)} maxWidth="max-w-sm" contentClassName="p-5">
          <div className="flex items-center gap-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-danger-500/15 text-danger-600 dark:text-danger-400">
              <KeyboardIcon className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <h3 className="text-base font-semibold text-app-fg">Typed in</h3>
              {orderLabel ? <div className="text-xs text-app-fg-muted">{orderLabel}</div> : null}
            </div>
          </div>
          <p className="mt-4 text-sm text-app-fg-muted">
            This order was submitted from a device that also placed orders for {typedInCustomers} different customers.
            A customer orders from their own phone, so someone most likely typed this order into the form.
          </p>
          <div className="mt-3 space-y-2 text-sm">
            {fetcher.state !== 'idle' && !d ? (
              <p className="text-app-fg-muted">Loading details...</p>
            ) : d ? (
              <>
                <Row label="Device" value={d.device ?? 'Unknown'} />
                <Row label="Different customers" value={d.customers} />
                <Row label="Orders from this device" value={d.orders} />
                <Row label="Within 2 min of the last one" value={d.within2Min} />
                <Row label="Shortest gap between orders" value={formatGap(d.shortestGapSeconds)} />
                {d.forms > 0 ? <Row label="Forms used" value={d.forms} /> : null}
                {d.mediaBuyers > 1 ? <Row label="Media buyers credited" value={d.mediaBuyers} /> : null}
                <Row label="First order" value={formatOrderTimestamp(d.firstOrderAt)} />
                <Row label="Last order" value={formatOrderTimestamp(d.lastOrderAt)} />
                {d.external ? (
                  <>
                    <p className="pt-2 text-xs font-semibold uppercase tracking-wide text-app-fg-muted">External form</p>
                    <Row label="Usual time to fill the form" value={formatGap(d.external.medianFillSeconds)} />
                    <Row label="Orders with pasted details" value={`${d.external.pastedRows} of ${d.external.rows}`} />
                    {d.external.noTypingRows > 0 ? (
                      <Row label="Orders with no typing at all" value={`${d.external.noTypingRows} of ${d.external.rows}`} />
                    ) : null}
                    {d.external.maxTries != null ? <Row label="Most submit presses for one order" value={d.external.maxTries} /> : null}
                    {d.external.deviceSubmits != null ? <Row label="Submits from this browser" value={d.external.deviceSubmits} /> : null}
                  </>
                ) : null}
                <p className="pt-1 text-xs text-app-fg-muted">Counted over 30 days either side of this order.</p>
              </>
            ) : fetcher.data?.error ? (
              <p className="text-danger-600 dark:text-danger-400">{fetcher.data.error}</p>
            ) : null}
          </div>
          <div className="mt-5 flex justify-end border-t border-app-border pt-4">
            <Button size="sm" variant="secondary" onClick={() => setOpen(false)}>
              Close
            </Button>
          </div>
        </Modal>
      </span>
    </>
  );
}
