import type { Bot, StrategyManifest } from "@astra/shared";
import { Controller, type Control } from "react-hook-form";
import { Card, CardHeader } from "@/components/card";
import { Checkbox } from "@/components/ui/checkbox";
import { cn } from "@/lib/utils";
import type { SettingsValues } from "./settings-tab";

export function MarketsCard({
  strategy,
  control,
  bot,
  marketTitle,
}: {
  strategy: StrategyManifest;
  control: Control<SettingsValues>;
  bot: Bot;
  marketTitle: (id: string) => string;
}) {
  const { min, max } = strategy.marketSelection;
  const known = new Set(strategy.markets.map((m) => m.id));
  const legacy = bot.marketIds.filter((id) => !known.has(id));

  return (
    <Controller
      control={control}
      name="marketIds"
      render={({ field, fieldState }) => {
        const selected = new Set(field.value);
        const toggle = (id: string, on: boolean) =>
          field.onChange(on ? [...field.value, id] : field.value.filter((x) => x !== id));
        return (
          <Card>
            <CardHeader
              title="Markets"
              meta={`${field.value.length} selected · ${min === max ? `exactly ${min}` : `${min}–${max} allowed`}`}
            />
            <div className="grid grid-cols-2 gap-2 px-[18px] pb-4">
              {strategy.markets.map((m) => {
                const on = selected.has(m.id);
                const id = `market-${m.id}`;
                return (
                  <label
                    key={m.id}
                    htmlFor={id}
                    className={cn(
                      "flex min-w-0 cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 transition-colors has-disabled:cursor-default",
                      on ? "border-line-strong bg-hover" : "border-line hover:bg-hover",
                    )}
                  >
                    <Checkbox
                      id={id}
                      checked={on}
                      onCheckedChange={(c) => toggle(m.id, c === true)}
                      className="mt-0.5"
                    />
                    <span className="min-w-0">
                      <span className="block truncate text-[13px]">{m.title}</span>
                      <span className="block truncate text-[12px] text-muted-foreground">
                        {m.kind === "series"
                          ? [m.recurrence, "rolling series"].filter(Boolean).join(" · ")
                          : m.category}
                        {" · "}
                        {m.outcomes.join(" / ")}
                      </span>
                    </span>
                  </label>
                );
              })}
              {legacy.map((id) => (
                <label
                  key={id}
                  htmlFor={`market-${id}`}
                  className="flex min-w-0 items-start gap-2.5 rounded-lg border border-dashed px-3 py-2.5"
                >
                  <Checkbox
                    id={`market-${id}`}
                    checked={selected.has(id)}
                    onCheckedChange={(c) => toggle(id, c === true)}
                    className="mt-0.5"
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-[13px]">{marketTitle(id)}</span>
                    <span className="block text-[12px] text-muted-foreground">No longer offered by this strategy</span>
                  </span>
                </label>
              ))}
            </div>
            {fieldState.error?.message && (
              <p className="px-[18px] pb-3 text-[12px] text-loss-text">{fieldState.error.message}</p>
            )}
          </Card>
        );
      }}
    />
  );
}
