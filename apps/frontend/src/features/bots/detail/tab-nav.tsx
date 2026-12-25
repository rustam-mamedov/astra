import { cn } from "@/lib/utils";
import { BOT_TAB_LABELS, BOT_TABS, type BotTab } from "./hooks";

/** Underline tab bar bound to `?tab=`. */
export function TabNav({
  value,
  onChange,
  counts,
}: {
  value: BotTab;
  onChange: (tab: BotTab) => void;
  counts: Partial<Record<BotTab, number>>;
}) {
  return (
    <nav
      role="tablist"
      aria-label="Bot sections"
      className="flex h-[38px] items-stretch gap-[22px] border-b border-line"
    >
      {BOT_TABS.map((t) => {
        const on = t === value;
        const count = counts[t];
        return (
          <button
            key={t}
            type="button"
            role="tab"
            aria-selected={on}
            aria-controls={`bot-tab-${t}`}
            onClick={() => onChange(t)}
            className={cn(
              "-mb-px inline-flex items-center gap-1.5 border-b-2 border-transparent text-[13.5px] font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:text-foreground",
              on && "border-info text-foreground",
            )}
          >
            {BOT_TAB_LABELS[t]}
            {count !== undefined && count > 0 && (
              <span className="tnum inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-track px-1.5 text-[11.5px] text-text-2">
                {count}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
