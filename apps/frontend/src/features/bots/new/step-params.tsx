import {
  defaultParams,
  formatParamValue,
  fromDec,
  isIntParam,
  tryParseDec,
  type Dec,
  type DecParam,
  type IntParam,
  type StrategyManifest,
  type StrategyParam,
} from "@astra/shared";
import { RotateCcw } from "lucide-react";
import { Controller, useWatch, type UseFormReturn } from "react-hook-form";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { formatMoney } from "@/lib/format";
import { paramAttr, paramMode, sameParamValue } from "@/lib/params";
import { Field, NumberInput, Section } from "./fields";
import { minOrderFor, type WizardContext, type WizardValues } from "./schema";
import { paramUnit } from "./util";

/** Step 3: form generated from the manifest's `params`. */
export function ParamsStep({
  form,
  strategy,
  ctx,
}: {
  form: UseFormReturn<WizardValues, WizardContext>;
  strategy: StrategyManifest;
  ctx: WizardContext;
}) {
  const values = useWatch({ control: form.control, name: "params" });
  const marketIds = useWatch({ control: form.control, name: "marketIds" });
  const minOrder = minOrderFor(marketIds, ctx);
  const modified = strategy.params.filter((p) => !sameParamValue(values?.[p.key], p.default)).length;

  const reset = () =>
    form.setValue("params", defaultParams(strategy.params), { shouldDirty: true, shouldValidate: true });

  if (strategy.params.length === 0) {
    return <EmptyState compact title="No parameters" description={`${strategy.name} has nothing to configure.`} />;
  }

  return (
    <Section
      title={`${strategy.name} parameters`}
      description={
        modified > 0
          ? `${modified} of ${strategy.params.length} changed from defaults`
          : "All parameters at their defaults"
      }
      right={
        <Button type="button" variant="outline" size="sm" onClick={reset} disabled={modified === 0}>
          <RotateCcw className="size-3.5" />
          Reset to defaults
        </Button>
      }
    >
      <div className="grid grid-cols-2 gap-x-6 gap-y-5">
        {strategy.params.map((p) => (
          <ParamField key={p.key} param={p} form={form} minOrder={minOrder} />
        ))}
      </div>
    </Section>
  );
}

function rangeText(p: DecParam | IntParam): string {
  const parts: string[] = [];
  if (p.min !== undefined && p.max !== undefined) {
    parts.push(`${formatParamValue(p, p.min)} – ${formatParamValue(p, p.max)}`);
  } else if (p.min !== undefined) parts.push(`Min ${formatParamValue(p, p.min)}`);
  else if (p.max !== undefined) parts.push(`Max ${formatParamValue(p, p.max)}`);
  parts.push(`default ${formatParamValue(p, p.default)}`);
  return parts.join(" · ");
}

function ParamField({
  param: p,
  form,
  minOrder,
}: {
  param: StrategyParam;
  form: UseFormReturn<WizardValues, WizardContext>;
  minOrder: Dec;
}) {
  const id = `param-${p.key}`;
  return (
    <Controller
      control={form.control}
      name={`params.${p.key}`}
      render={({ field, fieldState }) => {
        const changed = !sameParamValue(field.value, p.default);
        const label = (
          <span className="inline-flex items-center gap-2">
            {p.label}
            <span className="font-mono text-[11.5px] font-normal text-tertiary">{p.key}</span>
          </span>
        );
        const aside = changed ? (
          <span className="inline-flex items-center gap-1.5">
            <span className="size-1.5 rounded-full bg-config" />
            Changed
          </span>
        ) : undefined;

        if (p.type === "boolean") {
          return (
            <Field
              id={id}
              label={label}
              hint={p.description}
              aside={aside}
              help={`default ${formatParamValue(p, p.default)}`}
              error={fieldState.error?.message}
            >
              <div className="flex h-8 items-center gap-2.5">
                <Switch id={id} checked={Boolean(field.value)} onCheckedChange={field.onChange} onBlur={field.onBlur} />
                <span className="text-[13px] text-text-2">{field.value ? "On" : "Off"}</span>
              </div>
            </Field>
          );
        }

        if (p.type === "enum") {
          return (
            <Field
              id={id}
              label={label}
              hint={p.description}
              aside={aside}
              help={`default ${formatParamValue(p, p.default)}`}
              error={fieldState.error?.message}
            >
              <Select value={typeof field.value === "string" ? field.value : ""} onValueChange={field.onChange}>
                <SelectTrigger
                  id={id}
                  className="w-full bg-card text-[13px]"
                  aria-invalid={fieldState.invalid || undefined}
                  onBlur={field.onBlur}
                >
                  <SelectValue placeholder="Select…" />
                </SelectTrigger>
                <SelectContent position="popper">
                  {(p.options ?? []).map((o) => (
                    <SelectItem key={o.value} value={o.value} className="text-[13px]">
                      {o.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          );
        }

        const unit = paramUnit(p);
        const amount = p.type === "usd" && !fieldState.error ? tryParseDec(field.value) : null;
        const belowMin = amount !== null && amount < fromDec(minOrder);
        return (
          <Field
            id={id}
            label={label}
            hint={p.description}
            aside={aside}
            error={fieldState.error?.message}
            help={
              belowMin ? (
                <span className="text-warn">
                  Below the {formatMoney(minOrder)} minimum order of the selected markets
                </span>
              ) : (
                rangeText(p)
              )
            }
          >
            <NumberInput
              id={id}
              value={field.value}
              onChange={field.onChange}
              onBlur={field.onBlur}
              mode={paramMode(p)}
              prefix={unit.prefix}
              suffix={unit.suffix}
              step={paramAttr(p, p.step) ?? (isIntParam(p) ? 1 : undefined)}
              min={paramAttr(p, p.min)}
              max={paramAttr(p, p.max)}
              invalid={fieldState.invalid}
            />
          </Field>
        );
      }}
    />
  );
}
