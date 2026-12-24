import { formatOrderTimestamp, formatOrderTimestampShort } from '~/lib/format-date';

/**
 * Timestamp cell for order list tables: always one line. Drops the year on
 * laptop widths (below 2xl) so the table fits; hover shows the full value.
 */
export function OrderTimeText({ value }: { value: string | null | undefined }) {
  const full = formatOrderTimestamp(value);
  return (
    <span className="whitespace-nowrap text-app-fg-muted" title={full}>
      <span className="2xl:hidden">{formatOrderTimestampShort(value)}</span>
      <span className="hidden 2xl:inline">{full}</span>
    </span>
  );
}
