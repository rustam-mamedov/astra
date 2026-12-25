import { isPositiveDec, NO_GROUP_LABEL, sortGroups, type BotMode } from "@astra/shared";
import { Controller, useWatch, type UseFormReturn } from "react-hook-form";
import { Link } from "react-router";
import { Segmented } from "@/components/segmented";
import { STOP_LOSS_OFF_TEXT, StopLossSwitch } from "@/components/stop-loss-switch";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { LiveBadge, PaperBadge } from "@/components/status";
import { useSystemState } from "@/hooks/queries";
import { formatMoney } from "@/lib/format";
import { CREATE_PAPER_PATH, takerDelayHint } from "@/lib/paper";
import { browserTimezone } from "@/lib/schedule";
import { cn } from "@/lib/utils";
import { ScheduleEditor } from "../schedule/schedule-editor";
import { Field, NumberInput, Section } from "./fields";
import { fundingAccounts, minOrderFor, type AccountOption, type WizardContext, type WizardValues } from "./schema";

type Form = UseFormReturn<WizardValues, WizardContext>;

const STOP_TYPES = [
  { value: "percent", label: "% of peak capital" },
  { value: "usd", label: "$ loss" },
] as const;
const EXPOSURE_TYPES = [
  { value: "percent", label: "% of peak capital" },
  { value: "usd", label: "USD" },
] as const;

