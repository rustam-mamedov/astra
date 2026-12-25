import { ApiError, type Bot } from "@astra/shared";
import { useState } from "react";
import { useParams } from "react-router";
import { EntityNotFound } from "@/app/not-found";
import { useBotCommands } from "@/components/bot-actions";
import { QueryError } from "@/components/query-error";
import { Skeleton } from "@/components/ui/skeleton";
import { useBot, useBots } from "@/hooks/queries";
import { BotBanners } from "./detail/bot-banners";
import { BotHeader } from "./detail/bot-header";
import { BudgetDialog, type BudgetKind } from "./detail/budget-dialog";
import { BudgetTab } from "./detail/budget-tab";
import { useBotRealtime, useBotTab } from "./detail/hooks";
import { KpiStrip, KpiStripSkeleton } from "./detail/kpi-strip";
import { LogsTab } from "./detail/logs-tab";
import { OrdersTab } from "./detail/orders-tab";
import { OverviewTab } from "./detail/overview-tab";
import { PositionsTab } from "./detail/positions-tab";
import { SettingsTab } from "./detail/settings/settings-tab";
import { TabNav } from "./detail/tab-nav";
import { TradesTab } from "./detail/trades-tab";

function isNotFound(err: unknown): boolean {
  if (err instanceof ApiError && /not[_\s-]?found/i.test(err.code)) return true;
  return err instanceof Error && /not found/i.test(err.message);
}

/** Bot page: header, banners, KPIs and tabbed sections. */
export function BotPage() {
  const id = useParams().id ?? "";
  const q = useBot(id);
  const list = useBots();

  // Keyed: browser Back can lead from one bot straight to another, and an open Stop or Withdraw dialog must not
  // carry over to it.
  if (q.data) return <BotDetail key={q.data.id} bot={q.data} />;

  if (q.isError) {
    const missingFromList = list.data !== undefined && !list.data.some((b) => b.id === id);
    if (missingFromList || isNotFound(q.error)) {
      return <EntityNotFound what="Bot" backTo="/bots" backLabel="Back to bots" />;
    }
    return (
      <div className="py-6">
        <QueryError what="this bot" onRetry={() => void q.refetch()} retrying={q.isFetching} />
      </div>
    );
  }

  return <BotPageSkeleton />;
}

function BotDetail({ bot }: { bot: Bot }) {
  useBotRealtime(bot.id);
  const commands = useBotCommands(bot);
  const [tab, setTab] = useBotTab();
  const [budget, setBudget] = useState<BudgetKind | null>(null);
  const edit = commands.availability("edit");
  const m = bot.metrics;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <BotHeader bot={bot} commands={commands} onBudget={setBudget} onEdit={() => setTab("settings")} />
      <BotBanners bot={bot} onSettings={() => setTab("settings")} />
      <KpiStrip bot={bot} />

      <div className="flex min-w-0 flex-col gap-3">
        <TabNav
          value={tab}
          onChange={setTab}
          counts={{ positions: m.openPositions, orders: m.openOrders, trades: m.tradesCount }}
        />
        <div role="tabpanel" aria-label={tab} className="min-w-0">
          {tab === "overview" && <OverviewTab bot={bot} edit={edit} onTab={setTab} />}
          {tab === "positions" && <PositionsTab bot={bot} />}
          {tab === "orders" && <OrdersTab bot={bot} />}
          {tab === "trades" && <TradesTab bot={bot} />}
          {tab === "budget" && (
            <BudgetTab bot={bot} availability={commands.availability("budget")} onBudget={setBudget} />
          )}
          {tab === "logs" && <LogsTab bot={bot} />}
          {tab === "settings" && <SettingsTab bot={bot} commands={commands} />}
        </div>
      </div>

      <BudgetDialog bot={bot} kind={budget} onClose={() => setBudget(null)} />
      {commands.dialogs}
    </div>
  );
}

function BotPageSkeleton() {
  return (
    <div className="flex flex-col gap-4" aria-busy>
      <div className="flex items-start justify-between gap-4">
        <div className="grid gap-2.5">
          <Skeleton className="h-6 w-56" />
          <Skeleton className="h-3.5 w-80" />
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-8 w-20" />
          <Skeleton className="h-8 w-20" />
          <Skeleton className="h-8 w-24" />
        </div>
      </div>
      <KpiStripSkeleton />
      <Skeleton className="h-[38px] w-full" />
      <Skeleton className="h-[320px] w-full rounded-xl" />
    </div>
  );
}
