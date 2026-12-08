/**
 * Pay online rules (owner 2026-12-08). One place, used by every intake path.
 *
 * - Order first, payment after: a customer who chose Pay online and pressed
 *   submit always gets an order (Order Capture, LOCKED). Paystack only adds a
 *   payment link to an order that already exists.
 * - Nothing here ever rejects. When online payment cannot start, the order is a
 *   normal Pay on delivery order and the reason is recorded on its timeline.
 * - An order counts as paid online ONLY when Paystack has confirmed the money
 *   (payment_status = 'PAID'). Anything else is cash on delivery.
 */
import { PAYSTACK_CURRENCY } from './paystack.service';

export type PaymentMethod = 'PAY_ON_DELIVERY' | 'PAY_ONLINE';

/** Online payment status that means Paystack confirmed the money. */
export const PAID_ONLINE = 'PAID';
/** A paid online order whose money went back to the customer. */
export const REFUNDED_ONLINE = 'REFUNDED';

export type OnlinePaymentSkipReason =
  | 'NO_VALID_EMAIL'
  | 'NOT_NAIRA'
  | 'NOT_CONFIGURED'
  | 'PRICE_TO_CHECK'
  | 'NO_VALID_AMOUNT'
  | 'PAYSTACK_REFUSED';

export const ONLINE_PAYMENT_SKIP_TEXT: Record<OnlinePaymentSkipReason, string> = {
  NO_VALID_EMAIL: 'no valid email address was given',
  NOT_NAIRA: 'online payment is only available for naira orders',
  NOT_CONFIGURED: 'online payment is not set up',
  PRICE_TO_CHECK: 'the price must be checked first',
  NO_VALID_AMOUNT: 'the order total does not match its items',
  PAYSTACK_REFUSED: 'Paystack could not start the payment',
};

/** Same rule as the order form and the edge worker: name@domain.tld, 2+ letter ending. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/;

export function isValidPaymentEmail(email: string | null | undefined): boolean {
  return typeof email === 'string' && EMAIL_RE.test(email.trim());
}

/**
 * Before the order is written: can this order start an online payment at all?
 * A refusal here makes it a Pay on delivery order from the start.
 */
export function onlinePaymentPrecheck(input: {
  paymentMethod: PaymentMethod | null | undefined;
  customerEmail: string | null | undefined;
  /** Order currency; missing = the API default, NGN. */
  currencyCode: string | null | undefined;
  paystackConfigured: boolean;
}): { paymentMethod: PaymentMethod; skipReason: OnlinePaymentSkipReason | null } {
  if (input.paymentMethod !== 'PAY_ONLINE') return { paymentMethod: 'PAY_ON_DELIVERY', skipReason: null };
  const currency = (input.currencyCode || PAYSTACK_CURRENCY).toUpperCase();
  if (currency !== PAYSTACK_CURRENCY) return { paymentMethod: 'PAY_ON_DELIVERY', skipReason: 'NOT_NAIRA' };
  if (!input.paystackConfigured) return { paymentMethod: 'PAY_ON_DELIVERY', skipReason: 'NOT_CONFIGURED' };
  if (!isValidPaymentEmail(input.customerEmail)) return { paymentMethod: 'PAY_ON_DELIVERY', skipReason: 'NO_VALID_EMAIL' };
  return { paymentMethod: 'PAY_ONLINE', skipReason: null };
}

/**
 * The amount to charge, in kobo, or null when it cannot be trusted. The order
 * total must be a positive number AND equal the sum of its lines (each line's
 * unit_price is the offer's line total, as everywhere else in orders). Never a
 * default amount.
 */
export function amountToChargeKobo(
  totalAmount: string | number | null | undefined,
  items: Array<{ unitPrice: string | number | null | undefined }>,
): number | null {
  const total = Number(totalAmount);
  if (totalAmount == null || !Number.isFinite(total) || total <= 0) return null;
  const totalKobo = Math.round(total * 100);
  if (items.length > 0) {
    let linesKobo = 0;
    for (const item of items) {
      const line = Number(item.unitPrice);
      if (item.unitPrice == null || !Number.isFinite(line) || line < 0) return null;
      linesKobo += Math.round(line * 100);
    }
    if (linesKobo !== totalKobo) return null;
  }
  return totalKobo;
}
