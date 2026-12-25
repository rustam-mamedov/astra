import {
  PLATFORM_LABELS,
  sumDec,
  WALLET_TYPE_LABELS,
  type Account,
  type LiveAccount,
  type PaperAccount,
} from "@astra/shared";
import { ChevronDown, FlaskConical, MoreHorizontal, Plus, RefreshCw, Wallet } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { Link, useNavigate, useSearchParams } from "react-router";
import { api } from "@/api";
import { Banner } from "@/components/banner";
import { Card, CardHeader } from "@/components/card";
import { DataTable, stop, type ColumnDef } from "@/components/data-table";
import { EmptyState } from "@/components/empty-state";
import { Hint } from "@/components/hint";
import { Money } from "@/components/num";
import { AccountStatusPill, PaperBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAction } from "@/hooks/mutations";
import { useAccounts, useBots, usePaperEnabled } from "@/hooks/queries";
import {
  formatFullDateTime,
  formatMoney,
  formatRelative,
  formatUnallocated,
  isShort,
  shortAddress,
} from "@/lib/format";
import { paperAccountIssues } from "@/lib/paper";
import { cn } from "@/lib/utils";
import { accountAllocation, type AccountAllocation } from "./balances";
import { CopyButton } from "./copy-button";
import { CreatePaperAccountDialog } from "./paper";

type Row<A extends Account = Account> = A & { alloc: AccountAllocation };

