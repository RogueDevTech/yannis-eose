import { describe, it, expect, beforeAll } from 'vitest';
import * as crypto from 'crypto';
import { amountToChargeKobo, isValidPaymentEmail, onlinePaymentPrecheck, onlineChargeKobo, paysOrderTotal, paystackFeeOnKobo, withPaystackFeeKobo } from './online-payment';
import { PaystackService, PaystackUnavailableError } from './paystack.service';

describe('Pay online: precheck never rejects, only downgrades', () => {
  const ok = { paymentMethod: 'PAY_ONLINE' as const, customerEmail: 'ada@example.com', currencyCode: 'NGN', paystackConfigured: true };

  it('keeps Pay online for a naira order with a valid email on a configured account', () => {
    expect(onlinePaymentPrecheck(ok)).toEqual({ paymentMethod: 'PAY_ONLINE', skipReason: null });
  });

  it('treats a missing currency as NGN (the API default)', () => {
    expect(onlinePaymentPrecheck({ ...ok, currencyCode: undefined }).paymentMethod).toBe('PAY_ONLINE');
  });

  it('Kenya / Ghana / Zambia / Tanzania orders become Pay on delivery', () => {
    for (const c of ['KES', 'GHS', 'ZMW', 'TZS', 'kes']) {
      expect(onlinePaymentPrecheck({ ...ok, currencyCode: c })).toEqual({ paymentMethod: 'PAY_ON_DELIVERY', skipReason: 'NOT_NAIRA' });
    }
  });

  it('no or invalid email becomes Pay on delivery instead of an error', () => {
    for (const e of [undefined, null, '', 'ada', 'ada@', 'a b@c.de', 'john@gmail', 'johngmail.com', 'x@y.c', 'x@y.12']) {
      expect(onlinePaymentPrecheck({ ...ok, customerEmail: e })).toEqual({ paymentMethod: 'PAY_ON_DELIVERY', skipReason: 'NO_VALID_EMAIL' });
    }
  });

  it('Paystack not set up becomes Pay on delivery', () => {
    expect(onlinePaymentPrecheck({ ...ok, paystackConfigured: false }).skipReason).toBe('NOT_CONFIGURED');
  });

  it('Pay on delivery passes through untouched, with no reason recorded', () => {
    expect(onlinePaymentPrecheck({ ...ok, paymentMethod: 'PAY_ON_DELIVERY' })).toEqual({ paymentMethod: 'PAY_ON_DELIVERY', skipReason: null });
    expect(onlinePaymentPrecheck({ ...ok, paymentMethod: undefined })).toEqual({ paymentMethod: 'PAY_ON_DELIVERY', skipReason: null });
  });

  it('accepts a padded email', () => {
    expect(isValidPaymentEmail('  ada@example.com ')).toBe(true);
  });
});

describe('Pay online: amount charged', () => {
  it('charges the total in kobo when it equals the sum of its lines', () => {
    expect(amountToChargeKobo('45000', [{ unitPrice: '45000' }])).toBe(4_500_000);
    expect(amountToChargeKobo(60000.5, [{ unitPrice: '30000.25' }, { unitPrice: 30000.25 }])).toBe(6_000_050);
  });

  it('never charges a default amount for a missing or zero total (was ₦100)', () => {
    expect(amountToChargeKobo(null, [{ unitPrice: '100' }])).toBeNull();
    expect(amountToChargeKobo(undefined, [])).toBeNull();
    expect(amountToChargeKobo('0', [{ unitPrice: '0' }])).toBeNull();
    expect(amountToChargeKobo('NaN', [])).toBeNull();
  });

  it('refuses a total that does not add up to its lines (edited in the browser)', () => {
    expect(amountToChargeKobo('100', [{ unitPrice: '45000' }])).toBeNull();
    expect(amountToChargeKobo('45000', [{ unitPrice: '45000' }, { unitPrice: '1' }])).toBeNull();
    expect(amountToChargeKobo('45000', [{ unitPrice: null }])).toBeNull();
  });
});

