import { sumDec } from "@astra/shared";
import { ChevronRight, Plus } from "lucide-react";
import { Fragment, useMemo, type ComponentType } from "react";
import { Link, useMatches } from "react-router";
import { ConnectionPill } from "@/components/status";
import { Button } from "@/components/ui/button";
import { NotificationCenter } from "@/features/notifications/notification-center";
import { useBots } from "@/hooks/queries";
import { formatMoney } from "@/lib/format";
import { useConnectionStore } from "@/stores/connection";
import { KillSwitchButton } from "./kill-switch";
import { UserMenu } from "./user-menu";

/**
 * Route `handle` drives the title: `{ title: "Bots", to: "/bots", Crumb?: Component }`.
 * `Crumb` renders the entity name (e.g. the bot) after the section title.
 */
export interface RouteHandle {
  title: string;
  to?: string;
  Crumb?: ComponentType;
}

function useRouteHandle(): RouteHandle | undefined {
  const matches = useMatches();
  for (let i = matches.length - 1; i >= 0; i--) {
    const h = matches[i]!.handle as RouteHandle | undefined;
    if (h?.title) return h;
  }
  return undefined;
}

export function TopBar() {
  const handle = useRouteHandle();
  const connection = useConnectionStore((s) => s.state);
  const { data: bots } = useBots();
  const totalEquity = useMemo(
    // Live bots only — paper equity is virtual money.
    () => sumDec((bots ?? []).filter((b) => !b.archived && b.mode === "live").map((b) => b.metrics.equity)),
    [bots],
  );

  return (
    <header className="flex h-[60px] shrink-0 items-center gap-3 border-b border-line px-6">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[14px]">
        {handle && (
          <>
            {handle.Crumb && handle.to ? (
              <Link to={handle.to} className="text-muted-foreground transition-colors hover:text-foreground">
                {handle.title}
              </Link>
            ) : (
              <h1 className="font-semibold">{handle.title}</h1>
            )}
            {handle.Crumb && (
              <Fragment>
                <ChevronRight className="size-3.5 text-faint" />
                <span className="min-w-0 truncate font-semibold">
                  <handle.Crumb />
                </span>
              </Fragment>
            )}
          </>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-3">
        <ConnectionPill state={connection} />
        <div className="hidden items-baseline gap-1.5 text-[13px] text-muted-foreground lg:flex">
          Live equity{" "}
          <span className="tnum font-semibold text-foreground">{bots ? formatMoney(totalEquity) : "—"}</span>
        </div>
        <span className="h-5 w-px bg-line" />
        <Button asChild>
          <Link to="/bots/new">
            <Plus className="size-4" />
            New bot
          </Link>
        </Button>
        <NotificationCenter />
        <KillSwitchButton />
        <UserMenu />
      </div>
    </header>
  );
}
