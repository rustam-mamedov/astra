import { negDec, type Account } from "@astra/shared";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router";
import { Card, CardHeader } from "@/components/card";
import { AccountStatusPill } from "@/components/status";
import { formatMoney, formatUnallocated, isShort } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { AccountAllocation } from "./derive";

type Allocation = Map<string, AccountAllocation>;

/** Accounts summary: mini-cards with real cash, allocation and status; each opens the account. */
export function AccountsSummary({
  accounts,
  allocation,
  paper = false,
}: {
  accounts: Account[];
  allocation: Allocation;
  /** Paper scope: virtual cash. */
  paper?: boolean;
}) {
  if (accounts.length === 0) return null;
  return (
    <Card className="min-w-0">
      <CardHeader
        title={paper ? "Paper accounts" : "Accounts"}
        meta={paper ? "Virtual cash" : "Cash on Polymarket"}
        right={
          <Link
            to="/accounts"
            className="inline-flex items-center gap-1 text-[12.5px] text-muted-foreground hover:text-foreground"
          >
            Manage
            <ChevronRight className="size-3.5" />
          </Link>
        }
      />
      <div className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3 px-[18px] pb-[18px]">
        {accounts.map((a) => (
          <AccountTile key={a.id} account={a} alloc={allocation.get(a.id)} />
        ))}
      </div>
    </Card>
  );
}

function AccountTile({ account: a, alloc }: { account: Account; alloc: AccountAllocation | undefined }) {
  const allocated = alloc?.allocated ?? "0";
  const unallocated = a.unallocated;
  const bots = alloc?.bots ?? 0;
  const active = alloc?.active ?? 0;
  const note =
    a.status === "balance_mismatch"
      ? `Short by ${formatMoney(isShort(unallocated) ? negDec(unallocated) : "0", { up: true })}`
      : a.status === "connected"
        ? undefined
        : a.statusMessage;
  return (
    <Link
      to={`/accounts/${a.id}`}
      className="flex min-w-0 flex-col gap-2 rounded-[10px] border bg-panel px-3.5 py-3 outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring/50"
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="truncate font-medium" title={a.name}>
          {a.name}
        </span>
        <div className="flex">
          <AccountStatusPill status={a.status} />
        </div>
        {/* Own line (reserved even when empty) so balances line up across tiles. */}
        <span
          className={cn(
            "min-h-[18px] truncate text-[12.5px] leading-[18px]",
            a.status === "error" ? "text-loss-text" : "text-warn",
          )}
          title={note}
        >
          {note}
        </span>
      </div>
      <div className="tnum text-lg leading-6 font-semibold tracking-[-0.01em]">{formatMoney(a.realCash)}</div>
      <div className="grid grid-cols-2 gap-2 text-[12.5px]">
        <span className="flex min-w-0 flex-col">
          <span className="text-muted-foreground">Allocated</span>
          <span className="tnum truncate">{formatMoney(allocated)}</span>
        </span>
        <span className="flex min-w-0 flex-col text-right">
          <span className="text-muted-foreground">Unallocated</span>
          <span className={cn("tnum truncate", isShort(unallocated) && "text-warn")}>
            {formatUnallocated(unallocated)}
          </span>
        </span>
      </div>
      <div className="text-[12.5px] text-muted-foreground">
        {bots === 0 ? "No bots yet" : `${bots} ${bots === 1 ? "bot" : "bots"} · ${active} active`}
      </div>
    </Link>
  );
}
