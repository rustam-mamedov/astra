import { zodResolver } from "@hookform/resolvers/zod";
import {
  buildParamsSchema,
  isStopLossBreached,
  type ActionAvailability,
  type Bot,
  type BotAction,
  type BotSettingsInput,
  type StrategyManifest,
  type StrategyParam,
} from "@astra/shared";
import { Loader2, Lock, Pause } from "lucide-react";
import { useMemo, useState } from "react";
import { useForm, useWatch, type Resolver } from "react-hook-form";
import { Link } from "react-router";
import { z } from "zod";
import { api } from "@/api";
import { Banner } from "@/components/banner";
import { Card } from "@/components/card";
import { QueryError } from "@/components/query-error";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAction } from "@/hooks/mutations";
import { useAccountName, useMarketsById, useStrategy } from "@/hooks/queries";
import { riskFormSchema } from "@/lib/risk-form";
import { scheduleErrors } from "../../schedule/model";
import { botParams, describeMarket } from "../lib";
import { removedMarkets, settingsDiff, settingsKey } from "./diff";
import { InfoRow } from "./field";
import { MarketsCard } from "./markets-card";
import { ParamsCard } from "./params-card";
import { ReviewDialog } from "./review-dialog";
import { RiskCard, ScheduleCard } from "./risk-card";
import { StopLossPreview } from "./stop-loss-preview";

type Commands = {
  availability: (action: BotAction) => ActionAvailability;
  request: (action: BotAction) => void;
  busy: boolean;
};

export type SettingsValues = BotSettingsInput;

/** Params, markets and risk limits. Read-only while running / stopping. */
export function SettingsTab({ bot, commands }: { bot: Bot; commands: Commands }) {
  const sq = useStrategy(bot.strategyId);
  const strategy = sq.data?.strategy;

  if (sq.isError) return <QueryError what="strategy" onRetry={() => void sq.refetch()} retrying={sq.isFetching} />;
  if (!strategy) return <SettingsSkeleton />;
  // Re-seed the form whenever the saved settings change (after a save or from another tab).
  return <SettingsForm key={`${bot.id}:${settingsKey(bot)}`} bot={bot} strategy={strategy} commands={commands} />;
}

const RiskSchema = riskFormSchema({
  stopLoss: "Enter a number",
  maxOrder: "Enter a number",
  count: "Enter a number",
  exposure: "Enter a number",
  positive: "Must be greater than 0",
  positiveUsd: "Must be greater than 0",
  wholeNumber: "Must be a whole number",
});

function buildSchema(strategy: StrategyManifest, params: StrategyParam[]) {
  const { min, max } = strategy.marketSelection;
  return z.object({
    // Loose: a param that only the bot's own strategy version has is not editable, but it must be sent back.
    params: buildParamsSchema(params).loose(),
    marketIds: z
      .array(z.string())
      .min(min, `Select at least ${min} ${min === 1 ? "market" : "markets"}`)
      .max(max, `Select at most ${max} ${max === 1 ? "market" : "markets"}`),
    risk: RiskSchema,
  });
}

