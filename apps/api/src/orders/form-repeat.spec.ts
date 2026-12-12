import { describe, expect, it } from 'vitest';
import { itemsSignature, sameMoney } from './form-repeat';

describe('itemsSignature', () => {
  it('ignores line order and numeric type', () => {
    expect(itemsSignature([{ productId: 'b', quantity: 2 }, { productId: 'a', quantity: '1' }])).toBe(
      itemsSignature([{ productId: 'a', quantity: 1 }, { productId: 'b', quantity: '2' }]),
    );
  });
  it('differs when the quantity differs (a second order, not a double tap)', () => {
    expect(itemsSignature([{ productId: 'a', quantity: 1 }])).not.toBe(itemsSignature([{ productId: 'a', quantity: 3 }]));
  });
  it('differs when a product is added', () => {
    expect(itemsSignature([{ productId: 'a', quantity: 1 }])).not.toBe(
      itemsSignature([{ productId: 'a', quantity: 1 }, { productId: 'b', quantity: 1 }]),
    );
  });
});

describe('sameMoney', () => {
  it('compares to the kobo', () => {
    expect(sameMoney('30000.00', 30000)).toBe(true);
    expect(sameMoney('30000.00', 30000.004)).toBe(true);
    expect(sameMoney('30000.00', 45000)).toBe(false);
  });
  it('treats a missing amount as the same', () => {
    expect(sameMoney(null, 30000)).toBe(true);
    expect(sameMoney('30000', undefined)).toBe(true);
  });
});
