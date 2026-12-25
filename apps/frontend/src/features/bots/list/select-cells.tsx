import type { Bot } from "@astra/shared";
import { stop } from "@/components/data-table";
import { Checkbox } from "@/components/ui/checkbox";
import { headerState, useSelection } from "./selection";

/* Checkbox column cells on /bots (as the Leaderboard's compare column): the whole cell is the label. They
   read the selection from `BotSelectionContext`, so the table's columns stay the same while it changes. */

export function SelectAllCell() {
  const { ids, visible, toggleAll, headerRef } = useSelection();
  return (
    <span className="flex items-center" onClick={stop}>
      <Checkbox
        ref={headerRef}
        aria-label="Select all bots shown"
        checked={headerState(ids.length, visible)}
        disabled={visible === 0}
        onCheckedChange={(on) => toggleAll(on === true)}
      />
    </span>
  );
}

export function SelectRowCell({ bot }: { bot: Bot }) {
  const sel = useSelection();
  return (
    <label className="-my-2 flex min-h-11 cursor-pointer items-center py-2" onClick={stop}>
      <Checkbox
        aria-label={`Select ${bot.name}`}
        checked={sel.has(bot.id)}
        onCheckedChange={(on) => sel.toggle(bot.id, on === true)}
      />
    </label>
  );
}
