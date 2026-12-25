import {
  describeSchedule,
  formatParamValue,
  fromDec,
  max,
  NO_GROUP_LABEL,
  tryParseDec,
  type StrategyManifest,
} from "@astra/shared";
import { Pencil } from "lucide-react";
import type { ReactNode } from "react";
import { useWatch, type UseFormReturn } from "react-hook-form";
import { Banner } from "@/components/banner";
import { ModeBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { formatMoney } from "@/lib/format";
import { sameParamValue } from "@/lib/params";
import { cn } from "@/lib/utils";
import { RangeText } from "../schedule/range-text";
import { STEPS, type StepId, type WizardContext, type WizardValues } from "./schema";
import { recurrenceLabel } from "./util";

/** Amount of a (validated, still raw) form value; `null` when it doesn't parse. */
const dec = (v: unknown): bigint | null => tryParseDec(typeof v === "string" ? v.trim() : v);
const money = (v: unknown): string => {
  const x = dec(v);
  return x === null ? "—" : formatMoney(x);
};

/** Step 5: everything the bot will be created with, plus non-blocking warnings. */
export function ReviewStep({
  form,
  strategy,
  ctx,
  onEdit,
}: {
  form: UseFormReturn<WizardValues, WizardContext>;
  strategy: StrategyManifest;
  ctx: WizardContext;
  onEdit: (step: StepId) => void;
}) {
  const v = useWatch({ control: form.control }) as WizardValues;
  const account = ctx.accounts.get(v.accountId);
  const markets = strategy.markets.filter((m) => v.marketIds.includes(m.id));
  const risk = v.risk;

  const maxOrder = dec(risk.maxOrderUsd);
  const budget = dec(v.initialBudget);
  const stopUsd = risk.stopLoss?.type === "usd" ? dec(risk.stopLoss.value) : null;

  const warnings: string[] = [];
  for (const p of strategy.params) {
    const val = p.type === "usd" ? dec(v.params[p.key]) : null;
    if (val !== null && maxOrder !== null && val > maxOrder) {
      warnings.push(
        `${p.label} (${formatParamValue(p, v.params[p.key])}) is above the max order size (${formatMoney(maxOrder)}) — orders will be capped by the risk limit.`,
      );
    }
  }
  if (maxOrder !== null && budget !== null && maxOrder > budget) {
    warnings.push(
      `Max order size (${formatMoney(maxOrder)}) is larger than the initial budget (${formatMoney(budget)}).`,
    );
  }
  if (stopUsd !== null && budget !== null && stopUsd >= budget) {
    warnings.push(
      "The stop-loss amount is at least the whole initial budget, so it can't trigger before the bot runs out of cash.",
    );
  }

  return (
    <div className="grid gap-4">
      {warnings.length > 0 && (
        <Banner tone="warn" icon="warn">
          <div className="font-semibold text-foreground">Check before creating</div>
          <ul className="mt-0.5 grid gap-1">
            {warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Banner>
      )}

      <div className="grid grid-cols-2 gap-4">
        <Block title="Strategy" step="strategy" onEdit={onEdit}>
          <Row label="Strategy">
            {strategy.name} <span className="text-muted-foreground">v{strategy.version}</span>
          </Row>
          <Row label="Markets">
            <ul className="grid gap-0.5 text-right">
              {markets.map((m) => (
                <li key={m.id} className="truncate">
                  {m.title}
                  {recurrenceLabel(m) && <span className="text-muted-foreground"> · {recurrenceLabel(m)}</span>}
                </li>
              ))}
            </ul>
          </Row>
          <EditLink step="markets" onEdit={onEdit} label="Edit markets" />
        </Block>

        <Block title="Budget" step="budget" onEdit={onEdit}>
          <Row label="Name">{v.name.trim() || "—"}</Row>
          <Row label="Group">
            {(v.groupId && ctx.groups?.get(v.groupId)?.name) || (
              <span className="text-muted-foreground">{NO_GROUP_LABEL}</span>
            )}
          </Row>
          <Row label="Mode">
            <span className="inline-flex items-center gap-2">
              <ModeBadge mode={v.mode} size="sm" />
              <span className="text-muted-foreground">{v.mode === "paper" ? "Virtual money" : "Real money"}</span>
            </span>
          </Row>
          <Row label="Account">{account?.account.name ?? "—"}</Row>
          <Row label="Initial budget">
            <span className="tnum font-medium">{money(v.initialBudget)}</span>
          </Row>
          {account && !account.disabledReason && (
            <Row label="Unallocated after">
              <span className="tnum">{formatMoney(max(0n, fromDec(account.unallocated) - (budget ?? 0n)))}</span>
            </Row>
          )}
        </Block>

        <Block title="Parameters" step="params" onEdit={onEdit}>
          {strategy.params.length === 0 && <p className="text-muted-foreground">No parameters</p>}
          {strategy.params.map((p) => {
            const changed = !sameParamValue(v.params[p.key], p.default);
            return (
              <Row key={p.key} label={p.label}>
                <span className={cn("tnum", changed && "font-medium")}>{formatParamValue(p, v.params[p.key])}</span>
                {changed && (
                  <span className="ml-1.5 text-[12px] text-muted-foreground">
                    (default {formatParamValue(p, p.default)})
                  </span>
                )}
              </Row>
            );
          })}
        </Block>

        <Block title="Risk limits" step="budget" onEdit={onEdit}>
          <Row label="Stop-loss">
            {risk.stopLoss ? (
              <>
                <span className="tnum">
                  {risk.stopLoss.type === "percent"
                    ? `${risk.stopLoss.value.trim()}% of peak capital`
                    : `${money(risk.stopLoss.value)} loss`}
                </span>
                <span className="text-muted-foreground">
                  {" "}
                  → {risk.stopLoss.action === "stop_close" ? "stop & close" : "pause"}
                </span>
              </>
            ) : (
              "Off"
            )}
          </Row>
          <Row label="Max order size">
            <span className="tnum">{money(risk.maxOrderUsd)}</span>
          </Row>
          <Row label="Max open positions">
            <span className="tnum">{risk.maxOpenPositions}</span>
          </Row>
          <Row label="Max exposure per market">
            <span className="tnum">
              {risk.maxExposurePerMarket.type === "percent"
                ? `${risk.maxExposurePerMarket.value.trim()}% of peak capital`
                : money(risk.maxExposurePerMarket.value)}
            </span>
          </Row>
          <Row label="Trading schedule">
            <span className="break-words">
              {risk.schedule ? <RangeText>{describeSchedule(risk.schedule)}</RangeText> : "Off"}
            </span>
          </Row>
        </Block>
      </div>
    </div>
  );
}

function Block({
  title,
  step,
  onEdit,
  children,
}: {
  title: string;
  step: StepId;
  onEdit: (step: StepId) => void;
  children: ReactNode;
}) {
  return (
    <section className="rounded-[10px] border bg-card">
      <header className="flex h-10 items-center justify-between border-b px-4">
        <h3 className="text-[13px] font-semibold">{title}</h3>
        <EditLink step={step} onEdit={onEdit} />
      </header>
      <dl className="grid gap-2.5 p-4 text-[13px]">{children}</dl>
    </section>
  );
}

function EditLink({ step, onEdit, label }: { step: StepId; onEdit: (step: StepId) => void; label?: string }) {
  const stepLabel = STEPS.find((s) => s.id === step)?.label ?? step;
  if (label) {
    return (
      <div>
        <button
          type="button"
          onClick={() => onEdit(step)}
          className="text-[12.5px] text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
        >
          {label}
        </button>
      </div>
    );
  }
  return (
    <Button type="button" variant="ghost" size="xs" onClick={() => onEdit(step)} aria-label={`Edit ${stepLabel}`}>
      <Pencil />
      Edit
    </Button>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-right">{children}</dd>
    </div>
  );
}