/** Step 4: name, account, initial budget, risk limits and trading schedule. */
export function BudgetStep({ form, ctx }: { form: Form; ctx: WizardContext }) {
  const { errors } = form.formState;
  const accountId = useWatch({ control: form.control, name: "accountId" });
  const mode = useWatch({ control: form.control, name: "mode" });
  const marketIds = useWatch({ control: form.control, name: "marketIds" });
  // The delay of the selected markets; no hint when none of them holds taker orders.
  const takerDelay = takerDelayHint(marketIds.map((id) => ctx.takerDelayByMarket.get(id)));
  const option = ctx.accounts.get(accountId);
  const available = option && !option.disabledReason ? option.unallocated : undefined;
  const minOrder = minOrderFor(marketIds, ctx);
  // Only accounts of the chosen mode are offered.
  const options = [...ctx.accounts.values()]
    .filter((o) => o.account.kind === mode)
    .sort((a, b) => Number(Boolean(a.disabledReason)) - Number(Boolean(b.disabledReason)));

  return (
    <div className="grid gap-7">
      <Section title="Bot" description="Bot names are unique.">
        <div className="grid grid-cols-2 gap-x-6 gap-y-5">
          <ModeField form={form} ctx={ctx} takerDelay={takerDelay} />

          <Field id="bot-name" label="Name" error={errors.name?.message}>
            <Input
              id="bot-name"
              autoComplete="off"
              placeholder="e.g. BTC 15m Maker"
              maxLength={48}
              aria-invalid={Boolean(errors.name) || undefined}
              className="bg-card text-[13px]"
              {...form.register("name")}
            />
          </Field>

          <GroupField form={form} ctx={ctx} />

          <Controller
            control={form.control}
            name="accountId"
            render={({ field, fieldState }) => (
              <Field
                id="bot-account"
                label="Account"
                error={fieldState.error?.message}
                help={
                  mode === "paper" ? (
                    <>
                      Virtual cash from a paper account.{" "}
                      <Link
                        to={CREATE_PAPER_PATH}
                        className="text-text-2 underline underline-offset-4 hover:text-foreground"
                      >
                        Create paper account
                      </Link>
                    </>
                  ) : (
                    <>
                      Only connected Polymarket accounts can fund a live bot.{" "}
                      <Link
                        to="/accounts/new"
                        className="text-text-2 underline underline-offset-4 hover:text-foreground"
                      >
                        Connect another
                      </Link>
                    </>
                  )
                }
              >
                <Select
                  // Remounted per mode: the account a mode switch picks is not among the old mode's options, so
                  // Radix's hidden native <select> would fall back to "" and report it through onValueChange.
                  key={mode}
                  value={field.value || undefined}
                  onValueChange={(v) => {
                    field.onChange(v);
                    // Budget limits depend on the account — re-check both right away.
                    void form.trigger(
                      form.getFieldState("initialBudget").isTouched ? ["accountId", "initialBudget"] : "accountId",
                    );
                  }}
                >
                  <SelectTrigger
                    id="bot-account"
                    onBlur={field.onBlur}
                    aria-invalid={fieldState.invalid || undefined}
                    className="w-full bg-card text-[13px]"
                  >
                    <SelectValue
                      placeholder={mode === "paper" ? "Select a paper account…" : "Select a Polymarket account…"}
                    >
                      {option ? (
                        <span className="truncate">
                          {option.account.name}
                          {!option.disabledReason && (
                            <span className="tnum text-muted-foreground">
                              {" "}
                              · {formatMoney(option.unallocated)} unallocated
                            </span>
                          )}
                        </span>
                      ) : undefined}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent position="popper">
                    {options.map((o) => (
                      <AccountItem key={o.account.id} option={o} />
                    ))}
                    {options.length === 0 && (
                      <div className="px-2 py-1.5 text-[13px] text-muted-foreground">
                        {mode === "paper" ? "No paper accounts yet" : "No Polymarket accounts yet"}
                      </div>
                    )}
                  </SelectContent>
                </Select>
              </Field>
            )}
          />

          <Controller
            control={form.control}
            name="initialBudget"
            render={({ field, fieldState }) => (
              <Field
                id="bot-budget"
                label="Initial budget"
                hint={
                  mode === "paper"
                    ? "Virtual cash reserved for this bot from the paper account's unallocated balance."
                    : "Cash reserved for this bot from the account's unallocated balance. It becomes the bot's starting capital."
                }
                aside={
                  available !== undefined ? (
                    <span className="inline-flex items-center gap-2">
                      Available <span className="tnum text-text-2">{formatMoney(available)}</span>
                      <button
                        type="button"
                        className="font-medium text-text-2 underline-offset-4 hover:text-foreground hover:underline disabled:opacity-45"
                        disabled={!isPositiveDec(available)}
                        onClick={() => {
                          field.onChange(available);
                          void form.trigger("initialBudget");
                        }}
                      >
                        Max
                      </button>
                    </span>
                  ) : undefined
                }
                error={fieldState.error?.message}
                help={
                  available === undefined
                    ? "Select an account to see its unallocated balance."
                    : `At least ${formatMoney(minOrder)} — the minimum order on the selected markets.`
                }
              >
                <NumberInput
                  id="bot-budget"
                  value={field.value}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  prefix="$"
                  step={0.01}
                  min={0}
                  placeholder="0.00"
                  invalid={fieldState.invalid}
                />
              </Field>
            )}
          />
        </div>
      </Section>

      <Separator />

      {/* Promoting: the limits came from a paper bot, so the section is flagged for review. */}
      <Section
        title="Risk limits"
        description={
          ctx.promote
            ? "Sized for virtual money on the paper bot — review them before trading real money."
            : "Checked by the engine before every order. You can change them later in the bot's settings."
        }
        className={ctx.promote ? "-mx-3 rounded-lg border border-warn-border bg-warn-bg p-3" : undefined}
      >
        <div className="grid grid-cols-2 gap-x-6 gap-y-5">
          <StopLossFields form={form} />

          <Controller
            control={form.control}
            name="risk.maxOrderUsd"
            render={({ field, fieldState }) => (
              <Field
                id="risk-max-order"
                label="Max order size"
                hint="The largest single order the bot may place."
                error={fieldState.error?.message}
                help={`Min order on the selected markets is ${formatMoney(minOrder)}.`}
              >
                <NumberInput
                  id="risk-max-order"
                  value={field.value}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  prefix="$"
                  step={1}
                  min={0}
                  invalid={fieldState.invalid}
                />
              </Field>
            )}
          />

          <Controller
            control={form.control}
            name="risk.maxOpenPositions"
            render={({ field, fieldState }) => (
              <Field
                id="risk-max-positions"
                label="Max open positions"
                hint="New entries are blocked while the bot holds this many positions."
                error={fieldState.error?.message}
              >
                <NumberInput
                  id="risk-max-positions"
                  value={field.value}
                  onChange={field.onChange}
                  onBlur={field.onBlur}
                  mode="int"
                  step={1}
                  min={1}
                  invalid={fieldState.invalid}
                />
              </Field>
            )}
          />

          <ExposureFields form={form} />
        </div>
      </Section>

      <Separator />

      <ScheduleSection form={form} />
    </div>
  );
}

