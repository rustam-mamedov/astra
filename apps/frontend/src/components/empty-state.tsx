import type { LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export function EmptyState({
  icon: Icon,
  title,
  description,
  action,
  className,
  compact = false,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center text-center",
        compact ? "gap-1.5 px-6 py-8" : "gap-2 px-6 py-14",
        className,
      )}
    >
      {Icon && (
        <div className="mb-1 flex size-9 items-center justify-center rounded-[10px] border bg-panel text-muted-foreground">
          <Icon className="size-4" />
        </div>
      )}
      <div className="text-sm font-medium">{title}</div>
      {description && <div className="max-w-sm text-[13px] text-muted-foreground">{description}</div>}
      {action && <div className="mt-2 flex gap-2">{action}</div>}
    </div>
  );
}
