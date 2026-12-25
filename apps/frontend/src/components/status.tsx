import {
  ACCOUNT_STATUS_LABELS,
  BOT_STATUS_LABELS,
  ORDER_STATUS_LABELS,
  STATUS_REASON_LABELS,
  type AccountStatus,
  type Bot,
  type BotMode,
  type BotRisk,
  type BotStatus,
  type ConnectionState,
  type Dec,
  type OrderStatus,
} from "@astra/shared";
import { Archive, Loader2 } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { useNow } from "@/hooks/use-now";
import { formatPct } from "@/lib/format";
import { scheduleDetail } from "@/lib/schedule";
import { cn } from "@/lib/utils";

export type Tone = "gain" | "warn" | "loss" | "risk" | "neutral" | "info" | "config";

const TONE: Record<Tone, { pill: string; dot: string }> = {
  gain: { pill: "bg-gain-tint text-gain", dot: "bg-gain" },
  warn: { pill: "bg-warn-tint text-warn", dot: "bg-warn" },
  loss: { pill: "bg-loss-tint text-loss-text", dot: "bg-loss" },
  risk: { pill: "bg-risk-tint text-risk", dot: "bg-risk" },
  neutral: { pill: "bg-neutral-tint text-text-2", dot: "bg-secondary-text" },
  info: { pill: "bg-info-tint text-info", dot: "bg-info" },
  config: { pill: "bg-config-tint text-config", dot: "bg-config" },
};

export function toneDot(tone: Tone) {
  return TONE[tone].dot;
}

/** Tinted pill with a leading dot. Reason / error text sits after the pill, never inside it. */
export function Pill({
  tone,
  children,
  dot = "solid",
  className,
}: {
  tone: Tone;
  children: ReactNode;
  dot?: "solid" | "ring" | "spinner" | "none";
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-flex h-[22px] shrink-0 items-center gap-1.5 rounded-full px-2 text-[12.5px] leading-none font-medium whitespace-nowrap",
        TONE[tone].pill,
        className,
      )}
    >
      {dot === "solid" && <span className={cn("size-1.5 rounded-full", TONE[tone].dot)} />}
      {dot === "ring" && <span className="size-1.5 rounded-full shadow-[inset_0_0_0_1.5px_currentColor]" />}
      {dot === "spinner" && <Loader2 className="size-3 animate-spin" />}
      {children}
    </span>
  );
}

export const BOT_STATUS_TONE: Record<BotStatus, Tone> = {
  idle: "neutral",
  running: "gain",
  paused: "warn",
  stopping: "neutral",
  stopped: "neutral",
  error: "loss",
};

export function BotStatusPill({ status }: { status: BotStatus }) {
  return (
    <Pill
      tone={BOT_STATUS_TONE[status]}
      dot={status === "idle" ? "ring" : status === "stopping" ? "spinner" : "solid"}
      className={status === "idle" ? "bg-transparent text-secondary-text" : undefined}
    >
      {BOT_STATUS_LABELS[status]}
    </Pill>
  );
}

/** Reason for paused/stopped, error message for error. */
export function botStatusDetail(bot: Pick<Bot, "status" | "statusReason" | "errorMessage">): string | undefined {
  if (bot.status === "error") return bot.errorMessage;
  if ((bot.status === "paused" || bot.status === "stopped") && bot.statusReason) {
    return STATUS_REASON_LABELS[bot.statusReason];
  }
  return undefined;
}

/**
 * `risk`: the bot's limits — a running bot outside its trading schedule shows "Blocked · until …"
 * as its detail.
 */
export function BotStatus({
  bot,
  risk,
  showDetail = true,
  className,
}: {
  bot: Pick<Bot, "status" | "statusReason" | "errorMessage" | "archived">;
  risk?: Pick<BotRisk, "schedule">;
  showDetail?: boolean;
  className?: string;
}) {
  const detail = showDetail ? botStatusDetail(bot) : undefined;
  const reasonTone =
    bot.statusReason === "stop_loss" || bot.statusReason === "kill_switch" ? "text-risk" : "text-muted-foreground";
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-2", className)}>
      <BotStatusPill status={bot.status} />
      {bot.archived && <ArchivedBadge />}
      {detail && (
        <span className={cn("truncate text-[13px]", bot.status === "error" ? "text-muted-foreground" : reasonTone)}>
          {detail}
        </span>
      )}
      {showDetail && !detail && bot.status === "running" && risk?.schedule && (
        <ScheduleDetailText schedule={risk.schedule} />
      )}
    </span>
  );
}

