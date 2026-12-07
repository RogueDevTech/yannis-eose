/**
 * Backup order form (Dec 7 2026): when the form's settings cannot load, the
 * edge serves a backup form with no product list. It submits the placeholder
 * product, and orders.create fills in the form's own first offer (or product)
 * so the order is caught. Before this, the backup form could never submit.
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import { randomUUID } from 'crypto';
import { db as schema, FORM_PRODUCT_PLACEHOLDER, createOrderSchema } from '@yannis/shared';
import { getPgClient, getDb, closeConnections } from '../test/setup-integration';
import { createTestUser, createTestProduct } from '../test/factories/order.factory';
import { OrdersService } from './orders.service';

const SKIP_IF_NO_DB = !process.env['TEST_DATABASE_URL'] && !process.env['DATABASE_URL'];

describe.skipIf(SKIP_IF_NO_DB)('resolveBackupFormItems', () => {
  const pgClient = getPgClient();
  const db = getDb();
  const service = new OrdersService(
    db as any, {} as any, {} as any, {} as any, {} as any, {} as any,
    {} as any, {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  const resolve = (input: any): Promise<boolean> => (service as any).resolveBackupFormItems(input);

  beforeEach(async () => {
    await pgClient`BEGIN`;
  });
  afterEach(async () => {
    await pgClient`ROLLBACK`;
  });
  afterAll(async () => {
    await closeConnections();
  });

  function backupSubmit(campaignId: string) {
    return createOrderSchema.parse({
      campaignId,
      customerName: 'Test Backup',
      customerPhone: '08000000001',
      customerPhoneHash: 'test-hash-1',
      deliveryAddress: '1 Test Street',
      items: [{ productId: FORM_PRODUCT_PLACEHOLDER, quantity: 1, unitPrice: '0', offerLabel: '' }],
      totalAmount: '0',
      currencyCode: 'NGN',
    });
  }

  it('fills in the first ACTIVE offer of the form offer group (by sort order)', async () => {
    const mb = await createTestUser(db, { role: 'MEDIA_BUYER' as any });
    const product = await createTestProduct(db);
    const groupId = randomUUID();
    await db.insert(schema.offerGroups).values({ id: groupId, name: 'Test group', createdBy: mb.id });
    await db.insert(schema.offerGroupItems).values([
      { id: randomUUID(), offerGroupId: groupId, productId: product.id, label: 'Switched off', price: '1000', quantity: 1, sortOrder: 0, status: 'INACTIVE' as any },
      { id: randomUUID(), offerGroupId: groupId, productId: product.id, label: 'Buy 2', price: '45000', quantity: 2, sortOrder: 2 },
      { id: randomUUID(), offerGroupId: groupId, productId: product.id, label: 'Buy 1', price: '25000', quantity: 1, sortOrder: 1 },
    ]);
    const [camp] = await db.insert(schema.campaigns)
      .values({ name: 'Backup test form', mediaBuyerId: mb.id, offerGroupId: groupId })
      .returning({ id: schema.campaigns.id });

    const input = backupSubmit(camp!.id);
    expect(await resolve(input)).toBe(true);
    expect(input.items).toEqual([{ productId: product.id, quantity: 1, unitPrice: 25000, offerLabel: 'Buy 1' }]);
    expect(Number(input.totalAmount)).toBe(25000);
    expect(input.currencyCode).toBeUndefined();
  });

  it('falls back to the form first product at its sale price when there is no offer group', async () => {
    const mb = await createTestUser(db, { role: 'MEDIA_BUYER' as any });
    const product = await createTestProduct(db); // baseSalePrice 10000
    const [camp] = await db.insert(schema.campaigns)
      .values({ name: 'Backup test form 2', mediaBuyerId: mb.id, productIds: [product.id] })
      .returning({ id: schema.campaigns.id });

    const input = backupSubmit(camp!.id);
    expect(await resolve(input)).toBe(true);
    expect(input.items).toEqual([{ productId: product.id, quantity: 1, unitPrice: 10000 }]);
    expect(Number(input.totalAmount)).toBe(10000);
  });

  it('leaves a normal order untouched', async () => {
    const product = await createTestProduct(db);
    const input = createOrderSchema.parse({
      customerName: 'Normal', customerPhone: '08000000002', customerPhoneHash: 'test-hash-2', deliveryAddress: 'x',
      items: [{ productId: product.id, quantity: 1, unitPrice: '10000' }],
    });
    const before = JSON.stringify(input.items);
    expect(await resolve(input)).toBe(false);
    expect(JSON.stringify(input.items)).toBe(before);
  });

  it('refuses only when the form has no product at all', async () => {
    const mb = await createTestUser(db, { role: 'MEDIA_BUYER' as any });
    const [camp] = await db.insert(schema.campaigns)
      .values({ name: 'Empty form', mediaBuyerId: mb.id })
      .returning({ id: schema.campaigns.id });
    await expect(resolve(backupSubmit(camp!.id))).rejects.toThrow('This order form has no product');
  });
});
