import type { GroupFilter } from "@astra/shared";
import { ChevronDown, FolderInput } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { MoveToItems } from "@/features/groups/menus";
import { formatInt } from "@/lib/format";
import type { BotSelection } from "./selection";

/**
 * Replaces the toolbar while bots are selected: "3 selected · Move to… ▾ · Clear". Clearing (here, after a move or
 * with Escape) returns focus to the header checkbox.
 */
export function BulkBar({
  sel,
  current,
}: {
  sel: BotSelection;
  /** The group every selected bot is in (for the menu's check mark), if they share one. */
  current: GroupFilter | undefined;
}) {
  return (
    <div className="flex min-h-7 flex-wrap items-center gap-2" role="group" aria-label="Selected bots">
      <span className="tnum px-1 text-[13px] font-medium text-foreground" aria-live="polite">
        {formatInt(sel.ids.length)} selected
      </span>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" size="sm" className="gap-1.5 px-2.5 font-normal">
            <FolderInput className="size-3.5 text-muted-foreground" />
            Move to…
            <ChevronDown className="size-3.5 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-auto min-w-52 max-w-72">
          <MoveToItems botIds={sel.ids} current={current} onMoved={sel.clear} />
        </DropdownMenuContent>
      </DropdownMenu>
      <Button variant="ghost" size="sm" onClick={sel.clear} className="text-muted-foreground">
        Clear
      </Button>
    </div>
  );
}
