/**
 * "Is this submit an exact repeat?" for the same-form 2-minute guard in
 * OrdersService.create (CEO 2026-12-11: only an exact double tap returns the
 * first order; anything else is created and flagged).
 */
/** Order lines as a comparable key: product x quantity, sorted. */
export function itemsSignature(items: Array<{ productId: string; quantity: number | string }>): string {
  return items
    .map((i) => `${i.productId}x${Number(i.quantity)}`)
    .sort()
    .join(',');
}

/** Same amount to the kobo; a missing amount on either side counts as the same. */
export function sameMoney(a: string | number | null | undefined, b: string | number | null | undefined): boolean {
  if (a == null || b == null || a === '' || b === '') return true;
  return Math.round(Number(a) * 100) === Math.round(Number(b) * 100);
}
