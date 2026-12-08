import { describe, it, expect } from 'vitest';
import { paymentLabel } from './payment-label';

describe('paymentLabel: only a confirmed online payment means "do not collect cash"', () => {
  it('paid online', () => {
    expect(paymentLabel('PAY_ONLINE', 'PAID')).toEqual({ text: 'Paid online: do not collect cash', tone: 'paid' });
  });
  it('chose Pay online but never paid: collect cash', () => {
    expect(paymentLabel('PAY_ONLINE', 'PENDING').text).toBe('Online payment not received: collect cash');
    expect(paymentLabel('PAY_ONLINE', null).tone).toBe('warning');
  });
  it('refunded: collect cash', () => {
    expect(paymentLabel('PAY_ONLINE', 'REFUNDED').text).toBe('Online payment refunded: collect cash');
  });
  it('pay on delivery', () => {
    expect(paymentLabel('PAY_ON_DELIVERY', null)).toEqual({ text: 'Pay on delivery', tone: 'cash' });
    expect(paymentLabel(null, 'PAID').text).toBe('Pay on delivery');
  });
});
