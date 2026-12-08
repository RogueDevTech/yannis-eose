import { describe, expect, it } from 'vitest';
import {
  AUDIT_GLOBAL_LOG_LIMIT_MAX,
  INVENTORY_ADMIN_LEVELS_LIMIT_MAX,
  INVENTORY_TPL_LEVELS_LIMIT_MAX,
  LIST_PAGE_LIMIT_MAX,
  fundingLedgerSchema,
  generalLedgerSchema,
  listDeliveryRemittanceEligibleOrdersSchema,
  listFundingAdjustmentsSchema,
  listFundingDisputesSchema,
  listFundingRefundsSchema,
  listFundingRequestsSchema,
  listFundingSchema,
  listNotificationsSchema,
} from '@yannis/shared/validators';
import {
  ABANDONED_CARTS_PAGE_SIZE_OPTIONS,
  AUDIT_LOG_PAGE_SIZE_OPTIONS,
  DEFAULT_PAGE_SIZE_OPTIONS,
  INVENTORY_ADMIN_LEVELS_PAGE_SIZE_OPTIONS,
  INVENTORY_TPL_LEVELS_PAGE_SIZE_OPTIONS,
  LOGISTICS_ORDERS_PAGE_SIZE_OPTIONS,
  MARKETING_FUNDING_PAGE_SIZE_OPTIONS,
} from './page-size-options';

// Guard for the rule "a per-page picker never offers a size the API won't return".
// A size the zod input rejects 400s and the page renders empty.
//
// Not covered here (checked by reading the code, see the PR):
// - service-side Math.min clamps. Those that matter now use the same shared
//   ceilings (LIST_PAGE_LIMIT_MAX etc.), but nothing executes them in this test.
// - inline router schemas (bundles, permissionRequests.list, audit.globalLog,
//   tplOrdersPageBundle): their `.max()` reads the shared ceiling constants
//   checked below, so the link is by constant, not by parsing the router.

/** Minimal input that satisfies each schema's required fields. */
const UUID = '01900000-0000-7000-8000-000000000000';

function acceptsLimit(schema: { safeParse: (v: unknown) => { success: boolean } }, base: Record<string, unknown>, limit: number) {
  return schema.safeParse({ ...base, limit }).success;
}

describe('default per-page picker list fits normal list inputs', () => {
  const schemas: Array<[string, { safeParse: (v: unknown) => { success: boolean } }, Record<string, unknown>]> = [
    ['notifications.list', listNotificationsSchema, {}],
    ['marketing.fundingLedger', fundingLedgerSchema, { userId: UUID }],
    ['marketing.listFundingDisputes', listFundingDisputesSchema, {}],
    ['marketing.listFundingRefunds', listFundingRefundsSchema, {}],
    ['marketing.listFundingAdjustments', listFundingAdjustmentsSchema, {}],
    ['marketing.listFunding', listFundingSchema, {}],
    ['marketing.listFundingRequests', listFundingRequestsSchema, {}],
    ['finance.generalLedger', generalLedgerSchema, {}],
    ['logistics.listDeliveryRemittanceEligibleOrders', listDeliveryRemittanceEligibleOrdersSchema, {}],
  ];

  for (const [name, schema, base] of schemas) {
    it(`${name} accepts every default option`, () => {
      expect(DEFAULT_PAGE_SIZE_OPTIONS.filter((n) => !acceptsLimit(schema, base, n))).toEqual([]);
    });
  }

  it('LIST_PAGE_LIMIT_MAX covers the largest default option', () => {
    expect(Math.max(...DEFAULT_PAGE_SIZE_OPTIONS)).toBeLessThanOrEqual(LIST_PAGE_LIMIT_MAX);
  });
});

describe('restricted pickers stay within their API ceilings', () => {
  const cases: Array<[string, readonly number[], number]> = [
    ['Admin Inventory levels (inventoryAdminPageBundle)', INVENTORY_ADMIN_LEVELS_PAGE_SIZE_OPTIONS, INVENTORY_ADMIN_LEVELS_LIMIT_MAX],
    ['3PL Inventory levels (inventoryPageBundle)', INVENTORY_TPL_LEVELS_PAGE_SIZE_OPTIONS, INVENTORY_TPL_LEVELS_LIMIT_MAX],
    ['Audit log (audit.globalLog)', AUDIT_LOG_PAGE_SIZE_OPTIONS, AUDIT_GLOBAL_LOG_LIMIT_MAX],
    ['Abandoned carts (cart.listAbandoned)', ABANDONED_CARTS_PAGE_SIZE_OPTIONS, LIST_PAGE_LIMIT_MAX],
    ['Marketing Funding (fundingPageBundle)', MARKETING_FUNDING_PAGE_SIZE_OPTIONS, LIST_PAGE_LIMIT_MAX],
    ['Logistics / 3PL Orders (logisticsOrdersPageBundle, tplOrdersPageBundle)', LOGISTICS_ORDERS_PAGE_SIZE_OPTIONS, LIST_PAGE_LIMIT_MAX],
  ];

  for (const [name, options, max] of cases) {
    it(`${name}: every option <= ${max}`, () => {
      expect(options.filter((n) => n > max)).toEqual([]);
    });
  }

  it('Marketing Funding options fit the funding list schemas it fans out to', () => {
    for (const n of MARKETING_FUNDING_PAGE_SIZE_OPTIONS) {
      expect(acceptsLimit(listFundingSchema, {}, n)).toBe(true);
      expect(acceptsLimit(listFundingRequestsSchema, {}, n)).toBe(true);
    }
  });
});
