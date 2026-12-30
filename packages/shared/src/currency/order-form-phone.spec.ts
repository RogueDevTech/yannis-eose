import { describe, expect, it } from 'vitest';
import { COUNTRY_NUMBER_SPECS, COUNTRY_PHONE_RULES, orderFormPhonePatternForCountry } from './african-countries';
import { hasForeignDialCode, toInternationalPhone } from './phone-format';

const accepts = (country: string, value: string) =>
  new RegExp(`^${orderFormPhonePatternForCountry(country)}$`).test(value);

describe('order form phone pattern: the number of digits is the only restriction', () => {
  it.each([
    ['0712345678', 'local'],
    ['0812345678', 'unusual start'],
    ['+255712345678', 'country code'],
    ['255712345678', 'country code, no +'],
    ['+254712345678', 'Kenyan number'],
    ['+2348031234567', 'Nigerian number'],
    ['+447911123456', 'country we do not list'],
  ])('Tanzania accepts %s (%s)', (v) => expect(accepts('Tanzania', v)).toBe(true));

  it.each([
    ['071234567', 'one digit short'],
    ['07123456789', 'one digit long'],
    ['0712345678999', '13 digits'],
    ['+25571234567', 'country code, one short'],
    ['+2557123456789', 'country code, one long'],
    ['+25471234567', 'Kenyan, one short'],
    ['+2547123456789', 'Kenyan, one long'],
    ['', 'empty'],
    ['abcdefghij', 'letters'],
  ])('Tanzania refuses %s (%s)', (v) => expect(accepts('Tanzania', v)).toBe(false));

  it('Nigeria counts 11 local digits', () => {
    expect(accepts('Nigeria', '08031234567')).toBe(true);
    expect(accepts('Nigeria', '01234567890')).toBe(true);
    expect(accepts('Nigeria', '0803123456')).toBe(false);
    expect(accepts('Nigeria', '080312345678')).toBe(false);
  });

  it('never refuses a number the old rule accepted, in any country', () => {
    for (const [country, spec] of Object.entries(COUNTRY_NUMBER_SPECS)) {
      const old = new RegExp(`^${COUNTRY_PHONE_RULES[country]!.pattern}$`);
      for (const p of spec.prefixes) {
        const national = p + '1234567890'.slice(0, spec.len - p.length);
        for (const v of [`0${national}`, `+${spec.dial}${national}`, `${spec.dial}${national}`]) {
          expect(old.test(v)).toBe(true);
          expect(accepts(country, v), `${country} ${v}`).toBe(true);
        }
      }
    }
  });

  it('stays permissive for a country we do not list', () => {
    expect(accepts('Atlantis', '12345678')).toBe(true);
  });

  // Same expression as OrdersService's `prefixMismatch` (the "Check number" note).
  const csSeesCheckNumber = (v: string, currency: string) => {
    const intl = toInternationalPhone(v, currency);
    return intl ? !intl.prefixMatchesCountry : hasForeignDialCode(v, currency);
  };

  it.each([
    ['0812345678', 'TZS'],
    ['+254712345678', 'TZS'],
    ['+447911123456', 'TZS'],
    ['01234567890', 'NGN'],
    ['2340803123456', 'NGN'],
  ])('CS sees "Check number" on %s (%s)', (v, currency) => {
    expect(accepts(currency === 'TZS' ? 'Tanzania' : 'Nigeria', v)).toBe(true);
    expect(csSeesCheckNumber(v, currency)).toBe(true);
  });

  it('CS sees no note on a normal number', () => {
    expect(csSeesCheckNumber('0712345678', 'TZS')).toBe(false);
    expect(csSeesCheckNumber('08031234567', 'NGN')).toBe(false);
  });
});
