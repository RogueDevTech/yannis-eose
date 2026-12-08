import { describe, it, expect } from 'vitest';
import { FULL_FORM_CART_SQL } from './unsubmitted-form';

describe('FULL_FORM_CART_SQL', () => {
  it('does not require a delivery state (owner 2026-12-08: State never blocks)', () => {
    expect(FULL_FORM_CART_SQL).not.toMatch(/btrim\(coalesce\(ca\.delivery_state/);
  });

  it('still requires name, phone, offer and address', () => {
    expect(FULL_FORM_CART_SQL).toContain('ca.customer_phone_hash IS NOT NULL');
    expect(FULL_FORM_CART_SQL).toContain("length(btrim(coalesce(ca.customer_name, ''))) >= 2");
    expect(FULL_FORM_CART_SQL).toContain("btrim(coalesce(ca.offer_label, '')) <> ''");
    expect(FULL_FORM_CART_SQL).toContain("btrim(coalesce(ca.delivery_address, ca.customer_address, '')) <> ''");
  });
});
