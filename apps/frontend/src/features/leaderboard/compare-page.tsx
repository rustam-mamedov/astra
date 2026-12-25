import { cmpDec, type RoiPoint } from "@astra/shared";
import { GitCompareArrows, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { Banner } from "@/components/banner";
import { Card, CardBody, CardHeader } from "@/components/card";
import { MAX_SERIES } from "@/components/charts/palette";
import { EmptyState } from "@/components/empty-state";
import { DisabledReason } from "@/components/hint";
import { PeriodSwitcher, usePeriodParam } from "@/components/segmented";
import { PaperBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { useBots, useBotsById, usePeriodMetrics, useRoiSeries, useStrategiesById } from "@/hooks/queries";
import {
  addToSlots,
  DEFAULT_PERIOD,
  parseSlots,
  periodValues,
  removeFromSlots,
  serializeSlots,
  slotColor,
  slotIds,
  useSlotsParam,
  type CompareEntry,
  type Slots,
} from "./lib";
import { MetricsTable } from "./metrics-table";
import { ParamsDiff } from "./params-diff";
import { RoiChart, type Series } from "./roi-chart";

/** Compare: overlaid ROI curves, metrics side by side and a settings diff for 2–5 bots. */
export function ComparePage() {
  const [slots, setSlots] = useSlotsParam();
  const [period, setPeriod] = usePeriodParam(DEFAULT_PERIOD);
  const bots = useBots();
  const botsById = useBotsById();
  // Aggregates never mix modes — live and paper metrics are separate requests merged here.
  const liveMetrics = usePeriodMetrics(period, "live");
  const paperMetrics = usePeriodMetrics(period, "paper");
  const metrics = liveMetrics.error ? liveMetrics : paperMetrics.error ? paperMetrics : liveMetrics;
  const allMetrics = useMemo(
    () => [...(liveMetrics.data ?? []), ...(paperMetrics.data ?? [])],
    [liveMetrics.data, paperMetrics.data],
  );

  const inRange = slots.slice(0, MAX_SERIES);
  const overflow = slotIds(slots.slice(MAX_SERIES));
  const loaded = bots.data !== undefined;
  const unknown = loaded ? slotIds(inRange).filter((id) => !botsById.has(id)) : [];

  // Keyed on the URL string so the memo is stable across renders.
  const idsKey = serializeSlots(inRange);
  const entries = useMemo<CompareEntry[]>(() => {
    const pm = new Map(allMetrics.map((m) => [m.botId, m]));
    return parseSlots(idsKey).flatMap((id, slot) => {
      const bot = id ? botsById.get(id) : undefined;
      return bot ? [{ slot, color: slotColor(slot), bot, pv: periodValues(bot, pm.get(bot.id), period) }] : [];
    });
  }, [idsKey, botsById, allMetrics, period]);

  const validIds = entries.map((e) => e.bot.id);
  const ready = validIds.length >= 2;
  const liveIds = entries.filter((e) => ready && e.bot.mode === "live").map((e) => e.bot.id);
  const paperIds = entries.filter((e) => ready && e.bot.mode === "paper").map((e) => e.bot.id);
  const liveRoi = useRoiSeries(liveIds, period, "live");
  const paperRoi = useRoiSeries(paperIds, period, "paper");
  const roiParts = [liveIds.length > 0 && liveRoi, paperIds.length > 0 && paperRoi].filter((q) => q !== false);
  const roiData = useMemo<Record<string, RoiPoint[]>>(
    () => ({ ...(liveRoi.data ?? {}), ...(paperRoi.data ?? {}) }),
    [liveRoi.data, paperRoi.data],
  );
  const roi = {
    data: roiData,
    error: roiParts.find((q) => q.error)?.error ?? null,
    isPending: roiParts.some((q) => q.isPending),
    refetch: () => roiParts.forEach((q) => void q.refetch()),
  };

  const series = useMemo<Series[]>(
    () =>
      entries.map((e) => ({
        slot: e.slot,
        name: e.bot.name,
        color: e.color,
        points: roi.data?.[e.bot.id] ?? [],
      })),
    [entries, roi.data],
  );

  const cleanUp = () => {
    const bad = new Set([...unknown, ...overflow]);
    setSlots(inRange.map((id) => (id && bad.has(id) ? null : id)));
  };
  const remove = (id: string) => setSlots(removeFromSlots(slots, id));

  if (bots.error) {
    return (
      <Banner
        tone="loss"
        title="Couldn't load bots"
        action={
          <Button variant="outline" size="sm" onClick={() => void bots.refetch()}>
            Retry
          </Button>
        }
      >
        {bots.error.message}
      </Banner>
    );
  }

  if (!loaded) return <CompareSkeleton />;

  const warnings = (unknown.length > 0 || overflow.length > 0) && (
    <Banner
      tone="warn"
      title={
        unknown.length > 0
          ? `${unknown.length} unknown ${unknown.length === 1 ? "bot" : "bots"} skipped`
          : "Too many bots"
      }
      action={
        <Button variant="outline" size="sm" onClick={cleanUp}>
          Remove from link
        </Button>
      }
    >
      {[
        unknown.length > 0 && `No bot with id ${unknown.map((id) => `“${id}”`).join(", ")}.`,
        overflow.length > 0 && `Only the first ${MAX_SERIES} bots are compared; ${overflow.length} ignored.`,
      ]
        .filter(Boolean)
        .join(" ")}
    </Banner>
  );

  if (entries.length < 2) {
    const keep = serializeSlots(inRange.map((id) => (id && botsById.has(id) ? id : null)));
    return (
      <div className="flex flex-col gap-4">
        {warnings}
        <Card>
          <EmptyState
            icon={GitCompareArrows}
            title="Pick at least 2 bots to compare"
            description={
              entries.length === 1
                ? `Only ${entries[0]!.bot.name} is selected. Add another bot to see curves, metrics and settings side by side.`
                : `Select 2–${MAX_SERIES} bots on the leaderboard to compare their ROI curves, metrics and settings.`
            }
            action={
              <>
                <Button asChild>
                  <Link to={keep ? `/leaderboard?ids=${keep}` : "/leaderboard"}>Choose bots on the leaderboard</Link>
                </Button>
                {entries.length === 1 && <AddBot slots={inRange} onChange={setSlots} />}
              </>
            }
          />
        </Card>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] text-muted-foreground">
          Comparing <span className="tnum font-medium text-foreground">{entries.length}</span> bots
        </span>
        <AddBot slots={inRange} onChange={setSlots} />
        <Button variant="ghost" size="sm" asChild>
          <Link
            to={`/leaderboard?ids=${serializeSlots(inRange)}${period !== DEFAULT_PERIOD ? `&period=${period}` : ""}`}
          >
            Edit selection
          </Link>
        </Button>
        <div className="ml-auto">
          <PeriodSwitcher value={period} onChange={setPeriod} />
        </div>
      </div>

      {warnings}

      <Card>
        <CardHeader
          title="ROI over time"
          meta="Total PnL / peak capital. A withdrawal makes no jump, so bots with different budgets compare fairly"
        />
        <CardBody>
          {roi.error ? (
            <Banner
              tone="loss"
              title="Couldn't load ROI history"
              action={
                <Button variant="outline" size="sm" onClick={roi.refetch}>
                  Retry
                </Button>
              }
            >
              {roi.error.message}
            </Banner>
          ) : roi.isPending ? (
            <div className="flex flex-col gap-3">
              <Skeleton className="h-4 w-80" />
              <Skeleton className="h-[320px] w-full" />
            </div>
          ) : (
            <RoiChart series={series} />
          )}
        </CardBody>
      </Card>

      <Card className="overflow-hidden">
        <CardHeader title="Metrics" meta="Best value per row is highlighted" />
        {metrics.error && (
          <div className="px-[18px] pb-3">
            <Banner
              tone="loss"
              title="Couldn't load period metrics"
              action={
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    void liveMetrics.refetch();
                    void paperMetrics.refetch();
                  }}
                >
                  Retry
                </Button>
              }
            >
              {metrics.error.message}
            </Banner>
          </div>
        )}
        <MetricsTable entries={entries} period={period} onRemove={remove} canRemove={entries.length > 2} />
      </Card>

      <Card className="overflow-hidden">
        <ParamsDiff entries={entries} />
      </Card>
    </div>
  );
}

