import { zodResolver } from "@hookform/resolvers/zod";
import { fromDec, toDec, type Dec, type PaperAccount, type PaperLedgerEntry } from "@astra/shared";
import { History, Loader2 } from "lucide-react";
import { useMemo } from "react";
import { useForm, useWatch } from "react-hook-form";
import { useNavigate } from "react-router";
import { z } from "zod";
import { api } from "@/api";
import { Card, CardHeader } from "@/components/card";
import { DataTable, type ColumnDef } from "@/components/data-table";
import { EmptyState } from "@/components/empty-state";
import { LoadMore } from "@/components/load-more";
import { QueryError } from "@/components/query-error";
import { Pill } from "@/components/status";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { floorCents } from "@/features/bots/detail/lib";
import { putAccount, useAction, useIdempotencyKey, type Idempotent } from "@/hooks/mutations";
import { flatPages, usePaperLedger } from "@/hooks/queries";
import { formatDateTime, formatMoney, signClass, signOf } from "@/lib/format";
import { qk } from "@/lib/query";
import { cn } from "@/lib/utils";
import {
  createPaperDefaults,
  createPaperSchema,
  PAPER_LEDGER_LABELS,
  paperAmountSchema,
  withdrawLimit,
} from "./paper-form";

/* ---------------------------------------------------------------- create */

/** "Add account → Paper account": a name and a virtual starting balance. */
export function CreatePaperAccountDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && <CreatePaperForm />}
    </Dialog>
  );
}

