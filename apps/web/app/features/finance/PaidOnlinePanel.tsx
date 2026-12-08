import { useMemo, useState } from 'react';
import { Link, useFetcher } from '@remix-run/react';
import { useCloseOnFetcherSuccess } from '~/hooks/useCloseOnFetcherSuccess';
import { useFetcherActionSurface, ModalFetcherInlineError } from '~/hooks/use-fetcher-action-surface';
import { useFetcherToast } from '~/components/ui/toast';
import { Button } from '~/components/ui/button';
import { Modal } from '~/components/ui/modal';
import { EmptyState } from '~/components/ui/empty-state';
import { formatOrderNumber } from '@yannis/shared';
import { formatNaira } from '~/lib/format-amount';
import { useActiveCompanyOrderPrefix } from '~/contexts/branches-catalog-context';

/**
 * Cash Remittances > Paid online (owner 2026-12-08).
 *
 * Delivered orders the customer paid through Paystack. The 3PL collected no
 * cash, so they never go on a cash remittance batch. Finance checks Paystack
 * received the money, then confirms: the order becomes REMITTED. The API
 * re-checks each payment with Paystack before settling it.
 */
export interface PaidOnlineOrder {
  id: string;
  orderNumber: number | null;
  customerName: string | null;
  totalAmount: string | null;
  deliveredAt: string | null;
  paymentReference: string | null;
  valueHoldPending: boolean;
  locationName: string | null;
}

type ConfirmResult = {
  success?: boolean;
  error?: string;
  confirmed?: number;
  notConfirmed?: Array<{ orderNumber: number | null; reason: string }>;
};

const deliveredOn = (d: string | null) =>
  d ? new Date(d).toLocaleDateString('en-NG', { day: 'numeric', month: 'short', year: 'numeric' }) : '';

