import { OrderTagDots } from '~/components/ui/order-tag-dots';

/**
 * Small coloured dot marking HOW an order entered the system, shown beside the
 * customer name on list rows. Hovering reveals the full label.
 *
 * Today it only marks imports. A migrated historical order looks identical to a
 * live one everywhere it appears, which is misleading during (and after) a CRM
 * migration: imported rows skip dedup, CS routing and notifications, and their
 * dates are back-stamped from the source file. Marking them keeps that visible.
 *
 * A dot rather than a text pill, matching the existing Follow Up / Frozen
 * indicators: on a dense list the customer name is the thing that must stay
 * readable, and an "Imported" word-pill on thousands of migrated rows would
 * crowd out the name it sits next to.
 */
export function OrderSourceTag({
  orderSource,
  className,
}: {
  orderSource?: string | null;
  className?: string;
}) {
  if (orderSource !== 'import') return null;
  // Tap explains it (owner 2026-12-11: every tag must be clickable).
  return (
    <OrderTagDots
      className={`ml-1.5 align-middle ${className ?? ''}`}
      showHoverLabels={false}
      tags={[
        {
          label: 'Imported',
          colorClass: 'bg-brand-500',
          hex: '#2563eb',
          description:
            'Imported from a previous CRM, not submitted on our form. Imported orders skip duplicate checks, CS routing and notifications, and their dates come from the imported file.',
        },
      ]}
    />
  );
}
