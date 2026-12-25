import {
  addDec,
  cmpDec,
  fromDec,
  isPositiveDec,
  PLATFORM_LABELS,
  ratio,
  sumDec,
  WALLET_TYPE_LABELS,
  type Account,
  type Bot,
  type LiveAccount,
  type PaperAccount,
  type Position,
} from "@astra/shared";
import { Bot as BotIcon, Info, KeyRound, Plus } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { Link, useNavigate } from "react-router";
import { Card, CardBody, CardHeader } from "@/components/card";
import { DataTable, stop, type ColumnDef } from "@/components/data-table";
import { EmptyState } from "@/components/empty-state";
import { Hint } from "@/components/hint";
import { MarketLink } from "@/components/market-link";
import { Money, Pnl, Price } from "@/components/num";
import { BotStatus, ModeBadge, OutcomeChip, Pill } from "@/components/status";
import { Button } from "@/components/ui/button";
import { useMarketsById, useStrategiesById } from "@/hooks/queries";
import {
  formatDate,
  formatEnds,
  formatMoney,
  formatPct,
  formatShares,
  formatUnallocated,
  isShort,
  signClass,
} from "@/lib/format";
import { cn } from "@/lib/utils";
import { positionValue } from "@/features/bots/detail/lib";
import { type AccountAllocation } from "./balances";
import { CopyButton } from "./copy-button";

/* ---------------------------------------------------------------- balances strip */