/** Accounts, in Live and Paper groups. The page total is Live only. */
export function AccountsPage() {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const accounts = useAccounts();
  const bots = useBots();
  const paperEnabled = usePaperEnabled();

  const createOpen = paperEnabled && params.get("create") === "paper";
  const setCreateOpen = (open: boolean) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (open) n.set("create", "paper");
        else n.delete("create");
        return n;
      },
      { replace: true },
    );

  const { live, paper } = useMemo(() => {
    const rows = (accounts.data ?? [])
      .filter((a) => !a.deleted)
      .map((a) => ({ ...a, alloc: accountAllocation(a, bots.data) }));
    return {
      live: accounts.data ? rows.filter((r): r is Row<LiveAccount> => r.kind === "live") : undefined,
      paper: accounts.data ? rows.filter((r): r is Row<PaperAccount> => r.kind === "paper") : undefined,
    };
  }, [accounts.data, bots.data]);

  const totals = (rows: Row[] | undefined) =>
    rows && { cash: sumDec(rows.map((r) => r.realCash)), allocated: sumDec(rows.map((r) => r.alloc.allocated)) };
  const liveTotals = totals(live);
  const paperTotals = totals(paper);
  const paperIssues = paper ? paperAccountIssues(paper, paperEnabled).length : 0;

  const sync = useAction({
    fn: (id: string) => api.accounts.sync(id),
    success: (a) => `${a.name} synced`,
  });

  const liveColumns = useMemo<ColumnDef<Row<LiveAccount>>[]>(
    () => [
      nameColumn((r) => `${PLATFORM_LABELS[r.platform]} · ${WALLET_TYPE_LABELS[r.walletType]}`),
      {
        id: "wallet",
        header: "Wallet",
        accessorKey: "walletAddress",
        enableSorting: false,
        meta: { skeleton: "w-24" },
        cell: ({ row: { original: r } }) => (
          <span className="inline-flex items-center gap-1">
            <Hint content={r.walletAddress}>
              <span className="font-mono text-[12.5px] text-text-2">{shortAddress(r.walletAddress)}</span>
            </Hint>
            <CopyButton value={r.walletAddress} label="Copy wallet address" />
          </span>
        ),
      },
      statusColumn(true),
      cashColumn("Real cash"),
      ...allocationColumns<LiveAccount>(),
      {
        id: "synced",
        header: "Synced",
        accessorKey: "lastSyncedAt",
        meta: { align: "right", skeleton: "w-20" },
        cell: ({ row: { original: r } }) => (
          <Hint content={formatFullDateTime(r.lastSyncedAt)}>
            <span className="tnum text-[12.5px] text-muted-foreground">{formatRelative(r.lastSyncedAt)}</span>
          </Hint>
        ),
      },
      actionsColumn((r) => (
        <>
          <DropdownMenuItem onSelect={() => void navigate(`/accounts/${r.id}`)}>Open account</DropdownMenuItem>
          <DropdownMenuItem disabled={sync.isPending && sync.variables === r.id} onSelect={() => sync.mutate(r.id)}>
            <RefreshCw className="size-3.5" strokeWidth={1.75} />
            Sync now
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void navigate(`/accounts/${r.id}?panel=credentials`)}>
            Update credentials
          </DropdownMenuItem>
        </>
      )),
    ],
    [navigate, sync],
  );

  // Paper rows: no address, Copy, approvals or wallet type.
  const paperColumns = useMemo<ColumnDef<Row<PaperAccount>>[]>(
    () => [
      nameColumn(() => "Paper · virtual money"),
      statusColumn(paperEnabled),
      cashColumn("Virtual cash"),
      ...allocationColumns<PaperAccount>(),
      actionsColumn((r) => (
        <DropdownMenuItem onSelect={() => void navigate(`/accounts/${r.id}`)}>Open account</DropdownMenuItem>
      )),
    ],
    [navigate, paperEnabled],
  );

  const addButton = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button>
          <Plus className="size-4" />
          Add account
          <ChevronDown className="size-3.5 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuItem onSelect={() => void navigate("/accounts/new")}>
          <Wallet className="size-3.5" strokeWidth={1.75} />
          <span className="flex flex-col">
            Polymarket account
            <span className="text-[12px] text-muted-foreground">Real money, your wallet</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!paperEnabled} onSelect={() => setCreateOpen(true)}>
          <FlaskConical className="size-3.5" strokeWidth={1.75} />
          <span className="flex flex-col">
            Paper account
            <span className="text-[12px] text-muted-foreground">
              {paperEnabled ? "Virtual money, live prices" : "Paper trading is turned off"}
            </span>
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const showPaper = paperEnabled || (paper?.length ?? 0) > 0;

  return (
    <>
      <div className="flex items-center gap-3">
        <div className="text-[13px] text-muted-foreground">
          {live ? (
            <>
              {live.length} live {live.length === 1 ? "account" : "accounts"}
              {liveTotals && live.length > 0 && (
                <>
                  {" · "}Real cash <span className="tnum text-foreground">{formatMoney(liveTotals.cash)}</span>
                  {" · "}Allocated <span className="tnum text-foreground">{formatMoney(liveTotals.allocated)}</span>
                </>
              )}
            </>
          ) : (
            "Loading accounts…"
          )}
        </div>
        <div className="ml-auto">{addButton}</div>
      </div>

      {accounts.isError && (
        <Banner
          tone="loss"
          title="Couldn't load accounts"
          action={
            <Button variant="outline" size="sm" onClick={() => void accounts.refetch()}>
              Retry
            </Button>
          }
        >
          {accounts.error.message}
        </Banner>
      )}

      <Card className="overflow-hidden">
        <CardHeader title="Live" meta="Polymarket wallets · real money" className="border-b border-line" />
        <DataTable
          storageKey="accounts.live"
          columns={liveColumns}
          data={accounts.isError ? [] : live}
          isLoading={accounts.isPending && !accounts.isError}
          getRowId={(r) => r.id}
          onRowClick={(r) => void navigate(`/accounts/${r.id}`)}
          initialSorting={[{ id: "name", desc: false }]}
          skeletonRows={3}
          empty={
            accounts.isError ? null : (
              <EmptyState
                icon={Wallet}
                title="No accounts connected"
                description="Connect a Polymarket account to fund bots. Use a separate wallet with a limited balance."
                action={
                  <Button asChild>
                    <Link to="/accounts/new">
                      <Plus className="size-4" />
                      Connect account
                    </Link>
                  </Button>
                }
              />
            )
          }
        />
      </Card>

      {showPaper && (
        <Card className="overflow-hidden">
          <CardHeader
            className="border-b border-line"
            title={
              <span className="inline-flex items-center gap-2">
                Paper <PaperBadge size="sm" />
              </span>
            }
            meta={
              <PaperGroupMeta
                count={paper?.length}
                cash={paperTotals?.cash}
                allocated={paperTotals?.allocated}
                issues={paperIssues}
                enabled={paperEnabled}
              />
            }
          />
          <DataTable
            storageKey="accounts.paper"
            columns={paperColumns}
            data={accounts.isError ? [] : paper}
            isLoading={accounts.isPending && !accounts.isError}
            getRowId={(r) => r.id}
            onRowClick={(r) => void navigate(`/accounts/${r.id}`)}
            initialSorting={[{ id: "name", desc: false }]}
            skeletonRows={1}
            empty={
              accounts.isError ? null : (
                <EmptyState
                  compact
                  icon={FlaskConical}
                  title="No paper accounts yet"
                  description="Try strategies with virtual money on live Polymarket prices."
                  action={
                    <Button variant="outline" size="sm" disabled={!paperEnabled} onClick={() => setCreateOpen(true)}>
                      <Plus className="size-3.5" />
                      Create paper account
                    </Button>
                  }
                />
              )
            }
          />
        </Card>
      )}

      <CreatePaperAccountDialog open={createOpen} onOpenChange={setCreateOpen} />
    </>
  );
}

