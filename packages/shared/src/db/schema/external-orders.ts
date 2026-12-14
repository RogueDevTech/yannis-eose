import { uuid, pgTable, text, boolean, timestamp, integer, index, unique } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { uuidv7Pk } from './helpers';
import { users } from './users';
import { branches } from './branches';

/**
 * External order form intake (migration 0376, owner 2026-12-08).
 * One key per integration (the Google Sheet script). Only the sha256 of the key
 * is stored. `defaultBranchId` NULL = every company; set = that company only.
 */
export const externalApiKeys = pgTable('external_api_keys', {
  id: uuidv7Pk(),
  name: text('name').notNull(),
  keyHash: text('key_hash').notNull().unique(),
  defaultBranchId: uuid('default_branch_id').references(() => branches.id),
  active: boolean('active').notNull().default(true),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * One row per Sheet row received, keyed by the Sheet's rowid: a resend returns
 * the same order instead of creating a second one. `orderId` is the order or
 * cart order created (both live in all_orders). Non-temporal log, no history.
 */
export const externalOrderRows = pgTable(
  'external_order_rows',
  {
    id: uuidv7Pk(),
    apiKeyId: uuid('api_key_id')
      .notNull()
      .references(() => externalApiKeys.id),
    rowId: text('row_id').notNull(),
    /** ORDER = customer submitted; CART = filled the form but did not submit. */
    kind: text('kind').notNull(),
    /** PROCESSING while being created; CREATED; DUPLICATE (matched a live order). */
    result: text('result').notNull().default('PROCESSING'),
    orderId: uuid('order_id'),
    orderNumber: integer('order_number'),
    mediaBuyerId: uuid('media_buyer_id').references(() => users.id),
    flags: text('flags').array().notNull().default(sql`'{}'::text[]`),
    /** Typing signals from the external form's tracking script (0380). All optional. */
    deviceId: text('device_id'),
    userAgent: text('user_agent'),
    fillSeconds: integer('fill_seconds'),
    /** Submit presses for this order on the page. */
    tries: integer('tries'),
    /** Submit presses from this browser, all time. */
    deviceSubmits: integer('device_submits'),
    keysTyped: integer('keys_typed'),
    pasted: integer('pasted'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    keyRowUidx: unique('external_order_rows_key_row_uidx').on(t.apiKeyId, t.rowId),
    orderIdx: index('external_order_rows_order_idx').on(t.orderId),
    createdIdx: index('external_order_rows_created_idx').on(t.createdAt),
    deviceIdx: index('external_order_rows_device_idx').on(t.deviceId),
  }),
);

/**
 * Signals the tracking script beacons on submit (0380, script-only mode). The
 * phone is stored only as a hash of its last 9 digits, to match the Sheet row
 * that arrives later (30 minutes). Log table, no history.
 */
export const externalFormSignals = pgTable(
  'external_form_signals',
  {
    id: uuidv7Pk(),
    deviceId: text('device_id').notNull(),
    userAgent: text('user_agent'),
    fillSeconds: integer('fill_seconds'),
    tries: integer('tries'),
    deviceSubmits: integer('device_submits'),
    keysTyped: integer('keys_typed'),
    pasted: integer('pasted'),
    phoneTailHash: text('phone_tail_hash'),
    page: text('page'),
    matchedRowId: uuid('matched_row_id').references(() => externalOrderRows.id),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    phoneIdx: index('external_form_signals_phone_idx').on(t.phoneTailHash, t.createdAt),
    createdIdx: index('external_form_signals_created_idx').on(t.createdAt),
  }),
);
