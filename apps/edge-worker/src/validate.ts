/**
 * Submission payload validation for `POST /submit`.
 *
 * Extracted from index.ts unchanged (behavior-preserving) so it can be unit
 * tested. Every reject here is a 400 that is NOT buffered by QStash, i.e. a
 * lost order: keep this to obvious junk only (Order Capture, CEO 2026-10-07).
 */

/**
 * Custom field response value sent from the Edge Form. The shape mirrors `CustomFormField.type`
 * on the campaign config: text/email/phone/number/dropdown/radio/date → string, toggle → boolean,
 * checkbox_group → string[]. Edge Worker does not validate per-field rules — that's the
 * builder's job at save time + the API's job on create. Edge just collects + forwards.
 */
export type CustomFieldValue = string | number | boolean | string[];

export interface SubmissionPayload {
  campaignId?: string;
  mediaBuyerId?: string;
  customerName: string;
  customerPhone: string;
  customerAddress?: string;
  deliveryAddress?: string;
  deliveryNotes?: string;
  deliveryState?: string;
  customerGender?: string;
  preferredDeliveryDate?: string;
  paymentMethod?: string;
  customerEmail?: string;
  items: Array<{
    productId: string;
    quantity: number;
    unitPrice: string;
    offerLabel?: string;
  }>;
  totalAmount?: string;
  /** Currency the order was placed in (frozen). Additive; API defaults to NGN. */
  currencyCode?: string;
  cartId?: string;
  /** Form-builder responses, keyed by `customField.id`. */
  customFields?: Record<string, CustomFieldValue>;
  /** Form Analytics attribution key (optional). Links the order back to a form view. */
  sessionId?: string;
}

