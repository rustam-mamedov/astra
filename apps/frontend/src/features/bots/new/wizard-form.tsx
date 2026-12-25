import type { Bot, Market, StrategySummary } from "@astra/shared";
import { ArrowLeft, ArrowRight, Play } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useForm, useWatch, type FieldErrors } from "react-hook-form";
import { useNavigate } from "react-router";
import { api } from "@/api";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { hasErrorCode, useAction, useIdempotencyKey } from "@/hooks/mutations";
import { useKillSwitchActive } from "@/hooks/queries";
import { invalidateGroups, qk } from "@/lib/query";
import { MarketsStep } from "./step-markets";
import { StepIndicator } from "./step-indicator";
import { ParamsStep } from "./step-params";
import { ReviewStep } from "./step-review";
import { StrategyStep } from "./step-strategy";
import { BudgetStep } from "./step-budget";
import {
  createBotVars,
  STEP_FIELDS,
  STEPS,
  wizardResolver,
  type CreateBotVars,
  type StepId,
  type WizardContext,
  type WizardValues,
} from "./schema";

const LAST = STEPS.length - 1;

function stepsWithErrors(errors: FieldErrors<WizardValues>): Set<number> {
  const out = new Set<number>();
  STEPS.forEach((s, i) => {
    if (STEP_FIELDS[s.id].some((f) => errors[f])) out.add(i);
  });
  return out;
}

