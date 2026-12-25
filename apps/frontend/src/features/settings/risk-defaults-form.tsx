import { type BotRisk } from "@astra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { type ReactNode } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { Banner } from "@/components/banner";
import { Hint } from "@/components/hint";
import { Segmented } from "@/components/segmented";
import { STOP_LOSS_OFF_TEXT, StopLossSwitch } from "@/components/stop-loss-switch";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/api";
import { useSystemState } from "@/hooks/queries";
import { useAction } from "@/hooks/mutations";
import { qk } from "@/lib/query";
import { riskFormSchema } from "@/lib/risk-form";
import { cn } from "@/lib/utils";
import { Info } from "lucide-react";

/**
 * Amounts stay raw strings in the form; the count arrives as NaN when empty (valueAsNumber),
 * which the schema rejects with "Enter a count".
 */
const RiskFormSchema = riskFormSchema({
  stopLoss: "Enter a stop-loss",
  maxOrder: "Enter an amount",
  count: "Enter a count",
  exposure: "Enter a limit",
  positive: "Must be greater than 0",
  positiveUsd: "Must be greater than $0",
  wholeNumber: "Whole number only",
  max100: "At most 100%",
  maxPositions: [500, "At most 500"],
});

const STOP_TYPE = [
  { value: "percent", label: "% of peak capital" },
  { value: "usd", label: "$ loss" },
] as const;
const STOP_ACTION = [
  { value: "stop_close", label: "Stop & close positions" },
  { value: "pause", label: "Pause (keep positions)" },
] as const;
const EXPOSURE_TYPE = [
  { value: "usd", label: "USD" },
  { value: "percent", label: "% of peak capital" },
] as const;

/** Default risk limits for new bots (prefilled in the wizard's Risk step). */
export function RiskDefaultsForm() {
  const { data, isLoading, isError, refetch } = useSystemState();
  if (isLoading) return <RiskFormSkeleton />;
  if (isError || !data) {
    return (
      <Banner
        tone="loss"
        title="Couldn't load risk defaults"
        action={
          <Button variant="outline" size="sm" onClick={() => void refetch()}>
            Retry
          </Button>
        }
      />
    );
  }
  // Remount only when the saved value really changes (system events replace the object on every tick
  // of kill switch / connection updates), so in-progress edits survive unrelated updates.
  return <LoadedForm key={JSON.stringify(data.defaultRisk)} saved={data.defaultRisk} />;
}

