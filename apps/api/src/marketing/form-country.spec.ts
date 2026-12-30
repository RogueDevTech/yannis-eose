import { describe, expect, it } from 'vitest';
import { phoneRuleForCountry } from '@yannis/shared';
import { formCountryCurrencyMismatch, resolveFormCountry, withResolvedFormCountry } from './form-country';

const CURRENCIES = [
  { code: 'NGN', countryName: 'Nigeria', isDefault: true },
  { code: 'TZS', countryName: 'Tanzania', isDefault: false },
  { code: 'KES', countryName: 'Kenya', isDefault: false },
];

describe('resolveFormCountry', () => {
  it('uses the saved country first, trimmed', () => {
    expect(resolveFormCountry({ deliveryCountry: ' Ghana ', pinnedCurrency: 'TZS' }, CURRENCIES)).toBe('Ghana');
  });

  it('uses the country of the form currency when no country is saved', () => {
    expect(resolveFormCountry({ pinnedCurrency: 'TZS' }, CURRENCIES)).toBe('Tanzania');
    expect(resolveFormCountry({ deliveryCountry: '  ', pinnedCurrency: 'kes' }, CURRENCIES)).toBe('Kenya');
  });

  it('falls back to the company default country', () => {
    expect(resolveFormCountry(null, CURRENCIES)).toBe('Nigeria');
    expect(resolveFormCountry({ pinnedCurrency: '' }, CURRENCIES)).toBe('Nigeria');
    expect(resolveFormCountry({ pinnedCurrency: 'GHS' }, CURRENCIES)).toBe('Nigeria');
  });

  it('returns undefined, never an empty string, when nothing is known', () => {
    // '' would give the form the permissive international phone rule.
    expect(resolveFormCountry({ deliveryCountry: '' }, [])).toBeUndefined();
  });
});

describe('withResolvedFormCountry', () => {
  it('TANZANIA 2 (Dec 2026): accepts Tanzanian numbers and lists Tanzanian states', () => {
    const out = withResolvedFormCountry(
      { pinnedCurrency: 'TZS', heading: 'x', deliveryStateOptions: ['Lagos', 'Abuja (FCT)', 'Kano'] },
      CURRENCIES,
    )!;
    const pattern = new RegExp(`^${phoneRuleForCountry(out['deliveryCountry'] as string).pattern}$`);
    for (const n of ['0712345678', '0621234567', '+255712345678', '255712345678']) expect(pattern.test(n)).toBe(true);
    expect((out['deliveryStateOptions'] as string[])[0]).toBe('Dar es Salaam');
    expect(out['heading']).toBe('x');
  });

  it('leaves a form with a saved country alone, including its state list', () => {
    const cfg = { deliveryCountry: 'Tanzania', pinnedCurrency: 'TZS', deliveryStateOptions: ['My zone'] };
    expect(withResolvedFormCountry(cfg, [])).toEqual(cfg);
  });

  it('keeps a Nigerian form and its edited state list as they are', () => {
    const cfg = { deliveryStateOptions: ['Lagos', 'My zone'] };
    expect(withResolvedFormCountry(cfg, CURRENCIES)).toEqual({ ...cfg, deliveryCountry: 'Nigeria' });
  });
});

describe('formCountryCurrencyMismatch', () => {
  it('refuses a foreign currency with no country or another country', () => {
    expect(formCountryCurrencyMismatch({ pinnedCurrency: 'TZS' }, CURRENCIES)).toBe(
      'This form sells in TZS but its country is Nigeria. Set Country to Tanzania, then save.',
    );
    expect(formCountryCurrencyMismatch({ pinnedCurrency: 'TZS', deliveryCountry: 'Kenya' }, CURRENCIES)).toContain('Tanzania');
  });

  it('allows matching forms, plain Nigerian forms and unknown currencies', () => {
    expect(formCountryCurrencyMismatch({ pinnedCurrency: 'TZS', deliveryCountry: 'tanzania' }, CURRENCIES)).toBeNull();
    expect(formCountryCurrencyMismatch({ pinnedCurrency: 'NGN' }, CURRENCIES)).toBeNull();
    expect(formCountryCurrencyMismatch({}, CURRENCIES)).toBeNull();
    expect(formCountryCurrencyMismatch({ pinnedCurrency: 'GHS' }, CURRENCIES)).toBeNull();
  });
});
