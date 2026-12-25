import {
  abs,
  fromDec,
  LEDGER_TYPE_LABELS,
  toDec,
  type ActionAvailability,
  type Bot,
  type BudgetLedgerEntry,
  type Dec,
} from "@astra/shared";
import { Minus, Plus, Wallet } from "lucide-react";
import { useMemo } from "react";
import { Card, CardHeader } from "@/components/card";
import { DataTable, type ColumnDef } from "@/components/data-table";
import { EmptyState } from "@/components/empty-state";
import { DisabledReason } from "@/components/hint";
import { Stat } from "@/components/kpi";
import { Money } from "@/components/num";
import { QueryError } from "@/components/query-error";
import { Pill } from "@/components/status";
import { Button } from "@/components/ui/button";
import { useAccountsById, useBotLedger } from "@/hooks/queries";
import { formatDateTime, formatMoney, formatUnallocated, signClass } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { BudgetKind } from "./budget-dialog";

const signed = (e: BudgetLedgerEntry): Dec => {
  const a = abs(fromDec(e.amount));
  return toDec(e.type === "withdraw" ? -a : a);
};

export function BudgetTab({
  bot,
  availability,
  onBudget,
}: {
  bot: Bot;
  availability: ActionAvailability;
  onBudget: (kind: BudgetKind) => void;
}) {
  const q = useBotLedger(bot.id);
  const unallocated = useAccountsById().get(bot.accountId)?.unallocated;

  const columns = useMemo<ColumnDef<BudgetLedgerEntry>[]>(
    () => [
      {
        id: "ts",
        header: "Time",
        accessorKey: "ts",
        cell: ({ row }) => <span className="tnum text-text-2">{formatDateTime(row.original.ts, true)}</span>,
        meta: { skeleton: "w-28" },
      },
      {
        id: "type",
        header: "Type",
        accessorKey: "type",
        cell: ({ row }) => (
          <Pill
            tone={row.original.type === "withdraw" ? "neutral" : row.original.type === "initial" ? "info" : "gain"}
            dot="none"
            className="rounded-md"
          >
            {LEDGER_TYPE_LABELS[row.original.type]}
          </Pill>
        ),
      },
      {
        id: "amount",
        header: "Amount",
        accessorFn: signed,
        cell: ({ row }) => {
          const v = signed(row.original);
          return <span className={cn("tnum", signClass(v))}>{formatMoney(v, { sign: true })}</span>;
        },
        meta: { align: "right" },
      },
      {
        id: "capitalAfter",
        header: "Capital after",
        accessorKey: "capitalAfter",
        cell: ({ row }) => <Money value={row.original.capitalAfter} />,
        meta: { align: "right" },
      },
    ],
    [],
  );

  const reason = availability.enabled ? undefined : availability.reason;

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_320px] items-start gap-3">
      <Card>
        <CardHeader
          title="Budget ledger"
          meta={q.data ? `${q.data.length} ${q.data.length === 1 ? "entry" : "entries"}` : undefined}
        />
        {q.isError ? (
          <div className="px-[18px] pb-4">
            <QueryError what="the ledger" onRetry={() => void q.refetch()} />
          </div>
        ) : (
          <DataTable
            storageKey="bot.budget"
            columns={columns}
            data={q.data}
            isLoading={q.isLoading}
            getRowId={(e) => e.id}
            initialSorting={[{ id: "ts", desc: true }]}
            empty={
              <EmptyState
                compact
                icon={Wallet}
                title="No budget operations"
                description="Initial budget, top ups and withdrawals are recorded here."
                action={
                  <DisabledReason reason={reason}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={!availability.enabled}
                      onClick={() => onBudget("topUp")}
                    >
                      <Plus className="size-3.5" />
                      Top up
                    </Button>
                  </DisabledReason>
                }
              />
            }
          />
        )}
      </Card>

      <Card className="px-[18px] py-4">
        <div className="text-sm font-semibold">Balances</div>
        <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
          <Stat label="Capital" value={formatMoney(bot.metrics.capital)} />
          <Stat label="Peak capital" value={formatMoney(bot.metrics.peakCapital)} />
          <Stat label="Cash" value={formatMoney(bot.metrics.cash)} />
          <Stat label="Free cash" value={formatMoney(bot.metrics.freeCash)} />
          <Stat
            label="Account unallocated"
            value={unallocated === undefined ? "—" : formatUnallocated(unallocated)}
            className="col-span-2"
          />
        </div>
        <p className="mt-3 text-[12px] leading-relaxed text-muted-foreground">
          Top ups come from the account's unallocated balance. Withdrawals are limited to free cash — cash minus what
          open BUY orders reserve.
        </p>
        {!bot.archived && (
          <div className="mt-4 grid grid-cols-2 gap-2">
            <DisabledReason reason={reason}>
              <Button
                variant="outline"
                className="w-full"
                disabled={!availability.enabled}
                onClick={() => onBudget("topUp")}
              >
                <Plus className="size-3.5" />
                Top up
              </Button>
            </DisabledReason>
            <DisabledReason reason={reason}>
              <Button
                variant="outline"
                className="w-full"
                disabled={!availability.enabled}
                onClick={() => onBudget("withdraw")}
              >
                <Minus className="size-3.5" />
                Withdraw
              </Button>
            </DisabledReason>
          </div>
        )}
      </Card>
    </div>
  );
}
