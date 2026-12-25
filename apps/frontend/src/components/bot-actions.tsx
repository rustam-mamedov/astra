import {
  type ActionAvailability,
  type Bot,
  type BotAction,
  type KillSwitchConfirmOpts,
  type StopMode,
} from "@astra/shared";
import { Archive, ArchiveRestore, Copy, Pause, Play, Square } from "lucide-react";
import { useCallback, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { api } from "@/api";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { useAccounts, useKillSwitchActive } from "@/hooks/queries";
import { useAction, useIdempotencyKey, type Idempotent } from "@/hooks/mutations";
import { botActionAvailability } from "@/lib/bot-availability";
import { formatMoney, signOf } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ConfirmDialog } from "./confirm-dialog";
import { DisabledReason } from "./hint";

/** Availability of every action for a bot, with the reason when it is disabled. */
export function useBotAvailability(bot: Bot | undefined): (action: BotAction) => ActionAvailability {
  const { data: accounts } = useAccounts();
  const killSwitch = useKillSwitchActive();
  return useCallback(
    (action: BotAction) => (bot ? botActionAvailability(action, bot, accounts, killSwitch) : { enabled: false }),
    [bot, accounts, killSwitch],
  );
}

type Pending = { kind: "stop" } | { kind: "archive" } | { kind: "killswitch"; action: "start" | "resume" } | null;

/**
 * Lifecycle commands with their confirmations. Render `dialogs` once next to the controls.
 * Covers start / pause / resume / stop / archive / unarchive / clone. Edit, rename, budget, close
 * position and cancel order live on the bot page.
 */