// ── Validation ─────────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function validateSubmission(body: unknown): { valid: true; data: SubmissionPayload } | { valid: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body is required' };
  }

  const b = body as Record<string, unknown>;

  if (!b['customerName'] || typeof b['customerName'] !== 'string' || (b['customerName'] as string).length < 2) {
    return { valid: false, error: 'Customer name is required (min 2 characters)' };
  }

  // Phone: STAMP-never-reject (multi-country, edge-freeze rule). The public form
  // enforces the per-country format client-side; here we only reject obvious
  // junk (too few / too many digits) so a valid Ghanaian/other-country number is
  // never blocked at intake (a 4xx here = a lost order). Nigerian numbers are a
  // subset of 7-15 digits, so they pass exactly as before.
  {
    const phoneStr = typeof b['customerPhone'] === 'string' ? (b['customerPhone'] as string).trim() : '';
    const digitCount = phoneStr.replace(/\D/g, '').length;
    if (digitCount < 7 || digitCount > 15) {
      return {
        valid: false,
        error: 'Enter a valid phone number.',
      };
    }
    b['customerPhone'] = phoneStr;
  }

  if (!Array.isArray(b['items']) || (b['items'] as unknown[]).length === 0) {
    return { valid: false, error: 'At least one item is required' };
  }

  for (const item of b['items'] as Array<Record<string, unknown>>) {
    if (!item['productId'] || typeof item['productId'] !== 'string') {
      return { valid: false, error: 'Each item must have a productId' };
    }
    if (typeof item['quantity'] !== 'number' || item['quantity'] < 1) {
      return { valid: false, error: 'Each item must have a quantity >= 1' };
    }
    const rawPrice = item['unitPrice'];
    if (rawPrice === undefined || rawPrice === null || rawPrice === '') {
      return { valid: false, error: 'Each item must have a unitPrice' };
    }
    // coerce number → string so both "40000" and 40000 are accepted
    item['unitPrice'] = String(rawPrice);
  }

  // normalise items: coerce any numeric unitPrice to string
  const normalisedItems = (b['items'] as Array<Record<string, unknown>>).map((item) => ({
    ...item,
    unitPrice: String(item['unitPrice']),
  }));

  // Delivery address is always required (CEO directive 2026-05-26).
  const deliveryAddress = typeof b['deliveryAddress'] === 'string' ? (b['deliveryAddress'] as string).trim() : '';
  if (!deliveryAddress) {
    return { valid: false, error: 'Delivery address is required.' };
  }
  // Delivery state never blocks a submit (owner decision 2026-12-07): when the
  // customer did not choose one, orders.create fills in the country's main
  // state (Nigeria = Lagos) and leaves CS a note to confirm it. Blocking here
  // sent ~283 customers in two weeks to Carts.

  const requestedPayment = typeof b['paymentMethod'] === 'string' && (b['paymentMethod'] === 'PAY_ON_DELIVERY' || b['paymentMethod'] === 'PAY_ONLINE')
    ? b['paymentMethod']
    : 'PAY_ON_DELIVERY';
  const customerEmail = typeof b['customerEmail'] === 'string' ? (b['customerEmail'] as string).trim() : undefined;
  // Pay online without a usable email never blocks the order (Order Capture,
  // LOCKED; owner 2026-12-08): it goes through as Pay on delivery. The API
  // applies the same rule and records why on the order's timeline.
  const paymentMethod =
    requestedPayment === 'PAY_ONLINE' && !(customerEmail && /^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(customerEmail))
      ? 'PAY_ON_DELIVERY'
      : requestedPayment;

  // Custom field responses: object keyed by field id with primitive / string[] values.
  // Edge Worker doesn't enforce per-field rules — that's the API's job. We just sanity-check
  // the top-level shape so a malformed payload doesn't hand garbage to the API.
  let customFields: Record<string, CustomFieldValue> | undefined;
  const rawCf = b['customFields'];
  if (rawCf && typeof rawCf === 'object' && !Array.isArray(rawCf)) {
    const safe: Record<string, CustomFieldValue> = {};
    for (const [k, v] of Object.entries(rawCf as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        safe[k] = v;
      } else if (Array.isArray(v)) {
        // Force every element to string and cap the array to 50 items
        safe[k] = v.slice(0, 50).map((item) => String(item));
      }
      // Drop unknown shapes silently — never throw on a custom field.
    }
    if (Object.keys(safe).length > 0) customFields = safe;
  }

  return {
    valid: true,
    data: {
      campaignId: typeof b['campaignId'] === 'string' ? b['campaignId'] : undefined,
      mediaBuyerId: typeof b['mediaBuyerId'] === 'string' ? b['mediaBuyerId'] : undefined,
      customerName: b['customerName'] as string,
      customerPhone: b['customerPhone'] as string,
      customerAddress: typeof b['customerAddress'] === 'string' ? b['customerAddress'] : undefined,
      deliveryAddress: typeof b['deliveryAddress'] === 'string' ? b['deliveryAddress'] : undefined,
      deliveryNotes: typeof b['deliveryNotes'] === 'string' ? b['deliveryNotes'] : undefined,
      deliveryState: typeof b['deliveryState'] === 'string' ? b['deliveryState'] : undefined,
      customerGender: typeof b['customerGender'] === 'string' ? b['customerGender'] : undefined,
      preferredDeliveryDate: typeof b['preferredDeliveryDate'] === 'string' ? b['preferredDeliveryDate'] : undefined,
      paymentMethod,
      customerEmail: customerEmail || undefined,
      items: normalisedItems as SubmissionPayload['items'],
      totalAmount: typeof b['totalAmount'] === 'string' ? b['totalAmount'] : typeof b['totalAmount'] === 'number' ? String(b['totalAmount']) : undefined,
      // Additive, never-reject: pass through the currency code if present (max 5 chars,
      // uppercased); the API defaults to NGN when absent.
      currencyCode: typeof b['currencyCode'] === 'string' && b['currencyCode'].length <= 5 ? b['currencyCode'].toUpperCase() : undefined,
      // Only a real cart id is forwarded: the form's 'buffered' marker (cart
      // save queued) made the API reject the whole order (Dec 2026).
      cartId: typeof b['cartId'] === 'string' && UUID_RE.test(b['cartId']) ? b['cartId'] : undefined,
      customFields,
      sessionId: typeof b['sessionId'] === 'string' ? b['sessionId'] : undefined,
    },
  };
}
