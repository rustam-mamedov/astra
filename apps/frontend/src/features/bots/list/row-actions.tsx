import type { ActionAvailability, Bot } from "@astra/shared";
import { Archive, ArchiveRestore, Copy, MoreHorizontal, SlidersHorizontal, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";
import { BotRunControls, useBotCommands } from "@/components/bot-actions";
import { stop } from "@/components/data-table";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MoveToSubmenu } from "@/features/groups/menus";

/** Quick actions of a bots-table row: run slot + Stop, and an overflow menu (Edit settings, Clone, Move to group, Archive). */
export function BotRowActions({ bot }: { bot: Bot }) {
  const navigate = useNavigate();
  const { availability, request, dialogs, busy } = useBotCommands(bot);

  return (
    <div className="flex items-center justify-end gap-1" onClick={stop}>
      <BotRunControls bot={bot} compact />
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${bot.name}`} disabled={busy}>
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <MenuAction
            icon={SlidersHorizontal}
            availability={availability("edit")}
            onSelect={() => void navigate(`/bots/${bot.id}?tab=settings`)}
          >
            Edit settings
          </MenuAction>
          <MenuAction icon={Copy} availability={availability("clone")} onSelect={() => request("clone")}>
            Clone bot
          </MenuAction>
          <MoveToSubmenu botId={bot.id} />
          <DropdownMenuSeparator />
          {bot.archived ? (
            <MenuAction
              icon={ArchiveRestore}
              availability={availability("unarchive")}
              onSelect={() => request("unarchive")}
            >
              Unarchive
            </MenuAction>
          ) : (
            <MenuAction icon={Archive} availability={availability("archive")} onSelect={() => request("archive")}>
              Archive…
            </MenuAction>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialogs}
    </div>
  );
}

/** Menu item that stays visible when unavailable and explains why. */
function MenuAction({
  icon: Icon,
  availability,
  onSelect,
  children,
}: {
  icon: LucideIcon;
  availability: ActionAvailability;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <DropdownMenuItem disabled={!availability.enabled} onSelect={onSelect} className="items-start py-1.5 text-[13px]">
      <Icon className="mt-px size-3.5 text-muted-foreground" />
      <span className="grid gap-0.5">
        <span>{children}</span>
        {!availability.enabled && availability.reason && (
          <span className="text-[12px] leading-snug text-muted-foreground">{availability.reason}</span>
        )}
      </span>
    </DropdownMenuItem>
  );
}
