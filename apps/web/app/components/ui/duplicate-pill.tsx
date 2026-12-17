/**
 * Duplicate / Cross-funnel pill on order list rows (CEO 2026-12-11: "Accept /
 * catch all first. Flag. Delete."). Every submit becomes an order so the MB
 * sees it arrive; repeats are tagged here for everyone (MB, CS, admin), the
 * clean-up (every 2 hours) deletes the early-stage ones, and they then show in
 * Cross-funnel. Test orders get the Test pill instead.
 *
 * Label: "Cross-funnel" when the original order belongs to another MB,
 * otherwise "Duplicate".
 */
export function showDuplicatePill(order: {
  status: string;
  isDuplicate?: string | null;
  customerName?: string | null;
}): boolean {
  if (/\btest\b/i.test(order.customerName?.trim() ?? '')) return false;
  if (order.isDuplicate === 'FLAGGED') return true;
  return order.status === 'DELETED' && !!order.isDuplicate;
}

export function DuplicatePill({
  order,
  className = '',
}: {
  order: {
    status: string;
    isDuplicate?: string | null;
    customerName?: string | null;
    mediaBuyerId?: string | null;
    duplicateOfMediaBuyerId?: string | null;
  };
  className?: string;
}) {
  if (!showDuplicatePill(order)) return null;
  const crossFunnel =
    !!order.duplicateOfMediaBuyerId && !!order.mediaBuyerId && order.duplicateOfMediaBuyerId !== order.mediaBuyerId;
  const title =
    order.status === 'DELETED'
      ? 'Removed by the duplicate clean-up. See it in Cross-funnel.'
      : crossFunnel
        ? 'Same customer and product as another media buyer’s order. The clean-up (every 2 hours) removes early-stage repeats; they then show in Cross-funnel.'
        : 'Same customer and product as an earlier order. The clean-up (every 2 hours) removes early-stage repeats; they then show in Cross-funnel.';
  const tone = crossFunnel
    ? 'border-danger-300 bg-danger-50 text-danger-600 dark:border-danger-700 dark:bg-danger-900/30 dark:text-danger-400'
    : 'border-warning-300 bg-warning-50 text-warning-700 dark:border-warning-700 dark:bg-warning-900/30 dark:text-warning-400';
  return (
    <span
      title={title}
      className={`inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-micro font-semibold uppercase tracking-wide ${tone} ${className}`}
    >
      {crossFunnel ? 'Cross-funnel' : 'Duplicate'}
    </span>
  );
}
