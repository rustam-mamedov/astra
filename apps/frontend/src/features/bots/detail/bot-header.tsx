import { zodResolver } from "@hookform/resolvers/zod";
import type { ActionAvailability, Bot, BotAction } from "@astra/shared";
import {
  Archive,
  ArchiveRestore,
  Check,
  Copy,
  Download,
  Rocket,
  Loader2,
  Minus,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Plus,
  Square,
  X,
} from "lucide-react";
import { useState, type ComponentType, type ReactNode } from "react";
import { useForm } from "react-hook-form";
import { Link, useNavigate } from "react-router";
import { z } from "zod";
import { api } from "@/api";
import { primaryRunAction } from "@/components/bot-actions";
import { DisabledReason } from "@/components/hint";
import { BotStatus, ModeBadge, toneDot, ACCOUNT_STATUS_TONE } from "@/components/status";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { BotGroupControl } from "@/features/groups/menus";
import { useAccountName, useAccountsById, useMarkets, useStrategiesById } from "@/hooks/queries";
import { useAction } from "@/hooks/mutations";
import { exportJson } from "@/lib/export";
import { formatDate, formatDuration } from "@/lib/format";
import { marketBehind, takerDelayHint } from "@/lib/paper";
import { cn } from "@/lib/utils";
import { fileStamp } from "./lib";

type Commands = {
  availability: (action: BotAction) => ActionAvailability;
  request: (action: BotAction) => void;
  busy: boolean;
};

