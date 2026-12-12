import { describe, expect, it } from 'vitest';
import { externalOrderRowSchema, missingRequired } from './external-order-row.schema';

/** The engineer's real sample row (field names are his). */
const sample = {
  rowid: '0193a4f2-7c1e-7b55-9d0e-3f1a2b4c5d6e',
  date: '07/02/2026 6:54:53',
  formid: '7384862423',
  name: 'Abisuwa Adebayo',
  phone: '8033933121',
  whatsapp: '8033933121',
  email: 'abibayo2014@gmail.com',
  address: 'Old Ikare road Owo',
  state: 'Ondo',
  product_name: 'Brahmi Shakti',
  unit: 'Pack',
  quantity: '1',
  cost: '60000',
  gender: 'Male',
  delivery_time: 'Today',
  later_details: 'I was told before now of #7800 for 3parks',
  status: 'Cart Abandonment',
  mbid: 'olusholadavies0@gmail.com-Brahmi Shakti_form',
};

describe('externalOrderRowSchema', () => {
  it('parses the engineer sample: text numbers, cart status', () => {
    const r = externalOrderRowSchema.parse(sample);
    expect(r.quantity).toBe(1);
    expect(r.cost).toBe(60000);
    expect(r.isCart).toBe(true);
    expect(r.currency).toBe('NGN');
    expect(missingRequired(r)).toEqual([]);
  });

  it('any status other than Cart Abandonment is an order', () => {
    expect(externalOrderRowSchema.parse({ ...sample, status: 'Order' }).isCart).toBe(false);
    expect(externalOrderRowSchema.parse({ ...sample, status: '' }).isCart).toBe(false);
    expect(externalOrderRowSchema.parse({ ...sample, status: 'cart  abandonment ' }).isCart).toBe(true);
  });

  it('accepts numbers as numbers and money with separators', () => {
    const r = externalOrderRowSchema.parse({ ...sample, quantity: 3, cost: '₦150,000' });
    expect(r.quantity).toBe(3);
    expect(r.cost).toBe(150000);
  });

  it('reports the missing required fields', () => {
    const r = externalOrderRowSchema.parse({ ...sample, status: 'Order', rowid: '', phone: '12', cost: '' });
    expect(missingRequired(r)).toEqual(['rowid', 'phone', 'cost']);
  });

  it('a cart row needs only name and phone (plus rowid and mbid)', () => {
    const r = externalOrderRowSchema.parse({ ...sample, cost: '', product_name: '' });
    expect(r.isCart).toBe(true);
    expect(missingRequired(r)).toEqual([]);
  });

  it('an order row still needs product and cost', () => {
    const r = externalOrderRowSchema.parse({ ...sample, status: 'Order', cost: '', product_name: '' });
    expect(missingRequired(r)).toEqual(['product_name', 'cost']);
  });
});
