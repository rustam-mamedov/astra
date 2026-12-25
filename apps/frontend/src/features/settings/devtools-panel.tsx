import { type ConnectionState } from "@astra/shared";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Segmented } from "@/components/segmented";
import { AccountStatusPill, BotStatusPill, Pill } from "@/components/status";
import { DisabledReason } from "@/components/hint";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useAccounts, useBots, useMarkets, useSystemState } from "@/hooks/queries";
import { cn } from "@/lib/utils";
import { errorMessage, useAction } from "@/hooks/mutations";
import {
  failAccount,
  resolveMarket,
  restoreAccount,
  setConnection,
  setPaperEnabled,
  triggerStopLoss,
} from "@/mock/devtools";
import { useConnectionStore } from "@/stores/connection";
import { useDevToolsStore } from "@/stores/devtools";

const CONNECTION_OPTIONS = [
  { value: "live", label: "Live" },
  { value: "reconnecting", label: "Reconnecting…" },
  { value: "offline", label: "Offline" },
] as const satisfies readonly { value: ConnectionState; label: string }[];

/**
 * Demo-mode developer tools. Rendered both in Settings and in the
 * floating DevToolsFab sheet — the same component, so both entry points behave identically.
 */
export function DevToolsPanel({ wide = false }: { wide?: boolean }) {
  if (!wide) {
    return (
      <div className="flex flex-col">
        <ConnectionSection />
        <SimulatorSection />
        <PaperSection />
        <StopLossTrigger />
        <AccountTrigger />
        <MarketTrigger />
      </div>
    );
  }
  return (
    <div className="grid grid-cols-2 gap-x-8">
      <div className="flex flex-col">
        <ConnectionSection />
        <SimulatorSection />
        <PaperSection />
      </div>
      <div className="flex flex-col">
        <StopLossTrigger />
        <AccountTrigger />
        <MarketTrigger />
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- layout bits */

function Section({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2.5 border-b border-line py-3.5 last:border-b-0">
      <div>
        <h3 className="text-[13px] font-medium">{title}</h3>
        {hint && <p className="mt-0.5 text-[12px] leading-relaxed text-muted-foreground">{hint}</p>}
      </div>
      {children}
    </section>
  );
}

function ToggleRow({
  id,
  label,
  description,
  checked,
  onChange,
  right,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  right?: ReactNode;
}) {
  return (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="flex cursor-pointer items-center gap-2 text-[13px] text-foreground">
          {label}
          {right}
        </label>
        <p className="text-[12px] leading-relaxed text-muted-foreground">{description}</p>
      </div>
      <Switch id={id} checked={checked} onCheckedChange={onChange} className="mt-0.5" />
    </div>
  );
}

/* ---------------------------------------------------------------- connection & simulator */

function ConnectionSection() {
  const state = useConnectionStore((s) => s.state);
  return (
    <Section title="Connection" hint="Drives the top-bar indicator. While not live, no real-time events are delivered.">
      <Segmented
        aria-label="Simulated connection state"
        size="md"
        value={state}
        onChange={(s) => {
          setConnection(s).catch((err: unknown) => toast.error(errorMessage(err)));
        }}
        options={CONNECTION_OPTIONS}
        className="self-start"
      />
    </Section>
  );
}

function SimulatorSection() {
  const { simulatorPaused, rareEvents, failNextAction, setSimulatorPaused, setRareEvents, setFailNextAction } =
    useDevToolsStore();
  return (
    <Section title="Simulator">
      <ToggleRow
        id="dt-sim-paused"
        label="Pause simulator"
        description="Freezes price ticks, fills, logs and equity updates."
        checked={simulatorPaused}
        onChange={setSimulatorPaused}
        right={simulatorPaused ? <Pill tone="warn">Paused</Pill> : undefined}
      />
      <ToggleRow
        id="dt-rare-events"
        label="Rare random events"
        description="Occasional stop-loss triggers and early market resolutions."
        checked={rareEvents}
        onChange={setRareEvents}
      />
      <ToggleRow
        id="dt-fail-next"
        label="Fail next action"
        description="The next user action ends with an error toast. Resets itself after one failure."
        checked={failNextAction}
        onChange={setFailNextAction}
        right={failNextAction ? <Pill tone="loss">Armed</Pill> : undefined}
      />
    </Section>
  );
}

/** The engine's `PAPER_ENABLED` — drives the "Paper trading is turned off" states. */
function PaperSection() {
  const { data: system } = useSystemState();
  const enabled = system?.paperEnabled === true;
  return (
    <Section title="Paper trading">
      <ToggleRow
        id="dt-paper-enabled"
        label="Paper trading enabled"
        description="When off, paper accounts and bots keep their data but can't trade or be created."
        checked={enabled}
        onChange={(on) => {
          setPaperEnabled(on).catch((err: unknown) => toast.error(errorMessage(err)));
        }}
        right={enabled ? undefined : <Pill tone="neutral">Off</Pill>}
      />
    </Section>
  );
}

/* ---------------------------------------------------------------- entity triggers */

function EntitySelect({
  value,
  onChange,
  placeholder,
  disabled,
  children,
  className,
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
  disabled?: boolean;
  children: ReactNode;
  className?: string;
  label: string;
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger aria-label={label} className={cn("h-8 min-w-0 flex-1 text-[13px]", className)}>
        <SelectValue placeholder={placeholder} />
      </SelectTrigger>
      <SelectContent position="popper" className="max-h-72">
        {children}
      </SelectContent>
    </Select>
  );
}

function StopLossTrigger() {
  const { data: bots, isLoading } = useBots();
  const [botId, setBotId] = useState("");
  const candidates = (bots ?? []).filter((b) => !b.archived && (b.status === "running" || b.status === "paused"));
  const selected = candidates.find((b) => b.id === botId);
  const trigger = useAction({
    fn: (bot: { id: string; name: string }) => triggerStopLoss(bot.id),
    success: (_r, bot) => `Stop-loss triggered on ${bot.name}`,
    onSuccess: () => setBotId(""),
  });
  return (
    <Section
      title="Trigger stop-loss"
      hint="Drops the bot's equity below its stop-loss threshold and runs the configured action."
    >
      <div className="flex items-center gap-2">
        <EntitySelect
          label="Bot"
          value={selected ? botId : ""}
          onChange={setBotId}
          placeholder={
            isLoading
              ? "Loading bots…"
              : candidates.length
                ? "Select a running or paused bot"
                : "No running or paused bots"
          }
          disabled={!candidates.length}
        >
          {candidates.map((b) => (
            <SelectItem key={b.id} value={b.id}>
              <span className="truncate">{b.name}</span>
              <BotStatusPill status={b.status} />
            </SelectItem>
          ))}
        </EntitySelect>
        <DisabledReason reason={selected ? undefined : "Select a bot first"}>
          <Button
            variant="outline"
            disabled={!selected || trigger.isPending}
            onClick={() => selected && trigger.mutate(selected)}
          >
            Trigger
          </Button>
        </DisabledReason>
      </div>
    </Section>
  );
}

function AccountTrigger() {
  const { data: accounts, isLoading } = useAccounts();
  const [accountId, setAccountId] = useState("");
  // Credentials failures are live-only (a paper account has no credentials).
  const list = (accounts ?? []).filter((a) => !a.deleted && a.kind === "live");
  const selected = list.find((a) => a.id === accountId);
  const fail = useAction({
    fn: (account: { id: string; name: string }) => failAccount(account.id),
    success: (_r, account) => `${account.name} moved to Error`,
  });
  const restore = useAction({
    fn: (account: { id: string; name: string }) => restoreAccount(account.id),
    success: (_r, account) => `${account.name} restored`,
  });
  const busy = fail.isPending || restore.isPending;
  const failReason = !selected
    ? "Select an account first"
    : selected.status === "error"
      ? "Already in Error"
      : undefined;
  const restoreReason = !selected
    ? "Select an account first"
    : selected.status !== "error"
      ? "Only accounts in Error can be restored"
      : undefined;
  return (
    <Section
      title="Account error"
      hint="Fail: account → Error, its running bots → error with an ERROR log and a notification. Restore reconnects it."
    >
      <div className="flex items-center gap-2">
        <EntitySelect
          label="Account"
          value={selected ? accountId : ""}
          onChange={setAccountId}
          placeholder={isLoading ? "Loading accounts…" : "Select an account"}
          disabled={!list.length}
        >
          {list.map((a) => (
            <SelectItem key={a.id} value={a.id}>
              <span className="truncate">{a.name}</span>
              <AccountStatusPill status={a.status} />
            </SelectItem>
          ))}
        </EntitySelect>
        <DisabledReason reason={failReason}>
          <Button
            variant="destructive"
            disabled={Boolean(failReason) || busy}
            onClick={() => selected && fail.mutate(selected)}
          >
            Fail
          </Button>
        </DisabledReason>
        <DisabledReason reason={restoreReason}>
          <Button
            variant="outline"
            disabled={Boolean(restoreReason) || busy}
            onClick={() => selected && restore.mutate(selected)}
          >
            Restore
          </Button>
        </DisabledReason>
      </div>
    </Section>
  );
}

function MarketTrigger() {
  const { data: markets, isLoading } = useMarkets();
  const [marketId, setMarketId] = useState("");
  const [outcome, setOutcome] = useState("");
  const candidates = (markets ?? [])
    .filter((m) => m.status === "open" || m.status === "closed")
    .sort((a, b) => a.endDate.localeCompare(b.endDate));
  const selected = candidates.find((m) => m.id === marketId);
  const chosenOutcome = selected?.outcomes.includes(outcome) ? outcome : "";
  const resolve = useAction({
    fn: (v: { marketId: string; title: string; outcome: string }) => resolveMarket(v.marketId, v.outcome),
    success: (_r, v) => `Resolved ${v.title}: ${v.outcome}`,
    onSuccess: () => {
      setMarketId("");
      setOutcome("");
    },
  });
  return (
    <Section
      title="Resolve market"
      hint="Resolves early. Open bot positions are redeemed (resolution / redeem trades, BALANCE log)."
    >
      <EntitySelect
        label="Market"
        value={selected ? marketId : ""}
        onChange={(id) => {
          setMarketId(id);
          setOutcome("");
        }}
        placeholder={
          isLoading ? "Loading markets…" : candidates.length ? "Select an open market" : "No unresolved markets"
        }
        disabled={!candidates.length}
        className="w-full"
      >
        {candidates.map((m) => (
          <SelectItem key={m.id} value={m.id}>
            <span className="truncate">{m.title}</span>
            {m.status === "closed" && <span className="text-[12px] text-muted-foreground">closed</span>}
          </SelectItem>
        ))}
      </EntitySelect>
      <div className="flex items-center gap-2">
        <EntitySelect
          label="Winning outcome"
          value={chosenOutcome}
          onChange={setOutcome}
          placeholder="Winning outcome"
          disabled={!selected}
        >
          {selected?.outcomes.map((o) => (
            <SelectItem key={o} value={o}>
              {o}
            </SelectItem>
          ))}
        </EntitySelect>
        <DisabledReason
          reason={!selected ? "Select a market first" : !chosenOutcome ? "Pick the winning outcome" : undefined}
        >
          <Button
            variant="outline"
            disabled={!selected || !chosenOutcome || resolve.isPending}
            onClick={() =>
              selected && resolve.mutate({ marketId: selected.id, title: selected.title, outcome: chosenOutcome })
            }
          >
            Resolve
          </Button>
        </DisabledReason>
      </div>
    </Section>
  );
}
