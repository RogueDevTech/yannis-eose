/**
 * What staff see for an order's payment (owner 2026-12-08). Only an order
 * Paystack confirmed as paid is "do not collect cash"; every other order,
 * including a Pay online order that was never paid, is cash on delivery.
 * Same rule as the API (apps/api/src/payments/online-payment.ts).
 */
export type PaymentTone = 'paid' | 'cash' | 'warning';

export function paymentLabel(
  paymentMethod: string | null | undefined,
  paymentStatus: string | null | undefined,
): { text: string; tone: PaymentTone } {
  const status = (paymentStatus ?? '').toUpperCase();
  if (paymentMethod !== 'PAY_ONLINE') return { text: 'Pay on delivery', tone: 'cash' };
  if (status === 'PAID') return { text: 'Paid online: do not collect cash', tone: 'paid' };
  if (status === 'REFUNDED') return { text: 'Online payment refunded: collect cash', tone: 'warning' };
  return { text: 'Online payment not received: collect cash', tone: 'warning' };
}