export function useBotCommands(bot: Bot) {
  const navigate = useNavigate();
  const availability = useBotAvailability(bot);
  const [pending, setPending] = useState<Pending>(null);
  const [stopMode, setStopMode] = useState<StopMode>("close");

  const start = useAction({
    fn: (opts?: KillSwitchConfirmOpts) => api.bots.start(bot.id, opts),
    success: `${bot.name} started`,
  });
  const resume = useAction({
    fn: (opts?: KillSwitchConfirmOpts) => api.bots.resume(bot.id, opts),
    success: `${bot.name} resumed`,
  });
  const pause = useAction({ fn: () => api.bots.pause(bot.id), success: `${bot.name} paused` });
  const stop = useAction({
    fn: (mode: StopMode) => api.bots.stop(bot.id, mode),
    success: (_r, mode) => (mode === "pause" ? `${bot.name} paused, positions kept` : `Stopping ${bot.name}…`),
  });
  // One atomic command: the server withdraws the remaining free cash and archives.
  const archive = useAction({
    fn: ({ idempotencyKey }: Idempotent) => api.bots.archive(bot.id, { withdrawRemaining: true, idempotencyKey }),
    success: `${bot.name} archived`,
  });
  const archiveKey = useIdempotencyKey(pending?.kind === "archive");
  const unarchive = useAction({ fn: () => api.bots.unarchive(bot.id), success: `${bot.name} restored as stopped` });

  const busy =
    start.isPending ||
    resume.isPending ||
    pause.isPending ||
    stop.isPending ||
    archive.isPending ||
    unarchive.isPending;

  const request = (action: BotAction) => {
    const a = availability(action);
    if (!a.enabled) return;
    switch (action) {
      case "start":
      case "resume":
        if (a.needsKillSwitchConfirm) setPending({ kind: "killswitch", action });
        else void (action === "start" ? start : resume).mutateAsync().catch(() => {});
        break;
      case "pause":
        void pause.mutateAsync().catch(() => {});
        break;
      case "stop":
        setStopMode(bot.status === "running" ? "pause" : "close");
        setPending({ kind: "stop" });
        break;
      case "archive":
        setPending({ kind: "archive" });
        break;
      case "unarchive":
        void unarchive.mutateAsync().catch(() => {});
        break;
      case "clone":
        void navigate(`/bots/new?cloneFrom=${encodeURIComponent(bot.id)}`);
        break;
      default:
        break;
    }
  };

  const close = () => setPending(null);
  const cash = bot.metrics.freeCash;
  const hasCash = signOf(cash) > 0;

  const dialogs = (
    <>
      <ConfirmDialog
        open={pending?.kind === "stop"}
        onOpenChange={(o) => !o && close()}
        title={`Stop ${bot.name}?`}
        description={
          bot.status === "running"
            ? "Open orders are cancelled either way. Choose what happens to open positions."
            : "Open orders are cancelled and all positions are sold at market. Positions in closed markets stay with the bot until resolution."
        }
        confirmLabel={stopMode === "pause" ? "Pause bot" : "Stop & close positions"}
        onConfirm={() => stop.mutateAsync(stopMode)}
      >
        {bot.status === "running" && (
          <RadioGroup value={stopMode} onValueChange={(v) => setStopMode(v as StopMode)} className="gap-2">
            <StopOption value="pause" checked={stopMode === "pause"} title="Pause (keep positions)">
              The bot stops placing orders; positions stay open. Status → Paused.
            </StopOption>
            <StopOption value="close" checked={stopMode === "close"} title="Stop & close all positions">
              Sells every position at market. Status → Stopping → Stopped.
            </StopOption>
          </RadioGroup>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={pending?.kind === "archive"}
        onOpenChange={(o) => !o && close()}
        tone="default"
        title={`Archive ${bot.name}?`}
        description={
          hasCash
            ? `${formatMoney(cash)} of unused budget returns to the account's unallocated balance. History, metrics and logs are kept.`
            : "The bot is hidden from lists and balances. History, metrics and logs are kept."
        }
        confirmLabel={hasCash ? `Withdraw ${formatMoney(cash)} & archive` : "Archive"}
        onConfirm={() => archive.mutateAsync({ idempotencyKey: archiveKey })}
      />
      <ConfirmDialog
        open={pending?.kind === "killswitch"}
        onOpenChange={(o) => !o && close()}
        title="Kill switch is active. Start anyway?"
        description={`${bot.name} will start trading while the kill switch stays active for other bots.`}
        confirmLabel={pending?.kind === "killswitch" && pending.action === "resume" ? "Resume anyway" : "Start anyway"}
        onConfirm={() =>
          (pending?.kind === "killswitch" && pending.action === "resume" ? resume : start).mutateAsync({
            confirmKillSwitch: true,
          })
        }
      />
    </>
  );

  return { availability, request, dialogs, busy };
}

function StopOption({
  value,
  checked,
  title,
  children,
}: {
  value: StopMode;
  checked: boolean;
  title: string;
  children: ReactNode;
}) {
  const id = `stop-${value}`;
  return (
    <Label
      htmlFor={id}
      className={cn(
        "flex cursor-pointer items-start gap-3 rounded-[10px] border p-3 font-normal",
        checked ? "border-line-strong bg-hover" : "border-line",
      )}
    >
      <RadioGroupItem id={id} value={value} className="mt-0.5" />
      <span className="grid gap-0.5">
        <span className="text-[13px] font-medium">{title}</span>
        <span className="text-[12.5px] text-muted-foreground">{children}</span>
      </span>
    </Label>
  );
}

/** The run-control slot: label follows status (Pause · Resume · Start). */
export function primaryRunAction(bot: Bot): "pause" | "resume" | "start" {
  if (bot.status === "running") return "pause";
  if (bot.status === "paused" || bot.status === "error") return "resume";
  return "start";
}

const RUN_META = {
  start: { label: "Start", icon: Play },
  resume: { label: "Resume", icon: Play },
  pause: { label: "Pause", icon: Pause },
} as const;

/**
 * Run slot + Stop (+ optional Clone / Archive·Unarchive). Disabled actions stay visible with a reason.
 * `compact` renders icon-only buttons for table rows.
 */
export function BotRunControls({
  bot,
  compact = false,
  withSecondary = false,
  className,
}: {
  bot: Bot;
  compact?: boolean;
  withSecondary?: boolean;
  className?: string;
}) {
  const { availability, request, dialogs, busy } = useBotCommands(bot);
  const run = primaryRunAction(bot);
  const runA = availability(run);
  const stopA = availability("stop");
  const RunIcon = RUN_META[run].icon;
  const size = compact ? "icon-sm" : "default";

  return (
    <div className={cn("flex items-center gap-2", compact && "gap-1", className)} onClick={(e) => e.stopPropagation()}>
      {!bot.archived && (
        <>
          <DisabledReason reason={runA.enabled ? undefined : runA.reason}>
            <Button
              variant="outline"
              size={size}
              disabled={!runA.enabled || busy}
              onClick={() => request(run)}
              aria-label={`${RUN_META[run].label} ${bot.name}`}
              title={compact && runA.enabled ? RUN_META[run].label : undefined}
            >
              <RunIcon className={cn(run === "pause" ? "" : "fill-current", "size-3.5")} />
              {!compact && RUN_META[run].label}
            </Button>
          </DisabledReason>
          <DisabledReason reason={stopA.enabled ? undefined : stopA.reason}>
            <Button
              variant={compact ? "outline" : "destructive"}
              size={size}
              disabled={!stopA.enabled || busy}
              onClick={() => request("stop")}
              aria-label={`Stop ${bot.name}`}
              title={compact && stopA.enabled ? "Stop…" : undefined}
            >
              <Square className={cn("size-3 fill-current", compact && "text-loss")} />
              {!compact && "Stop…"}
            </Button>
          </DisabledReason>
        </>
      )}
      {withSecondary && (
        <>
          <Button variant="ghost" onClick={() => request("clone")}>
            <Copy className="size-3.5" />
            Clone
          </Button>
          {bot.archived ? (
            <ActionButton
              availability={availability("unarchive")}
              onClick={() => request("unarchive")}
              icon={ArchiveRestore}
            >
              Unarchive
            </ActionButton>
          ) : (
            <ActionButton availability={availability("archive")} onClick={() => request("archive")} icon={Archive}>
              Archive
            </ActionButton>
          )}
        </>
      )}
      {dialogs}
    </div>
  );
}

/** Ghost/outline button that shows its disabled reason as a tooltip. */
export function ActionButton({
  availability,
  onClick,
  icon: Icon,
  children,
  variant = "ghost",
  size = "default",
}: {
  availability: ActionAvailability;
  onClick: () => void;
  icon?: React.ComponentType<{ className?: string }>;
  children: ReactNode;
  variant?: "ghost" | "outline" | "destructive";
  size?: "default" | "sm";
}) {
  return (
    <DisabledReason reason={availability.enabled ? undefined : availability.reason}>
      <Button variant={variant} size={size} disabled={!availability.enabled} onClick={onClick}>
        {Icon && <Icon className="size-3.5" />}
        {children}
      </Button>
    </DisabledReason>
  );
}
