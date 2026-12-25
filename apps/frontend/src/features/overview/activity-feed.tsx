import type { ActivityItem, Bot } from "@astra/shared";
import { Activity } from "lucide-react";
import { Link } from "react-router";
import { Banner } from "@/components/banner";
import { Card, CardHeader } from "@/components/card";
import { EmptyState } from "@/components/empty-state";
import { LoadMore } from "@/components/load-more";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { GroupTitle } from "@/features/groups/title";
import { useNow } from "@/hooks/use-now";
import { formatFullDateTime, formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ACTIVITY_STYLE } from "./derive";

/**
 * Live feed of important events across all bots. The card fills the height of its grid row;
 * the list scrolls inside it.
 */
export function ActivityFeed({
  items,
  isLoading,
  error,
  onRetry,
  botsById,
  hasNextPage,
  isFetchingNextPage,
  fetchNextPage,
  group,
}: {
  items: ActivityItem[] | undefined;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
  botsById: Map<string, Bot>;
  /** Older events are fetched page by page (cursor). */
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => unknown;
  /** Group view: the group's name, after the title. */
  group?: string;
}) {
  // Re-renders as time passes, so relative times (`2m ago`) stay honest between real-time events.
  useNow();
  return (
    <Card className="flex min-h-[320px] min-w-0 flex-col overflow-hidden">
      <CardHeader title={<GroupTitle title="Activity" group={group} />} className="border-b border-line" />
      <div className="relative min-h-0 flex-1">
        <div className="absolute inset-0 overflow-y-auto py-1.5">
          {error ? (
            <div className="px-3 py-2">
              <Banner
                tone="loss"
                title="Couldn't load activity"
                action={
                  <Button variant="outline" size="sm" onClick={onRetry}>
                    Retry
                  </Button>
                }
              />
            </div>
          ) : isLoading ? (
            Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="flex gap-3 px-[18px] py-1.5">
                <Skeleton className="size-[26px] rounded-lg" />
                <div className="flex flex-1 flex-col gap-1.5 py-0.5">
                  <Skeleton className="h-3.5 w-28" />
                  <Skeleton className="h-3 w-48" />
                </div>
              </div>
            ))
          ) : !items || items.length === 0 ? (
            <EmptyState
              compact
              icon={Activity}
              title="No activity yet"
              description="Starts, stops, trades, risk events and budget changes appear here as they happen."
            />
          ) : (
            <>
              <ul>
                {items.map((item) => (
                  <ActivityRow key={item.id} item={item} bot={botsById.get(item.botId)} />
                ))}
              </ul>
              <LoadMore
                hasNextPage={hasNextPage}
                isFetchingNextPage={isFetchingNextPage}
                fetchNextPage={fetchNextPage}
                label="Load older activity"
              />
            </>
          )}
        </div>
      </div>
    </Card>
  );
}

function ActivityRow({ item, bot }: { item: ActivityItem; bot: Bot | undefined }) {
  const style = ACTIVITY_STYLE[item.kind];
  const tab = item.kind === "ledger" ? "?tab=budget" : item.kind === "trade" ? "?tab=trades" : "?tab=logs";
  return (
    <li>
      <Link
        to={`/bots/${item.botId}${tab}`}
        className="flex gap-3 px-[18px] py-1.5 outline-none hover:bg-hover focus-visible:bg-hover"
      >
        <span
          aria-label={style.label}
          className={cn(
            "flex size-[26px] shrink-0 items-center justify-center rounded-lg font-mono text-[11px] font-medium",
            style.className,
          )}
        >
          {style.glyph}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex items-baseline gap-2">
            <span className="truncate text-[13px] font-medium">{bot?.name ?? "Unknown bot"}</span>
            <time
              dateTime={item.ts}
              title={formatFullDateTime(item.ts)}
              className="ml-auto shrink-0 text-[12px] whitespace-nowrap text-tertiary"
            >
              {formatRelative(item.ts)}
            </time>
          </span>
          <span className="truncate text-[12.5px] text-text-2" title={item.message}>
            {item.message}
          </span>
        </span>
      </Link>
    </li>
  );
}
