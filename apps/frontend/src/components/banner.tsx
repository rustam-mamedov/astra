import { AlertTriangle, Info, Power } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

type BannerTone = "warn" | "loss" | "info" | "neutral";

const TONES: Record<BannerTone, string> = {
  warn: "border-warn-border bg-warn-bg [&_[data-icon]]:text-warn",
  loss: "border-loss-border bg-loss-bg [&_[data-icon]]:text-loss-text",
  info: "border-line bg-info-tint [&_[data-icon]]:text-info",
  neutral: "border-line bg-card [&_[data-icon]]:text-muted-foreground",
};

/**
 * Full-width banner: icon · **title** — detail · action on the right.
 * Used for kill switch, account problems, read-only forms.
 */
export function Banner({
  tone = "warn",
  icon,
  title,
  children,
  action,
  className,
  id,
}: {
  tone?: BannerTone;
  icon?: "warn" | "power" | "info" | ReactNode;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
  id?: string;
}) {
  const iconNode =
    icon === "power" ? (
      <Power className="size-4" />
    ) : icon === "info" ? (
      <Info className="size-4" />
    ) : icon === undefined || icon === "warn" ? (
      <AlertTriangle className="size-4" />
    ) : (
      icon
    );
  return (
    <div
      id={id}
      role={tone === "loss" || tone === "warn" ? "alert" : "status"}
      className={cn(
        "flex min-h-10 items-center gap-3 rounded-[10px] border px-4 py-2 text-[13px]",
        TONES[tone],
        className,
      )}
    >
      <span data-icon className="flex shrink-0">
        {iconNode}
      </span>
      <div className="min-w-0 flex-1 text-text-2">
        {title && <span className="font-semibold text-foreground">{title}</span>}
        {title && children ? " — " : null}
        {children}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>
  );
}