export function BotHeader({
  bot,
  commands,
  onBudget,
  onEdit,
}: {
  bot: Bot;
  commands: Commands;
  onBudget: (kind: "topUp" | "withdraw") => void;
  onEdit: () => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const accounts = useAccountsById();
  const strategies = useStrategiesById();
  const account = accounts.get(bot.accountId);
  const accountName = useAccountName()(bot.accountId);
  const strategy = strategies.get(bot.strategyId)?.strategy;
  const markets = useMarkets().data;
  // The delay of the bot's markets (a series: its current market); no hint when none holds taker orders.
  const takerDelay =
    bot.mode === "paper" && markets
      ? takerDelayHint(bot.marketIds.map((id) => marketBehind(id, markets)?.takerDelayMs))
      : undefined;
  const { availability, request, busy } = commands;

  const budget = availability("budget");
  const edit = availability("edit");

  return (
    <header>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-h-8 min-w-0 items-center gap-2.5">
            {renaming ? (
              <RenameForm bot={bot} onDone={() => setRenaming(false)} />
            ) : (
              <>
                <h1 className="truncate text-[22px] leading-8 font-semibold tracking-[-0.01em]">{bot.name}</h1>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Rename bot"
                  title="Rename"
                  className="text-muted-foreground"
                  onClick={() => setRenaming(true)}
                >
                  <Pencil className="size-3.5" />
                </Button>
              </>
            )}
            <BotStatus bot={bot} risk={bot.risk} className="ml-1" />
            <ModeBadge mode={bot.mode} />
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {!bot.archived && (
            <>
              <HeaderButton availability={budget} icon={Plus} onClick={() => onBudget("topUp")}>
                Top up
              </HeaderButton>
              <HeaderButton availability={budget} icon={Minus} onClick={() => onBudget("withdraw")}>
                Withdraw
              </HeaderButton>
              <HeaderButton availability={edit} icon={Pencil} onClick={onEdit}>
                Edit
              </HeaderButton>
              <span className="mx-1 h-5 w-px bg-line" aria-hidden />
              <RunControls bot={bot} commands={commands} />
            </>
          )}
          {bot.archived && (
            <HeaderButton
              availability={availability("unarchive")}
              icon={busy ? Loader2 : ArchiveRestore}
              spin={busy}
              onClick={() => request("unarchive")}
              disabled={busy}
            >
              Unarchive
            </HeaderButton>
          )}
          <OverflowMenu bot={bot} commands={commands} onRename={() => setRenaming(true)} />
        </div>
      </div>

      <div className="mt-1.5 flex min-w-0 items-center gap-x-1.5 text-[12.5px] whitespace-nowrap text-muted-foreground">
        <Link
          to={`/strategies/${encodeURIComponent(bot.strategyId)}`}
          title={`${strategy?.name ?? bot.strategyId} v${bot.strategyVersion}`}
          className="min-w-24 truncate text-text-2 underline-offset-4 hover:text-foreground hover:underline"
        >
          {strategy?.name ?? bot.strategyId} v{bot.strategyVersion}
        </Link>
        <Sep />
        <Link
          to={`/accounts/${encodeURIComponent(bot.accountId)}`}
          title={accountName}
          className="inline-flex max-w-[160px] shrink-0 items-center gap-1.5 text-text-2 underline-offset-4 hover:text-foreground hover:underline"
        >
          {account && !account.deleted && (
            <span className={cn("size-1.5 shrink-0 rounded-full", toneDot(ACCOUNT_STATUS_TONE[account.status]))} />
          )}
          <span className="truncate">{accountName}</span>
        </Link>
        <BotGroupControl botId={bot.id} separator={<Sep />} />
        <Sep />
        <span className="tnum shrink-0" title={`Created ${formatDate(bot.createdAt)}`}>
          Runtime {formatDuration(bot.runtimeSec)}
        </span>
        {bot.promotedFrom && (
          <>
            <Sep />
            {/* Not shrunk (the strategy link truncates first): shrinking it squeezed the bot link to nothing. */}
            <span className="inline-flex shrink-0 items-center gap-1">
              Promoted from
              <Link
                to={`/bots/${encodeURIComponent(bot.promotedFrom.id)}`}
                title={bot.promotedFrom.name}
                className="max-w-[180px] truncate text-text-2 underline-offset-4 hover:text-foreground hover:underline"
              >
                {bot.promotedFrom.name}
              </Link>
            </span>
          </>
        )}
        {bot.mode === "paper" && takerDelay && (
          <>
            <Sep />
            <span
              className="min-w-0 truncate"
              title="Paper fills are simulated on live order books with this delay for taker orders"
            >
              Simulated fills · {takerDelay}
            </span>
          </>
        )}
      </div>
    </header>
  );
}

function Sep() {
  return (
    <span className="shrink-0 text-faint" aria-hidden>
      ·
    </span>
  );
}

function HeaderButton({
  availability,
  icon: Icon,
  onClick,
  children,
  disabled,
  spin,
}: {
  availability: ActionAvailability;
  icon: ComponentType<{ className?: string }>;
  onClick: () => void;
  children: ReactNode;
  disabled?: boolean;
  spin?: boolean;
}) {
  return (
    <DisabledReason reason={availability.enabled ? undefined : availability.reason}>
      <Button variant="outline" disabled={!availability.enabled || disabled} onClick={onClick}>
        <Icon className={cn("size-3.5", spin && "animate-spin")} />
        {children}
      </Button>
    </DisabledReason>
  );
}

const RUN_META = {
  start: { label: "Start", icon: Play },
  resume: { label: "Resume", icon: Play },
  pause: { label: "Pause", icon: Pause },
} as const;

function RunControls({ bot, commands }: { bot: Bot; commands: Commands }) {
  const { availability, request, busy } = commands;
  const run = primaryRunAction(bot);
  const runA = availability(run);
  const stopA = availability("stop");
  const RunIcon = RUN_META[run].icon;
  return (
    <>
      <DisabledReason reason={runA.enabled ? undefined : runA.reason}>
        <Button variant="outline" disabled={!runA.enabled || busy} onClick={() => request(run)}>
          {busy ? (
            <Loader2 className="size-3.5 animate-spin" />
          ) : (
            <RunIcon className={cn("size-3.5", run !== "pause" && "fill-current")} />
          )}
          {RUN_META[run].label}
        </Button>
      </DisabledReason>
      <DisabledReason reason={stopA.enabled ? undefined : stopA.reason}>
        <Button variant="outline" disabled={!stopA.enabled || busy} onClick={() => request("stop")}>
          <Square className="size-3 fill-current text-loss" />
          Stop…
        </Button>
      </DisabledReason>
    </>
  );
}

function OverflowMenu({ bot, commands, onRename }: { bot: Bot; commands: Commands; onRename: () => void }) {
  const { availability, request } = commands;
  const navigate = useNavigate();
  const archive = availability(bot.archived ? "unarchive" : "archive");
  const exportConfig = () =>
    exportJson(`${bot.name}-${fileStamp()}.json`, {
      id: bot.id,
      name: bot.name,
      mode: bot.mode,
      strategyId: bot.strategyId,
      strategyVersion: bot.strategyVersion,
      accountId: bot.accountId,
      marketIds: bot.marketIds,
      params: bot.params,
      risk: bot.risk,
      status: bot.status,
      metrics: bot.metrics,
      createdAt: bot.createdAt,
      exportedAt: new Date().toISOString(),
    });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="More actions">
          <MoreHorizontal className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem onSelect={onRename}>
          <Pencil className="size-3.5" />
          Rename
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => request("clone")}>
          <Copy className="size-3.5" />
          Clone bot
        </DropdownMenuItem>
        {bot.mode === "paper" && (
          <DropdownMenuItem
            disabled={!availability("clone").enabled}
            onSelect={() => void navigate(`/bots/new?cloneFrom=${encodeURIComponent(bot.id)}&target=live`)}
          >
            <Rocket className="size-3.5" />
            Clone to live account
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={exportConfig}>
          <Download className="size-3.5" />
          Export config (JSON)
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          disabled={!archive.enabled}
          onSelect={() => request(bot.archived ? "unarchive" : "archive")}
          className="flex-col items-start gap-0.5"
        >
          <span className="flex items-center gap-1.5">
            {bot.archived ? <ArchiveRestore className="size-3.5" /> : <Archive className="size-3.5" />}
            {bot.archived ? "Unarchive" : "Archive"}
          </span>
          {!archive.enabled && archive.reason && (
            <span className="pl-5 text-[12px] text-muted-foreground">{archive.reason}</span>
          )}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/* ---------------------------------------------------------------- inline rename */

const RenameSchema = z.object({
  name: z.string().trim().min(1, "Name is required").max(48, "Max 48 characters"),
});
type RenameValues = z.infer<typeof RenameSchema>;

function RenameForm({ bot, onDone }: { bot: Bot; onDone: () => void }) {
  const form = useForm<RenameValues>({ resolver: zodResolver(RenameSchema), defaultValues: { name: bot.name } });
  const rename = useAction({
    fn: (name: string) => api.bots.rename(bot.id, name),
    success: (b) => `Renamed to ${b.name}`,
  });
  const submitting = form.formState.isSubmitting || rename.isPending;
  const error = form.formState.errors.name?.message;

  const onSubmit = form.handleSubmit(async ({ name }) => {
    if (name === bot.name) return onDone();
    const free = await api.bots.isNameAvailable(name, bot.id).catch(() => true);
    if (!free) {
      form.setError("name", { message: "A bot with this name already exists" });
      return;
    }
    try {
      await rename.mutateAsync(name);
      onDone();
    } catch {
      // toast shown by useAction; keep the field open
    }
  });

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="flex min-w-0 items-start gap-1.5">
      <div className="grid gap-1">
        <Input
          autoFocus
          aria-label="Bot name"
          aria-invalid={Boolean(error)}
          className="h-8 w-72 text-[15px] font-semibold"
          {...form.register("name")}
          onKeyDown={(e) => {
            if (e.key === "Escape") onDone();
          }}
        />
        {error && <span className="text-[12px] text-loss-text">{error}</span>}
      </div>
      <Button type="submit" size="icon" variant="outline" disabled={submitting} aria-label="Save name">
        {submitting ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
      </Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        onClick={onDone}
        disabled={submitting}
        aria-label="Cancel rename"
      >
        <X className="size-3.5" />
      </Button>
    </form>
  );
}
