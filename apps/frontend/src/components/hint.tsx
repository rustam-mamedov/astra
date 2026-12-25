import type { ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

/** Tooltip with plain text content. Renders children alone when `content` is empty. */
export function Hint({
  content,
  children,
  side = "top",
}: {
  content: ReactNode;
  children: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
}) {
  if (!content) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side}>{content}</TooltipContent>
    </Tooltip>
  );
}

/**
 * Disabled controls still explain themselves (an unavailable action is shown disabled with its reason, not hidden).
 * A disabled <button> swallows pointer events, so the tooltip hangs on a focusable wrapper span.
 */
export function DisabledReason({
  reason,
  children,
  side = "top",
}: {
  reason?: string;
  children: ReactNode;
  side?: "top" | "bottom" | "left" | "right";
}) {
  if (!reason) return <>{children}</>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          tabIndex={0}
          aria-label={reason}
          className="inline-flex cursor-not-allowed rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&>*]:pointer-events-none"
        >
          {children}
        </span>
      </TooltipTrigger>
      <TooltipContent side={side}>{reason}</TooltipContent>
    </Tooltip>
  );
}
