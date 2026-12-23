import { useState } from 'react';
import { useFetcher } from '@remix-run/react';
import { Button } from '~/components/ui/button';
import { ConfirmActionModal } from '~/components/ui/confirm-action-modal';
import { StatusBadge } from '~/components/ui/status-badge';
import { TableActionButton } from '~/components/ui/table-action-button';
import { useFetcherToast } from '~/components/ui/toast';
import { useCloseOnFetcherSuccess } from '~/hooks/useCloseOnFetcherSuccess';
import { useFetcherActionSurface } from '~/hooks/use-fetcher-action-surface';
import { formatRole } from '~/features/users/types';

export interface FinalPayRow {
  staffId: string;
  name: string;
  role: string;
  /** Last working day, YYYY-MM-DD. */
  exitDate: string | null;
  decision: 'APPROVED' | 'DECLINED' | null;
  onPayroll: boolean;
}

type Decision = 'APPROVED' | 'DECLINED';

function lastDayLabel(exitDate: string | null): string {
  if (!exitDate) return 'No last working day on file';
  const label = new Date(`${exitDate.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-NG', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
  return `Last worked ${label}`;
}

/** What the current decision means for this payroll. */
function stateOf(row: FinalPayRow): { label: string; variant: 'success' | 'warning' | 'neutral' } {
  if (row.decision === 'APPROVED') {
    return row.onPayroll
      ? { label: 'Approved', variant: 'success' }
      : { label: 'Approved, re-generate to add', variant: 'warning' };
  }
  if (row.decision === 'DECLINED') return { label: 'Not paid', variant: 'neutral' };
  return { label: 'Needs a decision', variant: 'warning' };
}

/**
 * Final pay of people who left this month. They stay off the payroll until HR
 * approves, and the payroll cannot be marked paid while one is undecided on it.
 */
export function FinalPayPanel({ batchId, rows, canDecide }: { batchId: string; rows: FinalPayRow[]; canDecide: boolean }) {
  const fetcher = useFetcher();
  const surface = useFetcherActionSurface(fetcher);
  const [pending, setPending] = useState<{ decision: Decision; rows: FinalPayRow[] } | null>(null);
  useFetcherToast(fetcher.data, { successMessage: 'Final pay updated' });
  useCloseOnFetcherSuccess(fetcher, () => setPending(null));

  if (rows.length === 0) return null;
  const undecided = rows.filter((r) => !r.decision);
  const approvable = undecided.filter((r) => r.exitDate);
  const who = pending ? (pending.rows.length === 1 ? pending.rows[0]!.name : `${pending.rows.length} people`) : '';

  return (
    <div className="list-panel p-0">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-app-border px-4 py-3">
        <div>
          <h4 className="text-sm font-semibold text-app-fg">Final pay to approve ({undecided.length})</h4>
          <p className="text-xs text-app-fg-muted">These people have left. They are only paid if HR approves.</p>
        </div>
        {canDecide && undecided.length > 1 && (
          <div className="flex gap-2">
            {approvable.length > 0 && (
              <Button type="button" variant="secondary" size="sm" onClick={() => setPending({ decision: 'APPROVED', rows: approvable })}>
                Approve all ({approvable.length})
              </Button>
            )}
            <Button type="button" variant="danger" size="sm" onClick={() => setPending({ decision: 'DECLINED', rows: undecided })}>
              Pay none ({undecided.length})
            </Button>
          </div>
        )}
      </div>
      <ul className="max-h-96 divide-y divide-app-border overflow-y-auto">
        {rows.map((row) => {
          const state = stateOf(row);
          return (
            <li key={row.staffId} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-app-fg">{row.name}</p>
                <p className="text-xs text-app-fg-muted">
                  {formatRole(row.role)} · {lastDayLabel(row.exitDate)}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <StatusBadge status={state.label} label={state.label} variant={state.variant} size="sm" pill />
                {canDecide && row.decision !== 'APPROVED' && row.exitDate && (
                  <TableActionButton variant="success" onClick={() => setPending({ decision: 'APPROVED', rows: [row] })}>
                    Approve
                  </TableActionButton>
                )}
                {canDecide && row.decision !== 'DECLINED' && (
                  <TableActionButton variant="danger" onClick={() => setPending({ decision: 'DECLINED', rows: [row] })}>
                    Do not pay
                  </TableActionButton>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {pending && (
        <ConfirmActionModal
          open
          onClose={() => setPending(null)}
          error={surface.errorMatchingIntent('decideFinalPay')}
          title={pending.decision === 'APPROVED' ? 'Approve final pay' : 'Do not pay'}
          description={
            <p>
              {pending.decision === 'APPROVED' ? (
                <>
                  Pay <strong>{who}</strong> for the days worked this month? Anyone not on this payroll yet is added when
                  you re-generate it.
                </>
              ) : (
                <>
                  Take <strong>{who}</strong> off every unpaid payroll for this month? Their history and past payments stay.
                </>
              )}
            </p>
          }
          confirmLabel={pending.decision === 'APPROVED' ? 'Approve' : 'Do not pay'}
          variant={pending.decision === 'APPROVED' ? 'warning' : 'danger'}
          loading={fetcher.state !== 'idle'}
          onConfirm={() =>
            fetcher.submit(
              {
                intent: 'decideFinalPay',
                batchId,
                decision: pending.decision,
                staffIds: pending.rows.map((r) => r.staffId).join(','),
              },
              { method: 'post' },
            )
          }
        />
      )}
    </div>
  );
}
