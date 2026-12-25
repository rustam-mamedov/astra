import { NO_GROUP_LABEL, type BotGroup, type GroupFilter } from "@astra/shared";
import { Check, ChevronDown, ChevronsUpDown, Folder, FolderCog, FolderInput, FolderPlus } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { FilterTrigger } from "@/features/bots/list/filter-menu";
import { useActiveGroup, useBots } from "@/hooks/queries";
import { formatInt } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useGroupDialogs } from "./store";
import { useMoveBots } from "./hooks";
import { ALL_BOTS_LABEL, countOf, groupCounts, groupLabel, type GroupCounts } from "./lib";

/* Group menus: the view switcher (sidebar + toolbars, one shared state) and "Move to…". */

/** `undefined` until the bots load (no "0" flash). */
function useGroupCounts(groups: readonly BotGroup[]): GroupCounts | undefined {
  const { data: bots } = useBots();
  return useMemo(
    () =>
      bots &&
      groupCounts(
        bots.filter((b) => !b.archived),
        groups,
      ),
    [bots, groups],
  );
}

/** All bots · groups A→Z · No group · New group… · Manage groups… */
function ViewMenuContent({ align = "start", className }: { align?: "start" | "end"; className?: string }) {
  const { group, setGroup, groups, loaded } = useActiveGroup();
  const counts = useGroupCounts(groups);
  const dialogs = useGroupDialogs();
  // No group needs the groups: picked before they load it would be remembered but show All bots.
  const item = (value: GroupFilter, label: string, disabled = false) => (
    <DropdownMenuRadioItem key={value} value={value} className="text-[13px]" disabled={disabled}>
      <span className="truncate" title={label}>
        {label}
      </span>
      {counts && <span className="tnum ml-auto pl-4 text-muted-foreground">{formatInt(countOf(value, counts))}</span>}
    </DropdownMenuRadioItem>
  );
  return (
    <DropdownMenuContent align={align} className={cn("w-auto min-w-56 max-w-72", className)}>
      <DropdownMenuRadioGroup value={group} onValueChange={setGroup}>
        {item("all", ALL_BOTS_LABEL)}
        <DropdownMenuSeparator />
        {groups.map((g) => item(g.id, g.name))}
        {item("none", NO_GROUP_LABEL, !loaded)}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem className="text-[13px]" onSelect={() => dialogs.openCreate()}>
        <FolderPlus className="size-3.5 text-muted-foreground" />
        New group…
      </DropdownMenuItem>
      <DropdownMenuItem className="text-[13px]" onSelect={() => dialogs.openManage()}>
        <FolderCog className="size-3.5 text-muted-foreground" />
        Manage groups…
      </DropdownMenuItem>
    </DropdownMenuContent>
  );
}

/** Sidebar switcher under the logo: the group view of Bots, Leaderboard and Overview. */
export function GroupSwitcher() {
  const { group, groups, pending } = useActiveGroup();
  const counts = useGroupCounts(groups);
  const label = groupLabel(group, groups);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={pending ? "Group" : `Group: ${label}`}
          aria-busy={pending || undefined}
          title={pending ? undefined : label}
          className={cn(
            "flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-[13px] text-text-2 transition-colors hover:bg-hover hover:text-foreground aria-expanded:bg-hover",
            group !== "all" && "text-foreground",
          )}
        >
          <Folder className="size-4 shrink-0 text-muted-foreground" />
          {pending ? (
            // A remembered group is loading: no "All bots" flash.
            <span className="flex-1">
              <span className="block h-3.5 w-20 animate-pulse rounded-md bg-track" />
            </span>
          ) : (
            <>
              <span className={cn("min-w-0 flex-1 truncate text-left", group !== "all" && "font-medium")}>{label}</span>
              {counts && (
                <span className="tnum text-[12px] text-muted-foreground">{formatInt(countOf(group, counts))}</span>
              )}
            </>
          )}
          <ChevronsUpDown className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </DropdownMenuTrigger>
      <ViewMenuContent />
    </DropdownMenu>
  );
}

