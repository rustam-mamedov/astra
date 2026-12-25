import {
  describeSchedule,
  formatDec,
  fromDec,
  type Bot,
  type Dec,
  type StopLoss,
  type StrategyParam,
} from "@astra/shared";
import { Fragment, useMemo } from "react";
import { useSearchParams } from "react-router";
import { CardHeader } from "@/components/card";
import { EmptyState } from "@/components/empty-state";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useMarketsById, useStrategiesById } from "@/hooks/queries";
import { formatMoney } from "@/lib/format";
import { cn } from "@/lib/utils";
import { paramText, type CompareEntry } from "./lib";

interface DiffRow {
  key: string;
  label: string;
  /** Display value per entry; null = not applicable (other strategy). */
  values: (string | null)[];
  differs: boolean;
}

interface DiffSection {
  title: string;
  rows: DiffRow[];
}

const STOP_ACTION: Record<StopLoss["action"], string> = {
  pause: "Pause",
  stop_close: "Stop & close positions",
};

function amount(v: { type: "percent" | "usd"; value: Dec }): string {
  return v.type === "percent" ? `${formatDec(fromDec(v.value))}%` : formatMoney(v.value);
}

function row(key: string, label: string, values: (string | null)[]): DiffRow {
  return { key, label, values, differs: new Set(values.map((v) => v ?? "\u0000")).size > 1 };
}

/** Strategy params and risk settings per bot; differing rows are highlighted. */
export function ParamsDiff({ entries }: { entries: CompareEntry[] }) {
  const [params, setParams] = useSearchParams();
  const onlyDiff = params.get("diff") === "1";
  const setOnlyDiff = (on: boolean) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (on) next.set("diff", "1");
        else next.delete("diff");
        return next;
      },
      { replace: true },
    );

  const strategiesById = useStrategiesById();
  const marketsById = useMarketsById();

  const sections = useMemo<DiffSection[]>(() => {
    const manifest = (b: Bot) => strategiesById.get(b.strategyId)?.strategy;

    // Union of param keys in manifest order (first bot's strategy first); unknown keys from bot.params last.
    const defs = new Map<string, StrategyParam | undefined>();
    for (const e of entries) for (const p of manifest(e.bot)?.params ?? []) if (!defs.has(p.key)) defs.set(p.key, p);
    for (const e of entries) for (const k of Object.keys(e.bot.params)) if (!defs.has(k)) defs.set(k, undefined);

    const marketTitle = (b: Bot, id: string) =>
      manifest(b)?.markets.find((mk) => mk.id === id)?.title ?? marketsById.get(id)?.title ?? id;

    const general: DiffRow[] = [
      row(
        "strategy",
        "Strategy",
        entries.map((e) => {
          const s = manifest(e.bot);
          return `${s?.name ?? e.bot.strategyId} v${e.bot.strategyVersion}`;
        }),
      ),
      row(
        "markets",
        "Markets",
        entries.map((e) =>
          e.bot.marketIds
            .map((id) => marketTitle(e.bot, id))
            .sort()
            .join(", "),
        ),
      ),
    ];

    const strategyRows: DiffRow[] = [...defs.entries()].map(([key, def]) =>
      row(
        `p:${key}`,
        def?.label ?? key,
        entries.map((e) => paramText(e.bot, manifest(e.bot), key, def)),
      ),
    );

    const risk: DiffRow[] = [
      row(
        "sl",
        "Stop-loss",
        entries.map((e) => (e.bot.risk.stopLoss ? `−${amount(e.bot.risk.stopLoss)}` : "Off")),
      ),
      row(
        "slAction",
        "On stop-loss",
        entries.map((e) => (e.bot.risk.stopLoss ? STOP_ACTION[e.bot.risk.stopLoss.action] : "—")),
      ),
      row(
        "maxOrder",
        "Max order",
        entries.map((e) => formatMoney(e.bot.risk.maxOrderUsd)),
      ),
      row(
        "maxPositions",
        "Max open positions",
        entries.map((e) => String(e.bot.risk.maxOpenPositions)),
      ),
      row(
        "maxExposure",
        "Max exposure per market",
        entries.map((e) => amount(e.bot.risk.maxExposurePerMarket)),
      ),
      row(
        "schedule",
        "Trading schedule",
        entries.map((e) => (e.bot.risk.schedule ? describeSchedule(e.bot.risk.schedule) : "Off")),
      ),
    ];

    return [
      { title: "General", rows: general },
      { title: "Strategy params", rows: strategyRows },
      { title: "Risk", rows: risk },
    ];
  }, [entries, strategiesById, marketsById]);

  const total = sections.reduce((s, x) => s + x.rows.length, 0);
  const differing = sections.reduce((s, x) => s + x.rows.filter((r) => r.differs).length, 0);
  const visible = sections
    .map((s) => ({ ...s, rows: onlyDiff ? s.rows.filter((r) => r.differs) : s.rows }))
    .filter((s) => s.rows.length > 0);
  const colW = `${Math.floor(78 / entries.length)}%`;

  return (
    <>
      <CardHeader
        title="Settings diff"
        meta={
          differing === 0
            ? "Identical settings"
            : `${differing} of ${total} ${total === 1 ? "setting differs" : "settings differ"}`
        }
        right={
          <div className="flex items-center gap-2">
            <Switch id="only-diff" size="sm" checked={onlyDiff} onCheckedChange={setOnlyDiff} />
            <Label htmlFor="only-diff" className="text-[13px] font-normal text-text-2">
              Only differences
            </Label>
          </div>
        }
      />
      {visible.length === 0 ? (
        <EmptyState
          compact
          title="No differences"
          description="These bots run with the same strategy, markets, params and risk settings."
        />
      ) : (
        <Table className="table-fixed text-[13px]">
          <TableHeader>
            <TableRow>
              <TableHead className="w-[22%]">Setting</TableHead>
              {entries.map((e) => (
                <TableHead key={e.slot} style={{ width: colW }}>
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: e.color }} />
                    <span className="truncate text-text-2">{e.bot.name}</span>
                  </span>
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((section) => (
              <Fragment key={section.title}>
                <TableRow className="hover:bg-transparent">
                  <TableCell
                    colSpan={entries.length + 1}
                    className="h-8 bg-thead text-[12px] font-medium text-muted-foreground"
                  >
                    {section.title}
                  </TableCell>
                </TableRow>
                {section.rows.map((r) => (
                  <TableRow key={r.key} data-differs={r.differs || undefined} className="hover:bg-transparent">
                    <TableCell className={cn("relative text-text-2", r.differs && "text-foreground")}>
                      {r.differs && (
                        <span aria-hidden className="absolute inset-y-1.5 left-0 w-[2px] rounded-full bg-config" />
                      )}
                      <span className="block truncate">{r.label}</span>
                      {r.differs && <span className="sr-only"> (differs)</span>}
                    </TableCell>
                    {r.values.map((v, i) => (
                      <TableCell
                        key={entries[i]!.slot}
                        className={cn(
                          "h-auto py-2.5 whitespace-normal",
                          r.differs ? "text-foreground" : "text-muted-foreground",
                        )}
                      >
                        {v === null ? (
                          <span className="text-tertiary">n/a</span>
                        ) : (
                          <span className="tnum line-clamp-2 break-words" title={v}>
                            {v}
                          </span>
                        )}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
              </Fragment>
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}
