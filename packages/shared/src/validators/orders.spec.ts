import { describe, it, expect } from 'vitest';
import {
  collectedCustomerEmailNullable,
  createOrderSchema,
  updateOrderSchema,
  transitionOrderSchema,
  listOrdersSchema,
  bulkReassignSchema,
} from './orders';

const VALID_UUID = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';

// ---------------------------------------------------------------------------
// createOrderSchema
// ---------------------------------------------------------------------------

describe('createOrderSchema', () => {
  const baseValid = {
    customerName: 'John Doe',
    customerPhoneHash: 'abc123hashvalue',
    items: [{ productId: VALID_UUID, quantity: 1, unitPrice: 10000 }],
  };

  it('accepts minimal valid order', () => {
    expect(() => createOrderSchema.parse(baseValid)).not.toThrow();
  });

  it('rejects order with empty items array', () => {
    expect(() => createOrderSchema.parse({ ...baseValid, items: [] })).toThrow();
  });

  it('drops a cart id that is not a uuid instead of rejecting the order', () => {
    for (const cartId of ['buffered', 'x', '']) {
      const parsed = createOrderSchema.parse({ ...baseValid, cartId });
      expect(parsed.cartId).toBeUndefined();
    }
    const real = '01a00143-ff4c-7609-8d6a-19f5788ee00b';
    expect(createOrderSchema.parse({ ...baseValid, cartId: real }).cartId).toBe(real);
  });

  it('rejects order with customerName shorter than 2 chars', () => {
    expect(() => createOrderSchema.parse({ ...baseValid, customerName: 'A' })).toThrow();
  });

  it('rejects order with missing customerPhoneHash', () => {
    const { customerPhoneHash: _, ...rest } = baseValid;
    expect(() => createOrderSchema.parse(rest)).toThrow();
  });

  it('accepts PAY_ONLINE without customerEmail (email optional in schema)', () => {
    const input = { ...baseValid, paymentMethod: 'PAY_ONLINE' };
    // Schema does not enforce email required for PAY_ONLINE at Zod level — service validates
    expect(() => createOrderSchema.parse(input)).not.toThrow();
  });

  describe('customerEmail is collected as typed, never format-checked', () => {
    it.each([
      ['valid', 'ada@example.com'],
      ['no dot after @', 'ada@gmail'],
      ['trailing dot', 'ada@gmail.com.'],
      ['double dot', 'ada@gmail..com'],
      ['spaces inside', 'ada lovelace@gmail.com'],
      ['phone typed into email', '08031234567'],
    ])('keeps %s as typed and accepts the order', (_label, email) => {
      const out = createOrderSchema.parse({ ...baseValid, customerEmail: `  ${email} ` });
      expect(out.customerEmail).toBe(email);
    });

    it.each([
      ['empty', ''],
      ['whitespace', '   '],
      ['null', null],
      ['a number', 123],
    ])('treats %s as no email and still accepts the order', (_label, email) => {
      const out = createOrderSchema.parse({ ...baseValid, customerEmail: email });
      expect(out.customerEmail).toBeUndefined();
    });

    it('cuts an over-long email to 255 characters instead of rejecting', () => {
      const out = createOrderSchema.parse({ ...baseValid, customerEmail: 'a'.repeat(300) });
      expect(out.customerEmail).toHaveLength(255);
    });

    it('PAY_ONLINE with a badly formed email still parses; the service checks it for Paystack', () => {
      const out = createOrderSchema.parse({ ...baseValid, paymentMethod: 'PAY_ONLINE', customerEmail: 'ada@gmail' });
      expect(out.customerEmail).toBe('ada@gmail');
    });

    it('order edits, imports and offline orders keep a typed email too', () => {
      expect(updateOrderSchema.parse({ orderId: VALID_UUID, customerEmail: 'ada@gmail' }).customerEmail).toBe('ada@gmail');
    });

    it('nullable variant: null clears, text kept, empty is no change', () => {
      expect(collectedCustomerEmailNullable.parse(null)).toBeNull();
      expect(collectedCustomerEmailNullable.parse(' ada@gmail ')).toBe('ada@gmail');
      expect(collectedCustomerEmailNullable.parse('')).toBeUndefined();
    });
  });

  it('rejects invalid paymentMethod', () => {
    expect(() => createOrderSchema.parse({ ...baseValid, paymentMethod: 'BITCOIN' })).toThrow();
  });

  it('rejects item with quantity 0', () => {
    expect(() =>
      createOrderSchema.parse({
        ...baseValid,
        items: [{ productId: VALID_UUID, quantity: 0, unitPrice: 10000 }],
      }),
    ).toThrow();
  });

  it('rejects item with negative unitPrice', () => {
    expect(() =>
      createOrderSchema.parse({
        ...baseValid,
        items: [{ productId: VALID_UUID, quantity: 1, unitPrice: -1 }],
      }),
    ).toThrow();
  });

  it('rejects item with invalid UUID for productId', () => {
    expect(() =>
      createOrderSchema.parse({
        ...baseValid,
        items: [{ productId: 'not-a-uuid', quantity: 1, unitPrice: 100 }],
      }),
    ).toThrow();
  });

  it('coerces string unitPrice to number', () => {
    const result = createOrderSchema.parse({
      ...baseValid,
      items: [{ productId: VALID_UUID, quantity: 1, unitPrice: '10000' }],
    });
    expect(typeof result.items[0]?.unitPrice).toBe('number');
  });
});

