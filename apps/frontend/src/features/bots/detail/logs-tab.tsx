import { LOG_CATEGORIES, LOG_LEVELS, type Bot, type BotLog, type LogLevel } from "@astra/shared";
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowDown, ChevronDown, Download, Pause, Play, ScrollText, Search } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { EmptyState } from "@/components/empty-state";
import { QueryError } from "@/components/query-error";
import { PeriodSwitcher, PERIODS_ALL } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { flatPages, pageTotal, useBotLogs } from "@/hooks/queries";
import { useDebounced } from "@/hooks/use-debounced";
import { formatDayLabel, formatInt, formatLogTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useBotExport } from "./export";
import { useLogFilters } from "./hooks";
import { JsonView } from "./json-view";
import { dayKey, sortLogs, toLogsQuery } from "./lib";

const LEVEL_TEXT: Record<LogLevel, string> = {
  DEBUG: "text-tertiary",
  INFO: "text-secondary-text",
  WARN: "text-warn",
  ERROR: "text-loss-text",
};
const LEVEL_DOT: Record<LogLevel, string> = {
  DEBUG: "bg-tertiary",
  INFO: "bg-secondary-text",
  WARN: "bg-warn",
  ERROR: "bg-loss",
};

const GRID = "grid grid-cols-[100px_56px_76px_minmax(0,1fr)_14px] items-center gap-3 pr-4 pl-[18px]";
const ROW_H = 28;
const DAY_H = 30;

type Item = { kind: "day"; key: string; label: string } | { kind: "log"; key: string; log: BotLog };

