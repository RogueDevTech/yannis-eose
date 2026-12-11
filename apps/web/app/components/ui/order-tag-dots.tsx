import { useState } from 'react';
import { Modal } from '~/components/ui/modal';
import { Button } from '~/components/ui/button';

export type OrderTagDot = {
  label: string;
  /** Tailwind background class for the dot and chip, e.g. 'bg-info-500'. */
  colorClass: string;
  /** Same colour as hex, for the hover tooltip arrow. */
  hex: string;
  /** Chip text colour when white is unreadable on the colour. */
  textClass?: string;
  /** One or two plain sentences shown when the dot is tapped. */
  description: string;
};

/**
 * Small coloured dots beside the customer name on order lists (Follow Up,
 * Frozen, Delivery due today, Imported...). Hover shows the labels; tapping
 * opens an info modal saying what each one means (owner 2026-12-11: every tag
 * must be clickable, like the external-form icon).
 */
export function OrderTagDots({
  tags,
  title = 'Order tags',
  showHoverLabels = true,
  className = '',
}: {
  tags: OrderTagDot[];
  title?: string;
  /** Hover tooltip with the labels (needs a `group/cust` parent). */
  showHoverLabels?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  if (tags.length === 0) return null;
  const names = tags.map((t) => t.label).join(', ');

  return (
    <span className={`relative inline-flex shrink-0 items-center ${className}`}>
      <button
        type="button"
        // No focus on press: inside a truncated name a focused button scrolls the name sideways.
        onMouseDown={(e) => e.preventDefault()}
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen(true);
        }}
        title={showHoverLabels ? undefined : names}
        aria-label={`${names}: see what this means`}
        className="inline-flex items-center gap-0.5 rounded-full p-1 -m-1 hover:bg-app-fg/10"
      >
        {tags.map((t) => (
          <span key={t.label} className={`inline-flex h-2 w-2 rounded-full ${t.colorClass}`} />
        ))}
      </button>
      {showHoverLabels && (
        <span className="pointer-events-none absolute left-full top-1/2 z-50 ml-2 hidden min-w-max -translate-y-1/2 items-center group-hover/cust:inline-flex">
          <span
            className="-mr-px h-0 w-0 shrink-0 border-y-[5px] border-r-[6px] border-y-transparent"
            style={{ borderRightColor: tags[0]?.hex ?? '#374151' }}
          />
          <span className="inline-flex gap-1">
            {tags.map((t) => (
              <span
                key={t.label}
                className={`inline-flex items-center whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-semibold shadow-lg ${t.textClass ?? 'text-white'} ${t.colorClass}`}
              >
                {t.label}
              </span>
            ))}
          </span>
        </span>
      )}
      {/* Portalled modal: stop its clicks bubbling to the row or card link. */}
      <span className="contents" onClick={(e) => e.stopPropagation()}>
        <Modal open={open} onClose={() => setOpen(false)} maxWidth="max-w-sm" contentClassName="p-5">
          <h3 className="text-base font-semibold text-app-fg">{tags.length === 1 ? tags[0]!.label : title}</h3>
          <div className="mt-4 space-y-3">
            {tags.map((t) => (
              <div key={t.label} className="flex gap-3">
                <span className={`mt-1.5 inline-flex h-2.5 w-2.5 shrink-0 rounded-full ${t.colorClass}`} />
                <div className="min-w-0 text-sm">
                  {tags.length > 1 && <div className="font-semibold text-app-fg">{t.label}</div>}
                  <p className="text-app-fg-muted">{t.description}</p>
                </div>
              </div>
            ))}
          </div>
          <div className="mt-5 flex justify-end border-t border-app-border pt-4">
            <Button size="sm" variant="secondary" onClick={() => setOpen(false)}>
              Close
            </Button>
          </div>
        </Modal>
      </span>
    </span>
  );
}