// ---------------------------------------------------------------------------
// transitionOrderSchema
// ---------------------------------------------------------------------------

describe('transitionOrderSchema', () => {
  const baseValid = {
    orderId: VALID_UUID,
    newStatus: 'CONFIRMED',
  };

  it('accepts minimal transition', () => {
    expect(() => transitionOrderSchema.parse(baseValid)).not.toThrow();
  });

  it('accepts valid OTP (4 digits)', () => {
    expect(() =>
      transitionOrderSchema.parse({
        ...baseValid,
        newStatus: 'DELIVERED',
        metadata: { otp: '1234' },
      }),
    ).not.toThrow();
  });

  it('rejects OTP shorter than 4 digits', () => {
    expect(() =>
      transitionOrderSchema.parse({
        ...baseValid,
        metadata: { otp: '123' },
      }),
    ).toThrow();
  });

  it('rejects OTP longer than 4 digits', () => {
    expect(() =>
      transitionOrderSchema.parse({
        ...baseValid,
        metadata: { otp: '12345' },
      }),
    ).toThrow();
  });

  it('rejects OTP with non-digit characters', () => {
    expect(() =>
      transitionOrderSchema.parse({
        ...baseValid,
        metadata: { otp: '12ab' },
      }),
    ).toThrow();
  });

  it('accepts valid GPS coordinates', () => {
    expect(() =>
      transitionOrderSchema.parse({
        ...baseValid,
        metadata: { gpsLat: 6.5244, gpsLng: 3.3792 },
      }),
    ).not.toThrow();
  });

  it('rejects GPS lat below -90', () => {
    expect(() =>
      transitionOrderSchema.parse({
        ...baseValid,
        metadata: { gpsLat: -91, gpsLng: 0 },
      }),
    ).toThrow();
  });

  it('rejects GPS lat above 90', () => {
    expect(() =>
      transitionOrderSchema.parse({
        ...baseValid,
        metadata: { gpsLat: 91, gpsLng: 0 },
      }),
    ).toThrow();
  });

  it('rejects GPS lng below -180', () => {
    expect(() =>
      transitionOrderSchema.parse({
        ...baseValid,
        metadata: { gpsLat: 0, gpsLng: -181 },
      }),
    ).toThrow();
  });

  it('rejects GPS lng above 180', () => {
    expect(() =>
      transitionOrderSchema.parse({
        ...baseValid,
        metadata: { gpsLat: 0, gpsLng: 181 },
      }),
    ).toThrow();
  });

  it('rejects invalid orderId (not UUID)', () => {
    expect(() => transitionOrderSchema.parse({ orderId: 'not-a-uuid', newStatus: 'CONFIRMED' })).toThrow();
  });

  it('rejects invalid newStatus', () => {
    expect(() => transitionOrderSchema.parse({ orderId: VALID_UUID, newStatus: 'INVALID_STATUS' })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// listOrdersSchema
// ---------------------------------------------------------------------------

describe('listOrdersSchema', () => {
  it('defaults page to 1 when omitted', () => {
    const result = listOrdersSchema.parse({});
    expect(result.page).toBe(1);
  });

  it('defaults limit to 20 when omitted', () => {
    const result = listOrdersSchema.parse({});
    expect(result.limit).toBe(20);
  });

  it('rejects limit above 2000', () => {
    expect(() => listOrdersSchema.parse({ limit: 2001 })).toThrow();
  });

  it('accepts limit of exactly 2000', () => {
    expect(() => listOrdersSchema.parse({ limit: 2000 })).not.toThrow();
  });

  it('rejects page below 1', () => {
    expect(() => listOrdersSchema.parse({ page: 0 })).toThrow();
  });

  it('defaults sortBy to createdAt', () => {
    const result = listOrdersSchema.parse({});
    expect(result.sortBy).toBe('createdAt');
  });

  it('defaults sortOrder to desc', () => {
    const result = listOrdersSchema.parse({});
    expect(result.sortOrder).toBe('desc');
  });

  it('rejects invalid sortBy value', () => {
    expect(() => listOrdersSchema.parse({ sortBy: 'phone' })).toThrow();
  });

  it('rejects invalid status', () => {
    expect(() => listOrdersSchema.parse({ status: 'FAKE_STATUS' })).toThrow();
  });

  it('accepts multiple valid statuses', () => {
    expect(() =>
      listOrdersSchema.parse({ statuses: ['CONFIRMED', 'AGENT_ASSIGNED', 'IN_TRANSIT'] }),
    ).not.toThrow();
  });

  it('rejects empty statuses array', () => {
    expect(() => listOrdersSchema.parse({ statuses: [] })).toThrow();
  });

  it('rejects invalid value in statuses array', () => {
    expect(() => listOrdersSchema.parse({ statuses: ['CONFIRMED', 'FAKE_STATUS'] })).toThrow();
  });

  it('accepts valid date filter', () => {
    expect(() => listOrdersSchema.parse({ startDate: '2026-01-01', endDate: '2026-01-31' })).not.toThrow();
  });

  it('accepts optional campaignId and productId filters', () => {
    const result = listOrdersSchema.parse({
      campaignId: VALID_UUID,
      productId: VALID_UUID,
    });
    expect(result.campaignId).toBe(VALID_UUID);
    expect(result.productId).toBe(VALID_UUID);
  });

  it('accepts callback_due without scheduleDate', () => {
    expect(() => listOrdersSchema.parse({ scheduleKind: 'callback_due' })).not.toThrow();
  });

  it('accepts delivery_overdue without scheduleDate', () => {
    expect(() => listOrdersSchema.parse({ scheduleKind: 'delivery_overdue' })).not.toThrow();
  });

  it('rejects delivery_overdue with scheduleDate', () => {
    expect(() =>
      listOrdersSchema.parse({
        scheduleKind: 'delivery_overdue',
        scheduleDate: '2026-05-04',
      }),
    ).toThrow();
  });

  it('rejects callback_on_day without scheduleDate', () => {
    expect(() => listOrdersSchema.parse({ scheduleKind: 'callback_on_day' })).toThrow();
  });

  it('accepts delivery_on_day with scheduleDate', () => {
    const r = listOrdersSchema.parse({
      scheduleKind: 'delivery_on_day',
      scheduleDate: '2026-05-04',
    });
    expect(r.scheduleKind).toBe('delivery_on_day');
    expect(r.scheduleDate).toBe('2026-05-04');
  });

  it('rejects scheduleDate without scheduleKind', () => {
    expect(() => listOrdersSchema.parse({ scheduleDate: '2026-05-04' })).toThrow();
  });
});

// ---------------------------------------------------------------------------
// bulkReassignSchema
// ---------------------------------------------------------------------------

describe('bulkReassignSchema', () => {
  it('accepts valid input with one order', () => {
    expect(() =>
      bulkReassignSchema.parse({
        orderIds: [VALID_UUID],
        fromAgentId: VALID_UUID,
        toAgentId: VALID_UUID,
      }),
    ).not.toThrow();
  });

  it('rejects empty orderIds array', () => {
    expect(() =>
      bulkReassignSchema.parse({
        orderIds: [],
        fromAgentId: VALID_UUID,
        toAgentId: VALID_UUID,
      }),
    ).toThrow();
  });

  it('rejects invalid UUID in orderIds', () => {
    expect(() =>
      bulkReassignSchema.parse({
        orderIds: ['not-a-uuid'],
        fromAgentId: VALID_UUID,
        toAgentId: VALID_UUID,
      }),
    ).toThrow();
  });

  it('rejects missing fromAgentId', () => {
    expect(() =>
      bulkReassignSchema.parse({
        orderIds: [VALID_UUID],
        toAgentId: VALID_UUID,
      }),
    ).toThrow();
  });
});