/**
 * Toolbar filter, the `FilterMenu` trigger ("Group · Core ▾") with the view menu (it also creates and manages
 * groups): on /bots after the All / Live / Paper switch, first on the Overview.
 */
export function GroupFilterMenu() {
  const { group, groups, pending } = useActiveGroup();
  const counts = useGroupCounts(groups);
  const label = groupLabel(group, groups);
  return (
    <DropdownMenu>
      <FilterTrigger
        label="Group"
        selected={pending ? "…" : group !== "all" ? label : undefined}
        title={group !== "all" && !pending ? label : undefined}
        total={counts?.all}
        valueClassName="max-w-28"
      />
      <ViewMenuContent />
    </DropdownMenu>
  );
}

/**
 * Items of a "Move to…" menu: groups A→Z, No group, New group… (creates it, then moves). `current`: the group every
 * moved bot is already in (checked and disabled); `undefined` when they differ.
 */
export function MoveToItems({
  botIds,
  current,
  onMoved,
}: {
  botIds: string[];
  current?: GroupFilter;
  onMoved?: () => void;
}) {
  const { groups } = useActiveGroup();
  const move = useMoveBots();
  const dialogs = useGroupDialogs();
  // `mutateAsync`, not `mutate(…, { onSuccess })`: the menu unmounts on select, and a per-call callback would be
  // dropped with it.
  const run = (group: BotGroup | null) =>
    move.mutateAsync({ botIds, group }).then(
      () => onMoved?.(),
      () => {}, // toasted by useAction
    );
  const item = (key: string, label: string, group: BotGroup | null) => {
    const here = current === (group?.id ?? "none");
    return (
      <DropdownMenuItem
        key={key}
        className="text-[13px]"
        disabled={here || move.isPending}
        onSelect={() => void run(group)}
      >
        <span className="min-w-0 flex-1 truncate" title={label}>
          {label}
        </span>
        {here && <Check className="size-3.5 text-muted-foreground" />}
      </DropdownMenuItem>
    );
  };
  return (
    <>
      {groups.map((g) => item(g.id, g.name, g))}
      {item("none", NO_GROUP_LABEL, null)}
      <DropdownMenuSeparator />
      <DropdownMenuItem className="text-[13px]" onSelect={() => dialogs.openCreate({ moveBotIds: botIds, onMoved })}>
        <FolderPlus className="size-3.5 text-muted-foreground" />
        New group…
      </DropdownMenuItem>
    </>
  );
}

/** "Move to group" submenu of a bot's row menu; the bot's group is checked. */
export function MoveToSubmenu({ botId }: { botId: string }) {
  const { byBot } = useActiveGroup();
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger className="py-1.5 text-[13px]">
        <FolderInput className="size-3.5 text-muted-foreground" />
        Move to group
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="w-auto min-w-48 max-w-72">
        <MoveToItems botIds={[botId]} current={byBot.get(botId)?.id ?? "none"} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

/**
 * Bot page meta row: a folder icon and "Core" / "No group", a menu that moves the bot. Hidden (with its `separator`)
 * until the groups load — a failed load must not read as "No group".
 */
export function BotGroupControl({ botId, separator }: { botId: string; separator?: ReactNode }) {
  const { byBot, loaded } = useActiveGroup();
  if (!loaded) return null;
  const g = byBot.get(botId);
  return (
    <>
      {separator}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`Group: ${g?.name ?? NO_GROUP_LABEL}. Move to another group`}
            title={g ? `Group: ${g.name}` : NO_GROUP_LABEL}
            className="inline-flex max-w-[140px] shrink-0 items-center gap-1 rounded-sm text-text-2 underline-offset-4 outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring/50 aria-expanded:text-foreground"
          >
            <Folder className="size-3.5 shrink-0 opacity-80" />
            <span className="truncate">{g?.name ?? NO_GROUP_LABEL}</span>
            <ChevronDown className="size-3 shrink-0 opacity-70" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-auto min-w-48 max-w-72">
          <MoveToItems botIds={[botId]} current={g?.id ?? "none"} />
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
