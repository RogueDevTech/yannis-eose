import { z } from 'zod';
import { router, publicProcedure, permissionProcedure } from '../trpc';
import { CartService } from '../../cart/cart.service';
import { isAdminLevel } from '../../common/authz';
import { selectedCountryCode } from '../context';
import { getOrdersService } from './orders.router';
import type { OrdersService } from '../../orders/orders.service';

/**
 * Cart phone numbers follow the SAME rule as order lists (owner 2026-12-09:
 * everyone who can see a cart, Media Buyers included, can follow it up):
 * `applyViewerPhoneDisplay` shows the full number unless VoIP is on, or strict
 * phone mode is on for that company and the viewer is a marketing role. Raw
 * `customerPhone` is always stripped here; callers re-add it only where needed.
 */
async function cartPhonesForViewer<
  T extends { customerPhone?: string | null; customerPhoneDisplay: string; branchId: string | null; currencyCode: string | null },
>(rows: T[], viewer: Parameters<OrdersService['applyViewerPhoneDisplay']>[1]) {
  return getOrdersService().applyViewerPhoneDisplay(rows, viewer);
}
import { saveCartSchema } from '@yannis/shared';

let cartServiceInstance: CartService | null = null;

export function setCartService(service: CartService) {
  cartServiceInstance = service;
}

/** Exported for cross-router lookups (e.g. `*PageBundle` procedures). */
export function getCartService(): CartService {
  if (!cartServiceInstance) {
    throw new Error('CartService not initialized. Call setCartService() first.');
  }
  return cartServiceInstance;
}

