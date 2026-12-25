import { groupByBot, type BotMode, type Dec } from "@astra/shared";
import { FlaskConical, Wallet } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import type { FieldErrors } from "react-hook-form";
import { Link, useSearchParams } from "react-router";
import { EntityNotFound } from "@/app/not-found";
import { Banner } from "@/components/banner";
import { EmptyState } from "@/components/empty-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useAccounts,
  useActiveGroup,
  useBots,
  useGroups,
  useMarkets,
  useStrategies,
  useSystemState,
} from "@/hooks/queries";
import { formatDateTime } from "@/lib/format";
import { CREATE_PAPER_PATH, parseTarget } from "@/lib/paper";
import {
  blankValues,
  buildAccountOptions,
  cloneValues,
  currentMarketFor,
  fundingAccounts,
  minOrderUsd,
  STEPS,
  type WizardContext,
  type WizardValues,
} from "./new/schema";
import { WizardForm } from "./new/wizard-form";

const stepIndex = (id: (typeof STEPS)[number]["id"]) => STEPS.findIndex((s) => s.id === id);

/** `/bots/new?strategy=&cloneFrom=&target=&account=` — create-bot wizard. */
export function NewBotPage() {
  const [params] = useSearchParams();
  const strategyParam = params.get("strategy") ?? "";
  const cloneFrom = params.get("cloneFrom") ?? "";
  const target = parseTarget(params.get("target"));
  const accountParam = params.get("account") ?? "";

  const strategies = useStrategies();
  const accounts = useAccounts();
  const bots = useBots();
  const markets = useMarkets();
  const system = useSystemState();
  const groups = useGroups();
  const { group: viewGroup } = useActiveGroup();
  const paperEnabled = system.data?.paperEnabled === true;
  const wizardKey = `${cloneFrom}|${strategyParam}|${target ?? ""}|${accountParam}`;
  const [openedKey, setOpenedKey] = useState<string>();

  const ctx = useMemo<WizardContext | undefined>(() => {
    if (!strategies.data || !accounts.data || !bots.data || !markets.data) return undefined;
    const minOrderByMarket = new Map<string, Dec>();
    const takerDelayByMarket = new Map<string, number>();
    for (const s of strategies.data) {
      for (const sm of s.strategy.markets) {
        if (minOrderByMarket.has(sm.id)) continue;
        const current = currentMarketFor(sm, markets.data);
        minOrderByMarket.set(sm.id, minOrderUsd(current));
        if (current?.takerDelayMs !== undefined) takerDelayByMarket.set(sm.id, current.takerDelayMs);
      }
    }
    const source = cloneFrom ? bots.data.find((b) => b.id === cloneFrom) : undefined;
    return {
      strategies: new Map(strategies.data.map((s) => [s.strategy.id, s.strategy])),
      accounts: new Map(buildAccountOptions(accounts.data, bots.data, paperEnabled).map((o) => [o.account.id, o])),
      takenNames: new Set(bots.data.map((b) => b.name.trim().toLowerCase())),
      minOrderByMarket,
      takerDelayByMarket,
      paperEnabled,
      promote: source?.mode === "paper" && target === "live" ? { id: source.id, name: source.name } : undefined,
      groups: groups.data ? new Map(groups.data.map((g) => [g.id, g])) : undefined,
    };
  }, [strategies.data, accounts.data, bots.data, markets.data, paperEnabled, cloneFrom, target, groups.data]);

  const failed = [strategies, accounts, bots, markets].filter((q) => q.isError);
  if (failed.length > 0 && !ctx) {
    return (
      <Banner
        tone="loss"
        title="Couldn't load data for the wizard"
        action={
          <Button variant="outline" size="sm" onClick={() => failed.forEach((q) => void q.refetch())}>
            Retry
          </Button>
        }
      >
        {failed[0].error?.message}
      </Banner>
    );
  }

  // Groups are waited for only while they load: a failed load leaves the wizard without them (No group).
  if (!ctx || !strategies.data || !bots.data || !markets.data || system.isPending || groups.isPending) {
    return (
      <div className="grid gap-4" aria-busy="true" aria-label="Loading">
        <Skeleton className="h-12 rounded-[10px]" />
        <Skeleton className="h-[420px] rounded-[10px]" />
      </div>
    );
  }

  const source = cloneFrom ? bots.data.find((b) => b.id === cloneFrom) : undefined;
  if (cloneFrom && !source) return <EntityNotFound what="Bot" backTo="/bots" backLabel="Back to bots" />;

  // The mode the wizard opens with: the link's target, else the source bot's, else live when a live
  // account can fund the bot and paper otherwise.
  const liveFunding = fundingAccounts(ctx, "live");
  const paperFunding = fundingAccounts(ctx, "paper");
  const mode: BotMode =
    target ?? source?.mode ?? (liveFunding.length > 0 || paperFunding.length === 0 ? "live" : "paper");
  const funding = mode === "live" ? liveFunding : paperFunding;
  // Without a fixed target the wizard can switch modes, so any funding account is enough.
  const gated = target || ctx.promote ? funding.length === 0 : liveFunding.length + paperFunding.length === 0;
  // The gate only guards the way in. Account status is live, and a balance mismatch while the form is being filled in
  // must not throw the input away: the open wizard reports it on the account field.
  if (gated && openedKey !== wizardKey)
    return <FundingGate mode={(target ?? ctx.promote) ? mode : undefined} ctx={ctx} />;
  if (openedKey !== wizardKey) setOpenedKey(wizardKey);

  const soleAccount = funding.length === 1 ? funding[0].account.id : "";
  // `?account=` (an account page's "New bot") preselects that account when it can fund a bot of this mode.
  const linkedAccount = funding.some((o) => o.account.id === accountParam) ? accountParam : soleAccount;
  let defaultValues: WizardValues;
  let initialStep: number;
  let notice: ReactNode;
  let initialErrors: FieldErrors<WizardValues> | undefined;

  if (source) {
    const strategy = ctx.strategies.get(source.strategyId);
    defaultValues = cloneValues(source, strategy, ctx, mode);
    // A cloned or promoted bot joins the source's group.
    const sourceGroup = groupByBot(groups.data ?? []).get(source.id);
    if (sourceGroup) defaultValues.groupId = sourceGroup.id;
    if (!defaultValues.accountId && soleAccount) defaultValues.accountId = soleAccount;
    initialStep = strategy ? stepIndex("budget") : 0;
    const sourceAccount = ctx.accounts.get(source.accountId);
    const accountCleared = !ctx.promote && defaultValues.accountId !== source.accountId;
    const accountNote = sourceAccount
      ? sourceAccount.account.kind !== mode
        ? `${sourceAccount.account.name} is a ${sourceAccount.account.kind === "paper" ? "paper" : "live"} account`
        : `${sourceAccount.account.name} can't fund a new bot: ${sourceAccount.disabledReason?.toLowerCase() ?? "not connected"}`
      : "The source bot's account no longer exists";
    if (!defaultValues.accountId && !ctx.promote) {
      initialErrors = { accountId: { type: "custom", message: `${accountNote} — pick another account` } };
    }
    notice = (
      <Banner tone="info" icon="info">
        <div className="font-semibold text-foreground">
          {ctx.promote ? `Promoting paper bot “${source.name}”` : `Cloning ${source.name}`}
        </div>
        <ul className="mt-0.5 grid gap-0.5">
          {ctx.promote ? (
            <li>Budget and risk limits were sized for virtual money — review them.</li>
          ) : (
            <li>
              Strategy, markets, parameters and risk limits are copied. Confirm the initial budget before creating.
            </li>
          )}
          {strategy && strategy.version !== source.strategyVersion && (
            <li>
              {source.name} runs {strategy.name} v{source.strategyVersion}; the clone will use the current v
              {strategy.version}.
            </li>
          )}
          {!strategy && <li>The source strategy is no longer available — choose another one.</li>}
          {ctx.promote && (
            <li>
              {defaultValues.accountId
                ? "The only connected Polymarket account was selected."
                : "Pick the Polymarket account that funds it."}
            </li>
          )}
          {accountCleared && (
            <li>
              {accountNote}.{" "}
              {defaultValues.accountId ? "The only connected account was selected instead." : "Pick another account."}
            </li>
          )}
          {strategy && defaultValues.marketIds.length < source.marketIds.length && (
            <li>Some markets of the source bot are no longer offered by the strategy and were dropped.</li>
          )}
        </ul>
        <p className="mt-1 text-[12.5px] text-muted-foreground">Source created {formatDateTime(source.createdAt)}</p>
      </Banner>
    );
  } else {
    const strategy = strategyParam ? ctx.strategies.get(strategyParam) : undefined;
    defaultValues = blankValues(strategy, linkedAccount, system.data?.defaultRisk, mode);
    // A new bot joins the group in view (none for All bots / No group).
    if (viewGroup !== "all" && viewGroup !== "none") defaultValues.groupId = viewGroup;
    initialStep = strategy ? stepIndex("markets") : 0;
    if (strategyParam && !strategy) {
      notice = (
        <Banner tone="warn" title="Strategy not found">
          The strategy in the link doesn't exist. Choose one below.
        </Banner>
      );
    }
  }

  return (
    <div className="mx-auto w-full max-w-5xl">
      <WizardForm
        key={wizardKey}
        ctx={ctx}
        strategies={strategies.data}
        markets={markets.data}
        bots={bots.data}
        defaultValues={defaultValues}
        initialStep={initialStep}
        initialErrors={initialErrors}
        notice={notice}
      />
    </div>
  );
}