export function PaidOnlinePanel({
  orders,
  total,
  totalAmount,
  canConfirm,
}: {
  orders: PaidOnlineOrder[];
  total: number;
  totalAmount: string;
  canConfirm: boolean;
}) {
  const fetcher = useFetcher<ConfirmResult>();
  const companyPrefix = useActiveCompanyOrderPrefix();
  const orderRef = (n: number | null) => (n != null ? formatOrderNumber(n, companyPrefix) : 'Order');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState(false);
  const { errorMatchingIntent } = useFetcherActionSurface(fetcher);
  const result = fetcher.data;
  useFetcherToast(result, {
    skipErrorToast: open,
    successMessage:
      result?.confirmed != null
        ? `${result.confirmed} order${result.confirmed === 1 ? '' : 's'} marked as remitted`
        : undefined,
  });
  useCloseOnFetcherSuccess(fetcher, () => {
    setOpen(false);
    setSelected(new Set());
  });
  const saving = fetcher.state !== 'idle';

  const selectable = useMemo(() => orders.filter((o) => !o.valueHoldPending), [orders]);
  const selectedOrders = orders.filter((o) => selected.has(o.id));
  const selectedAmount = selectedOrders.reduce((sum, o) => sum + Number(o.totalAmount ?? 0), 0);
  const allSelected = selectable.length > 0 && selectable.every((o) => selected.has(o.id));

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(selectable.map((o) => o.id)));

  const notConfirmed = result?.success ? (result.notConfirmed ?? []) : [];

  if (orders.length === 0) {
    return (
      <div className="list-panel">
        <EmptyState
          title="No paid online orders to confirm"
          description="Delivered orders paid through Paystack show here for finance to confirm."
          variant="inline"
        />
      </div>
    );
  }

  return (
    <div className="list-panel">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-app-border px-3 py-2.5 sm:px-4">
        <p className="text-sm text-app-fg-muted">
          <span className="font-semibold text-app-fg tabular-nums">{total}</span> paid online,{' '}
          <span className="font-semibold text-app-fg tabular-nums">{formatNaira(Number(totalAmount))}</span>. Check
          Paystack received the money, then confirm.
        </p>
        {canConfirm && (
          <Button type="button" size="sm" disabled={selected.size === 0 || saving} onClick={() => setOpen(true)}>
            Confirm received{selected.size > 0 ? ` (${selected.size})` : ''}
          </Button>
        )}
      </div>

      {notConfirmed.length > 0 && (
        <div className="border-b border-warning-300 bg-warning-50 px-3 py-2 text-sm text-warning-900 dark:border-warning-700/60 dark:bg-warning-900/20 dark:text-warning-100 sm:px-4">
          <p className="font-semibold">Not confirmed ({notConfirmed.length})</p>
          <ul className="mt-1 space-y-0.5">
            {notConfirmed.map((n, i) => (
              <li key={i}>
                {orderRef(n.orderNumber)}: {n.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Mobile: the whole card toggles selection. */}
      <ul className="divide-y divide-app-border md:hidden">
        {orders.map((o) => {
          const disabled = !canConfirm || o.valueHoldPending;
          return (
            <li key={o.id}>
              <button
                type="button"
                disabled={disabled}
                onClick={() => toggle(o.id)}
                aria-pressed={selected.has(o.id)}
                className={`flex w-full items-start gap-3 px-3 py-2.5 text-left ${selected.has(o.id) ? 'bg-primary-50 dark:bg-primary-900/20' : ''}`}
              >
                {canConfirm && (
                  <input
                    type="checkbox"
                    readOnly
                    tabIndex={-1}
                    checked={selected.has(o.id)}
                    disabled={disabled}
                    className="mt-1 h-4 w-4 shrink-0"
                  />
                )}
                <span className="min-w-0 flex-1">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="truncate font-medium text-app-fg">{o.customerName ?? orderRef(o.orderNumber)}</span>
                    <span className="shrink-0 font-semibold tabular-nums text-app-fg">
                      {formatNaira(Number(o.totalAmount ?? 0))}
                    </span>
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-app-fg-muted">
                    {orderRef(o.orderNumber)} · {deliveredOn(o.deliveredAt)}
                    {o.valueHoldPending ? ' · price on hold' : ''}
                  </span>
                  <span className="block truncate text-xs text-app-fg-muted">Ref {o.paymentReference ?? `order-${o.id}`}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>

      {/* Desktop */}
      <div className="hidden overflow-x-auto md:block">
        <table className="w-full text-sm">
          <thead className="bg-app-hover/50 text-left text-xs font-medium uppercase tracking-wide text-app-fg-muted">
            <tr>
              {canConfirm && (
                <th className="w-10 px-4 py-2">
                  <input type="checkbox" aria-label="Select all" checked={allSelected} onChange={toggleAll} className="h-4 w-4" />
                </th>
              )}
              <th className="px-4 py-2">Order</th>
              <th className="px-4 py-2">Customer</th>
              <th className="px-4 py-2">Delivered</th>
              <th className="px-4 py-2">3PL</th>
              <th className="px-4 py-2">Paystack reference</th>
              <th className="px-4 py-2 text-right">Paid</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-app-border">
            {orders.map((o) => (
              <tr key={o.id} className={selected.has(o.id) ? 'bg-primary-50 dark:bg-primary-900/20' : ''}>
                {canConfirm && (
                  <td className="px-4 py-2">
                    <input
                      type="checkbox"
                      aria-label={`Select ${orderRef(o.orderNumber)}`}
                      checked={selected.has(o.id)}
                      disabled={o.valueHoldPending}
                      onChange={() => toggle(o.id)}
                      className="h-4 w-4"
                    />
                  </td>
                )}
                <td className="px-4 py-2 whitespace-nowrap">
                  <Link to={`/admin/orders/${o.id}`} className="font-medium text-primary-700 hover:underline dark:text-primary-300">
                    {orderRef(o.orderNumber)}
                  </Link>
                  {o.valueHoldPending ? <span className="ml-2 text-xs text-warning-700">Price on hold</span> : null}
                </td>
                <td className="px-4 py-2">{o.customerName}</td>
                <td className="px-4 py-2 whitespace-nowrap">{deliveredOn(o.deliveredAt)}</td>
                <td className="px-4 py-2">{o.locationName ?? ''}</td>
                <td className="px-4 py-2 font-mono text-xs">{o.paymentReference ?? `order-${o.id}`}</td>
                <td className="px-4 py-2 text-right font-semibold tabular-nums">{formatNaira(Number(o.totalAmount ?? 0))}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {open && (
        <Modal open onClose={() => setOpen(false)} maxWidth="max-w-md" contentClassName="p-0">
          <fetcher.Form method="post" className="space-y-4 p-6">
            <input type="hidden" name="intent" value="confirmOnlinePayments" />
            <input type="hidden" name="orderIds" value={JSON.stringify([...selected])} />
            <h2 className="text-lg font-semibold text-app-fg">Confirm Paystack received the money?</h2>
            <p className="text-sm text-app-fg-muted">
              {selected.size} order{selected.size === 1 ? '' : 's'}, {formatNaira(selectedAmount)}. Only confirm after
              you have seen these payments in Paystack. They will be marked as remitted. The system also re-checks each
              payment with Paystack and skips any it cannot confirm.
            </p>
            <ModalFetcherInlineError message={errorMatchingIntent('confirmOnlinePayments')} />
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={saving}>
                Cancel
              </Button>
              <Button type="submit" disabled={saving}>
                Confirm received
              </Button>
            </div>
          </fetcher.Form>
        </Modal>
      )}
    </div>
  );
}
