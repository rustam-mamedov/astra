import { cn } from "@/lib/utils";

/**
 * The Astra mark: an "A" folded from one ribbon. The front leg is full ink, the back leg half ink —
 * two outcomes of a market, one direction: up.
 */
const FRONT = "M4.5 28L11.1 28L19.3 10.53L16 3.5Z";
const BACK = "M27.5 28L20.9 28L12.7 10.53L16 3.5Z";

export function LogoMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 32 32"
      aria-hidden="true"
      className={className}
      fill="currentColor"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinejoin="round"
    >
      <path d={BACK} opacity={0.45} />
      <path d={FRONT} />
    </svg>
  );
}

/** Mark + wordmark, as used in the sidebar and on full-screen pages. */
export function Logo({ size = "md", className }: { size?: "md" | "lg"; className?: string }) {
  const lg = size === "lg";
  return (
    <span className={cn("flex items-center", lg ? "gap-2.5" : "gap-2", className)}>
      <LogoMark className={cn("shrink-0", lg ? "size-[30px]" : "size-[26px]")} />
      <span className={cn("font-semibold tracking-[-0.02em]", lg ? "text-lg" : "text-base")}>Astra</span>
    </span>
  );
}
