import { describe, expect, it } from 'vitest';
import { phoneTailHash } from './external-orders.service';

describe('phoneTailHash (tracking script beacon ↔ Sheet row match)', () => {
  it('matches with or without the leading 0 or country code', () => {
    const h = phoneTailHash('8099990002');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(phoneTailHash('08099990002')).toBe(h);
    expect(phoneTailHash('+234 809 999 0002')).toBe(h);
  });
  it('differs for another number and refuses too-short input', () => {
    expect(phoneTailHash('08099990003')).not.toBe(phoneTailHash('08099990002'));
    expect(phoneTailHash('12345')).toBeNull();
  });
});
