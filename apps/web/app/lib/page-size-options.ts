/**
 * "Per page" choices for the shared `<Pagination>` picker.
 *
 * Rule: a picker must never offer a size that the loader, the tRPC input and the
 * service will not all return. A size the API rejects empties the table (400); a
 * size the service clamps returns fewer rows than the picker says.
 *
 * Normal LIMIT/OFFSET lists use the default list (their inputs accept up to
 * `LIST_PAGE_LIMIT_MAX` = 1000). Heavier queries keep a lower API ceiling, and the
 * page passes one of the restricted lists below to both `parsePerPage({ allowed })`
 * and `<Pagination pageSizeOptions>`. `page-size-options.spec.ts` checks each list
 * against the matching API ceiling.
 */

/** Default picker list: `<Pagination>` and `parsePerPage` fall back to this. Mobile hides sizes above 500. */
export const DEFAULT_PAGE_SIZE_OPTIONS: readonly number[] = [20, 50, 100, 200, 400, 500, 600, 800, 1000];

/** Admin Inventory levels: `inventoryAdminPageBundle.levelsLimit` caps at 100 (per-row FIFO layer subqueries). */
export const INVENTORY_ADMIN_LEVELS_PAGE_SIZE_OPTIONS: readonly number[] = [20, 50, 100];

/** 3PL Inventory levels: `inventoryPageBundle.levelsLimit` caps at 200 (same per-row enrichment). */
export const INVENTORY_TPL_LEVELS_PAGE_SIZE_OPTIONS: readonly number[] = [20, 50, 100, 200];

/** Global audit log: `audit.globalLog` caps at 200 (unions every history table). */
export const AUDIT_LOG_PAGE_SIZE_OPTIONS: readonly number[] = [20, 50, 100, 200];

/** Abandoned carts on the CS dashboard: keeps the 25 default selectable (`cart.listAbandoned` accepts up to 1000). */
export const ABANDONED_CARTS_PAGE_SIZE_OPTIONS: readonly number[] = [25, 50, 100, 200, 500];

/** Marketing Funding ledger tables (`fundingPageBundle`). */
export const MARKETING_FUNDING_PAGE_SIZE_OPTIONS: readonly number[] = [20, 50, 100, 200, 500];

/** Logistics Orders and 3PL Orders: keeps the historical default of 40 selectable. */
export const LOGISTICS_ORDERS_PAGE_SIZE_OPTIONS: readonly number[] = [20, 40, 50, 100, 200, 500, 1000];
