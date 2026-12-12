import { describe, expect, it } from 'vitest';
import { matchProduct, productKey } from './product-match';

const products = [
  { id: '1', name: 'Arjuna Lasuna' },
  { id: '2', name: 'Brahmi Shakti' },
  { id: '3', name: 'Prostate Care Tea' },
  { id: '4', name: 'Prostate Care Capsules' },
];

describe('matchProduct', () => {
  it('ignores case, spaces and punctuation', () => {
    expect(productKey('Arjuna-Lasuna')).toBe('arjunalasuna');
    expect(matchProduct('Arjuna-Lasuna', products)?.id).toBe('1');
    expect(matchProduct('  brahmi   SHAKTI ', products)?.id).toBe('2');
  });
  it('takes the one product whose name contains the sent name, or is contained in it', () => {
    expect(matchProduct('Arjuna-Lasuna Capsules', products)?.id).toBe('1');
    expect(matchProduct('Brahmi', products)?.id).toBe('2');
  });
  it('never guesses between two products', () => {
    expect(matchProduct('Prostate Care', products)).toBeNull();
  });
  it('no match for unknown or too-short names', () => {
    expect(matchProduct('Moringa', products)).toBeNull();
    expect(matchProduct('ab', products)).toBeNull();
  });

  it('prod case 2026-12-12: Arjuna-Lasuna is ARJUNA AND LASUNA, not ARJUNA or LASUNA', () => {
    const prod = [
      { id: 'a', name: 'ARJUNA' },
      { id: 'al', name: 'ARJUNA AND LASUNA' },
      { id: 'l', name: 'LASUNA' },
    ];
    expect(matchProduct('Arjuna-Lasuna', prod)?.id).toBe('al');
    expect(matchProduct('Arjuna & Lasuna', prod)?.id).toBe('al');
    expect(matchProduct('Arjuna', prod)?.id).toBe('a');
    expect(matchProduct('Lasuna', prod)?.id).toBe('l');
    expect(productKey('Sand Andiroba')).toBe('sandandiroba');
  });
});