function CreatePaperForm() {
  const navigate = useNavigate();
  // One key per dialog opening (the form mounts with the dialog); a retry reuses it.
  const idempotencyKey = useIdempotencyKey(true);
  type In = z.input<typeof createPaperSchema>;
  type Out = z.output<typeof createPaperSchema>;
  const form = useForm<In, unknown, Out>({
    resolver: zodResolver(createPaperSchema),
    mode: "onChange",
    defaultValues: createPaperDefaults,
  });
  const { errors, isSubmitting } = form.formState;

  const create = useAction({
    fn: ({ name, initialBalance, idempotencyKey: key }: Idempotent<Out>) =>
      api.paperAccounts.create({ name, initialBalance }, { idempotencyKey: key }),
    success: (a) => `${a.name} created`,
    onSuccess: (a, _v, client) => {
      putAccount(client, a);
      void client.invalidateQueries({ queryKey: qk.accounts });
      void navigate(`/accounts/${a.id}`);
    },
  });

  const onSubmit = form.handleSubmit(async (values) => {
    const available = await api.accounts.isNameAvailable(values.name).catch(() => true);
    if (!available) {
      form.setError("name", { message: "An account with this name already exists" });
      return;
    }
    try {
      // Not closed on success: `onSuccess` navigates to the new account, which unmounts the dialog. Closing here would
      // clear `?create=paper` with a navigation relative to /accounts that wins over it (back on the list instead).
      await create.mutateAsync({ ...values, idempotencyKey });
    } catch {
      // toasted by useAction; keep the dialog open
    }
  });
  const pending = isSubmitting || create.isPending;

  return (
    <DialogContent className="sm:max-w-[420px]" onInteractOutside={(e) => pending && e.preventDefault()}>
      <form onSubmit={(e) => void onSubmit(e)} noValidate className="grid gap-4">
        <DialogHeader>
          <DialogTitle>New paper account</DialogTitle>
          <DialogDescription className="text-[13px]">
            Virtual money on live Polymarket prices. Bots on a paper account never place real orders.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <Label htmlFor="paper-name" className="text-[13px]">
            Name
          </Label>
          <Input
            id="paper-name"
            autoFocus
            autoComplete="off"
            maxLength={40}
            placeholder="e.g. Paper lab"
            aria-invalid={Boolean(errors.name)}
            {...form.register("name")}
          />
          {errors.name && <span className="text-[12px] text-loss-text">{errors.name.message}</span>}
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="paper-initial" className="text-[13px]">
            Starting balance
          </Label>
          <InputGroup>
            <InputGroupAddon>$</InputGroupAddon>
            <InputGroupInput
              id="paper-initial"
              type="number"
              inputMode="decimal"
              step="0.01"
              min={0}
              className="tnum"
              aria-invalid={Boolean(errors.initialBalance)}
              {...form.register("initialBalance")}
            />
          </InputGroup>
          {errors.initialBalance ? (
            <span className="text-[12px] text-loss-text">{errors.initialBalance.message}</span>
          ) : (
            <span className="text-[12px] text-muted-foreground">You can deposit or withdraw virtual cash later.</span>
          )}
        </div>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={pending}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" disabled={pending || !form.formState.isValid}>
            {pending && <Loader2 className="size-3.5 animate-spin" />}
            Create paper account
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

/* ---------------------------------------------------------------- deposit / withdraw */

export type PaperTransferKind = "deposit" | "withdraw";

/** Virtual deposit (any amount in range) or withdraw (≤ unallocated). Idempotent per opening. */
export function PaperTransferDialog({
  account,
  kind,
  onClose,
}: {
  account: PaperAccount;
  kind: PaperTransferKind | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={kind !== null} onOpenChange={(o) => !o && onClose()}>
      {kind && <PaperTransferForm key={kind} account={account} kind={kind} onClose={onClose} />}
    </Dialog>
  );
}

function PaperTransferForm({
  account,
  kind,
  onClose,
}: {
  account: PaperAccount;
  kind: PaperTransferKind;
  onClose: () => void;
}) {
  const deposit = kind === "deposit";
  const unallocated = signOf(account.unallocated) > 0 ? floorCents(account.unallocated) : "0";
  const idempotencyKey = useIdempotencyKey(true);
  const schema = useMemo(
    () => z.object({ amount: paperAmountSchema("transfer", deposit ? undefined : withdrawLimit(unallocated)) }),
    [deposit, unallocated],
  );
  type In = z.input<typeof schema>;
  type Out = z.output<typeof schema>;
  const form = useForm<In, unknown, Out>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: { amount: "" },
  });

  const mutation = useAction({
    fn: ({ amount, idempotencyKey: key }: Idempotent<{ amount: Dec }>) =>
      deposit
        ? api.paperAccounts.deposit(account.id, { amount }, { idempotencyKey: key })
        : api.paperAccounts.withdraw(account.id, { amount }, { idempotencyKey: key }),
    success: (_a, { amount }) =>
      deposit
        ? `Deposited ${formatMoney(amount)} to ${account.name}`
        : `Withdrew ${formatMoney(amount)} from ${account.name}`,
    onSuccess: (a, _v, client) => {
      putAccount(client, a);
      void client.invalidateQueries({ queryKey: qk.paperLedger(account.id) });
    },
  });

  const raw = useWatch({ control: form.control, name: "amount" });
  const parsed = schema.shape.amount.safeParse(raw ?? "");
  const pending = mutation.isPending || form.formState.isSubmitting;
  const error = form.formState.errors.amount?.message;
  const after = (v: Dec): Dec => (parsed.success ? toDec(fromDec(v) + (deposit ? 1n : -1n) * fromDec(parsed.data)) : v);

  const onSubmit = form.handleSubmit(async ({ amount }) => {
    try {
      await mutation.mutateAsync({ amount, idempotencyKey });
      onClose();
    } catch {
      // toasted by useAction; keep the dialog open
    }
  });

  return (
    <DialogContent className="sm:max-w-[420px]" onInteractOutside={(e) => pending && e.preventDefault()}>
      <form onSubmit={(e) => void onSubmit(e)} noValidate className="grid gap-4">
        <DialogHeader>
          <DialogTitle>{deposit ? `Deposit to ${account.name}` : `Withdraw from ${account.name}`}</DialogTitle>
          <DialogDescription className="text-[13px]">
            {deposit
              ? "Adds virtual cash to the account's unallocated balance. No real money moves."
              : "Removes virtual cash from the unallocated balance. Cash held by bots stays with them."}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-1.5">
          <div className="flex items-baseline justify-between">
            <Label htmlFor="paper-amount" className="text-[13px]">
              Amount
            </Label>
            <span className="tnum text-[12.5px] text-muted-foreground">
              Unallocated: <span className="text-text-2">{formatMoney(unallocated)}</span>
            </span>
          </div>
          <InputGroup>
            <InputGroupAddon>$</InputGroupAddon>
            <InputGroupInput
              id="paper-amount"
              type="number"
              inputMode="decimal"
              step="0.01"
              min={0}
              autoFocus
              placeholder="0.00"
              className="tnum"
              aria-invalid={Boolean(error)}
              {...form.register("amount")}
            />
            {!deposit && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  size="xs"
                  disabled={signOf(unallocated) <= 0}
                  onClick={() => form.setValue("amount", unallocated, { shouldValidate: true, shouldDirty: true })}
                >
                  Max
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </InputGroup>
          {error && <span className="text-[12px] text-loss-text">{error}</span>}
        </div>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-[10px] border border-line bg-panel px-3.5 py-3 text-[12.5px]">
          <dt className="text-muted-foreground">Virtual cash</dt>
          <dd className="tnum text-right">
            {formatMoney(account.realCash)}
            {parsed.success && <span className="text-text-2"> → {formatMoney(after(account.realCash))}</span>}
          </dd>
          <dt className="text-muted-foreground">Unallocated</dt>
          <dd className="tnum text-right">
            {formatMoney(unallocated)}
            {parsed.success && <span className="text-text-2"> → {formatMoney(after(unallocated))}</span>}
          </dd>
        </dl>
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={pending}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" disabled={pending || !form.formState.isValid}>
            {pending && <Loader2 className="size-3.5 animate-spin" />}
            {deposit ? "Deposit" : "Withdraw"}
            {parsed.success ? ` ${formatMoney(parsed.data)}` : ""}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}

/* ---------------------------------------------------------------- ledger */

/** The account's virtual cash movements, newest first, paginated. */
export function PaperLedgerCard({ account }: { account: PaperAccount }) {
  const q = usePaperLedger(account.id);
  const rows = useMemo(() => flatPages(q.data), [q.data]);
  const columns = useMemo<ColumnDef<PaperLedgerEntry>[]>(
    () => [
      {
        id: "ts",
        header: "Time",
        accessorKey: "ts",
        enableSorting: false,
        meta: { skeleton: "w-28" },
        cell: ({ row }) => <span className="tnum text-text-2">{formatDateTime(row.original.ts, true)}</span>,
      },
      {
        id: "kind",
        header: "Type",
        accessorKey: "kind",
        enableSorting: false,
        cell: ({ row: { original: e } }) => (
          <Pill
            tone={e.kind === "withdraw" ? "neutral" : e.kind === "init" ? "info" : "gain"}
            dot="none"
            className="rounded-md"
          >
            {PAPER_LEDGER_LABELS[e.kind]}
          </Pill>
        ),
      },
      {
        id: "amount",
        header: "Amount",
        accessorKey: "amount",
        enableSorting: false,
        meta: { align: "right" },
        cell: ({ row: { original: e } }) => (
          <span className={cn("tnum", signClass(e.amount))}>{formatMoney(e.amount, { sign: true })}</span>
        ),
      },
    ],
    [],
  );
  return (
    <Card className="overflow-hidden">
      <CardHeader title="Virtual cash history" meta={rows ? `${rows.length}${q.hasNextPage ? "+" : ""}` : undefined} />
      {q.isError ? (
        <div className="px-[18px] pb-4">
          <QueryError what="the history" onRetry={() => void q.refetch()} retrying={q.isRefetching} />
        </div>
      ) : (
        <>
          <DataTable
            storageKey="account.paper-cash"
            columns={columns}
            data={rows}
            isLoading={q.isLoading}
            skeletonRows={3}
            getRowId={(e) => e.id}
            empty={
              <EmptyState
                compact
                icon={History}
                title="No history yet"
                description="Deposits and withdrawals show up here."
              />
            }
          />
          <LoadMore
            hasNextPage={q.hasNextPage}
            isFetchingNextPage={q.isFetchingNextPage}
            fetchNextPage={q.fetchNextPage}
          />
        </>
      )}
    </Card>
  );
}