function StripCell({ label, value, sub, hint }: { label: string; value: ReactNode; sub?: ReactNode; hint?: string }) {
  return (
    <div className="min-w-0 px-[18px] py-3.5">
      <div className="flex items-center gap-1 text-[12.5px] text-muted-foreground">
        {hint ? (
          <Hint content={hint}>
            <span className="cursor-help underline decoration-line-strong decoration-dotted underline-offset-4">
              {label}
            </span>
          </Hint>
        ) : (
          label
        )}
      </div>
      <div className="tnum mt-1 truncate text-[20px] leading-7 font-semibold tracking-[-0.01em]">{value}</div>
      {sub !== undefined && <div className="mt-0.5 truncate text-[12.5px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

export function BalanceStrip({ account, alloc }: { account: Account; alloc: AccountAllocation }) {
  const total = addDec(account.realCash, account.positionsValue);
  const hasCash = isPositiveDec(account.realCash);
  const share = hasCash ? ratio(fromDec(alloc.allocated), fromDec(account.realCash)) : 0n;
  const over = isShort(alloc.unallocated);
  // Unsettled fills make the effective cash differ from the on-chain balance.
  const unsettled = cmpDec(account.realCashEffective, account.realCash) !== 0;
  return (
    <Card className="grid grid-cols-5 divide-x divide-line">
      <StripCell
        label="Real cash"
        value={formatMoney(account.realCash)}
        sub={unsettled ? `Effective ${formatMoney(account.realCashEffective)} (unsettled fills)` : "Cash on Polymarket"}
      />
      <StripCell label="Positions value" value={formatMoney(account.positionsValue)} sub="Bots + unattributed" />
      <StripCell label="Total" value={formatMoney(total)} sub="Cash + positions" />
      <StripCell
        label="Allocated to bots"
        hint="Σ cash of all non-archived bots on this account"
        value={formatMoney(alloc.allocated)}
        sub={
          <>
            {alloc.liveBots} {alloc.liveBots === 1 ? "bot" : "bots"}
            {hasCash && <> · {formatPct(share, { digits: 0 })} of cash</>}
          </>
        }
      />
      <StripCell
        label="Unallocated"
        hint="Real cash − allocated. New budgets and top-ups can't exceed it."
        value={<span className={cn(over && "text-loss-text")}>{formatUnallocated(alloc.unallocated)}</span>}
        sub={
          over ? <span className="text-loss-text">Discrepancy — real cash is short</span> : "Available for new budgets"
        }
      />
    </Card>
  );
}

/** A paper account's strip — virtual cash, what its bots hold, and what can move. */
export function PaperBalanceStrip({ account, alloc }: { account: PaperAccount; alloc: AccountAllocation }) {
  const over = isShort(alloc.unallocated);
  return (
    <Card className="grid grid-cols-3 divide-x divide-line">
      <StripCell
        label="Virtual cash"
        hint="Paper money: the starting balance plus deposits, minus withdrawals, plus bot results"
        value={formatMoney(account.realCash)}
        sub={`Deposited ${formatMoney(account.deposited)} · withdrawn ${formatMoney(account.withdrawn)}`}
      />
      <StripCell
        label="In bots"
        hint="Σ cash of all non-archived bots on this account"
        value={formatMoney(alloc.allocated)}
        sub={
          <>
            {alloc.liveBots} {alloc.liveBots === 1 ? "bot" : "bots"} · positions {formatMoney(account.positionsValue)}
          </>
        }
      />
      <StripCell
        label="Unallocated"
        hint="Virtual cash − in bots. New budgets, top-ups and withdrawals can't exceed it."
        value={<span className={cn(over && "text-loss-text")}>{formatUnallocated(alloc.unallocated)}</span>}
        sub={
          over ? (
            <span className="text-loss-text">Discrepancy — virtual cash is short</span>
          ) : (
            "Available for bots or withdrawal"
          )
        }
      />
    </Card>
  );
}

/* ---------------------------------------------------------------- credentials */

function CredRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 py-2">
      <dt className="text-[12.5px] text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-[13px]">{children}</dd>
    </div>
  );
}

function FullAddress({ value, label }: { value: string; label: string }) {
  return (
    <span className="flex items-start gap-1">
      <span className="min-w-0 font-mono text-[12px] leading-5 break-all text-text-2">{value}</span>
      <CopyButton value={value} label={label} className="-mt-0.5" />
    </span>
  );
}

export function CredentialsCard({ account, onUpdate }: { account: LiveAccount; onUpdate: () => void }) {
  return (
    <Card>
      <CardHeader
        title="Credentials"
        right={
          <Button variant="ghost" size="sm" onClick={onUpdate}>
            <KeyRound className="size-3.5" strokeWidth={1.75} />
            Update
          </Button>
        }
      />
      <CardBody className="pt-0">
        <dl className="divide-y divide-row-line">
          <CredRow label="Platform">
            {PLATFORM_LABELS[account.platform]} · {WALLET_TYPE_LABELS[account.walletType]}
          </CredRow>
          <CredRow label="Wallet address">
            <FullAddress value={account.walletAddress} label="Copy wallet address" />
          </CredRow>
          <CredRow label="Signer address">
            <FullAddress value={account.signerAddress} label="Copy signer address" />
          </CredRow>
          <CredRow label="Signer private key">
            <span className="font-mono text-[12.5px] text-text-2">{account.credentialsMasked.privateKey}</span>
          </CredRow>
          <CredRow label="Relayer API key">
            <span className="font-mono text-[12.5px] text-text-2">{account.credentialsMasked.relayerApiKey}</span>
          </CredRow>
          <CredRow label="Trading approvals">
            {account.approvalsOk ? <Pill tone="gain">Set</Pill> : <Pill tone="warn">Not set</Pill>}
          </CredRow>
          <CredRow label="Connected">{formatDate(account.createdAt)}</CredRow>
        </dl>
        <p className="mt-2 text-[12px] leading-snug text-tertiary">
          Stored secrets can&apos;t be revealed. To change them, update the credentials and test again.
        </p>
      </CardBody>
    </Card>
  );
}

/* ---------------------------------------------------------------- bots on this account */

export function AccountBotsCard({
  account,
  bots,
  isLoading,
}: {
  account: Account;
  bots: Bot[] | undefined;
  isLoading: boolean;
}) {
  const navigate = useNavigate();
  // The wizard opens in this account's mode with the account preselected.
  const newBot = `/bots/new?target=${account.kind}&account=${encodeURIComponent(account.id)}`;
  const strategies = useStrategiesById();
  const rows = useMemo(
    () => (bots ? [...bots].sort((a, b) => Number(a.archived) - Number(b.archived)) : undefined),
    [bots],
  );
  const archived = rows?.filter((b) => b.archived).length ?? 0;

  const columns = useMemo<ColumnDef<Bot>[]>(
    () => [
      {
        id: "name",
        header: "Name",
        accessorFn: (b) => b.name.toLowerCase(),
        meta: { skeleton: "w-28" },
        cell: ({ row: { original: b } }) => (
          <div className="max-w-[180px] sized:max-w-full min-w-0 leading-tight">
            <span className="flex min-w-0 items-center gap-1.5">
              <Link to={`/bots/${b.id}`} onClick={stop} className="truncate font-medium hover:underline">
                {b.name}
              </Link>
              {b.mode === "paper" && <ModeBadge mode="paper" size="sm" />}
            </span>
            <div
              className="mt-0.5 truncate text-[12px] text-muted-foreground"
              title={strategies.get(b.strategyId)?.strategy.name ?? b.strategyId}
            >
              {strategies.get(b.strategyId)?.strategy.name ?? b.strategyId}
            </div>
          </div>
        ),
      },
      {
        id: "status",
        header: "Status",
        accessorFn: (b) => (b.archived ? "zz" : b.status),
        meta: { skeleton: "w-20", className: "max-w-[170px] sized:max-w-full" },
        cell: ({ row: { original: b } }) => (
          <BotStatus bot={b} risk={b.risk} className="max-w-[170px] sized:max-w-full" />
        ),
      },
      {
        id: "equity",
        header: "Equity",
        accessorFn: (b) => b.metrics.equity,
        meta: { align: "right" },
        cell: ({ row: { original: b } }) => (
          <span className="inline-flex flex-col items-end leading-tight">
            <Money value={b.metrics.equity} className="font-medium" />
            <span className="tnum text-[12px] text-muted-foreground">{formatMoney(b.metrics.cash)} cash</span>
          </span>
        ),
      },
      {
        id: "pnl",
        header: "PnL",
        accessorFn: (b) => b.metrics.totalPnl,
        meta: { align: "right" },
        cell: ({ row: { original: b } }) => (
          <span className="inline-flex flex-col items-end leading-tight">
            <Pnl value={b.metrics.totalPnl} />
            <span className={cn("tnum text-[12px]", signClass(b.metrics.roi))}>
              {formatPct(b.metrics.roi, { sign: true })}
            </span>
          </span>
        ),
      },
    ],
    [strategies],
  );

  return (
    <Card className="overflow-hidden">
      <CardHeader
        title="Bots on this account"
        meta={rows ? `${rows.length - archived}${archived ? ` · ${archived} archived` : ""}` : undefined}
        right={
          <Button variant="ghost" size="sm" asChild>
            <Link to={newBot}>
              <Plus className="size-3.5" />
              New bot
            </Link>
          </Button>
        }
      />
      <DataTable
        storageKey="account.bots"
        columns={columns}
        data={rows}
        isLoading={isLoading}
        skeletonRows={3}
        getRowId={(b) => b.id}
        onRowClick={(b) => void navigate(`/bots/${b.id}`)}
        rowClassName={(b) => (b.archived ? "opacity-55" : undefined)}
        empty={
          <EmptyState
            compact
            icon={BotIcon}
            title="No bots on this account"
            description="Create a bot and give it a budget from this account's unallocated cash."
            action={
              <Button size="sm" asChild>
                <Link to={newBot}>Create bot</Link>
              </Button>
            }
          />
        }
      />
    </Card>
  );
}

/* ---------------------------------------------------------------- unattributed positions */

export function UnattributedCard({ positions }: { positions: Position[] }) {
  const ids = useMemo(() => [...new Set(positions.map((p) => p.marketId))], [positions]);
  const markets = useMarketsById(ids);
  const rows = useMemo(() => positions.map((p) => ({ ...p, value: positionValue(p) })), [positions]);
  const total = sumDec(rows.map((r) => r.value));

  const columns = useMemo<ColumnDef<(typeof rows)[number]>[]>(
    () => [
      {
        id: "market",
        header: "Market",
        accessorFn: (p) => markets.get(p.marketId)?.title ?? p.marketId,
        cell: ({ row: { original: p } }) => {
          const m = markets.get(p.marketId);
          return (
            <div className="max-w-[240px] sized:max-w-full min-w-0 leading-tight">
              <MarketLink id={p.marketId} market={m} />
              {m && (
                <div className="mt-0.5 text-[12px] text-muted-foreground">
                  {m.status === "open"
                    ? `Ends ${formatEnds(m.endDate)}`
                    : m.status === "resolved"
                      ? "Resolved"
                      : "Closed"}
                </div>
              )}
            </div>
          );
        },
      },
      {
        id: "outcome",
        header: "Outcome",
        accessorKey: "outcome",
        cell: ({ row: { original: p } }) => <OutcomeChip outcome={p.outcome} />,
      },
      {
        id: "shares",
        header: "Shares",
        accessorKey: "shares",
        meta: { align: "right" },
        cell: ({ row: { original: p } }) => (
          <span className="inline-flex flex-col items-end leading-tight">
            <span className="tnum">{formatShares(p.shares)}</span>
            <span className="text-[12px] text-muted-foreground">
              @ <Price value={p.currentPrice} />
            </span>
          </span>
        ),
      },
      {
        id: "value",
        header: "Value",
        accessorKey: "value",
        meta: { align: "right" },
        cell: ({ row: { original: p } }) => <Money value={p.value} className="font-medium" />,
      },
    ],
    [markets],
  );

  return (
    <Card className="overflow-hidden">
      <CardHeader
        title={
          <span className="inline-flex items-center gap-1.5">
            Unattributed positions
            <Hint content="Manual trades and positions opened before the account was connected. They don't count towards bot balances, metrics or limits.">
              <span
                tabIndex={0}
                className="inline-flex cursor-help rounded-sm text-tertiary outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <Info className="size-3.5" strokeWidth={1.75} />
              </span>
            </Hint>
          </span>
        }
        meta={`${rows.length} · ${formatMoney(total)}`}
      />
      <DataTable
        storageKey="account.unattributed"
        columns={columns}
        data={rows}
        getRowId={(p) => p.id}
        initialSorting={[{ id: "value", desc: true }]}
      />
    </Card>
  );
}
