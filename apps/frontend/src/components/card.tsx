import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Graphite card: 12px radius, hairline border, flat. */
export function Card({ className, children, ...props }: React.ComponentProps<"section">) {
  return (
    <section className={cn("rounded-xl border bg-card text-card-foreground", className)} {...props}>
      {children}
    </section>
  );
}

export function CardHeader({
  title,
  meta,
  right,
  className,
}: {
  title: ReactNode;
  meta?: ReactNode;
  right?: ReactNode;
  className?: string;
}) {
  return (
    <header className={cn("flex min-h-12 items-center gap-3 px-[18px] pt-3.5 pb-2.5", className)}>
      <h2 className="min-w-0 text-sm font-semibold">{title}</h2>
      {meta !== undefined && <div className="min-w-0 truncate text-[13px] text-muted-foreground">{meta}</div>}
      {right !== undefined && <div className="ml-auto flex shrink-0 items-center gap-2">{right}</div>}
    </header>
  );
}

export function CardBody({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("px-[18px] pb-4", className)} {...props} />;
}

/** Small label used above values and groups inside cards. */
export function Eyebrow({ className, ...props }: React.ComponentProps<"div">) {
  return <div className={cn("text-[12.5px] text-muted-foreground", className)} {...props} />;
}