function AddBot({ slots, onChange }: { slots: Slots; onChange: (s: Slots) => void }) {
  const [open, setOpen] = useState(false);
  const { data } = useBots();
  const strategiesById = useStrategiesById();
  const taken = new Set(slotIds(slots));
  const full = taken.size >= MAX_SERIES;
  const candidates = (data ?? []).filter((b) => !taken.has(b.id)).sort((a, b) => cmpDec(b.metrics.roi, a.metrics.roi));
  const active = candidates.filter((b) => !b.archived);
  const archived = candidates.filter((b) => b.archived);

  const trigger = (
    <Button variant="outline" size="sm" disabled={full || candidates.length === 0}>
      <Plus /> Add bot
    </Button>
  );
  if (full || candidates.length === 0) {
    return (
      <DisabledReason reason={full ? `Up to ${MAX_SERIES} bots can be compared` : "No other bots to add"}>
        {trigger}
      </DisabledReason>
    );
  }

  const item = (id: string, name: string, strategyId: string, paper: boolean) => (
    <CommandItem
      key={id}
      value={`${name} ${id}`}
      onSelect={() => {
        onChange(addToSlots(slots, id));
        setOpen(false);
      }}
      className="text-[13px]"
    >
      <span className="truncate">{name}</span>
      {paper && <PaperBadge size="sm" />}
      <span className="ml-auto truncate text-[12px] text-muted-foreground">
        {strategiesById.get(strategyId)?.strategy.name ?? strategyId}
      </span>
    </CommandItem>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <Command>
          <CommandInput placeholder="Search bots…" />
          <CommandList>
            <CommandEmpty>No bots found.</CommandEmpty>
            {active.length > 0 && (
              <CommandGroup heading="Bots">
                {active.map((b) => item(b.id, b.name, b.strategyId, b.mode === "paper"))}
              </CommandGroup>
            )}
            {archived.length > 0 && (
              <CommandGroup heading="Archived">
                {archived.map((b) => item(b.id, b.name, b.strategyId, b.mode === "paper"))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function CompareSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <Skeleton className="h-7 w-72" />
      <Card>
        <CardHeader title="ROI over time" />
        <CardBody>
          <Skeleton className="h-[340px] w-full" />
        </CardBody>
      </Card>
      <Card>
        <CardHeader title="Metrics" />
        <CardBody className="flex flex-col gap-3">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-4 w-full" />
          ))}
        </CardBody>
      </Card>
    </div>
  );
}
