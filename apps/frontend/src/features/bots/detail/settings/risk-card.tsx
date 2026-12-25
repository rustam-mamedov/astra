import { Controller, useWatch, type Control } from "react-hook-form";
import { Card, CardBody, CardHeader } from "@/components/card";
import { Segmented } from "@/components/segmented";
import { STOP_LOSS_OFF_TEXT, StopLossSwitch } from "@/components/stop-loss-switch";
import { useSystemState } from "@/hooks/queries";
import { browserTimezone } from "@/lib/schedule";
import { ScheduleEditor } from "../../schedule/schedule-editor";
import { NumberField } from "../number-field";
import { Field, FieldError } from "./field";
import type { SettingsValues } from "./settings-tab";

const TYPE_OPTIONS = [
  { value: "percent", label: "% of peak" },
  { value: "usd", label: "USD" },
] as const;
const SL_ACTION_OPTIONS = [
  { value: "pause", label: "Pause" },
  { value: "stop_close", label: "Stop & close" },
] as const;

export function RiskCard({ control }: { control: Control<SettingsValues> }) {
  const sl = useWatch({ control, name: "risk.stopLoss" });
  const expType = useWatch({ control, name: "risk.maxExposurePerMarket.type" });

  return (
    <Card>
      <CardHeader title="Risk limits" />
      <div className="grid grid-cols-2 gap-x-5 gap-y-4 px-[18px] pb-4">
        <Field
          id="risk-sl"
          label="Stop-loss"
          help={sl ? "Checked continuously against total PnL." : undefined}
          aside={
            <span className="flex items-center gap-3">
              {sl && (
                <Controller
                  control={control}
                  name="risk.stopLoss.type"
                  render={({ field }) => (
                    <Segmented
                      value={field.value}
                      onChange={field.onChange}
                      options={TYPE_OPTIONS}
                      aria-label="Stop-loss type"
                    />
                  )}
                />
              )}
              <Controller
                control={control}
                name="risk.stopLoss"
                render={({ field }) => <StopLossSwitch id="risk-sl-on" value={field.value} onChange={field.onChange} />}
              />
            </span>
          }
          error={undefined}
        >
          {sl ? (
            <Controller
              control={control}
              name="risk.stopLoss.value"
              render={({ field, fieldState }) => (
                <>
                  <NumberField
                    id="risk-sl"
                    name={field.name}
                    value={field.value}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    prefix={sl.type === "usd" ? "$" : undefined}
                    suffix={sl.type === "percent" ? "%" : undefined}
                    invalid={fieldState.invalid}
                  />
                  <FieldError message={fieldState.error?.message} />
                </>
              )}
            />
          ) : (
            <p className="text-[13px] leading-5 text-muted-foreground">{STOP_LOSS_OFF_TEXT}</p>
          )}
        </Field>

        {sl ? (
          <Field id="risk-sl-action" label="When triggered" help="Pause keeps positions; Stop & close sells them.">
            <Controller
              control={control}
              name="risk.stopLoss.action"
              render={({ field }) => (
                <div className="flex h-8 items-center">
                  <Segmented
                    value={field.value}
                    onChange={field.onChange}
                    options={SL_ACTION_OPTIONS}
                    size="md"
                    aria-label="Stop-loss action"
                  />
                </div>
              )}
            />
          </Field>
        ) : (
          <div />
        )}

        <Controller
          control={control}
          name="risk.maxOrderUsd"
          render={({ field, fieldState }) => (
            <Field
              id="risk-max-order"
              label="Max order size"
              help="Largest single order notional."
              error={fieldState.error?.message}
            >
              <NumberField
                id="risk-max-order"
                name={field.name}
                value={field.value}
                onChange={field.onChange}
                onBlur={field.onBlur}
                prefix="$"
                invalid={fieldState.invalid}
              />
            </Field>
          )}
        />

        <Controller
          control={control}
          name="risk.maxOpenPositions"
          render={({ field, fieldState }) => (
            <Field id="risk-max-pos" label="Max open positions" error={fieldState.error?.message}>
              <NumberField
                id="risk-max-pos"
                name={field.name}
                value={field.value}
                onChange={field.onChange}
                onBlur={field.onBlur}
                mode="int"
                min={1}
                invalid={fieldState.invalid}
              />
            </Field>
          )}
        />

        <Field
          id="risk-exp"
          label="Max exposure per market"
          aside={
            <Controller
              control={control}
              name="risk.maxExposurePerMarket.type"
              render={({ field }) => (
                <Segmented
                  value={field.value}
                  onChange={field.onChange}
                  options={TYPE_OPTIONS}
                  aria-label="Exposure type"
                />
              )}
            />
          }
        >
          <Controller
            control={control}
            name="risk.maxExposurePerMarket.value"
            render={({ field, fieldState }) => (
              <>
                <NumberField
                  id="risk-exp"
                  name={field.name}
                  value={field.value}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  prefix={expType === "usd" ? "$" : undefined}
                  suffix={expType === "percent" ? "%" : undefined}
                  invalid={fieldState.invalid}
                />
                <FieldError message={fieldState.error?.message} />
              </>
            )}
          />
        </Field>
      </div>
    </Card>
  );
}

/** Weekly windows for new entries. `null` turns a saved schedule off on save. */
export function ScheduleCard({
  control,
  running,
  disabled,
}: {
  control: Control<SettingsValues>;
  running: boolean;
  disabled: boolean;
}) {
  const systemTz = useSystemState().data?.timezone ?? browserTimezone();
  return (
    <Card>
      <CardHeader title="Trading schedule" meta="When the bot may open new positions" />
      <CardBody>
        <Controller
          control={control}
          name="risk.schedule"
          render={({ field }) => (
            <ScheduleEditor
              idPrefix="settings-schedule"
              value={field.value}
              onChange={field.onChange}
              onBlur={field.onBlur}
              systemTz={systemTz}
              running={running}
              disabled={disabled}
            />
          )}
        />
      </CardBody>
    </Card>
  );
}
