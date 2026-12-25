import { formatParamValue, type ActionAvailability, type Bot } from "@astra/shared";
import { ArrowUpRight, Lock, Pencil } from "lucide-react";
import type { ReactNode } from "react";
import { Card } from "@/components/card";
import { Hint } from "@/components/hint";
import { polymarketUrl } from "@/components/market-link";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { useMarketsById, useStrategy } from "@/hooks/queries";
import { cn } from "@/lib/utils";
import { botParams, describeMarket, riskRows } from "./lib";

/** Current configuration summary of the Overview tab: markets, params, risk limits. */
export function ConfigCard({ bot, edit, onEdit }: { bot: Bot; edit: ActionAvailability; onEdit: () => void }) {
  const sq = useStrategy(bot.strategyId);
  const strategy = sq.data?.strategy;
  const markets = useMarketsById(bot.marketIds);

  return (
    <Card className="px-[18px] py-3.5">
      <div className="flex items-center gap-2">
        <div className="text-[13px] font-medium">Configuration</div>
        {!edit.enabled && (
          <Hint content={edit.reason ?? "Read-only"}>
            <Lock className="size-3.5 text-muted-foreground" aria-label={edit.reason ?? "Read-only"} />
          </Hint>
        )}
        <Button variant="ghost" size="xs" className="ml-auto text-muted-foreground" onClick={onEdit}>
          <Pencil className="size-3" />
          {edit.enabled ? "Edit" : "View"}
        </Button>
      </div>

      <Section title={`Markets · ${bot.marketIds.length}`}>
        <div className="flex flex-wrap gap-1.5">
          {bot.marketIds.map((id) => {
            const m = describeMarket(id, strategy, markets);
            const chip =
              "inline-flex max-w-full items-center gap-1.5 rounded-md border border-line px-2 py-1 text-[12.5px]";
            const body = (
              <>
                <span className="truncate">{m.title}</span>
                {m.sub && <span className="shrink-0 text-muted-foreground">{m.sub}</span>}
              </>
            );
            // A single market opens on Polymarket; a series has no page of its own.
            const href = polymarketUrl(markets.get(id));
            return href ? (
              <a
                key={id}
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                title={`${m.title} — open on Polymarket`}
                className={cn(
                  chip,
                  "group/market outline-none hover:border-line-strong focus-visible:ring-2 focus-visible:ring-ring/50",
                )}
              >
                {body}
                <ArrowUpRight
                  aria-hidden
                  strokeWidth={1.75}
                  className="size-3 shrink-0 text-muted-foreground group-hover/market:text-foreground"
                />
              </a>
            ) : (
              <span key={id} className={chip}>
                {body}
              </span>
            );
          })}
        </div>
      </Section>

      <Section title="Strategy params">
        {sq.isLoading ? (
          <div className="grid gap-2">
            <Skeleton className="h-3.5 w-full" />
            <Skeleton className="h-3.5 w-4/5" />
          </div>
        ) : (
          <dl className="grid gap-1.5">
            {(
              (strategy && botParams(strategy, bot)) ??
              Object.keys(bot.params).map((key) => ({ key, label: key, type: "number" as const }))
            ).map((p) => (
              <Row
                key={p.key}
                label={<span className="font-mono text-[12px] text-text-2">{p.key}</span>}
                title={p.label}
              >
                {formatParamValue(p, bot.params[p.key])}
              </Row>
            ))}
          </dl>
        )}
      </Section>

      <Section title="Risk limits">
        <dl className="grid gap-1.5">
          {riskRows(bot.risk).map((r) =>
            r.wrap ? (
              <div key={r.key} className="grid gap-0.5 text-[12.5px]">
                <dt className="text-muted-foreground">{r.label}</dt>
                <dd className="min-w-0 break-words">{r.value}</dd>
              </div>
            ) : (
              <Row key={r.key} label={<span className="text-muted-foreground">{r.label}</span>}>
                {r.value}
              </Row>
            ),
          )}
        </dl>
      </Section>
    </Card>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mt-3.5 border-t border-line pt-3">
      <div className="mb-2 text-[12px] text-muted-foreground">{title}</div>
      {children}
    </div>
  );
}

function Row({ label, children, title }: { label: ReactNode; children: ReactNode; title?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-[12.5px]" title={title}>
      <dt className="min-w-0 truncate">{label}</dt>
      <dd className="tnum shrink-0 text-right">{children}</dd>
    </div>
  );
}