/** The create-bot wizard. Mounted once per `?strategy=` / `?cloneFrom=` combination. */
export function WizardForm({
  ctx,
  strategies,
  markets,
  bots,
  defaultValues,
  initialStep,
  initialErrors,
  notice,
}: {
  ctx: WizardContext;
  strategies: StrategySummary[];
  markets: Market[];
  bots: Bot[];
  defaultValues: WizardValues;
  initialStep: number;
  initialErrors?: FieldErrors<WizardValues>;
  notice?: ReactNode;
}) {
  const navigate = useNavigate();
  const killSwitch = useKillSwitchActive();
  const [step, setStep] = useState(initialStep);
  const [maxReached, setMaxReached] = useState(initialStep);
  // Validated values waiting for the kill-switch confirmation.
  const [confirmStart, setConfirmStart] = useState<WizardValues | null>(null);
  // One key per wizard session: a retry after an error can't create a second bot.
  const idempotencyKey = useIdempotencyKey(true);
  // Stable reference: RHF applies `errors` whenever the prop identity changes.
  const [mountErrors] = useState(initialErrors);

  const form = useForm<WizardValues, WizardContext>({
    resolver: wizardResolver,
    context: ctx,
    defaultValues,
    errors: mountErrors,
    mode: "onTouched",
  });

  const create = useAction<CreateBotVars, Bot>({
    fn: ({ input, start, groupId, confirmKillSwitch }) =>
      api.bots.create(input, { start, groupId, idempotencyKey, confirmKillSwitch }),
    success: (bot, { start }) => (start ? `${bot.name} created and started` : `${bot.name} created`),
    onSuccess: (bot, { groupId }, client) => {
      // The account's allocated cash changed.
      void client.invalidateQueries({ queryKey: qk.accounts });
      // The group gained a member.
      if (groupId) invalidateGroups(client);
      void navigate(`/bots/${bot.id}`);
    },
    // "That group no longer exists" (400): refetch, so the Group field offers what is left.
    onError: (err, { groupId }, client) => {
      if (groupId && hasErrorCode(err, "VALIDATION")) invalidateGroups(client);
    },
  });

  const strategyId = useWatch({ control: form.control, name: "strategyId" });
  const strategy = ctx.strategies.get(strategyId);
  const current: StepId = STEPS[step].id;
  const errorSteps = stepsWithErrors(form.formState.errors);

  const validateStep = (i: number) => form.trigger(STEP_FIELDS[STEPS[i].id], { shouldFocus: true });

  const goTo = async (target: number) => {
    if (target <= step) {
      setStep(target);
      return;
    }
    // Moving forward: every step in between must be valid.
    for (let i = step; i < target; i++) {
      if (!(await validateStep(i))) {
        setStep(i);
        return;
      }
    }
    setStep(target);
    setMaxReached((m) => Math.max(m, target));
  };

  const onInvalid = (errors: FieldErrors<WizardValues>) => {
    const first = [...stepsWithErrors(errors)].sort((a, b) => a - b)[0];
    if (first !== undefined) setStep(first);
  };

  // Starting a promoted bot is confirmed: it trades real money from the first order.
  const submit = (start: boolean) =>
    form.handleSubmit((values) => {
      if (start && (killSwitch || ctx.promote)) setConfirmStart(values);
      else create.mutate(createBotVars(values, start));
    }, onInvalid)();

  const pending = (start: boolean) => create.isPending && create.variables?.start === start;

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (step < LAST) void goTo(step + 1);
      }}
      className="grid gap-4"
    >
      {notice}
      <section className="rounded-[10px] border bg-card">
        <header className="flex h-12 items-center overflow-x-auto border-b px-3">
          <StepIndicator current={step} maxReached={maxReached} errorSteps={errorSteps} onGo={(i) => void goTo(i)} />
        </header>

        <div className="p-5">
          <div className="mb-5">
            <h2 className="text-[15px] font-semibold">{STEP_TITLES[current]}</h2>
            <p className="mt-0.5 text-[13px] text-muted-foreground">{STEP_DESCRIPTIONS[current]}</p>
          </div>

          {current === "strategy" && (
            <StrategyStep form={form} strategies={strategies} onChange={() => setMaxReached(step)} />
          )}
          {current !== "strategy" && !strategy && (
            <p className="text-[13px] text-muted-foreground">Choose a strategy first.</p>
          )}
          {strategy && current === "markets" && (
            <MarketsStep form={form} strategy={strategy} markets={markets} bots={bots} />
          )}
          {strategy && current === "params" && <ParamsStep form={form} strategy={strategy} ctx={ctx} />}
          {strategy && current === "budget" && <BudgetStep form={form} ctx={ctx} />}
          {strategy && current === "review" && (
            <ReviewStep
              form={form}
              strategy={strategy}
              ctx={ctx}
              onEdit={(id) => setStep(STEPS.findIndex((s) => s.id === id))}
            />
          )}
        </div>

        <footer className="flex items-center gap-2 border-t px-5 py-3">
          <Button type="button" variant="outline" size="sm" disabled={step === 0} onClick={() => setStep(step - 1)}>
            <ArrowLeft />
            Back
          </Button>
          <span className="ml-2 text-[12.5px] text-muted-foreground">
            Step {step + 1} of {STEPS.length}
          </span>
          <div className="ml-auto flex items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => void navigate("/bots")}>
              Cancel
            </Button>
            {current !== "review" ? (
              <Button type="submit" size="sm" disabled={current === "strategy" && strategies.length === 0}>
                Next
                <ArrowRight />
              </Button>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={create.isPending}
                  onClick={() => void submit(false)}
                >
                  {pending(false) ? "Creating…" : "Create bot"}
                </Button>
                <Button type="button" size="sm" disabled={create.isPending} onClick={() => void submit(true)}>
                  <Play />
                  {pending(true) ? "Creating…" : "Create & start"}
                </Button>
              </>
            )}
          </div>
        </footer>
      </section>

      <ConfirmDialog
        open={confirmStart !== null}
        onOpenChange={(o) => !o && setConfirmStart(null)}
        title={killSwitch ? "Kill switch is active. Start anyway?" : "Start trading real money?"}
        description={
          <>
            {confirmStart && ctx.promote && (
              <>
                This bot will trade real money on{" "}
                {ctx.accounts.get(confirmStart.accountId)?.account.name ?? "the account"}.{" "}
              </>
            )}
            {killSwitch
              ? "The kill switch paused all bots. This bot will be created and start placing orders right away."
              : "It starts placing orders right away."}
          </>
        }
        confirmLabel="Create & start"
        onConfirm={() => (confirmStart ? create.mutateAsync(createBotVars(confirmStart, true, killSwitch)) : undefined)}
      />
    </form>
  );
}

const STEP_TITLES: Record<StepId, string> = {
  strategy: "Choose a strategy",
  markets: "Choose markets",
  params: "Strategy parameters",
  budget: "Budget & risk",
  review: "Review",
};

const STEP_DESCRIPTIONS: Record<StepId, string> = {
  strategy: "The bot runs this strategy and version for its whole life.",
  markets: "Markets and series this strategy can trade. Other bots may trade the same markets.",
  params: "Generated from the strategy's manifest. Hover a field for its description.",
  budget: "Where the money comes from and how much the bot may risk.",
  review: "Check everything before creating the bot. You can start it now or later.",
};
