import { regionsForCountry } from '@yannis/shared';

/**
 * Which country a public form belongs to.
 *
 * Dec 2026: "TANZANIA 2" was saved with currency TZS and no country. The form
 * fell back to the company's default country (Nigeria), asked for a Nigerian
 * phone number and refused every Tanzanian customer in the browser. The
 * currency already said which country it was, so it is used before the default.
 */
export interface CompanyCurrency {
  code: string;
  countryName: string | null;
  isDefault: boolean;
}

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

export function hasSavedCountry(cfg: Record<string, unknown> | null | undefined): boolean {
  return text(cfg?.['deliveryCountry']) !== '';
}

function countryOfCurrency(code: string, currencies: ReadonlyArray<CompanyCurrency>): string {
  if (!code) return '';
  return text(currencies.find((c) => c.code.toUpperCase() === code.toUpperCase())?.countryName);
}

function defaultCountry(currencies: ReadonlyArray<CompanyCurrency>): string {
  return text(currencies.find((c) => c.isDefault)?.countryName);
}

/** Saved country, else the country of the form's currency, else the company's default country. */
export function resolveFormCountry(
  cfg: Record<string, unknown> | null | undefined,
  currencies: ReadonlyArray<CompanyCurrency>,
): string | undefined {
  return (
    text(cfg?.['deliveryCountry']) ||
    countryOfCurrency(text(cfg?.['pinnedCurrency']), currencies) ||
    defaultCountry(currencies) ||
    undefined
  );
}

/**
 * The country (and state list) the public form is served with. Never throws and
 * never touches a form that has its own saved country. The state list is only
 * replaced when the country had to be derived and the saved list has nothing
 * from that country (e.g. Lagos, Kano on a Tanzania form).
 */
export function withResolvedFormCountry(
  cfg: Record<string, unknown> | null,
  currencies: ReadonlyArray<CompanyCurrency>,
): Record<string, unknown> | null {
  const country = resolveFormCountry(cfg, currencies);
  if (!country) return cfg;
  const out: Record<string, unknown> = { ...(cfg ?? {}), deliveryCountry: country };
  if (hasSavedCountry(cfg)) return out;

  const saved = cfg?.['deliveryStateOptions'];
  const regions = regionsForCountry(country);
  if (Array.isArray(saved) && saved.length > 0 && regions.length > 0 && !saved.some((s) => regions.includes(s))) {
    out['deliveryStateOptions'] = [...regions];
  }
  return out;
}

/**
 * Message when a form's currency belongs to a different country than the form,
 * or null when they agree. A missing country means the company's default one:
 * the form builder does not store "Nigeria". Forms with no currency of their
 * own, or a currency the company does not list, are not judged.
 */
export function formCountryCurrencyMismatch(
  cfg: Record<string, unknown> | null | undefined,
  currencies: ReadonlyArray<CompanyCurrency>,
): string | null {
  const code = text(cfg?.['pinnedCurrency']).toUpperCase();
  const currencyCountry = countryOfCurrency(code, currencies);
  if (!currencyCountry) return null;
  const formCountry = text(cfg?.['deliveryCountry']) || defaultCountry(currencies);
  if (!formCountry || formCountry.toLowerCase() === currencyCountry.toLowerCase()) return null;
  return `This form sells in ${code} but its country is ${formCountry}. Set Country to ${currencyCountry}, then save.`;
}
