import { describe, expect, it } from 'vitest';
import { buildSpendCountryPlacer, shiftDay, type OrderDayRow, type SpendDayRow } from './ad-spend-country';

const MB = 'mb-1';
const CO = 'company-1';
const spend = (over: Partial<SpendDayRow> = {}): SpendDayRow => ({
  mediaBuyerId: MB, groupId: CO, day: '2026-12-20', formCurrency: null, total: 1000, ...over,
});
const orders = (day: string, currencyCode: string, n: number, over: Partial<OrderDayRow> = {}): OrderDayRow => ({
  mediaBuyerId: MB, groupId: CO, day, currencyCode, orders: n, ...over,
});
const place = (rows: OrderDayRow[], code: string, row = spend()) =>
  buildSpendCountryPlacer(rows, new Map([[CO, 'NGN']]), code)(row);

describe('ad spend by country', () => {
  it('form spend goes wholly to the form country, whatever the orders say', () => {
    const rows = [orders('2026-12-20', 'NGN', 5)];
    expect(place(rows, 'ZMW', spend({ formCurrency: 'ZMW' }))).toBe(1000);
    expect(place(rows, 'NGN', spend({ formCurrency: 'ZMW' }))).toBe(0);
  });

  it('a one-country day is exact', () => {
    const rows = [orders('2026-12-20', 'NGN', 5), orders('2026-12-19', 'KES', 50)];
    expect(place(rows, 'NGN')).toBe(1000);
    expect(place(rows, 'KES')).toBe(0);
  });

  it('a mixed day splits by order share and adds back up to the total', () => {
    const rows = [orders('2026-12-20', 'NGN', 3), orders('2026-12-20', 'KES', 1)];
    expect(place(rows, 'NGN')).toBe(750);
    expect(place(rows, 'KES')).toBe(250);
  });

  it('no orders that day: uses the 30 days before, never later or older days', () => {
    const rows = [
      orders('2026-12-10', 'KES', 1),
      orders('2026-12-21', 'NGN', 99),
      orders('2026-11-01', 'NGN', 99),
    ];
    expect(place(rows, 'KES')).toBe(1000);
    expect(place(rows, 'NGN')).toBe(0);
  });

  it('no orders at all: the company base country', () => {
    expect(place([], 'NGN')).toBe(1000);
    expect(place([], 'KES')).toBe(0);
  });

  it('ignores another buyer and another company', () => {
    const rows = [
      orders('2026-12-20', 'KES', 9, { mediaBuyerId: 'mb-2' }),
      orders('2026-12-20', 'KES', 9, { groupId: 'company-2' }),
    ];
    expect(place(rows, 'KES')).toBe(0);
  });

  it('shiftDay crosses a year', () => {
    expect(shiftDay('2027-01-01', -1)).toBe('2026-12-31');
  });
});