function SettingsForm({ bot, strategy, commands }: { bot: Bot; strategy: StrategyManifest; commands: Commands }) {
  const edit = commands.availability("edit");
  const pauseAvail = commands.availability("pause");
  const readOnly = !edit.enabled;
  const markets = useMarketsById();
  const accountName = useAccountName()(bot.accountId);

  const saved: SettingsValues = useMemo(
    () => ({
      params: { ...bot.params },
      marketIds: [...bot.marketIds],
      risk: structuredClone(bot.risk),
    }),
    [bot.params, bot.marketIds, bot.risk],
  );
  const params = useMemo(() => botParams(strategy, bot), [strategy, bot]);
  const schema = useMemo(() => buildSchema(strategy, params), [strategy, params]);
  const form = useForm<SettingsValues>({
    resolver: zodResolver(schema) as unknown as Resolver<SettingsValues>,
    defaultValues: saved,
    mode: "onChange",
  });
  const values = useWatch({ control: form.control }) as SettingsValues;
  const marketTitle = (id: string) => describeMarket(id, strategy, markets).title;
  const changes = useMemo(
    () => settingsDiff(saved, values, params, (id) => describeMarket(id, strategy, markets).title),
    [saved, values, params, strategy, markets],
  );
  const [review, setReview] = useState<SettingsValues | null>(null);

  const mutation = useAction({
    fn: (input: SettingsValues) => api.bots.updateSettings(bot.id, input),
    success: `${bot.name} settings saved`,
    // No logs invalidation here: the CONFIG log arrives over `bot:{id}:logs`, while a REST refetch right after the save
    // can run before the engine's persister has written it and would replace the pushed row with a list without it.
  });

  const onReview = form.handleSubmit((v) => setReview(v));
  // Schedule errors come from the value (the editor shows them live); react-hook-form drops nested ones on change.
  const hasErrors = Object.keys(form.formState.errors).length > 0 || Boolean(scheduleErrors(values.risk?.schedule));

  return (
    <form onSubmit={(e) => void onReview(e)} className="flex flex-col gap-3">
      {readOnly && (
        <Banner
          tone="info"
          icon={<Lock className="size-4" />}
          title={bot.status === "running" || bot.status === "stopping" ? "Pause the bot to edit settings" : "Read-only"}
          action={
            pauseAvail.enabled ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={commands.busy}
                onClick={() => commands.request("pause")}
              >
                {commands.busy ? <Loader2 className="size-3.5 animate-spin" /> : <Pause className="size-3.5" />}
                Pause to edit
              </Button>
            ) : undefined
          }
        >
          {bot.status === "running"
            ? "Parameters, markets and risk limits can only change while the bot isn't trading. Pausing keeps positions and open orders."
            : bot.status === "stopping"
              ? "The bot is closing positions. Settings unlock once it has stopped."
              : (edit.reason ?? "Settings can't be changed in the current status.")}
        </Banner>
      )}

      <div className="grid grid-cols-[minmax(0,1fr)_320px] items-start gap-3">
        <div className="flex min-w-0 flex-col gap-3">
          <fieldset disabled={readOnly} className="flex min-w-0 flex-col gap-3">
            <ParamsCard
              title={`${strategy.name} v${bot.strategyVersion}`}
              params={params}
              control={form.control}
              readOnly={readOnly}
            />
            <MarketsCard strategy={strategy} control={form.control} bot={bot} marketTitle={marketTitle} />
            <RiskCard control={form.control} />
          </fieldset>
          {/* Outside the fieldset: read-only still lets you flip the preview's time zone and read the preset hints. */}
          <ScheduleCard control={form.control} running={bot.status === "running"} disabled={readOnly} />

          {!readOnly && (
            <div className="sticky bottom-3 z-10 flex items-center gap-3 rounded-xl border bg-card px-4 py-2.5 shadow-sm">
              <span className="text-[13px] text-muted-foreground">
                {changes.length === 0
                  ? "No unsaved changes"
                  : `${changes.length} unsaved ${changes.length === 1 ? "change" : "changes"}`}
                {hasErrors && <span className="text-loss-text"> · fix the highlighted fields</span>}
              </span>
              <div className="ml-auto flex items-center gap-2">
                <Button
                  type="button"
                  variant="ghost"
                  disabled={changes.length === 0 || mutation.isPending}
                  onClick={() => form.reset(saved)}
                >
                  Discard
                </Button>
                <Button type="submit" disabled={changes.length === 0 || mutation.isPending}>
                  {mutation.isPending && <Loader2 className="size-3.5 animate-spin" />}
                  Review & save
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-col gap-3">
          <Card className="px-[18px] py-3.5">
            <div className="text-[13px] font-medium">Strategy & account</div>
            <dl className="mt-3 grid gap-2 text-[12.5px]">
              <InfoRow label="Strategy">
                <Link to={`/strategies/${encodeURIComponent(bot.strategyId)}`} className="hover:underline">
                  {strategy.name}
                </Link>{" "}
                <span className="font-mono text-[12px] text-muted-foreground">v{bot.strategyVersion}</span>
              </InfoRow>
              <InfoRow label="Account">
                <Link to={`/accounts/${encodeURIComponent(bot.accountId)}`} className="hover:underline">
                  {accountName}
                </Link>
              </InfoRow>
              <InfoRow label="Mode">{bot.mode === "paper" ? "Paper" : "Live"}</InfoRow>
            </dl>
            <p className="mt-3 text-[12px] leading-relaxed text-tertiary">
              Strategy and account can't be changed after creation. Clone the bot to run it with another strategy
              version or account.
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-3"
              disabled={!commands.availability("clone").enabled}
              onClick={() => commands.request("clone")}
            >
              Clone bot
            </Button>
          </Card>
          <StopLossPreview bot={bot} risk={values.risk} />
        </div>
      </div>

      <ReviewDialog
        bot={bot}
        open={review !== null}
        changes={review ? settingsDiff(saved, review, params, marketTitle) : []}
        removed={review ? removedMarkets(saved.marketIds, review.marketIds).map(marketTitle) : []}
        stillBreached={review ? isStopLossBreached({ metrics: bot.metrics, risk: review.risk }) : false}
        pending={mutation.isPending}
        onOpenChange={(o) => !o && !mutation.isPending && setReview(null)}
        onConfirm={() => {
          if (!review) return;
          mutation
            .mutateAsync(review)
            .then(() => setReview(null))
            .catch(() => {
              // toasted by useAction; keep the dialog open
            });
        }}
      />
    </form>
  );
}

function SettingsSkeleton() {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_320px] items-start gap-3">
      <div className="flex flex-col gap-3">
        {[0, 1, 2].map((i) => (
          <Card key={i} className="grid grid-cols-2 gap-4 p-[18px]">
            <Skeleton className="col-span-2 h-4 w-40" />
            {[0, 1, 2, 3].map((j) => (
              <Skeleton key={j} className="h-8" />
            ))}
          </Card>
        ))}
      </div>
      <Card className="grid gap-3 p-[18px]">
        <Skeleton className="h-4 w-32" />
        <Skeleton className="h-3.5" />
        <Skeleton className="h-3.5 w-4/5" />
      </Card>
    </div>
  );
}
