import { useState, type ReactNode } from 'react';
import { Modal } from '~/components/ui/modal';
import { Button } from '~/components/ui/button';
import { formatOrderTimestamp } from '~/lib/format-date';

/** orders.capture_source for orders sent in by an MB's external form (External Order API). */
export const EXTERNAL_FORM_CAPTURE_SOURCE = 'EXTERNAL_FORM';

function ExternalArrowIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden>
      <path d="M9 3h4v4M13 3L7 9M11 9v4H3V5h4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * Small teal icon marking an order that came from a media buyer's external form
 * (Google Sheet → External Order API). Tapping it opens an info modal saying why.
 * Marketing surfaces only (owner 2026-12-11).
 */
export function ExternalFormTag({
  captureSource,
  orderLabel,
  mediaBuyerName,
  createdAt,
  className = '',
}: {
  captureSource?: string | null;
  /** Order id badge (e.g. YNS-169448), shown under the modal title. */
  orderLabel?: ReactNode;
  mediaBuyerName?: string | null;
  createdAt?: string | null;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (captureSource !== EXTERNAL_FORM_CAPTURE_SOURCE) return null;

  return (
    <>
      <button
        type="button"
        // No focus on press: inside a truncated name a focused button scrolls the name sideways.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        title="External form"
        aria-label="External form: see why"
        className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-teal-500/50 bg-teal-500/15 text-teal-600 hover:bg-teal-500/25 dark:text-teal-400 ${className}`}
      >
        <ExternalArrowIcon className="h-2.5 w-2.5" />
      </button>
      {/* The modal is portalled, but React still bubbles its clicks to the row
          or card (often a <Link>): stop them here so Close never opens the order. */}
      <span className="contents" onClick={(e) => e.stopPropagation()}>
      <Modal open={open} onClose={() => setOpen(false)} maxWidth="max-w-sm" contentClassName="p-5">
        <div className="flex items-center gap-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-teal-500/15 text-teal-600 dark:text-teal-400">
            <ExternalArrowIcon className="h-4 w-4" />
          </span>
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-app-fg">External form</h3>
            {orderLabel ? <div className="text-xs text-app-fg-muted">{orderLabel}</div> : null}
          </div>
        </div>
        <p className="mt-4 text-sm text-app-fg-muted">
          This order came from the media buyer&apos;s own form (Google Sheet), sent in through the External Order API. It did not use our order form.
        </p>
        <div className="mt-3 space-y-2 text-sm">
          <div className="flex justify-between gap-3">
            <span className="text-app-fg-muted">Source</span>
            <span className="text-app-fg">External form (Sheet)</span>
          </div>
          {mediaBuyerName ? (
            <div className="flex justify-between gap-3">
              <span className="text-app-fg-muted">Credited to</span>
              <span className="truncate text-right text-app-fg">{mediaBuyerName}</span>
            </div>
          ) : null}
          {createdAt ? (
            <div className="flex justify-between gap-3">
              <span className="text-app-fg-muted">Received</span>
              <span className="text-app-fg">{formatOrderTimestamp(createdAt)}</span>
            </div>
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