function LoadedForm({ saved }: { saved: BotRisk }) {
  const form = useForm<BotRisk>({ resolver: zodResolver(RiskFormSchema), defaultValues: saved, mode: "onChange" });
  const {
    register,
    control,
    handleSubmit,
    reset,
    formState: { errors, isDirty },
  } = form;

  const save = useAction({
    fn: (defaultRisk: BotRisk) => api.system.updateSettings({ defaultRisk }),
    success: "Default risk limits saved",
    onSuccess: (state, _v, client) => {
      client.setQueryData(qk.system, state);
    },
  });

  const sl = useWatch({ control, name: "stopLoss" });
  const exposureType = useWatch({ control, name: "maxExposurePerMarket.type" });
  const num = { valueAsNumber: true } as const;

  return (
    <form onSubmit={(e) => void handleSubmit((v) => save.mutateAsync(v).catch(() => undefined))(e)} noValidate>
      <div className="divide-y divide-line">
        <Row
          label="Stop-loss"
          description="Runs when the bot's total PnL falls below this limit. The bot can't restart while its PnL is still below the limit."
        >
          <div className="flex flex-wrap items-center gap-2">
            <Controller
              control={control}
              name="stopLoss"
              render={({ field }) => (
                <StopLossSwitch id="default-stop-loss-on" value={field.value} onChange={field.onChange} />
              )}
            />
            {sl ? (
              <>
                <Controller
                  control={control}
                  name="stopLoss.type"
                  render={({ field }) => (
                    <Segmented
                      aria-label="Stop-loss type"
                      size="md"
                      value={field.value}
                      onChange={field.onChange}
                      options={STOP_TYPE}
                    />
                  )}
                />
                {sl.type === "percent" && (
                  <Hint content="Measured against the bot's peak capital">
                    <Info className="size-3.5 text-muted-foreground" strokeWidth={1.75} />
                  </Hint>
                )}
              </>
            ) : (
              <span className="text-[13px] text-muted-foreground">{STOP_LOSS_OFF_TEXT}</span>
            )}
          </div>
          {sl && (
            <>
              <Field error={errors.stopLoss?.value?.message}>
                <UnitInput
                  unit={sl.type === "percent" ? "%" : "$"}
                  unitSide={sl.type === "percent" ? "end" : "start"}
                  invalid={Boolean(errors.stopLoss?.value)}
                  aria-label="Stop-loss value"
                  step="any"
                  {...register("stopLoss.value")}
                />
              </Field>
              <div className="flex items-center gap-3">
                <span className="text-[12.5px] text-muted-foreground">When triggered</span>
                <Controller
                  control={control}
                  name="stopLoss.action"
                  render={({ field }) => (
                    <Segmented
                      aria-label="Stop-loss action"
                      size="md"
                      value={field.value}
                      onChange={field.onChange}
                      options={STOP_ACTION}
                    />
                  )}
                />
              </div>
            </>
          )}
        </Row>
        <Row label="Max order size" description="Orders above this size are rejected before they reach the exchange.">
          <Field error={errors.maxOrderUsd?.message}>
            <UnitInput
              unit="$"
              unitSide="start"
              invalid={Boolean(errors.maxOrderUsd)}
              aria-label="Max order size"
              step="any"
              {...register("maxOrderUsd")}
            />
          </Field>
        </Row>
        <Row label="Max open positions" description="New entries are rejected once the bot holds this many positions.">
          <Field error={errors.maxOpenPositions?.message}>
            <UnitInput
              unit="positions"
              unitSide="end"
              invalid={Boolean(errors.maxOpenPositions)}
              aria-label="Max open positions"
              step={1}
              {...register("maxOpenPositions", num)}
            />
          </Field>
        </Row>
        <Row
          label="Max exposure per market"
          description="Caps the bot's positions plus open BUY orders in any single market."
        >
          <Controller
            control={control}
            name="maxExposurePerMarket.type"
            render={({ field }) => (
              <Segmented
                aria-label="Exposure limit type"
                size="md"
                value={field.value}
                onChange={field.onChange}
                options={EXPOSURE_TYPE}
                className="self-start"
              />
            )}
          />
          <Field error={errors.maxExposurePerMarket?.value?.message}>
            <UnitInput
              unit={exposureType === "percent" ? "%" : "$"}
              unitSide={exposureType === "percent" ? "end" : "start"}
              invalid={Boolean(errors.maxExposurePerMarket?.value)}
              aria-label="Max exposure per market"
              step="any"
              {...register("maxExposurePerMarket.value")}
            />
          </Field>
        </Row>
      </div>
      <div className="flex items-center gap-2 border-t border-line px-[18px] py-3">
        <p className="text-[12.5px] text-muted-foreground">
          Applies to bots created from now on. Existing bots keep their own limits.
        </p>
        <div className="ml-auto flex items-center gap-2">
          <Button type="button" variant="ghost" disabled={!isDirty || save.isPending} onClick={() => reset(saved)}>
            Discard
          </Button>
          <Button type="submit" disabled={!isDirty || save.isPending}>
            {save.isPending ? "Saving…" : "Save defaults"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function Row({ label, description, children }: { label: string; description: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[220px_1fr] gap-6 px-[18px] py-4">
      <div>
        <div className="text-[13px] font-medium">{label}</div>
        <p className="mt-0.5 text-[12px] leading-relaxed text-muted-foreground">{description}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5">{children}</div>
    </div>
  );
}

function Field({ error, children }: { error?: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1">
      {children}
      {error && <p className="text-[12px] text-loss-text">{error}</p>}
    </div>
  );
}

function UnitInput({
  unit,
  unitSide,
  invalid,
  className,
  ...props
}: React.ComponentProps<"input"> & { unit: string; unitSide: "start" | "end"; invalid?: boolean }) {
  return (
    <InputGroup className={cn("w-44", className)}>
      <InputGroupInput
        type="number"
        inputMode="decimal"
        aria-invalid={invalid || undefined}
        className="tnum"
        {...props}
      />
      <InputGroupAddon align={unitSide === "start" ? "inline-start" : "inline-end"}>
        <InputGroupText className="text-[12.5px]">{unit}</InputGroupText>
      </InputGroupAddon>
    </InputGroup>
  );
}

function RiskFormSkeleton() {
  return (
    <div className="divide-y divide-line">
      {[0, 1, 2, 3].map((i) => (
        <div key={i} className="grid grid-cols-[220px_1fr] gap-6 px-[18px] py-4">
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-3.5 w-28" />
            <Skeleton className="h-3 w-44" />
          </div>
          <Skeleton className="h-8 w-44" />
        </div>
      ))}
    </div>
  );
}