export const cartRouter = router({
  /**
   * Save cart — called by Edge Worker when the customer enters a valid phone
   * (product/offer and other fields merge in progressively).
   * Public procedure (no auth). When caller is authenticated, audit trail records that user.
   */
  save: publicProcedure
    .input(saveCartSchema)
    .mutation(async ({ input, ctx }) => {
      return getCartService().save(input, ctx.user?.id ?? null);
    }),

  /**
   * Mark abandoned carts. Called by cron or admin. Audit trail uses current user when present.
   */
  markAbandoned: permissionProcedure('settings.write')
    .input(z.object({ thresholdMinutes: z.number().int().min(1).default(5) }))
    .mutation(async ({ input, ctx }) => {
      const count = await getCartService().markAbandoned(input.thresholdMinutes, ctx.user?.id ?? null);
      return { marked: count };
    }),

  /**
   * List PENDING carts for CS dashboard (cart abandonment).
   */
  listPending: permissionProcedure('cart.read')
    .input(z.object({ limit: z.number().int().min(1).max(100).default(50) }).optional())
    .query(async ({ input, ctx }) => {
      const rows = await getCartService().listPending(input?.limit ?? 50, ctx.currentBranchId ?? null, ctx.effectiveBranchIds, {
        includeRawPhone: true,
      });
      return cartPhonesForViewer(rows, ctx.user);
    }),

  /**
   * List ABANDONED carts. Paginated (`page`, `limit` max 100).
   *
   * Accepts `cart.read` (CS-side) OR `marketing.read` (Media Buyers / HoM viewing
   * cart abandonment on the Marketing orders page) — same OR-grant rationale as
   * `listActivity`. A Media Buyer is always auto-scoped to their own campaigns'
   * carts; they can never widen to the org-wide backlog.
   */
  listAbandoned: permissionProcedure('cart.read', 'marketing.read')
    .input(
      z
        .object({
          page: z.number().int().min(1).default(1),
          /**
           * Must cover every page size the UI can request. Marketing Orders and
           * Sales Funnel Orders drive this from the user's "Per page" picker
           * (20/50/100/200/400/500/600/800/1000 — see DEFAULT_PAGE_SIZE_OPTIONS),
           * so a 100 cap rejected five of the nine options with a 400. The
           * loaders read a failed response as an empty list, so the page showed
           * "No abandoned carts" and "Page 1 of 0" while the stat tile — which
           * counts via `countAllCarts`, uncapped — correctly showed 35.
           * Matches `ordersListSchema`, which already allows 2000.
           */
          limit: z.number().int().min(1).max(2000).default(25),
          mediaBuyerId: z.string().uuid().optional(),
          branchId: z.string().uuid().optional(),
          search: z.string().trim().min(1).max(120).optional(),
          startDate: z.string().optional(),
          endDate: z.string().optional(),
          // Marketing volume surfaces pass true to keep already-recovered
          // carts in the list. CS work queues omit it → strict (open-only) so a
          // cart already recovered into an order can't be re-worked on front call.
          includeRecovered: z.boolean().optional(),
          // Marketing Orders: also list the MB's external form "Cart Abandonment"
          // rows ('all'), or only those ('external'). Default: our own forms only.
          sources: z.enum(['form', 'external', 'all']).optional(),
          productId: z.string().uuid().optional(),
          campaignId: z.string().uuid().optional(),
          // Page currency filter; with `sources` the top-bar country applies too
          // (same countries as the Marketing Orders Cart Abandonment tile).
          currencyCode: z.string().trim().toUpperCase().max(5).optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      // Caller can see the raw phone inline only if they could already trigger
      // the audited reveal endpoint (`cart.delete` is the gate for reveal).
      // SUPER_ADMIN bypasses permissions. CEO directive 2026-05-08.
      const canReveal =
        isAdminLevel(ctx.user) ||
        (ctx.user.permissions ?? []).includes('cart.delete');
      // A Media Buyer (incl. a marketing-team supervisor — still role MEDIA_BUYER)
      // only ever sees their own campaigns' carts.
      const mediaBuyerId =
        ctx.user.role === 'MEDIA_BUYER' ? ctx.user.id : input?.mediaBuyerId;
      // Branch scope must match `marketing.ordersPageBundle`'s "Open carts" count
      // (`countAbandoned`) so the KPI and this list agree: the viewer's active
      // branch, unless an org-wide marketing viewer drilled into one media buyer.
      const orgWideViewer =
        isAdminLevel(ctx.user) || ctx.user.role === 'HEAD_OF_MARKETING';
      const branchId =
        input?.mediaBuyerId && orgWideViewer
          ? undefined
          : ctx.currentBranchId ?? undefined;
      const result = await getCartService().listAbandoned({
        page: input?.page ?? 1,
        limit: input?.limit ?? 25,
        // Always fetched so the phone column follows the order-list rule; the raw
        // value itself is only returned to callers who could already reveal it.
        includeRawPhone: true,
        mediaBuyerId,
        branchId,
        effectiveBranchIds: !branchId ? ctx.effectiveBranchIds : null,
        search: input?.search,
        startDate: input?.startDate,
        endDate: input?.endDate,
        includeRecovered: input?.includeRecovered ?? false,
        sources: input?.sources,
        currencyCodes: input?.sources
          ? [selectedCountryCode(ctx), input.currencyCode].filter((c): c is string => !!c)
          : null,
        productId: input?.productId,
        campaignId: input?.campaignId,
      });
      const shown = await cartPhonesForViewer(result.items, ctx.user);
      return {
        ...result,
        items: shown.map((row, i) => ({ ...row, customerPhone: canReveal ? result.items[i]!.customerPhone : null })),
      };
    }),

  /**
   * Live activity feed — PENDING/ABANDONED/CONVERTED carts in last 6h with linked order status.
   *
   * Accepts `cart.read` (CS-side) OR `marketing.read` (Marketing Overview live feed). The
   * activity feed is the same data either way — what differs is the scope filter the caller
   * applies. CS sees org-wide; Media Buyers / branch-scoped marketing viewers pass
   * `mediaBuyerId` / `branchId` so the service narrows the rows. Without the OR-grant, a
   * Media Buyer would need a brand-new `cart.read` grant just for this feed, which would
   * over-expose other procedures gated on `cart.read`. Keep this OR — it's the least-
   * privilege answer that preserves both sides.
   */
  listActivity: permissionProcedure('cart.read', 'marketing.read')
    .input(
      z
        .object({
          limit: z.number().int().min(1).max(100).default(60),
          mediaBuyerId: z.string().uuid().optional(),
          branchId: z.string().uuid().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      return getCartService().listActivity({
        limit: input?.limit ?? 60,
        mediaBuyerId: input?.mediaBuyerId,
        branchId: input?.branchId,
        effectiveBranchIds: !input?.branchId ? ctx.effectiveBranchIds : null,
      });
    }),

  /**
   * Get cart abandonment stats for CS dashboard. Scoped to the viewer's active
   * branch — org-wide only when the branch switcher is on "All branches"
   * (`currentBranchId` null).
   */
  getStats: permissionProcedure('cart.read').query(async ({ ctx }) => {
    return getCartService().getStats(ctx.currentBranchId, undefined, undefined, ctx.effectiveBranchIds);
  }),

  /**
   * Fetch one cart by id (any status) — powers the "View cart" quick-detail
   * modal on the recovered-from-cart orders list and the Marketing orders
   * cart-abandonment view. `cart.read` OR `marketing.read` (so Media Buyers can
   * open their own carts).
   *
   * The cart-detail modal always shows the customer's full number: a cart is a
   * pre-order lead the viewer is expected to follow up on, so `includeRawPhone`
   * is unconditional here (CEO directive 2026-05-22). A Media Buyer can still
   * only inspect a cart from one of their own campaigns.
   */
  getById: permissionProcedure('cart.read', 'marketing.read')
    .input(z.object({ cartId: z.string().uuid() }))
    .query(async ({ input, ctx }) => {
      const requireMediaBuyerId =
        ctx.user.role === 'MEDIA_BUYER' ? ctx.user.id : undefined;
      return getCartService().getById(input.cartId, {
        includeRawPhone: true,
        requireMediaBuyerId,
        effectiveBranchIds: ctx.effectiveBranchIds,
      });
    }),

  /**
   * Count open abandoned carts — lightweight stat for dashboard overview strips.
   * Gated on `marketing.read` (not `cart.read`) so Media Buyers and supervisors
   * can see their own cart abandonment count without over-exposing other cart procs.
   */
  countAbandoned: permissionProcedure('marketing.read')
    .input(
      z
        .object({
          mediaBuyerId: z.string().uuid().optional(),
          branchId: z.string().uuid().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const mediaBuyerId = ctx.user.role === 'MEDIA_BUYER' ? ctx.user.id : input?.mediaBuyerId;
      return { count: await getCartService().countAbandoned({ mediaBuyerId, branchId: input?.branchId, effectiveBranchIds: !input?.branchId ? ctx.effectiveBranchIds : null }) };
    }),

  /**
   * Count ALL abandoned carts (including those already pulled into cart_orders).
   * The real marketing metric — "how many people started the form but didn't
   * finish". Independent of the cart-orders pull pipeline. Used by the
   * dashboard marketing section and marketing overview stat strip.
   */
  countAllAbandoned: permissionProcedure('marketing.read')
    .input(
      z
        .object({
          startDate: z.string().optional(),
          endDate: z.string().optional(),
          mediaBuyerId: z.string().uuid().optional(),
          branchId: z.string().uuid().optional(),
        })
        .optional(),
    )
    .query(async ({ input, ctx }) => {
      const mediaBuyerId = ctx.user.role === 'MEDIA_BUYER' ? ctx.user.id : input?.mediaBuyerId;
      return {
        count: await getCartService().countAllCarts({
          mediaBuyerId,
          branchId: input?.branchId,
          effectiveBranchIds: !input?.branchId ? ctx.effectiveBranchIds : null,
          startDate: input?.startDate,
          endDate: input?.endDate,
          // Top-bar country pick, same as the dashboard's other tiles.
          currencyCodes: [selectedCountryCode(ctx)].filter((c): c is string => !!c),
        }),
      };
    }),

  /**
   * Reveal the raw customer phone for a dropped-off cart so the rep can
   * Call / SMS / WhatsApp the customer (CEO directive 2026-05-08).
   *
   * Mutation, not a query — the reveal IS the action; auditing it under the
   * acting user's session is the whole point. Gated on `cart.delete` so only
   * roles trusted to act on the backlog can reveal.
   */
  revealPhoneForAbandoned: permissionProcedure('cart.delete')
    .input(z.object({ cartId: z.string().uuid() }))
    .mutation(async ({ input, ctx }) => {
      return getCartService().revealPhoneForAbandonedCart(
        input.cartId,
        ctx.user.id,
        ctx.effectiveBranchIds,
      );
    }),
});
