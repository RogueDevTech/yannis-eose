/**
 * The graduation stock retry only picks up orders delivered from this moment:
 * the System actor user (migration 0367) went live on prod then. Every earlier
 * graduation stock deduction failed on the missing actor; that stock was
 * corrected by hand and is not backfilled (owner, 2026-12-07). A late
 * graduation (cart or follow-up) of an earlier delivery therefore does not
 * deduct stock again.
 */
export const GRADUATION_STOCK_RETRY_FROM = '2026-12-07T13:00:00Z';

export function stockAlreadyHandledByHand(deliveredAt: Date | string | null | undefined): boolean {
  return deliveredAt != null && new Date(deliveredAt).getTime() < new Date(GRADUATION_STOCK_RETRY_FROM).getTime();
}
