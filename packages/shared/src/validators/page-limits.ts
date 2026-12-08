// ============================================
// Page-size ceilings for paginated list inputs
// ============================================
//
// The web "Per page" picker (`<Pagination>`) offers 20 to 1000 rows by default.
// A list whose input or service rejects or clamps a size the picker offers either
// 400s (empty table) or silently returns fewer rows. Normal LIMIT/OFFSET lists
// accept LIST_PAGE_LIMIT_MAX; heavier queries keep a lower ceiling and the page
// restricts its picker to match (see apps/web/app/lib/page-size-options.ts and
// its guard spec).

/** Ceiling for normal LIMIT/OFFSET lists: the picker's largest option. */
export const LIST_PAGE_LIMIT_MAX = 1000;

/** `inventoryAdminPageBundle.levelsLimit`: levels are enriched with per-row FIFO layer subqueries. */
export const INVENTORY_ADMIN_LEVELS_LIMIT_MAX = 100;

/** `inventoryPageBundle.levelsLimit` (3PL portal): same per-row FIFO enrichment. */
export const INVENTORY_TPL_LEVELS_LIMIT_MAX = 200;

/** `audit.globalLog`: unions every history table. */
export const AUDIT_GLOBAL_LOG_LIMIT_MAX = 200;
