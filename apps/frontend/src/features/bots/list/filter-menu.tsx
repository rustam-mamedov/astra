import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";

export interface FilterOption {
  value: string;
  label: ReactNode;
  count?: number;
}

/** Toolbar filter ("Category · All 8"): label, current value, single-select menu with counts. */
export function FilterMenu({
  label,
  value,
  options,
  total,
  onChange,
}: {
  label: string;
  value: string;
  options: FilterOption[];
  /** Count shown next to "All". */
  total?: number;
  onChange: (value: string) => void;
}) {
  const selected = options.find((o) => o.value === value);
  return (
    <DropdownMenu>
      <FilterTrigger label={label} selected={selected?.label} total={total} />
      <DropdownMenuContent align="start" className="w-auto min-w-52">
        <DropdownMenuRadioGroup value={value} onValueChange={onChange}>
          <DropdownMenuRadioItem value="" className="text-[13px]">
            All
            {total !== undefined && <span className="tnum ml-auto pl-4 text-muted-foreground">{total}</span>}
          </DropdownMenuRadioItem>
          {options.length > 0 && <DropdownMenuSeparator />}
          {options.map((o) => (
            <DropdownMenuRadioItem key={o.value} value={o.value} className="text-[13px]">
              <span className="truncate">{o.label}</span>
              {o.count !== undefined && <span className="tnum ml-auto pl-4 text-muted-foreground">{o.count}</span>}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * The toolbar button of a filter menu ("Status · All 12" / "Status · Running"); a long value truncates (`title`
 * shows it whole). Goes inside a `DropdownMenu`.
 */
export function FilterTrigger({
  label,
  selected,
  title,
  total,
  valueClassName = "max-w-40",
}: {
  label: string;
  /** The selected value; `undefined` reads "All" with `total`. */
  selected: ReactNode | undefined;
  title?: string;
  total?: number;
  /** Width cap of the value (truncates). */
  valueClassName?: string;
}) {
  const on = selected !== undefined;
  return (
    <DropdownMenuTrigger asChild>
      <Button variant="outline" size="sm" className={cn("gap-1.5 px-2.5 font-normal", on && "border-line-strong")}>
        <span className="text-foreground">{label}</span>
        <span
          className={cn(valueClassName, "truncate", on ? "font-medium text-foreground" : "text-muted-foreground")}
          title={title}
        >
          {on ? selected : "All"}
          {!on && total !== undefined && <span className="tnum ml-1">{total}</span>}
        </span>
        <ChevronDown className="size-3.5 text-muted-foreground" />
      </Button>
    </DropdownMenuTrigger>
  );
}
