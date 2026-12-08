import { describe, expect, it } from 'vitest';
import { compareTone } from './compare-registry';

describe('compareTone', () => {
  it('a rise in revenue or orders is good, a fall bad', () => {
    expect(compareTone('revenue', 'up')).toBe('good');
    expect(compareTone('totalOrders', 'down')).toBe('bad');
  });
  it('a rise in a cost is bad, a fall good', () => {
    expect(compareTone('cpa', 'up')).toBe('bad');
    expect(compareTone('landedCost', 'down')).toBe('good');
  });
  it('spend moves are neither good nor bad', () => {
    expect(compareTone('adSpend', 'up')).toBe('flat');
    expect(compareTone('totalSpend', 'down')).toBe('flat');
  });
  it('no change is flat', () => {
    expect(compareTone('revenue', 'flat')).toBe('flat');
  });
});
