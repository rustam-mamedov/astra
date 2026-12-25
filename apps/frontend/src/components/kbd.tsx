import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** A keycap chip for shortcut hints. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        "inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-[4px] border border-line-strong bg-panel px-1 font-sans text-[11px] leading-none font-medium text-secondary-text",
        className,
      )}
    >
      {children}
    </kbd>
  );
}
