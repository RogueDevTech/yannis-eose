import { describe, it, expect } from 'vitest';
import { fallbackDeliveryState } from './african-countries';

describe('fallbackDeliveryState', () => {
  it('Nigeria (no form list) → Lagos', () => {
    expect(fallbackDeliveryState({ currencyCode: 'NGN' })).toBe('Lagos');
    expect(fallbackDeliveryState({})).toBe('Lagos');
  });

  it.each([
    ['GHS', 'Greater Accra'],
    ['KES', 'Nairobi'],
    ['TZS', 'Dar es Salaam'],
    ['ZMW', 'Lusaka'],
  ])('%s → %s', (code, state) => {
    expect(fallbackDeliveryState({ currencyCode: code })).toBe(state);
  });

  it("uses the form's own first option when the list is for the order's country", () => {
    expect(
      fallbackDeliveryState({ currencyCode: 'NGN', formStateOptions: [' Abuja (FCT) ', 'Lagos'] }),
    ).toBe('Abuja (FCT)');
    expect(
      fallbackDeliveryState({ currencyCode: 'GHS', formCountry: 'Ghana', formStateOptions: ['Ashanti', 'Greater Accra'] }),
    ).toBe('Ashanti');
  });

  it('a Nigerian form list is not used for a Ghana order (country picker)', () => {
    expect(
      fallbackDeliveryState({ currencyCode: 'GHS', formStateOptions: ['Lagos', 'Rivers'] }),
    ).toBe('Greater Accra');
  });

  it("no currency: the form's country decides", () => {
    expect(fallbackDeliveryState({ formCountry: 'Kenya' })).toBe('Nairobi');
  });

  it('country without a curated list: the form list, else Lagos', () => {
    expect(fallbackDeliveryState({ currencyCode: 'EGP', formStateOptions: ['Cairo'] })).toBe('Cairo');
    expect(fallbackDeliveryState({ currencyCode: 'EGP' })).toBe('Lagos');
  });

  it('ignores blank form options', () => {
    expect(fallbackDeliveryState({ currencyCode: 'NGN', formStateOptions: ['', '  '] })).toBe('Lagos');
  });
});
