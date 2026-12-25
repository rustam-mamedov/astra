import { inGroup, PLATFORM_LABELS } from "@astra/shared";
import { Bot, Layers, LayoutGrid, Search, Settings, Trophy, Wallet, type LucideIcon } from "lucide-react";
import { useMemo } from "react";
import { NavLink } from "react-router";
import { Logo } from "@/components/logo";
import { PaperBadge } from "@/components/status";
import { GroupSwitcher } from "@/features/groups/menus";
import { useAccounts, useActiveGroup, useBots } from "@/hooks/queries";
import { accountAlerts } from "@/lib/paper";
import { cn, IS_MAC } from "@/lib/utils";

export function Sidebar({ onSearch }: { onSearch: () => void }) {
  const { data: bots } = useBots();
  const { data: accounts } = useAccounts();
  const { group, byBot, pending: groupPending } = useActiveGroup();

  // The Bots count and Running now follow the group view (nothing while a remembered group resolves).
  const shown = groupPending ? undefined : bots;
  const liveBots = useMemo(
    () => (shown ?? []).filter((b) => !b.archived && inGroup(b.id, group, byBot)),
    [shown, group, byBot],
  );
  const running = useMemo(() => liveBots.filter((b) => b.status === "running"), [liveBots]);
  const runningElsewhere = useMemo(
    () => (shown ?? []).filter((b) => !b.archived && b.status === "running" && !inGroup(b.id, group, byBot)).length,
    [shown, group, byBot],
  );
  // The red count is live-only; paper problems show on the Accounts page as a muted label.
  const accountIssues = accountAlerts(accounts ?? []).length;

  return (
    <aside className="flex w-[232px] shrink-0 flex-col px-3 pt-4 pb-3">
      <div className="flex items-center gap-2.5 px-2">
        <Logo />
        <span className="ml-auto rounded-md border border-line px-1.5 py-0.5 text-[11.5px] text-muted-foreground">
          {PLATFORM_LABELS.polymarket}
        </span>
      </div>

      <button
        type="button"
        onClick={onSearch}
        className="mt-4 flex h-9 items-center gap-2 rounded-lg border border-line bg-panel px-2.5 text-[13px] text-muted-foreground transition-colors hover:border-line-strong hover:text-text-2"
      >
        <Search className="size-3.5" />
        <span className="flex-1 truncate text-left">Search bots, markets…</span>
        <kbd className="font-sans text-[11px] text-tertiary">{IS_MAC ? "⌘K" : "Ctrl K"}</kbd>
      </button>

      <nav className="mt-4 grid gap-0.5" aria-label="Main">
        <NavItem to="/" icon={LayoutGrid} label="Overview" end />
        <NavItem to="/bots" icon={Bot} label="Bots" count={shown ? liveBots.length : undefined} />
        <NavItem to="/leaderboard" icon={Trophy} label="Leaderboard" />
        <NavItem to="/strategies" icon={Layers} label="Strategies" />
        <NavItem to="/accounts" icon={Wallet} label="Accounts" alert={accountIssues || undefined} />
      </nav>

      {/* The group view right above Running now, which follows it. */}
      <div className="mt-3 border-t border-line pt-3">
        <GroupSwitcher />
      </div>

      {(running.length > 0 || runningElsewhere > 0) && (
        <div className="mt-3 min-h-0 flex-1 overflow-y-auto">
          <div className="px-2.5 pb-1.5 text-[12px] text-muted-foreground">Running now</div>
          <ul className="grid gap-0.5">
            {running.map((b) => (
              <li key={b.id}>
                <NavLink
                  to={`/bots/${b.id}`}
                  className={({ isActive }) =>
                    cn(
                      "flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13px] text-text-2 transition-colors hover:bg-hover hover:text-foreground",
                      isActive && "bg-nav-active text-foreground",
                    )
                  }
                >
                  <span className="size-1.5 shrink-0 rounded-full bg-gain" />
                  <span className="truncate">{b.name}</span>
                  {b.mode === "paper" && <PaperBadge size="sm" className="ml-auto" />}
                </NavLink>
              </li>
            ))}
          </ul>
          {running.length === 0 && (
            <div className="flex h-8 items-center px-2.5 text-[13px] text-muted-foreground">None in this group</div>
          )}
          {runningElsewhere > 0 && (
            <div className="px-2.5 pt-1.5 text-[12px] text-muted-foreground">+{runningElsewhere} in other groups</div>
          )}
        </div>
      )}

      <div className="mt-auto pt-3">
        <NavItem to="/settings" icon={Settings} label="Settings" />
      </div>
    </aside>
  );
}

function NavItem({
  to,
  icon: Icon,
  label,
  count,
  alert,
  end,
}: {
  to: string;
  icon: LucideIcon;
  label: string;
  count?: number;
  alert?: number;
  end?: boolean;
}) {
  return (
    <NavLink
      to={to}
      end={end}
      className={({ isActive }) =>
        cn(
          "flex h-8 items-center gap-2.5 rounded-md px-2.5 text-[13.5px] text-text-2 transition-colors hover:bg-hover hover:text-foreground",
          isActive && "bg-nav-active font-medium text-foreground",
        )
      }
    >
      <Icon className="size-4 shrink-0 opacity-80" />
      <span className="flex-1">{label}</span>
      {alert !== undefined && (
        <span
          className="tnum rounded-[5px] bg-loss-tint px-1.5 text-[11.5px] leading-[18px] font-medium text-loss-text"
          aria-label={alert === 1 ? "1 account needs attention" : `${alert} accounts need attention`}
        >
          {alert}
        </span>
      )}
      {count !== undefined && alert === undefined && (
        <span className="tnum text-[12px] text-muted-foreground">{count}</span>
      )}
    </NavLink>
  );
}