/** Optional weekly windows that block (or alone allow) new entries. */
function ScheduleSection({ form }: { form: Form }) {
  const systemTz = useSystemState().data?.timezone ?? browserTimezone();
  return (
    <Section
      title="Trading schedule"
      description="Limit when the bot may open new positions. Optional — you can change it later in the bot's settings."
    >
      <Controller
        control={form.control}
        name="risk.schedule"
        render={({ field }) => (
          <ScheduleEditor
            idPrefix="wizard-schedule"
            value={field.value}
            onChange={field.onChange}
            onBlur={field.onBlur}
            systemTz={systemTz}
          />
        )}
      />
    </Section>
  );
}

const MODE_OPTIONS = [
  { value: "live", label: "Live" },
  { value: "paper", label: "Paper" },
] as const;

/**
 * Live / Paper picker. Switching mode re-picks the account (the sole funding account of that kind, or
 * none). Hidden while only live is possible; read-only when promoting a paper bot to live.
 */
function ModeField({ form, ctx, takerDelay }: { form: Form; ctx: WizardContext; takerDelay: string | undefined }) {
  const mode = useWatch({ control: form.control, name: "mode" });
  if (ctx.promote) {
    return (
      <Field label="Mode" className="col-span-2">
        <span className="inline-flex items-center gap-2 text-[13px] text-text-2">
          <LiveBadge />
          Trades real money — promoted from {ctx.promote.name}
        </span>
      </Field>
    );
  }
  if (!ctx.paperEnabled && mode === "live") return null;

  const setMode = (next: BotMode) => {
    if (next === mode) return;
    const funding = fundingAccounts(ctx, next);
    form.setValue("mode", next, { shouldDirty: true });
    form.setValue("accountId", funding.length === 1 ? funding[0].account.id : "", {
      shouldDirty: true,
    });
    if (form.getFieldState("accountId").isTouched) void form.trigger(["accountId", "initialBudget"]);
  };

  return (
    <Field
      label="Mode"
      className="col-span-2"
      error={form.formState.errors.mode?.message}
      help={
        mode === "paper" ? (
          <>
            Virtual money on live Polymarket prices; fills are simulated
            {takerDelay ? ` with a ${takerDelay}` : ""}.{!ctx.paperEnabled && " Paper trading is turned off."}
          </>
        ) : (
          "Trades real money from a connected Polymarket account."
        )
      }
    >
      <span className="flex items-center gap-2">
        <Segmented aria-label="Live or paper" size="md" value={mode} onChange={setMode} options={MODE_OPTIONS} />
        {mode === "paper" && <PaperBadge />}
      </span>
    </Field>
  );
}

function AccountItem({ option: o }: { option: AccountOption }) {
  return (
    <SelectItem value={o.account.id} disabled={Boolean(o.disabledReason)} className="text-[13px]">
      <span className="flex min-w-0 flex-col">
        <span className="truncate">{o.account.name}</span>
        <span className={cn("text-[12px]", o.disabledReason ? "text-warn" : "text-muted-foreground")}>
          {o.disabledReason ?? (
            <>
              <span className="tnum">{formatMoney(o.unallocated)}</span> unallocated · {o.activeBots} bot
              {o.activeBots === 1 ? "" : "s"}
            </>
          )}
        </span>
      </span>
    </SelectItem>
  );
}

