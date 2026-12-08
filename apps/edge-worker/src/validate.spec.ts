import { describe, expect, it } from 'vitest';
import { validateSubmission } from './validate';

function validPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    campaignId: 'camp-1',
    mediaBuyerId: 'mb-1',
    customerName: 'Ada Obi',
    customerPhone: ' 08031234567 ',
    deliveryAddress: '12 Allen Avenue',
    deliveryState: 'Lagos',
    items: [{ productId: 'prod-1', quantity: 2, unitPrice: 40000, offerLabel: 'Buy 2' }],
    totalAmount: 80000,
    currencyCode: 'ngn',
    sessionId: 'sess-1',
    ...overrides,
  };
}

function expectError(body: unknown, error: string) {
  const r = validateSubmission(body);
  expect(r.valid).toBe(false);
  if (!r.valid) expect(r.error).toBe(error);
}

describe('validateSubmission', () => {
  it('accepts a valid payload and normalises it', () => {
    const r = validateSubmission(validPayload());
    expect(r.valid).toBe(true);
    if (!r.valid) return;
    expect(r.data.customerPhone).toBe('08031234567');
    expect(r.data.items[0]?.unitPrice).toBe('40000');
    expect(r.data.totalAmount).toBe('80000');
    expect(r.data.currencyCode).toBe('NGN');
    expect(r.data.paymentMethod).toBe('PAY_ON_DELIVERY');
    expect(r.data.sessionId).toBe('sess-1');
  });

  it('accepts a non-Nigerian phone within 7-15 digits', () => {
    expect(validateSubmission(validPayload({ customerPhone: '+233 24 123 4567' })).valid).toBe(true);
  });

  it('accepts PAY_ONLINE with a valid email', () => {
    const r = validateSubmission(validPayload({ paymentMethod: 'PAY_ONLINE', customerEmail: ' a@b.co ' }));
    expect(r.valid).toBe(true);
    if (r.valid) expect(r.data.customerEmail).toBe('a@b.co');
  });

  it('keeps only primitive / array custom fields and drops other shapes', () => {
    const r = validateSubmission(
      validPayload({ customFields: { a: 'x', b: 3, c: true, d: [1, 'y'], e: { nested: 1 }, f: null } }),
    );
    expect(r.valid).toBe(true);
    if (r.valid) expect(r.data.customFields).toEqual({ a: 'x', b: 3, c: true, d: ['1', 'y'] });
  });

  it('rejects a missing body', () => {
    expectError(null, 'Request body is required');
    expectError('text', 'Request body is required');
  });

  it('rejects a missing or too-short name', () => {
    expectError(validPayload({ customerName: undefined }), 'Customer name is required (min 2 characters)');
    expectError(validPayload({ customerName: 'A' }), 'Customer name is required (min 2 characters)');
  });

  it('rejects a phone with too few or too many digits', () => {
    expectError(validPayload({ customerPhone: '12345' }), 'Enter a valid phone number.');
    expectError(validPayload({ customerPhone: '1234567890123456' }), 'Enter a valid phone number.');
    expectError(validPayload({ customerPhone: undefined }), 'Enter a valid phone number.');
  });

  it('rejects missing or empty items', () => {
    expectError(validPayload({ items: [] }), 'At least one item is required');
    expectError(validPayload({ items: undefined }), 'At least one item is required');
  });

  it('rejects an item without productId', () => {
    expectError(validPayload({ items: [{ quantity: 1, unitPrice: 1 }] }), 'Each item must have a productId');
  });

  it('rejects an item with a bad quantity', () => {
    expectError(validPayload({ items: [{ productId: 'p', quantity: 0, unitPrice: 1 }] }), 'Each item must have a quantity >= 1');
    expectError(validPayload({ items: [{ productId: 'p', quantity: '1', unitPrice: 1 }] }), 'Each item must have a quantity >= 1');
  });

  it('rejects an item without unitPrice', () => {
    expectError(validPayload({ items: [{ productId: 'p', quantity: 1 }] }), 'Each item must have a unitPrice');
    expectError(validPayload({ items: [{ productId: 'p', quantity: 1, unitPrice: '' }] }), 'Each item must have a unitPrice');
  });

  it('rejects a missing delivery address', () => {
    expectError(validPayload({ deliveryAddress: '   ' }), 'Delivery address is required.');
  });

  it('accepts a missing delivery state (the API fills in the country main state)', () => {
    for (const deliveryState of [undefined, '', '   ']) {
      const result = validateSubmission(validPayload({ deliveryState }));
      expect(result.valid).toBe(true);
    }
  });

  it('PAY_ONLINE without an email is never rejected: it becomes Pay on delivery', () => {
    const r = validateSubmission(validPayload({ paymentMethod: 'PAY_ONLINE' }));
    expect(r.valid).toBe(true);
    if (r.valid) expect(r.data.paymentMethod).toBe('PAY_ON_DELIVERY');
  });

  it('PAY_ONLINE with a bad email is never rejected: it becomes Pay on delivery', () => {
    for (const customerEmail of ['not-an-email', 'john@gmail', 'johngmail.com']) {
      const r = validateSubmission(validPayload({ paymentMethod: 'PAY_ONLINE', customerEmail }));
      expect(r.valid).toBe(true);
      if (r.valid) expect(r.data.paymentMethod).toBe('PAY_ON_DELIVERY');
    }
  });
  it('forwards a real cart id and drops the queued-cart marker (never rejects)', () => {
    const real = '01a00143-ff4c-7609-8d6a-19f5788ee00b';
    const ok = validateSubmission(validPayload({ cartId: real }));
    expect(ok.valid && ok.data.cartId).toBe(real);
    for (const cartId of ['buffered', 'not-a-uuid', '']) {
      const result = validateSubmission(validPayload({ cartId }));
      expect(result.valid).toBe(true);
      if (result.valid) expect(result.data.cartId).toBeUndefined();
    }
  });
});
