import { MoreHorizontal } from 'lucide-react';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import type { ActionMenuItem } from '@/shared/types';
import { ActionMenu, Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/shared/ui';
import { cn } from '@/shared/utils';

type SidebarRowOptionsProps = {
  label: string;
  ariaLabel: string;
  items: ActionMenuItem[];
  sheet?: { name: string; description?: string; groupLabel: string };
};

/** Gives sidebar project and session rows the same desktop popover and mobile action sheet. */
export default function SidebarRowOptions({ label, ariaLabel, items, sheet }: SidebarRowOptionsProps) {
  const { t } = useTranslation();
  const id = useId();
  // The compact row owns its sheet so choosing an action dismisses it first.
  const [isOpen, setIsOpen] = useState(false);

  if (!sheet) {
    return (
      <ActionMenu
        label={label}
        ariaLabel={ariaLabel}
        icon={MoreHorizontal}
        iconOnly
        portal
        variant="ghost"
        size="icon"
        triggerClassName="h-7 w-7 text-muted-foreground opacity-70 hover:bg-muted hover:opacity-100"
        menuClassName="w-[260px] rounded-xl p-1.5 shadow-xl"
        items={items}
      />
    );
  }

  return (
    <div className="flex shrink-0" onClick={(event) => event.stopPropagation()}>
      <Dialog open={isOpen} onOpenChange={setIsOpen}>
        <DialogTrigger
          aria-label={ariaLabel}
          aria-haspopup="dialog"
          aria-expanded={isOpen}
          className="ml-1 flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted active:scale-95"
        >
          <MoreHorizontal className="h-4 w-4" />
        </DialogTrigger>
        <DialogContent
          aria-labelledby={`${id}-title`}
          aria-describedby={`${id}-description`}
          animationClassName="animate-bottom-sheet-content-show motion-reduce:animate-none"
          className="bottom-0 left-0 top-auto max-h-[85dvh] max-w-none translate-x-0 translate-y-0 overflow-y-auto rounded-b-none rounded-t-2xl border-x-0 border-b-0 px-4 pb-safe-area-inset-bottom pt-3"
        >
          <DialogTitle id={`${id}-title`}>{label}</DialogTitle>
          <div className="mx-auto mb-4 h-1 w-10 rounded-full bg-muted-foreground/30" aria-hidden="true" />
          <div id={`${id}-description`} className="mb-4 px-1">
            <p className="truncate text-sm font-medium text-foreground" title={sheet.name}>{sheet.name}</p>
            {sheet.description && <p className="text-xs text-muted-foreground">{sheet.description}</p>}
          </div>
          <div role="group" aria-label={sheet.groupLabel} className="space-y-2">
            {items.map((item) => (
              <button
                key={item.key}
                type="button"
                disabled={item.disabled || item.loading}
                className={cn('flex min-h-12 w-full items-center gap-3 rounded-xl border border-border px-4 py-3 text-left text-sm font-medium active:bg-muted disabled:opacity-40', item.isDanger && 'text-destructive')}
                onClick={() => {
                  setIsOpen(false);
                  item.onSelect();
                }}
              >
                {item.icon && <item.icon className="h-5 w-5 shrink-0" aria-hidden />}
                <span>{item.label}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setIsOpen(false)}
            className="mb-3 mt-2 min-h-11 w-full rounded-xl text-sm font-medium text-muted-foreground transition-colors active:bg-muted"
          >
            {t('cancel', { defaultValue: 'Cancel' })}
          </button>
        </DialogContent>
      </Dialog>
    </div>
  );
}
