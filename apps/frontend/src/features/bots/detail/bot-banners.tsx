import { ACCOUNT_STATUS_LABELS, isStopLossBreached, stopLossThreshold, type Bot } from "@astra/shared";
import { Link } from "react-router";
import { Banner } from "@/components/banner";
import { Button } from "@/components/ui/button";
import { flatPages, useAccounts, useBotLogs } from "@/hooks/queries";
import { formatMoney } from "@/lib/format";

const ERROR_LOGS = { levels: ["ERROR" as const] };

/** Bot-level alerts under the header. The global kill-switch banner lives in the shell. */
export function BotBanners({ bot, onSettings }: { bot: Bot; onSettings: () => void }) {
  const { data: accounts } = useAccounts();
  // Same query (and cache) as the Logs tab opened by "View log" (`?level=ERROR`).
  const { data } = useBotLogs(bot.id, ERROR_LOGS, { enabled: bot.status === "error" });
  const logs = flatPages(data);
  const account = accounts?.find((a) => a.id === bot.accountId);
  const breached = isStopLossBreached(bot);
  const banners = [];

  if (bot.status === "error") {
    const lastError = logs ? findLastError(logs) : undefined;
    banners.push(
      <Banner
        key="error"
        tone="loss"
        title="Bot error"
        action={
          <Button variant="outline" size="sm" asChild>
            <Link to={errorLogHref(lastError)}>View log</Link>
          </Button>
        }
      >
        {bot.errorMessage ?? "The bot stopped trading after an error."}
        {bot.metrics.openOrders > 0 &&
          ` ${bot.metrics.openOrders} open ${bot.metrics.openOrders === 1 ? "order is" : "orders are"} still on the book.`}
      </Banner>,
    );
  }

  if (!bot.archived && breached) {
    banners.push(
      <Banner
        key="sl"
        tone="warn"
        title="Stop-loss limit breached"
        action={
          <Button variant="outline" size="sm" onClick={onSettings}>
            Adjust limit
          </Button>
        }
      >
        Total PnL {formatMoney(bot.metrics.totalPnl, { sign: true })} is at or below the{" "}
        {/* Breached implies a stop-loss is set. */}
        {formatMoney(stopLossThreshold(bot)!)} limit. Raise the limit or turn the stop-loss off in Settings before
        resuming.
      </Banner>,
    );
  } else if (
    !bot.archived &&
    bot.statusReason === "stop_loss" &&
    (bot.status === "paused" || bot.status === "stopped")
  ) {
    banners.push(
      <Banner key="sl" tone="info" icon="info" title="Stopped by stop-loss">
        {bot.risk.stopLoss
          ? "Total PnL is above the limit now; the bot can be started again."
          : "The stop-loss has since been turned off; the bot can be started again."}
      </Banner>,
    );
  }

  if (!bot.archived && bot.statusReason === "kill_switch" && bot.status !== "running") {
    banners.push(
      <Banner key="ks" tone="warn" icon="power" title="Halted by the kill switch">
        Start it again manually when you are ready.
      </Banner>,
    );
  }

  // Not before the account list has loaded: a failed request must not read as a deleted account.
  if (!bot.archived && accounts && (!account || account.deleted)) {
    banners.push(
      <Banner key="acc-del" tone="loss" title="Account deleted">
        The bot's account no longer exists. It can't trade; history stays available.
      </Banner>,
    );
  } else if (!bot.archived && account && account.status !== "connected") {
    banners.push(
      <Banner
        key="acc"
        tone={account.status === "error" ? "loss" : "warn"}
        title={`Account ${ACCOUNT_STATUS_LABELS[account.status].toLowerCase()}`}
        action={
          <Button variant="outline" size="sm" asChild>
            <Link to={`/accounts/${encodeURIComponent(account.id)}`}>Open account</Link>
          </Button>
        }
      >
        {account.statusMessage ??
          (account.status === "balance_mismatch"
            ? "Real cash is below what the bots have allocated; some orders may be rejected."
            : "Trading actions are unavailable until the account is fixed.")}
      </Banner>,
    );
  }

  if (banners.length === 0) return null;
  return <div className="flex flex-col gap-2">{banners}</div>;
}

function findLastError(logs: { id: string; level: string; ts: string }[]) {
  let best: { id: string; ts: string } | undefined;
  for (const l of logs) {
    if (l.level === "ERROR" && (!best || l.ts > best.ts)) best = l;
  }
  return best;
}

function errorLogHref(log: { id: string } | undefined) {
  const p = new URLSearchParams({ tab: "logs", level: "ERROR" });
  if (log) p.set("log", log.id);
  return `?${p.toString()}`;
}
