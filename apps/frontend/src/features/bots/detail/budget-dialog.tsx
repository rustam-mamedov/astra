import { zodResolver } from "@hookform/resolvers/zod";
import { AmountInputSchema, DEC_RE, fromDec, toDec, tryParseDec, type Bot, type Dec } from "@astra/shared";
import { Loader2 } from "lucide-react";
import { useMemo } from "react";
import { useForm, useWatch } from "react-hook-form";
import { z } from "zod";
import { api } from "@/api";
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
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { useAccountsById } from "@/hooks/queries";
import { useAction, useIdempotencyKey, type Idempotent } from "@/hooks/mutations";
import { formatMoney, signOf } from "@/lib/format";
import { qk } from "@/lib/query";
import { floorCents } from "./lib";

const CENT = 10_000n; // $0.01 in micro-units

export type BudgetKind = "topUp" | "withdraw";

/** Top up ≤ account unallocated; withdraw ≤ bot free cash. */
export function BudgetDialog({ bot, kind, onClose }: { bot: Bot; kind: BudgetKind | null; onClose: () => void }) {
  return (
    <Dialog open={kind !== null} onOpenChange={(o) => !o && onClose()}>
      {kind && <BudgetForm key={kind} bot={bot} kind={kind} onClose={onClose} />}
    </Dialog>
  );
}

function BudgetForm({ bot, kind, onClose }: { bot: Bot; kind: BudgetKind; onClose: () => void }) {
  const unallocated = useAccountsById().get(bot.accountId)?.unallocated ?? "0";
  const freeCash = bot.metrics.freeCash;
  const topUp = kind === "topUp";
  // Server-computed limits, floored to cents so "Max" never exceeds them.
  const limit = floorCents(topUp ? unallocated : freeCash);
  // One key per dialog opening (the form mounts with the dialog); retries after an error reuse it.
  const idempotencyKey = useIdempotencyKey(true);

  const schema = useMemo(() => {
    const limitMessage =
      signOf(limit) > 0 ? `Max ${formatMoney(limit)}` : topUp ? "No unallocated funds" : "No free cash";
    return z.object({
      // Raw input string; money never goes through a float. Friendly checks (cent minimum, limit) first,
      // then the contract's `AmountInputSchema`.
      amount: z
        .string()
        .trim()
        .min(1, "Enter an amount")
        .regex(DEC_RE, "Enter an amount with at most 6 decimals")
        // Refinements run even after a failed regex: unparseable input only reports the regex message.
        .refine((v) => (tryParseDec(v) ?? CENT) >= CENT, "Enter an amount greater than $0")
        .refine((v) => (tryParseDec(v) ?? 0n) <= fromDec(limit), limitMessage)
        .pipe(AmountInputSchema)
        .transform((v): Dec => toDec(fromDec(v))),
    });
  }, [limit, topUp]);
  type Input = z.input<typeof schema>;
  type Values = z.output<typeof schema>;
  const form = useForm<Input, unknown, Values>({
    resolver: zodResolver(schema),
    mode: "onChange",
    defaultValues: { amount: "" },
  });

  const mutation = useAction({
    fn: ({ amount, idempotencyKey: key }: Idempotent<{ amount: Dec }>) =>
      topUp
        ? api.bots.topUp(bot.id, amount, { idempotencyKey: key })
        : api.bots.withdraw(bot.id, amount, { idempotencyKey: key }),
    success: (_b, { amount }) =>
      topUp ? `Added ${formatMoney(amount)} to ${bot.name}` : `Withdrew ${formatMoney(amount)} from ${bot.name}`,
    onSuccess: (_b, _v, client) => {
      void client.invalidateQueries({ queryKey: qk.botLedger(bot.id) });
      void client.invalidateQueries({ queryKey: qk.accounts });
    },
  });

  const raw = useWatch({ control: form.control, name: "amount" });
  const parsed = tryParseDec(raw?.trim());
  // Preview only amounts the form would accept (no negative or over-limit projections).
  const valid = parsed !== null && parsed > 0n && parsed <= fromDec(limit);
  const amount: Dec = valid ? toDec(parsed) : "0";
  const after = (v: Dec): Dec => toDec(fromDec(v) + (topUp ? (parsed ?? 0n) : -(parsed ?? 0n)));
  const reserved = bot.metrics.reserved;
  const pending = mutation.isPending || form.formState.isSubmitting;
  const error = form.formState.errors.amount?.message;

  const onSubmit = form.handleSubmit(async ({ amount: a }) => {
    try {
      await mutation.mutateAsync({ amount: a, idempotencyKey });
      onClose();
    } catch {
      // toasted by useAction; keep the dialog open
    }
  });

  return (
    <DialogContent className="sm:max-w-[420px]" onInteractOutside={(e) => pending && e.preventDefault()}>
      <form onSubmit={(e) => void onSubmit(e)} className="grid gap-4">
        <DialogHeader>
          <DialogTitle>{topUp ? `Top up ${bot.name}` : `Withdraw from ${bot.name}`}</DialogTitle>
          <DialogDescription className="text-[13px]">
            {topUp
              ? "Moves funds from the account's unallocated balance into the bot's cash."
              : "Returns free cash to the account's unallocated balance. Cash reserved by open BUY orders stays with the bot."}
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-1.5">
          <div className="flex items-baseline justify-between">
            <Label htmlFor="budget-amount" className="text-[13px]">
              Amount
            </Label>
            <span className="tnum text-[12.5px] text-muted-foreground">
              {topUp ? "Unallocated" : "Free cash"}: <span className="text-text-2">{formatMoney(limit)}</span>
            </span>
          </div>
          <InputGroup>
            <InputGroupAddon>$</InputGroupAddon>
            <InputGroupInput
              id="budget-amount"
              type="number"
              inputMode="decimal"
              step="0.01"
              min={0}
              autoFocus
              placeholder="0.00"
              aria-invalid={Boolean(error)}
              className="tnum"
              {...form.register("amount")}
            />
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="xs"
                disabled={signOf(limit) <= 0}
                onClick={() => form.setValue("amount", limit, { shouldValidate: true, shouldDirty: true })}
              >
                Max
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
          {error && <span className="text-[12px] text-loss-text">{error}</span>}
        </div>

        <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 rounded-[10px] border border-line bg-panel px-3.5 py-3 text-[12.5px]">
          <dt className="text-muted-foreground">Capital</dt>
          <dd className="tnum text-right">
            {formatMoney(bot.metrics.capital)}
            {valid && <span className="text-text-2"> → {formatMoney(after(bot.metrics.capital))}</span>}
          </dd>
          <dt className="text-muted-foreground">Cash</dt>
          <dd className="tnum text-right">
            {formatMoney(bot.metrics.cash)}
            {valid && <span className="text-text-2"> → {formatMoney(after(bot.metrics.cash))}</span>}
          </dd>
          {!topUp && signOf(reserved) > 0 && (
            <>
              <dt className="text-muted-foreground">Reserved by orders</dt>
              <dd className="tnum text-right">{formatMoney(reserved)}</dd>
            </>
          )}
        </dl>

        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={pending}>
              Cancel
            </Button>
          </DialogClose>
          <Button type="submit" disabled={pending || !form.formState.isValid}>
            {pending && <Loader2 className="size-3.5 animate-spin" />}
            {topUp ? "Top up" : "Withdraw"}
            {valid && !error ? ` ${formatMoney(amount)}` : ""}
          </Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
