import { describe, expect, it } from 'vitest';
import { resolveVisibleColumnKeys, withColumnVisibility } from './column-visibility-prefs';

const cols = [
  { key: 'customer' },
  { key: 'mediaBuyer' },
  { key: 'amount' },
  { key: 'notes', defaultVisible: false },
];

describe('column visibility prefs', () => {
  it('shows defaults when nothing is saved', () => {
    expect(resolveVisibleColumnKeys(cols, undefined)).toEqual(['customer', 'mediaBuyer', 'amount']);
    expect(resolveVisibleColumnKeys(cols, { status: 'CONFIRMED' })).toEqual(['customer', 'mediaBuyer', 'amount']);
  });

  it('a column added after the user saved is shown', () => {
    const saved = withColumnVisibility({}, cols, ['customer', 'mediaBuyer']); // hid amount
    const withPhone = [...cols, { key: 'phone' }];
    expect(resolveVisibleColumnKeys(withPhone, saved)).toEqual(['customer', 'mediaBuyer', 'phone']);
  });

  it('keeps a default-off column the user switched on', () => {
    const saved = withColumnVisibility({}, cols, ['customer', 'mediaBuyer', 'amount', 'notes']);
    expect(saved._shownColumns).toBe('notes');
    expect(resolveVisibleColumnKeys(cols, saved)).toEqual(['customer', 'mediaBuyer', 'amount', 'notes']);
  });

  it('reads the old _columns list, and drops it on the next save keeping filters', () => {
    const legacy = { _columns: 'customer,amount', status: 'CONFIRMED' };
    expect(resolveVisibleColumnKeys(cols, legacy)).toEqual(['customer', 'amount']);
    const saved = withColumnVisibility(legacy, cols, ['customer', 'amount']);
    expect(saved).toEqual({ status: 'CONFIRMED', _hiddenColumns: 'mediaBuyer', _shownColumns: '' });
  });

  it('empty new keys mean defaults, never the old list', () => {
    expect(resolveVisibleColumnKeys(cols, { _hiddenColumns: '', _shownColumns: '' })).toEqual([
      'customer',
      'mediaBuyer',
      'amount',
    ]);
  });
});
