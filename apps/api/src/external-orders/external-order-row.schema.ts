import { z } from 'zod';

/**
 * One Google Sheet row as the external form engineer sends it (field names are
 * his). Lenient on purpose: values arrive as text from the Sheet. Only rowid,
 * name, phone, product_name, quantity, cost and mbid are needed to create an
 * order; everything else is optional.
 */
const text = z.union([z.string(), z.number()]).optional().transform((v) => (v == null ? '' : String(v).trim()));

export const externalOrderRowSchema = z
  .object({
    rowid: text,
    date: text,
    formid: text,
    name: text,
    phone: text,
    whatsapp: text,
    email: text,
    address: text,
    state: text,
    product_name: text,
    unit: text,
    quantity: text,
    cost: text,
    gender: text,
    delivery_time: text,
    later_details: text,
    status: text,
    mbid: text,
    currency: text,
    // Tracking script fields (0380, optional): see External_Form_Tracking_Guide.
    device_id: text,
    user_agent: text,
    fill_seconds: text,
    tries: text,
    device_submits: text,
    keys_typed: text,
    pasted: text,
  })
  .passthrough()
  .transform((r) => ({
    rowid: r.rowid,
    name: r.name,
    phone: r.phone,
    email: r.email,
    address: r.address,
    state: r.state,
    productName: r.product_name,
    unit: r.unit,
    quantity: Math.max(1, Math.round(Number(r.quantity.replace(/[^\d.]/g, '')) || 1)),
    cost: Math.round((Number(r.cost.replace(/[^\d.]/g, '')) || 0) * 100) / 100,
    gender: r.gender,
    deliveryTime: r.delivery_time,
    laterDetails: r.later_details,
    mbid: r.mbid,
    currency: (r.currency || 'NGN').toUpperCase().slice(0, 5),
    /** "Cart Abandonment" (any case/spacing) = filled but not submitted. Anything else = an order. */
    isCart: /cart/i.test(r.status) && /abandon/i.test(r.status),
    tracking: trackingFrom(r),
  }));

export type ExternalTracking = {
  deviceId: string | null;
  userAgent: string | null;
  fillSeconds: number | null;
  tries: number | null;
  deviceSubmits: number | null;
  keysTyped: number | null;
  pasted: number | null;
};

/** Tracking script fields from a Sheet row or the script's own beacon. Bad values become null. */
export function trackingFrom(r: Record<string, unknown>): ExternalTracking {
  const t = (k: string) => (r[k] == null ? '' : String(r[k]).trim());
  return {
    deviceId: /^[A-Za-z0-9-]{8,64}$/.test(t('device_id')) ? t('device_id') : null,
    userAgent: t('user_agent') ? t('user_agent').slice(0, 400) : null,
    fillSeconds: count(t('fill_seconds')),
    tries: count(t('tries')),
    deviceSubmits: count(t('device_submits')),
    keysTyped: count(t('keys_typed')),
    pasted: count(t('pasted')),
  };
}

/** A whole number 0..1,000,000 from a Sheet cell, else null. */
function count(v: string): number | null {
  if (!/^\d{1,7}$/.test(v)) return null;
  const n = Number(v);
  return n <= 1_000_000 ? n : null;
}

export type ExternalOrderRow = z.infer<typeof externalOrderRowSchema>;

/**
 * Fields that must be present; returns the missing names.
 * A cart row (owner 2026-12-12) needs only name and phone, plus rowid and mbid
 * to store and credit it: product and cost are optional (an abandoned form
 * often has no price yet). An order still needs product and cost.
 */
export function missingRequired(r: ExternalOrderRow): string[] {
  const miss: string[] = [];
  if (!r.rowid) miss.push('rowid');
  if (r.name.length < 2) miss.push('name');
  if (r.phone.replace(/\D/g, '').length < 7) miss.push('phone');
  if (!r.isCart && !r.productName) miss.push('product_name');
  if (!r.mbid) miss.push('mbid');
  if (!r.isCart && !(r.cost > 0)) miss.push('cost');
  return miss;
}
