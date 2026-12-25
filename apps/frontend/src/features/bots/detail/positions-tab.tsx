import { sumDec, type Bot, type Position } from "@astra/shared";
import { Layers } from "lucide-react";
import { useMemo } from "react";
import { Link } from "react-router";
import { Card, CardHeader } from "@/components/card";
import { EmptyState } from "@/components/empty-state";
import { QueryError } from "@/components/query-error";
import { Segmented } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { useBotPositions } from "@/hooks/queries";
import { formatMoney } from "@/lib/format";
import { useUrlParam } from "./hooks";
import { positionValue } from "./lib";
import { PositionsTable } from "./positions-table";

type Filter = "open" | "closed" | "resolved" | "all";
const FILTERS: Filter[] = ["open", "closed", "resolved", "all"];
const LABELS: Record<Filter, string> = { open: "Open", closed: "Closed", resolved: "Resolved", all: "All" };

export function PositionsTab({ bot }: { bot: Bot }) {
  const q = useBotPositions(bot.id);
  const [raw, setFilter] = useUrlParam("pos", "open");
  const filter = (FILTERS as string[]).includes(raw) ? (raw as Filter) : "open";

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { open: 0, closed: 0, resolved: 0, all: 0 };
    for (const p of q.data ?? []) {
      c[p.status]++;
      c.all++;
    }
    return c;
  }, [q.data]);

  const rows = useMemo<Position[] | undefined>(
    () => (q.data ? (filter === "all" ? q.data : q.data.filter((p) => p.status === filter)) : undefined),
    [q.data, filter],
  );
  const openValue = sumDec((q.data ?? []).map(positionValue));

  if (q.isError) return <QueryError what="positions" onRetry={() => void q.refetch()} />;

  return (
    <Card>
      <CardHeader
        title="Positions"
        meta={
          q.data
            ? `${counts.open} open · ${formatMoney(openValue)}${
                bot.metrics.awaitingResolution > 0 ? ` · ${bot.metrics.awaitingResolution} awaiting resolution` : ""
              }`
            : undefined
        }
        right={
          <Segmented
            aria-label="Position status"
            value={filter}
            onChange={(v) => setFilter(v)}
            options={FILTERS.map((f) => ({
              value: f,
              label: (
                <span className="tnum">
                  {LABELS[f]}
                  {q.data ? <span className="ml-1 text-tertiary">{counts[f]}</span> : null}
                </span>
              ),
            }))}
          />
        }
      />
      <PositionsTable
        bot={bot}
        positions={rows}
        isLoading={q.isLoading}
        empty={
          <EmptyState
            compact
            icon={Layers}
            title={filter === "all" ? "No positions yet" : `No ${LABELS[filter].toLowerCase()} positions`}
            description={
              filter === "all"
                ? "Positions appear here once the bot's orders fill."
                : "Switch the filter to see positions in other states."
            }
            action={
              filter !== "all" && counts.all > 0 ? (
                <Button variant="outline" size="sm" onClick={() => setFilter("all")}>
                  Show all positions
                </Button>
              ) : (
                <Button variant="outline" size="sm" asChild>
                  <Link to="?tab=logs">Open bot logs</Link>
                </Button>
              )
            }
          />
        }
      />
    </Card>
  );
}
