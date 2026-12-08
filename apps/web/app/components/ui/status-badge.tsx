/**
 * StatusBadge — generic colored badge for any status string.
 * Extend `STATUS_COLOR_MAP` with new status values as they are introduced.
 *
 * For order-specific statuses use <OrderStatusBadge> which has richer dot styling.
 */

import { STATUS_LABELS as ORDER_STATUS_LABELS } from '~/features/shared/order-status';

type BadgeVariant = 'success' | 'warning' | 'danger' | 'info' | 'neutral' | 'brand';
type BadgeSize = 'sm' | 'md' | 'lg';

const variantClasses: Record<BadgeVariant, string> = {
  success: 'bg-success-50 text-success-700 border border-success-200 dark:bg-success-900/20 dark:text-success-400 dark:border-success-800',
  warning: 'bg-warning-50 text-warning-700 border border-warning-200 dark:bg-warning-900/20 dark:text-warning-400 dark:border-warning-800',
  danger: 'bg-danger-50 text-danger-700 border border-danger-200 dark:bg-danger-900/20 dark:text-danger-400 dark:border-danger-800',
  info: 'bg-info-50 text-info-700 border border-info-200 dark:bg-info-900/20 dark:text-info-400 dark:border-info-800',
  neutral: 'bg-surface-100 text-surface-600 border border-surface-200 dark:bg-surface-800 dark:text-surface-300 dark:border-surface-700',
  brand: 'bg-brand-50 text-brand-700 border border-brand-200 dark:bg-brand-900/20 dark:text-brand-400 dark:border-brand-800',
};

const dotColorClasses: Record<BadgeVariant, string> = {
  success: 'bg-success-500',
  warning: 'bg-warning-500',
  danger: 'bg-danger-500',
  info: 'bg-info-500',
  neutral: 'bg-surface-400',
  brand: 'bg-brand-500',
};

const sizeClasses: Record<BadgeSize, string> = {
  sm: 'text-2xs px-1.5 py-0.5 gap-1',
  md: 'text-xs px-2 py-0.5 gap-1.5',
  lg: 'text-sm px-2.5 py-1 gap-1.5',
};

/**
 * A map from arbitrary status string → badge variant.
 * Add entries here as new status values are introduced across modules.
 */
const STATUS_VARIANT_MAP: Record<string, BadgeVariant> = {
  // Generic
  active: 'success',
  inactive: 'neutral',
  enabled: 'success',
  disabled: 'neutral',
  pending: 'warning',
  approved: 'success',
  voided: 'neutral',
  rejected: 'danger',
  cancelled: 'danger',
  completed: 'success',
  failed: 'danger',
  draft: 'neutral',
  archived: 'neutral',
  // Finance / Funding
  sent: 'info',
  received: 'success',
  disputed: 'danger',
  reversed: 'neutral',
  paid: 'success',
  unpaid: 'warning',
  overdue: 'danger',
  partial: 'warning',
  // Marketing
  running: 'success',
  paused: 'warning',
  ended: 'neutral',
  // Push delivery
  delivered: 'success',
  shown: 'info',
  clicked: 'brand',
  // Misc
  new: 'brand',
  open: 'info',
  closed: 'neutral',
  resolved: 'success',
  escalated: 'danger',
  // Staff onboarding
  not_started: 'neutral',
  in_progress: 'info',
  submitted: 'warning',
  // Inventory / stock transfers (pending reused from Generic)
  in_transit: 'brand',
  low_stock: 'danger',
  'low stock': 'danger',
};

interface StatusBadgeProps {
  /** The status string to display */
  status: string;
  /** Explicit variant override — inferred from status string if omitted */
  variant?: BadgeVariant;
  /** Custom display label — defaults to formatted status string */
  label?: string;
  /** @deprecated Default is now dot+text. Kept for backward compat (no-op). */
  showDot?: boolean;
  /** Render only a colored dot (no text/border). Tooltip shows status on tap/hover. */
  dotOnly?: boolean;
  /** @deprecated Default is now dot+text. Kept for backward compat (no-op). */
  textOnly?: boolean;
  /** Opt-in outlined pill style (background + border, no dot). */
  pill?: boolean;
  size?: BadgeSize;
  className?: string;
}

// Acronyms stay upper case: PENDING_HR reads "Pending HR", not "Pending Hr".
const STATUS_ACRONYMS = new Set(['hr', 'cs', 'paye', 'vat']);

function formatStatusLabel(status: string): string {
  return status
    .toLowerCase()
    .split('_')
    .map((w) => (STATUS_ACRONYMS.has(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

const textColorClasses: Record<BadgeVariant, string> = {
  success: 'text-success-600 dark:text-success-400',
  warning: 'text-warning-600 dark:text-warning-400',
  danger: 'text-danger-600 dark:text-danger-400',
  info: 'text-info-600 dark:text-info-400',
  neutral: 'text-app-fg-muted',
  brand: 'text-brand-600 dark:text-brand-400',
};

const dotSizeClasses: Record<BadgeSize, string> = {
  sm: 'w-1 h-1',
  md: 'w-1.5 h-1.5',
  lg: 'w-2 h-2',
};

export function StatusBadge({
  status,
  variant,
  label,
  showDot: _showDot,
  dotOnly = false,
  textOnly: _textOnly,
  pill = false,
  size = 'md',
  className = '',
}: StatusBadgeProps) {
  const resolvedVariant = variant ?? STATUS_VARIANT_MAP[status.toLowerCase()] ?? 'neutral';
  const displayLabel = label ?? ORDER_STATUS_LABELS[status] ?? formatStatusLabel(status);

  if (dotOnly) {
    return (
      <span
        title={displayLabel}
        className={[
          'inline-block rounded-full shrink-0 cursor-default',
          dotColorClasses[resolvedVariant],
          size === 'lg' ? 'w-2.5 h-2.5' : 'w-2 h-2',
          className,
        ]
          .filter(Boolean)
          .join(' ')}
      />
    );
  }

  // Pill variant — outlined badge with background (opt-in)
  if (pill) {
    return (
      <span
        className={[
          'inline-flex items-center rounded-full font-medium leading-none',
          variantClasses[resolvedVariant],
          sizeClasses[size],
          className,
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {displayLabel}
      </span>
    );
  }

  // Default: dot + colored text (no pill background)
  return (
    <span
      className={[
        'inline-flex items-center font-medium whitespace-nowrap',
        sizeClasses[size],
        textColorClasses[resolvedVariant],
        className,
      ].filter(Boolean).join(' ')}
    >
      <span className={`inline-block rounded-full shrink-0 ${dotSizeClasses[size]} ${dotColorClasses[resolvedVariant]}`} />
      {displayLabel}
    </span>
  );
}
