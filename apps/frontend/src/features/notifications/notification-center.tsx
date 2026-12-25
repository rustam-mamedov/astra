import type { Notification, Severity } from "@astra/shared";
import { Bell, BellOff, CheckCheck } from "lucide-react";
import { useState } from "react";
import { useNavigate } from "react-router";
import { api } from "@/api";
import { EmptyState } from "@/components/empty-state";
import { QueryError } from "@/components/query-error";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { useNotifications } from "@/hooks/queries";
import { useAction } from "@/hooks/mutations";
import { formatRelative } from "@/lib/format";
import { qk } from "@/lib/query";
import { cn } from "@/lib/utils";

const SEVERITY_DOT: Record<Severity, string> = {
  info: "bg-info",
  warning: "bg-warn",
  error: "bg-loss",
};

/** Bell with unread counter. Every item links to its entity; mark one / all as read. */
export function NotificationCenter() {
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const { data, isPending, isFetching, refetch } = useNotifications();
  const items = data ?? [];
  const unread = items.filter((n) => !n.read).length;

  const markRead = useAction({
    fn: (id: string) => api.notifications.markRead(id),
    onSuccess: (_r, id, client) =>
      client.setQueryData<Notification[]>(qk.notifications, (l) =>
        l?.map((n) => (n.id === id ? { ...n, read: true } : n)),
      ),
  });
  const markAll = useAction({
    fn: () => api.notifications.markAllRead(),
    success: "All notifications marked as read",
    onSuccess: (_r, _v, client) =>
      client.setQueryData<Notification[]>(qk.notifications, (l) => l?.map((n) => ({ ...n, read: true }))),
  });

  const openItem = (n: Notification) => {
    if (!n.read) markRead.mutate(n.id);
    if (n.link) {
      setOpen(false);
      void navigate(n.link);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="icon" className="relative" aria-label={`Notifications, ${unread} unread`}>
          <Bell className="size-4" />
          {unread > 0 && (
            <span className="tnum absolute -top-1.5 -right-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-info px-1 text-[10.5px] font-semibold text-background">
              {unread > 99 ? "99+" : unread}
            </span>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-[380px] gap-0 p-0">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div className="text-sm font-semibold">
            Notifications {unread > 0 && <span className="font-normal text-muted-foreground">· {unread} unread</span>}
          </div>
          <Button
            variant="ghost"
            size="sm"
            disabled={unread === 0 || markAll.isPending}
            onClick={() => markAll.mutate()}
          >
            <CheckCheck className="size-3.5" />
            Mark all read
          </Button>
        </div>
        {isPending ? (
          <div className="grid gap-3 px-4 py-3" aria-busy="true" aria-label="Loading notifications">
            <Skeleton className="h-9" />
            <Skeleton className="h-9" />
          </div>
        ) : !data ? (
          <div className="p-3">
            <QueryError what="notifications" onRetry={() => void refetch()} retrying={isFetching} />
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            compact
            icon={BellOff}
            title="No notifications"
            description="Bot errors, stop-losses, account issues and market resolutions show up here."
          />
        ) : (
          <ul className="max-h-[420px] overflow-y-auto py-1">
            {items.map((n) => (
              <li key={n.id} className="group relative">
                <button
                  type="button"
                  onClick={() => openItem(n)}
                  className={cn(
                    "flex w-full gap-3 py-2.5 pr-20 pl-4 text-left transition-colors hover:bg-hover",
                    n.read && "opacity-65",
                  )}
                >
                  <span
                    className={cn(
                      "mt-1.5 size-1.5 shrink-0 rounded-full",
                      n.read ? "bg-faint" : SEVERITY_DOT[n.severity],
                    )}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium">{n.title}</span>
                      <span className="shrink-0 text-[12px] text-muted-foreground">{formatRelative(n.ts)}</span>
                    </span>
                    <span className="mt-0.5 line-clamp-2 block text-[12.5px] text-muted-foreground">{n.message}</span>
                  </span>
                </button>
                {!n.read && (
                  <button
                    type="button"
                    aria-label={`Mark “${n.title}” as read`}
                    onClick={() => markRead.mutate(n.id)}
                    className="absolute top-2.5 right-3 rounded px-1 text-[11.5px] text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    Mark read
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </PopoverContent>
    </Popover>
  );
}
