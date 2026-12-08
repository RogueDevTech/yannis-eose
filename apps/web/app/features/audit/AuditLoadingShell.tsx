import {
  CompactTable,
  CompactTableActionButton,
  type CompactTableColumn,
} from '~/components/ui/compact-table';
import { DateFilterBar } from '~/components/ui/date-filter-bar';
import { MobileDateFilterRow } from '~/components/ui/mobile-date-filter-row';
import { shellPulsePlaceholderRows, TableCellTextPulse } from '~/components/ui/deferred-skeletons';
import { PageHeader } from '~/components/ui/page-header';
import { PageHeaderMobileTools } from '~/components/ui/page-header-mobile-tools';
import { PageRefreshButton } from '~/components/ui/page-refresh-button';

const AUDIT_SHELL_COLS: CompactTableColumn<{ id: string }>[] = [
  {
    key: 'timestamp',
    header: 'Timestamp',
    nowrap: true,
    render: () => <TableCellTextPulse className="w-[9rem]" />,
  },
  {
    key: 'description',
    header: 'Description',
    render: () => <TableCellTextPulse className="w-[18rem] max-w-[min(28rem,55vw)]" />,
  },
  { key: 'actor', header: 'Actor', nowrap: true, render: () => <TableCellTextPulse className="w-[8rem]" /> },
  {
    key: 'details',
    header: 'Details',
    align: 'right',
    tight: true,
    render: () => <CompactTableActionButton disabled>View</CompactTableActionButton>,
  },
];

/** Global audit log — filters + table pulse. */
export function AuditLoadingShell({
  filters,
}: {
  filters: { tableName: string; actorId: string; startDate: string; endDate: string; periodAllTime: boolean };
}) {
  const rows = shellPulsePlaceholderRows('audit', 8);
  return (
    <div className="space-y-4" aria-busy="true" aria-live="polite">
      <PageHeader
        title="Audit Trail"
        mobileInlineActions
        description="Every change in the app, who made it and when. Nothing here can be edited or deleted."
        actions={
          <PageHeaderMobileTools
            sheetTitle="Actions"
            triggerAriaLabel="Audit toolbar and date range"
            desktop={
              <>
                <PageRefreshButton />
                <DateFilterBar
                    startDate={filters.startDate}
                    endDate={filters.endDate}
                    periodAllTime={filters.periodAllTime} chrome="pill" />
              </>
            }
          />
        }
      />
      <MobileDateFilterRow
        startDate={filters.startDate}
        endDate={filters.endDate}
        periodAllTime={filters.periodAllTime}
      />
      <div className="list-panel">
        <div className="flex flex-wrap items-center gap-3 px-3 py-3 md:px-4">
          <div className="h-9 w-40 rounded-lg border border-app-border bg-app-hover animate-pulse" aria-hidden />
          <div className="h-9 w-40 rounded-lg border border-app-border bg-app-hover animate-pulse" aria-hidden />
        </div>
      </div>
      <div className="list-panel">
        <CompactTable<{ id: string }>
          withCard={false}
          columns={AUDIT_SHELL_COLS}
          rows={rows}
          rowKey={(r) => r.id}
          emptyTitle="Loading…"
          emptyDescription=""
        />
      </div>
    </div>
  );
}
