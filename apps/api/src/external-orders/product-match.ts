/**
 * Match the external form's product name to a CRM product (owner 2026-12-12:
 * "Arjuna-Lasuna" was refused because the CRM spells it differently). Case,
 * spaces and punctuation are ignored. Order of preference:
 *  1. same letters and digits ("Arjuna-Lasuna" = "arjuna lasuna");
 *  2. exactly one product whose name contains the sent name, or is contained
 *     in it ("Arjuna Lasuna" = "Arjuna Lasuna Capsules").
 * Two or more equally good candidates = no match (never guess between products).
 */
export function productKey(name: string): string {
  // "ARJUNA AND LASUNA" = "Arjuna-Lasuna" = "Arjuna & Lasuna": joining words are not part of the name.
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/(^|[^a-z0-9])(and|n|&|\+)(?=[^a-z0-9]|$)/g, '$1')
    .replace(/[^a-z0-9]/g, '');
}

export function matchProduct<T extends { id: string; name: string }>(sent: string, products: T[]): T | null {
  const want = productKey(sent);
  if (want.length < 3) return null;
  const keyed = products.map((p) => ({ p, k: productKey(p.name) })).filter((x) => x.k.length > 0);
  const exact = keyed.filter((x) => x.k === want);
  if (exact.length >= 1) return exact[0]!.p; // same product listed twice: newest first (caller sorts)
  const partial = keyed.filter((x) => x.k.includes(want) || (x.k.length >= 4 && want.includes(x.k)));
  const distinct = new Set(partial.map((x) => x.k));
  return distinct.size === 1 ? partial[0]!.p : null;
}
