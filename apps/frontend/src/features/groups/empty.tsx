import type { BotGroup, GroupFilter, Scope } from "@astra/shared";
import { FolderOpen } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { formatInt } from "@/lib/format";
import { groupLabel } from "./lib";

/* Empty states of a group view (Bots, Leaderboard, Overview). */

/**
 * The selected group has no bots: "No bots in “Core”" + Show all bots. `otherScope`: it has bots, but only of the
 * other mode (Live | Paper) — "No paper bots in “Core”".
 */
export function GroupEmptyState({
  group,
  groups,
  onShowAll,
  description,
  compact,
  otherScope,
}: {
  group: GroupFilter;
  groups: readonly BotGroup[];
  onShowAll: () => void;
  description?: string;
  compact?: boolean;
  otherScope?: Scope;
}) {
  const label = groupLabel(group, groups);
  const shown = otherScope === "live" ? "paper" : "live";
  return (
    <EmptyState
      compact={compact}
      icon={FolderOpen}
      title={
        otherScope
          ? group === "none"
            ? `Every ${shown} bot is in a group`
            : `No ${shown} bots in “${label}”`
          : group === "none"
            ? "Every bot is in a group"
            : `No bots in “${label}”`
      }
      description={
        description ??
        (otherScope
          ? `${group === "none" ? "Bots in no group" : `Its bots`} are ${otherScope} — switch to ${otherScope === "live" ? "Live" : "Paper"} to see them.`
          : group === "none"
            ? "Bots taken out of their group show up here."
            : "Add bots from All bots: select them and choose Move to…")
      }
      action={
        <Button variant="outline" onClick={onShowAll}>
          Show all bots
        </Button>
      }
    />
  );
}

/** Next to Clear filters: the rows the group view hides — "3 more in other groups · Show all bots". */
export function OtherGroupsHint({ count, onShowAll }: { count: number; onShowAll: () => void }) {
  if (count <= 0) return null;
  return (
    <span className="flex items-center gap-1.5 text-[13px] text-muted-foreground">
      <span className="tnum">{formatInt(count)} more in other groups</span>
      <span aria-hidden>·</span>
      <button
        type="button"
        onClick={onShowAll}
        className="rounded-sm text-text-2 underline-offset-2 hover:text-foreground hover:underline focus-visible:underline focus-visible:outline-none"
      >
        Show all bots
      </button>
    </span>
  );
}
