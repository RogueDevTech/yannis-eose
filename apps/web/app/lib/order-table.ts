/**
 * Wrapper class for order list tables: tighter cell padding below 2xl so every
 * column fits on a laptop screen. Wide screens keep the normal padding.
 */
export const ORDER_TABLE_PANEL_CLASS =
  'max-2xl:[&_td]:px-2 max-2xl:[&_th]:px-2';

/** Same, up to 1800px: for lists with an extra column (Funnel Orders: Created + Assigned). */
export const ORDER_TABLE_PANEL_WIDE_CLASS =
  'max-[1799px]:[&_td]:px-2 max-[1799px]:[&_th]:px-2';