/** Live, virtualised bot logs. */
export function LogsTab({ bot }: { bot: Bot }) {
  const { filters, isDefault, setLevels, setCategories, setQuery, setPeriod, reset } = useLogFilters();
  // Filters are applied by the server (search debounced while typing); live logs that match are
  // prepended into the first page by `applyLiveLogs`.
  const search = useDebounced(filters.q);
  const serverFilter = useMemo(
    () => toLogsQuery({ ...filters, q: search }, { levels: LOG_LEVELS, categories: LOG_CATEGORIES }),
    [filters, search],
  );
  const q = useBotLogs(bot.id, serverFilter);
  const [params] = useSearchParams();
  const [focusId] = useState(() => params.get("log"));

  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(focusId ? [focusId] : []));
  const [follow, setFollow] = useState(!focusId);
  /** ts of the last row the user saw before leaving the tail; rows after it are "new". */
  const [seenTs, setSeenTs] = useState<string | null>(null);
  /** Stream pause: freeze the view at this ts. */
  const [pausedAt, setPausedAt] = useState<string | null>(null);

  // Pages are newest first; the list reads oldest → newest.
  const sorted = useMemo(() => sortLogs(flatPages(q.data)), [q.data]);
  const visible = useMemo(
    () => (pausedAt === null ? sorted : sorted.filter((l) => l.ts <= pausedAt)),
    [sorted, pausedAt],
  );
  const heldBack = sorted.length - visible.length;
  // Exact server count when reported (held-back rows aren't shown yet); else the loaded rows, `N+` while older pages exist.
  const total = pageTotal(q.data);
  const newBelow = useMemo(() => {
    if (follow || seenTs === null) return 0;
    let n = 0;
    for (let i = visible.length - 1; i >= 0 && visible[i].ts > seenTs; i--) n++;
    return n;
  }, [visible, follow, seenTs]);

  const items = useMemo<Item[]>(() => {
    const out: Item[] = [];
    let day = "";
    for (const log of visible) {
      const k = dayKey(log.ts);
      if (k !== day) {
        day = k;
        out.push({ kind: "day", key: `day-${k}`, label: formatDayLabel(log.ts) });
      }
      out.push({ kind: "log", key: log.id, log });
    }
    return out;
  }, [visible]);

  const scrollRef = useRef<HTMLDivElement>(null);
  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns unstable functions; the compiler skips this component
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: (i) => (items[i].kind === "day" ? DAY_H : expanded.has(items[i].key) ? 180 : ROW_H),
    getItemKey: (i) => items[i].key,
    overscan: 24,
  });

  // Follow the tail as rows arrive.
  useEffect(() => {
    if (follow && items.length > 0) virtualizer.scrollToIndex(items.length - 1, { align: "end" });
  }, [follow, items.length, virtualizer]);

  // Deep link from the error banner: scroll the linked row into view once.
  const focused = useRef(false);
  useEffect(() => {
    if (!focusId || focused.current) return;
    const idx = items.findIndex((it) => it.key === focusId);
    if (idx >= 0) {
      focused.current = true;
      virtualizer.scrollToIndex(idx, { align: "center" });
    }
  }, [focusId, items, virtualizer]);

  // Older pages load when the user scrolls near the top; keep the rows in view where they were.
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = q;
  const prependFrom = useRef<number | null>(null);
  const loadOlder = () => {
    if (!hasNextPage || isFetchingNextPage || prependFrom.current !== null) return;
    prependFrom.current = virtualizer.getTotalSize();
    void fetchNextPage();
  };
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const from = prependFrom.current;
    if (from === null || isFetchingNextPage) return;
    prependFrom.current = null;
    if (el) el.scrollTop += virtualizer.getTotalSize() - from;
  }, [items.length, isFetchingNextPage, virtualizer]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    if (el.scrollTop < ROW_H * 8) loadOlder();
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    if (atBottom && !follow) {
      setFollow(true);
      setSeenTs(null);
    } else if (!atBottom && follow) {
      setFollow(false);
      setSeenTs(visible.length ? visible[visible.length - 1].ts : null);
    }
  };

  const jumpToTail = () => {
    setFollow(true);
    setSeenTs(null);
  };

  const toggleExpanded = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleStream = () => {
    if (pausedAt !== null) setPausedAt(null);
    else setPausedAt(sorted.length ? sorted[sorted.length - 1].ts : new Date().toISOString());
  };

  const exporter = useBotExport(bot);
  // Exact size of the export when the server reports it.
  const exportCount = total !== undefined ? ` (${formatInt(total)})` : "";

  return (
    <div className="flex flex-col gap-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center gap-2">
        <InputGroup className="w-[280px]">
          <InputGroupAddon>
            <Search className="size-3.5" />
          </InputGroupAddon>
          <InputGroupInput
            placeholder="Search messages and context…"
            value={filters.q}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search logs"
          />
        </InputGroup>

        <div className="flex items-center gap-1" role="group" aria-label="Log levels">
          {LOG_LEVELS.map((lvl) => {
            const on = filters.levels.includes(lvl);
            return (
              <button
                key={lvl}
                type="button"
                aria-pressed={on}
                onClick={() => setLevels(on ? filters.levels.filter((l) => l !== lvl) : [...filters.levels, lvl])}
                className={cn(
                  "inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 font-mono text-[12px] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
                  on
                    ? "border-line-strong bg-hover text-foreground"
                    : "border-dashed border-line-strong text-muted-foreground hover:text-foreground",
                )}
              >
                <span className={cn("size-1.5 rounded-full", LEVEL_DOT[lvl], !on && "opacity-50")} />
                {lvl}
              </button>
            );
          })}
        </div>

        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline">
              Category
              <span className="text-muted-foreground">
                {filters.categories.length === LOG_CATEGORIES.length
                  ? `All ${LOG_CATEGORIES.length}`
                  : `${filters.categories.length} of ${LOG_CATEGORIES.length}`}
              </span>
              <ChevronDown className="size-3.5 text-muted-foreground" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-48">
            <DropdownMenuItem
              onSelect={(e) => {
                e.preventDefault();
                setCategories(filters.categories.length === LOG_CATEGORIES.length ? [] : [...LOG_CATEGORIES]);
              }}
            >
              {filters.categories.length === LOG_CATEGORIES.length ? "Clear all" : "Select all"}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {LOG_CATEGORIES.map((c) => (
              <DropdownMenuCheckboxItem
                key={c}
                checked={filters.categories.includes(c)}
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={(checked) =>
                  setCategories(checked ? [...filters.categories, c] : filters.categories.filter((x) => x !== c))
                }
                className="font-mono text-[12px]"
              >
                {c}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <div className="ml-auto flex items-center gap-2">
          <PeriodSwitcher value={filters.period} onChange={setPeriod} periods={PERIODS_ALL} />
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" disabled={total !== undefined ? total === 0 : visible.length === 0}>
                <Download className="size-3.5" />
                Export
                <ChevronDown className="size-3.5 text-muted-foreground" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-44">
              {/* Every row matching the filters, not just the loaded pages. */}
              <DropdownMenuItem disabled={exporter.pending} onSelect={() => exporter.run("logs.json", serverFilter)}>
                JSON{exportCount}
              </DropdownMenuItem>
              <DropdownMenuItem disabled={exporter.pending} onSelect={() => exporter.run("logs.csv", serverFilter)}>
                CSV{exportCount}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {q.isError ? (
        <QueryError what="logs" onRetry={() => void q.refetch()} retrying={q.isFetching} />
      ) : (
        <div className="relative flex h-[max(480px,calc(100dvh-340px))] flex-col overflow-hidden rounded-xl border border-line bg-log-bg">
          {/* Column header */}
          <div className={cn(GRID, "h-8 shrink-0 border-b border-line bg-thead text-[12px] text-muted-foreground")}>
            <span>Time</span>
            <span>Level</span>
            <span>Category</span>
            <span>Message</span>
            <span />
          </div>

          {/* Body */}
          <div ref={scrollRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto font-mono text-[12.5px]">
            {q.isLoading ? (
              <div className="flex flex-col gap-2.5 px-[18px] py-3">
                {Array.from({ length: 12 }, (_, i) => (
                  <Skeleton key={i} className="h-3.5" style={{ width: `${55 + ((i * 17) % 40)}%` }} />
                ))}
              </div>
            ) : items.length === 0 ? (
              <EmptyState
                compact
                icon={ScrollText}
                title={isDefault ? "No logs yet" : "No logs match these filters"}
                description={
                  isDefault
                    ? "The bot writes here as soon as it starts."
                    : "Widen the period, enable more levels or clear the search."
                }
                action={
                  !isDefault ? (
                    <Button variant="outline" size="sm" className="font-sans" onClick={reset}>
                      Reset filters
                    </Button>
                  ) : undefined
                }
                className="font-sans"
              />
            ) : (
              <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
                {virtualizer.getVirtualItems().map((v) => {
                  const it = items[v.index];
                  return (
                    <div
                      key={v.key}
                      data-index={v.index}
                      ref={virtualizer.measureElement}
                      className="absolute inset-x-0 top-0"
                      style={{ transform: `translateY(${v.start}px)` }}
                    >
                      {it.kind === "day" ? (
                        <DaySeparator label={it.label} />
                      ) : (
                        <LogRow
                          log={it.log}
                          expanded={expanded.has(it.log.id)}
                          highlighted={it.log.id === focusId}
                          onToggle={() => toggleExpanded(it.log.id)}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {newBelow > 0 && (
            <button
              type="button"
              onClick={jumpToTail}
              className="absolute bottom-12 left-1/2 inline-flex h-7 -translate-x-1/2 items-center gap-1.5 rounded-full bg-foreground px-3 text-[12.5px] font-medium text-background shadow-lg"
            >
              <ArrowDown className="size-3.5" />
              {formatInt(newBelow)} new {newBelow === 1 ? "log" : "logs"}
            </button>
          )}

          {/* Footer */}
          <div className="flex h-[38px] shrink-0 items-center gap-3 border-t border-line bg-thead px-4 text-[12px] text-muted-foreground">
            <span className="tnum min-w-0 truncate">
              {formatInt(total !== undefined ? Math.max(0, total - heldBack) : visible.length)}
              {total === undefined && hasNextPage ? "+" : ""} entries
              {isFetchingNextPage && " · Loading older…"}
              {!filters.levels.includes("DEBUG") && " · DEBUG hidden"}
              {pausedAt !== null
                ? ` · Stream paused${heldBack > 0 ? ` — ${formatInt(heldBack)} held back` : ""}`
                : !follow
                  ? ` · Auto-scroll paused${newBelow > 0 ? ` — ${formatInt(newBelow)} new below` : ""}`
                  : ""}
            </span>
            <label className="ml-auto flex shrink-0 cursor-pointer items-center gap-2">
              <Switch size="sm" checked={follow} onCheckedChange={(c) => (c ? jumpToTail() : setFollow(false))} />
              Follow tail
            </label>
            <span className="h-4 w-px bg-line" aria-hidden />
            <span className="inline-flex shrink-0 items-center gap-1.5">
              <span className={cn("size-1.5 rounded-full", pausedAt !== null ? "bg-warn" : "bg-gain")} />
              {pausedAt !== null ? "Paused" : "Streaming"}
            </span>
            <Button variant="outline" size="xs" onClick={toggleStream}>
              {pausedAt !== null ? <Play className="size-3" /> : <Pause className="size-3" />}
              {pausedAt !== null ? "Resume stream" : "Pause stream"}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function DaySeparator({ label }: { label: string }) {
  return (
    <div
      className="flex items-center gap-3 pr-4 pl-[18px] font-sans text-[12px] text-muted-foreground"
      style={{ height: DAY_H }}
    >
      <span className="shrink-0">{label}</span>
      <span className="h-px flex-1 bg-line" />
    </div>
  );
}

function LogRow({
  log,
  expanded,
  highlighted,
  onToggle,
}: {
  log: BotLog;
  expanded: boolean;
  highlighted: boolean;
  onToggle: () => void;
}) {
  const hasContext = Boolean(log.context && Object.keys(log.context).length > 0);
  const bar =
    log.level === "ERROR"
      ? "shadow-[inset_2px_0_0_var(--loss)]"
      : log.level === "WARN"
        ? "shadow-[inset_2px_0_0_var(--warn)]"
        : "";

  const line = (
    <div
      role={hasContext ? "button" : undefined}
      tabIndex={hasContext ? 0 : undefined}
      aria-expanded={hasContext ? expanded : undefined}
      onClick={hasContext ? onToggle : undefined}
      onKeyDown={
        hasContext
          ? (e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onToggle();
              }
            }
          : undefined
      }
      className={cn(
        GRID,
        "group outline-none focus-visible:bg-hover",
        hasContext && "cursor-pointer",
        !expanded && bar,
        !expanded && log.level === "ERROR" && "bg-loss-bg",
        !expanded && "hover:bg-hover",
        // Inside the expanded card (8px margin + 1px border) keep columns aligned with the list.
        expanded && "pr-[7px] pl-[9px]",
        highlighted && !expanded && "bg-hover",
      )}
      style={{ height: ROW_H }}
    >
      <span className="tnum text-tertiary">{formatLogTime(log.ts)}</span>
      <span className={cn("text-[12px] font-medium", LEVEL_TEXT[log.level])}>{log.level}</span>
      <span className="truncate text-muted-foreground">{log.category}</span>
      <span
        className={cn("truncate", log.level === "ERROR" ? "text-loss-text" : "text-foreground")}
        title={log.message}
      >
        {log.message}
      </span>
      <span className="flex justify-end text-muted-foreground">
        {hasContext && (
          <ChevronDown
            className={cn(
              "size-3.5 transition-transform",
              expanded ? "rotate-180 opacity-100" : "opacity-40 group-hover:opacity-100",
            )}
          />
        )}
      </span>
    </div>
  );

  if (!expanded) return line;
  return (
    <div className={cn("mx-2 my-[3px] overflow-hidden rounded-[9px] border border-line bg-expand-bg", bar)}>
      {line}
      <div className="pr-[7px] pb-2.5 pl-[277px]">
        <JsonView value={log.context} />
      </div>
    </div>
  );
}