/** Paper group totals plus a muted problem label (never the red alert count). */
function PaperGroupMeta({
  count,
  cash,
  allocated,
  issues,
  enabled,
}: {
  count: number | undefined;
  cash: string | undefined;
  allocated: string | undefined;
  issues: number;
  enabled: boolean;
}) {
  if (count === undefined) return null;
  const parts: ReactNode[] = [`${count} ${count === 1 ? "account" : "accounts"}`];
  if (count > 0 && cash !== undefined && allocated !== undefined) {
    parts.push(
      <>
        Virtual cash <span className="tnum text-text-2">{formatMoney(cash)}</span>
      </>,
      <>
        In bots <span className="tnum text-text-2">{formatMoney(allocated)}</span>
      </>,
    );
  }
  if (!enabled) parts.push("Paper trading is turned off");
  else if (issues > 0) parts.push(`${issues} ${issues === 1 ? "needs" : "need"} attention`);
  return (
    <span>
      {parts.map((p, i) => (
        <span key={i}>
          {i > 0 && " · "}
          {p}
        </span>
      ))}
    </span>
  );
}

/* ---------------------------------------------------------------- shared columns */

function nameColumn<A extends Account>(sub: (r: Row<A>) => string): ColumnDef<Row<A>> {
  return {
    id: "name",
    header: "Name",
    accessorFn: (r) => r.name.toLowerCase(),
    meta: { skeleton: "w-24" },
    cell: ({ row: { original: r } }) => (
      <div className="min-w-0 leading-tight">
        <Link
          to={`/accounts/${r.id}`}
          onClick={stop}
          className="font-medium text-foreground outline-none hover:underline focus-visible:underline"
        >
          {r.name}
        </Link>
        <div className="mt-0.5 text-[12px] text-muted-foreground">{sub(r)}</div>
      </div>
    ),
  };
}

/** `enabled=false` (paper trading turned off) replaces the status with a muted note. */
function statusColumn<A extends Account>(enabled: boolean): ColumnDef<Row<A>> {
  return {
    id: "status",
    header: "Status",
    accessorFn: (r) => r.status,
    meta: { skeleton: "w-20" },
    cell: ({ row: { original: r } }) =>
      !enabled ? (
        <span className="text-[12.5px] text-muted-foreground">Paper trading is turned off</span>
      ) : (
        <div className="flex max-w-[200px] sized:max-w-full min-w-0 flex-col items-start gap-0.5 leading-tight">
          <AccountStatusPill status={r.status} />
          {r.status === "balance_mismatch" ? (
            <span className="tnum text-[12px] text-warn">{formatUnallocated(r.alloc.unallocated)} unallocated</span>
          ) : r.status !== "connected" && r.statusMessage ? (
            <span className="max-w-full truncate text-[12px] text-muted-foreground" title={r.statusMessage}>
              {r.statusMessage}
            </span>
          ) : null}
        </div>
      ),
  };
}

function cashColumn<A extends Account>(label: string): ColumnDef<Row<A>> {
  return {
    id: "cash",
    header: label,
    accessorKey: "realCash",
    meta: { align: "right" },
    cell: ({ row: { original: r } }) => (
      <div className="leading-tight">
        <Money value={r.realCash} className="font-medium" />
        <Hint content="Current value of open positions">
          <div className="tnum mt-0.5 text-[12px] text-muted-foreground">+{formatMoney(r.positionsValue)} pos.</div>
        </Hint>
      </div>
    ),
  };
}

function allocationColumns<A extends Account>(): ColumnDef<Row<A>>[] {
  return [
    {
      id: "allocated",
      header: "Allocated",
      accessorFn: (r) => r.alloc.allocated,
      meta: { align: "right" },
      cell: ({ row: { original: r } }) => (
        <div className="leading-tight">
          <Money value={r.alloc.allocated} className="text-text-2" />
          <Hint content={`${r.alloc.activeBots} active · ${r.alloc.liveBots + r.alloc.archivedBots} total`}>
            <div
              className={cn("tnum mt-0.5 text-[12px] text-muted-foreground", r.alloc.liveBots === 0 && "text-tertiary")}
            >
              {r.alloc.liveBots} {r.alloc.liveBots === 1 ? "bot" : "bots"}
            </div>
          </Hint>
        </div>
      ),
    },
    {
      id: "unallocated",
      header: "Unallocated",
      accessorFn: (r) => r.alloc.unallocated,
      meta: { align: "right" },
      cell: ({ row: { original: r } }) => (
        <span className={cn("tnum", isShort(r.alloc.unallocated) && "text-loss-text")}>
          {formatUnallocated(r.alloc.unallocated)}
        </span>
      ),
    },
  ];
}

function actionsColumn<A extends Account>(items: (r: Row<A>) => ReactNode): ColumnDef<Row<A>> {
  return {
    id: "actions",
    header: () => <span className="sr-only">Actions</span>,
    enableSorting: false,
    meta: { align: "right", skeleton: "w-6", className: "w-10", label: "Actions", pin: "end" },
    cell: ({ row: { original: r } }) => (
      <DropdownMenu>
        <DropdownMenuTrigger asChild onClick={stop}>
          <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${r.name}`}>
            <MoreHorizontal className="size-4" strokeWidth={1.75} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" onClick={stop} className="w-44">
          {items(r)}
        </DropdownMenuContent>
      </DropdownMenu>
    ),
  };
}