/**
 * No account can fund the bot. `mode` is set when the link fixed it (`?target=`, promote): then only that kind
 * helps. The gate also offers a paper account while paper trading is on.
 */
function FundingGate({ mode, ctx }: { mode: BotMode | undefined; ctx: WizardContext }) {
  const options = [...ctx.accounts.values()];
  const offerPaper = ctx.paperEnabled && mode !== "live";
  const offerLive = mode !== "paper";
  const connect = (
    <Button asChild variant={offerPaper && mode === undefined ? "outline" : "default"}>
      <Link to="/accounts/new">
        <Wallet className="size-4" />
        Connect Polymarket account
      </Link>
    </Button>
  );
  const createPaper = (
    <Button asChild>
      <Link to={CREATE_PAPER_PATH}>
        <FlaskConical className="size-4" />
        Create paper account
      </Link>
    </Button>
  );

  let title: string;
  let description: string;
  if (mode === "paper") {
    title = ctx.paperEnabled ? "Create a paper account first" : "Paper trading is turned off";
    description = ctx.paperEnabled
      ? "A paper bot trades virtual money from a paper account on live Polymarket prices."
      : "Paper bots can't be created until paper trading is turned on again.";
  } else if (mode === "live") {
    title = "Connect a Polymarket account first";
    description = ctx.promote
      ? `${ctx.promote.name} can only be promoted to a connected Polymarket account — it will trade real money.`
      : "A live bot trades with the cash of a connected Polymarket account.";
  } else {
    title = "Connect an account first";
    description =
      options.length === 0
        ? "A bot trades with the cash of a connected Polymarket account — or with virtual money from a paper account."
        : "None of your accounts is connected. A bot can only be funded from a connected account.";
  }

  return (
    <EmptyState
      icon={mode === "paper" ? FlaskConical : Wallet}
      title={title}
      description={description}
      action={
        <div className="flex items-center gap-2">
          {options.length > 0 && (
            <Button variant="outline" asChild>
              <Link to="/accounts">View accounts</Link>
            </Button>
          )}
          {offerLive && connect}
          {offerPaper && createPaper}
        </div>
      }
      className="py-32"
    />
  );
}
