import { ChevronDown } from 'lucide-react';
import {
  DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { tr } from '@/lib/i18n';
import { toolbarControlCls } from './helpers';

/* A multi-select filter as one toolbar button: "Technologies" when nothing
   is picked, the item's name when one is, "Technologies (3)" otherwise.
   Replaces rows of chips that pushed the content below the fold. */

export interface FilterOption<T extends string | number> {
  value: T;
  label: string;
  count?: number;
}


export default function FilterMenu<T extends string | number>({ label, options, selected, onChange }: {
  label: string;
  options: FilterOption<T>[];
  selected: T[];
  onChange: (next: T[]) => void;
}) {
  if (options.length === 0) return null;
  const text = selected.length === 0
    ? label
    : selected.length === 1
      ? options.find((o) => o.value === selected[0])?.label ?? label
      : `${label} (${selected.length})`;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className={`${toolbarControlCls} flex items-center gap-1.5 max-w-[220px] ${selected.length ? 'border-accent/60 text-accent' : ''}`}
      >
        <span className="truncate">{text}</span>
        <ChevronDown size={14} className="shrink-0 text-text-tertiary" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64 max-h-[60vh] overflow-y-auto bg-bg-card border-border-default text-text-primary">
        {options.map((o) => (
          <DropdownMenuCheckboxItem
            key={String(o.value)}
            checked={selected.includes(o.value)}
            onSelect={(e) => e.preventDefault()}
            onCheckedChange={(on) => onChange(on ? [...selected, o.value] : selected.filter((v) => v !== o.value))}
            className="cursor-pointer text-[13px]"
          >
            <span className="flex-1 truncate">{o.label}</span>
            {o.count !== undefined && <span className="ml-2 text-xs text-text-tertiary">{o.count}</span>}
          </DropdownMenuCheckboxItem>
        ))}
        {selected.length > 0 && (
          <>
            <DropdownMenuSeparator className="bg-border-default" />
            <DropdownMenuItem onClick={() => onChange([])} className="cursor-pointer text-[13px] text-accent">{tr('Clear')}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