function ScheduleDetailText({ schedule }: { schedule: unknown }) {
  const minute = Math.floor(useNow() / 60_000) * 60_000;
  const d = useMemo(() => scheduleDetail(schedule, minute), [schedule, minute]);
  if (!d) return null;
  return (
    <span
      title={d.title}
      aria-label={`${d.label}. ${d.title}`}
      className={cn("truncate text-[13px]", d.tone === "warn" ? "text-warn" : "text-muted-foreground")}
    >
      {d.text}
    </span>
  );
}

export const ACCOUNT_STATUS_TONE: Record<AccountStatus, Tone> = {
  connected: "gain",
  balance_mismatch: "warn",
  approvals_required: "warn",
  error: "loss",
};

export function AccountStatusPill({ status }: { status: AccountStatus }) {
  return <Pill tone={ACCOUNT_STATUS_TONE[status]}>{ACCOUNT_STATUS_LABELS[status]}</Pill>;
}

const ORDER_TONE: Record<OrderStatus, Tone> = {
  open: "info",
  partially_filled: "gain",
  filled: "gain",
  cancelled: "neutral",
  rejected: "loss",
};

/** `filled` is the filled fraction of a partially filled order (`filled / size`). */
export function OrderStatusPill({ status, filled }: { status: OrderStatus; filled?: Dec }) {
  return (
    <Pill tone={ORDER_TONE[status]} dot="none" className="rounded-md">
      {ORDER_STATUS_LABELS[status]}
      {status === "partially_filled" && filled !== undefined ? ` ${formatPct(filled, { digits: 0 })}` : ""}
    </Pill>
  );
}

export function ConnectionPill({ state }: { state: ConnectionState }) {
  if (state === "live") {
    return (
      <Pill tone="gain" className="h-6 px-2.5 text-[13px]">
        Live
      </Pill>
    );
  }
  if (state === "reconnecting") {
    return (
      <Pill tone="warn" dot="spinner" className="h-6 px-2.5 text-[13px]">
        Reconnecting…
      </Pill>
    );
  }
  return (
    <Pill tone="loss" className="h-6 px-2.5 text-[13px]">
      Offline
    </Pill>
  );
}

export function LiveBadge() {
  return (
    <span className="inline-flex h-[22px] items-center rounded-md border border-line-strong px-1.5 text-[11px] font-semibold tracking-wide text-text-2">
      LIVE
    </span>
  );
}

/** Sibling of `LiveBadge` for virtual money — accent-tinted outline. `sm` sits inside table cells and KPIs. */
export function PaperBadge({ size = "md", className }: { size?: "sm" | "md"; className?: string }) {
  return (
    <span
      title="Paper trading: virtual money"
      className={cn(
        "inline-flex shrink-0 items-center rounded-md border border-info/35 bg-info-tint px-1.5 font-semibold tracking-wide text-info",
        size === "md" ? "h-[22px] text-[11px]" : "h-[18px] text-[10px]",
        className,
      )}
    >
      PAPER
    </span>
  );
}

/** `LIVE` or `PAPER` by the bot's mode / account kind. */
export function ModeBadge({ mode, size }: { mode: BotMode; size?: "sm" | "md" }) {
  return mode === "paper" ? <PaperBadge size={size} /> : <LiveBadge />;
}

export function ArchivedBadge() {
  return (
    <span className="inline-flex h-[22px] items-center gap-1 rounded-md bg-neutral-tint px-1.5 text-[12px] text-secondary-text">
      <Archive className="size-3" />
      Archived
    </span>
  );
}

/** Outcome chip: `Up`, `Yes`. */
export function OutcomeChip({ outcome }: { outcome: string }) {
  return (
    <span className="inline-flex h-6 items-center rounded-md border border-line px-2 text-[12.5px] text-text-2">
      {outcome}
    </span>
  );
}