function StopLossFields({ form }: { form: Form }) {
  const sl = useWatch({ control: form.control, name: "risk.stopLoss" });
  const valueError = form.getFieldState("risk.stopLoss.value", form.formState).error?.message;
  // One field whether on or off, the switch always in the same spot of the aside: it doesn't move under the pointer,
  // and it keeps the limit it last switched off.
  return (
    <>
      <Field
        id={sl ? "risk-stop-loss" : "risk-stop-loss-on"}
        label="Stop-loss"
        hint={sl ? "Triggers when the bot's total PnL falls to a loss of this size." : undefined}
        aside={
          <span className="flex items-center gap-3">
            {sl && (
              <Segmented
                aria-label="Stop-loss type"
                value={sl.type}
                onChange={(v) => {
                  form.setValue("risk.stopLoss.type", v, { shouldDirty: true });
                  if (form.getFieldState("risk.stopLoss.value").isTouched) void form.trigger("risk.stopLoss.value");
                }}
                options={STOP_TYPES}
              />
            )}
            <Controller
              control={form.control}
              name="risk.stopLoss"
              render={({ field }) => (
                <StopLossSwitch
                  id="risk-stop-loss-on"
                  value={field.value}
                  onChange={(v) => {
                    field.onChange(v);
                    field.onBlur();
                  }}
                />
              )}
            />
          </span>
        }
        error={sl ? valueError : undefined}
        help={sl?.type === "percent" ? "Measured against the bot's peak capital." : undefined}
      >
        {sl ? (
          <Controller
            control={form.control}
            name="risk.stopLoss.value"
            render={({ field, fieldState }) => (
              <NumberInput
                id="risk-stop-loss"
                value={field.value}
                onChange={field.onChange}
                onBlur={field.onBlur}
                prefix={sl.type === "usd" ? "$" : undefined}
                suffix={sl.type === "percent" ? "%" : undefined}
                step={sl.type === "percent" ? 1 : 0.01}
                min={0}
                max={sl.type === "percent" ? 100 : undefined}
                invalid={fieldState.invalid}
              />
            )}
          />
        ) : (
          <p className="text-[13px] leading-5 text-muted-foreground">{STOP_LOSS_OFF_TEXT}</p>
        )}
      </Field>
      {sl ? (
        <Controller
          control={form.control}
          name="risk.stopLoss.action"
          render={({ field }) => (
            <Field label="When stop-loss triggers">
              <RadioGroup value={field.value} onValueChange={field.onChange} className="gap-2 pt-1">
                <label className="flex items-center gap-2 text-[13px]">
                  <RadioGroupItem value="stop_close" />
                  Stop &amp; close positions
                  <span className="text-muted-foreground">— default</span>
                </label>
                <label className="flex items-center gap-2 text-[13px]">
                  <RadioGroupItem value="pause" />
                  Pause, keep positions
                </label>
              </RadioGroup>
            </Field>
          )}
        />
      ) : (
        <div />
      )}
    </>
  );
}

function ExposureFields({ form }: { form: Form }) {
  const type = useWatch({ control: form.control, name: "risk.maxExposurePerMarket.type" });
  return (
    <Controller
      control={form.control}
      name="risk.maxExposurePerMarket.value"
      render={({ field, fieldState }) => (
        <Field
          id="risk-exposure"
          label="Max exposure per market"
          hint="Caps the value of the bot's positions plus its open BUY orders in any single market."
          aside={
            <Segmented
              aria-label="Exposure type"
              value={type}
              onChange={(v) => {
                form.setValue("risk.maxExposurePerMarket.type", v, { shouldDirty: true });
                if (form.getFieldState("risk.maxExposurePerMarket.value").isTouched) {
                  void form.trigger("risk.maxExposurePerMarket.value");
                }
              }}
              options={EXPOSURE_TYPES}
            />
          }
          error={fieldState.error?.message}
        >
          <NumberInput
            id="risk-exposure"
            value={field.value}
            onChange={field.onChange}
            onBlur={field.onBlur}
            prefix={type === "usd" ? "$" : undefined}
            suffix={type === "percent" ? "%" : undefined}
            step={type === "percent" ? 1 : 0.01}
            min={0}
            max={type === "percent" ? 100 : undefined}
            invalid={fieldState.invalid}
          />
        </Field>
      )}
    />
  );
}

const NO_GROUP = "none";

/** The group the bot joins (optional). Without loaded groups only No group is offered — never a blocker. */
function GroupField({ form, ctx }: { form: Form; ctx: WizardContext }) {
  const groups = ctx.groups ? sortGroups([...ctx.groups.values()]) : [];
  return (
    <Controller
      control={form.control}
      name="groupId"
      render={({ field, fieldState }) => (
        <Field
          id="bot-group"
          label="Group"
          error={fieldState.error?.message}
          help={
            ctx.groups
              ? "Optional. A group narrows Bots, Leaderboard and Overview to its bots."
              : "Groups couldn't load — you can move the bot to a group later."
          }
        >
          <Select
            value={field.value || NO_GROUP}
            disabled={!ctx.groups}
            onValueChange={(v) => {
              field.onChange(v === NO_GROUP ? undefined : v);
              void form.trigger("groupId");
            }}
          >
            <SelectTrigger
              id="bot-group"
              onBlur={field.onBlur}
              aria-invalid={fieldState.invalid || undefined}
              className="w-full bg-card text-[13px]"
            >
              <SelectValue placeholder="Select a group…" />
            </SelectTrigger>
            <SelectContent>
              {groups.map((g) => (
                <SelectItem key={g.id} value={g.id}>
                  <span className="truncate">{g.name}</span>
                </SelectItem>
              ))}
              <SelectItem value={NO_GROUP}>{NO_GROUP_LABEL}</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      )}
    />
  );
}
