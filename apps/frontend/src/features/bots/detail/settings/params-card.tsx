import { formatParamValue, type StrategyParam } from "@astra/shared";
import type { ReactNode } from "react";
import { Controller, type Control } from "react-hook-form";
import { Card, CardHeader } from "@/components/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { paramAttr, paramMode } from "@/lib/params";
import { NumberField } from "../number-field";
import { Field } from "./field";
import type { SettingsValues } from "./settings-tab";

const PARAM_UNITS: Partial<Record<StrategyParam["type"], { prefix?: string; suffix?: string }>> = {
  usd: { prefix: "$" },
  percent: { suffix: "%" },
  price: { suffix: "¢" },
  duration: { suffix: "s" },
};

export function ParamsCard({
  title,
  params,
  control,
  readOnly,
}: {
  /** Strategy name and the version the bot runs. */
  title: string;
  params: StrategyParam[];
  control: Control<SettingsValues>;
  readOnly: boolean;
}) {
  return (
    <Card>
      <CardHeader title="Strategy params" meta={title} />
      <div className="grid grid-cols-2 gap-x-5 gap-y-4 px-[18px] pb-4">
        {params.length === 0 && (
          <p className="col-span-2 text-[13px] text-muted-foreground">This strategy has no parameters.</p>
        )}
        {params.map((p) => (
          <Controller
            key={p.key}
            control={control}
            name={`params.${p.key}`}
            render={({ field, fieldState }) => {
              const id = `param-${p.key}`;
              const unit = PARAM_UNITS[p.type];
              let input: ReactNode;
              if (p.type === "boolean") {
                input = (
                  <div className="flex h-8 items-center gap-2">
                    <Switch
                      id={id}
                      checked={Boolean(field.value)}
                      onCheckedChange={field.onChange}
                      disabled={readOnly}
                    />
                    <span className="text-[13px] text-muted-foreground">{field.value ? "On" : "Off"}</span>
                  </div>
                );
              } else if (p.type === "enum") {
                input = (
                  <Select value={String(field.value ?? "")} onValueChange={field.onChange} disabled={readOnly}>
                    <SelectTrigger id={id} className="w-full" aria-invalid={fieldState.invalid || undefined}>
                      <SelectValue placeholder="Select…" />
                    </SelectTrigger>
                    <SelectContent>
                      {(p.options ?? []).map((o) => (
                        <SelectItem key={o.value} value={o.value}>
                          {o.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                );
              } else {
                input = (
                  <NumberField
                    id={id}
                    name={field.name}
                    value={field.value}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    mode={paramMode(p)}
                    prefix={unit?.prefix}
                    suffix={unit?.suffix}
                    step={paramAttr(p, p.step)}
                    invalid={fieldState.invalid}
                  />
                );
              }
              return (
                <Field
                  id={id}
                  label={p.label}
                  keyName={p.key}
                  help={p.description}
                  error={fieldState.error?.message}
                  aside={p.default !== undefined ? `Default ${formatParamValue(p, p.default)}` : undefined}
                >
                  {input}
                </Field>
              );
            }}
          />
        ))}
      </div>
    </Card>
  );
}