describe('Paystack webhook signature', () => {
  const secret = 'sk_test_unit_only';
  let svc: PaystackService;
  beforeAll(() => {
    process.env.PAYSTACK_SECRET_KEY = secret;
    svc = new PaystackService();
  });
  const sign = (raw: string) => crypto.createHmac('sha512', secret).update(raw).digest('hex');

  it('accepts the exact bytes Paystack signed, even when re-serialising would change them', () => {
    // Paystack escapes slashes; JSON.stringify of the parsed body does not.
    const raw = '{"event":"charge.success","data":{"reference":"order-1","url":"https:\\/\\/x"}}';
    expect(JSON.stringify(JSON.parse(raw))).not.toBe(raw);
    expect(svc.verifyWebhookSignature(Buffer.from(raw), sign(raw))).toBe(true);
  });

  it('a malformed signature is a plain "no", never an exception', () => {
    const raw = '{"event":"charge.success"}';
    expect(svc.verifyWebhookSignature(Buffer.from(raw), 'z'.repeat(128))).toBe(false);
  });

  it('verify throws when Paystack cannot answer, and returns null on a definite no', async () => {
    const realFetch = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response('{}', { status: 503 })) as typeof fetch;
      await expect(svc.verifyTransaction('order-x')).rejects.toThrow(PaystackUnavailableError);
      globalThis.fetch = (async () => { throw new Error('ECONNRESET'); }) as typeof fetch;
      await expect(svc.verifyTransaction('order-x')).rejects.toThrow(PaystackUnavailableError);
      globalThis.fetch = (async () => new Response(JSON.stringify({ status: false, message: 'Transaction reference not found' }), { status: 400 })) as typeof fetch;
      expect(await svc.verifyTransaction('order-x')).toBeNull();
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('rejects a changed body or a missing signature', () => {
    const raw = '{"event":"charge.success","data":{"reference":"order-1"}}';
    expect(svc.verifyWebhookSignature(Buffer.from(raw.replace('order-1', 'order-2')), sign(raw))).toBe(false);
    expect(svc.verifyWebhookSignature(Buffer.from(raw), '')).toBe(false);
  });
});

describe('Pay online: the customer pays the Paystack fee', () => {
  const nets = (orderKobo: number) => {
    const charged = withPaystackFeeKobo(orderKobo);
    return { charged, net: charged - paystackFeeOnKobo(charged) };
  };

  it('we always receive the full order total, and never overcharge by more than a kobo', () => {
    for (const naira of [1, 500, 2_000, 2_450, 2_500, 10_000, 45_000, 100_000, 132_000, 133_000, 300_000, 1_000_000]) {
      const orderKobo = naira * 100;
      const { charged, net } = nets(orderKobo);
      expect(net).toBeGreaterThanOrEqual(orderKobo);
      // One kobo less would not cover the order: it is the smallest charge.
      expect(charged - 1 - paystackFeeOnKobo(charged - 1)).toBeLessThan(orderKobo);
    }
  });

  it('matches Paystack pricing: 1.5% + ₦100, ₦100 waived under ₦2,500, capped at ₦2,000', () => {
    expect(paystackFeeOnKobo(200_000)).toBe(3_000); // ₦2,000 -> ₦30
    expect(paystackFeeOnKobo(1_000_000)).toBe(25_000); // ₦10,000 -> ₦250
    expect(paystackFeeOnKobo(30_000_000)).toBe(200_000); // ₦300,000 -> capped ₦2,000
    expect(withPaystackFeeKobo(30_000_000)).toBe(30_200_000); // ₦300,000 order -> ₦302,000
    expect(withPaystackFeeKobo(4_500_000)).toBe(4_578_681); // ₦45,000 order -> ₦45,786.81
  });

  it('a payment of the total alone, or the total plus the fee, pays the order; anything else does not', () => {
    expect(paysOrderTotal(4_500_000, 4_500_000)).toBe(true);
    expect(paysOrderTotal(withPaystackFeeKobo(4_500_000), 4_500_000)).toBe(true);
    expect(paysOrderTotal(withPaystackFeeKobo(4_500_000) - 1, 4_500_000)).toBe(false);
    expect(paysOrderTotal(4_400_000, 4_500_000)).toBe(false);
    expect(paysOrderTotal(0, 0)).toBe(false);
  });

  it('PAYSTACK_CUSTOMER_PAYS_FEE=false charges the order total only', () => {
    const before = process.env.PAYSTACK_CUSTOMER_PAYS_FEE;
    try {
      delete process.env.PAYSTACK_CUSTOMER_PAYS_FEE;
      expect(onlineChargeKobo(4_500_000)).toBe(withPaystackFeeKobo(4_500_000));
      process.env.PAYSTACK_CUSTOMER_PAYS_FEE = 'false';
      expect(onlineChargeKobo(4_500_000)).toBe(4_500_000);
    } finally {
      if (before === undefined) delete process.env.PAYSTACK_CUSTOMER_PAYS_FEE;
      else process.env.PAYSTACK_CUSTOMER_PAYS_FEE = before;
    }
  });
});
