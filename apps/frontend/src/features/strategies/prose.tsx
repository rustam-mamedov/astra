import Markdown, { type Components } from "react-markdown";
import { cn } from "@/lib/utils";

/* Strategy READMEs rendered with Graphite tokens — no typography plugin. */
const components: Components = {
  h1: ({ node: _n, className, ...p }) => (
    <h3 className={cn("mt-5 mb-2 text-[15px] font-semibold first:mt-0", className)} {...p} />
  ),
  h2: ({ node: _n, className, ...p }) => (
    <h4 className={cn("mt-5 mb-2 text-[14px] font-semibold first:mt-0", className)} {...p} />
  ),
  h3: ({ node: _n, className, ...p }) => (
    <h5 className={cn("mt-4 mb-1.5 text-[13px] font-semibold first:mt-0", className)} {...p} />
  ),
  h4: ({ node: _n, className, ...p }) => (
    <h6 className={cn("mt-4 mb-1.5 text-[13px] font-medium text-text-2 first:mt-0", className)} {...p} />
  ),
  p: ({ node: _n, className, ...p }) => (
    <p className={cn("my-2.5 leading-relaxed text-text-2 first:mt-0 last:mb-0", className)} {...p} />
  ),
  ul: ({ node: _n, className, ...p }) => (
    <ul className={cn("my-2.5 list-disc space-y-1 pl-5 text-text-2 marker:text-faint", className)} {...p} />
  ),
  ol: ({ node: _n, className, ...p }) => (
    <ol className={cn("my-2.5 list-decimal space-y-1 pl-5 text-text-2 marker:text-tertiary", className)} {...p} />
  ),
  li: ({ node: _n, className, ...p }) => <li className={cn("pl-0.5 leading-relaxed", className)} {...p} />,
  strong: ({ node: _n, className, ...p }) => (
    <strong className={cn("font-semibold text-foreground", className)} {...p} />
  ),
  em: ({ node: _n, className, ...p }) => <em className={cn("text-foreground", className)} {...p} />,
  a: ({ node: _n, className, ...p }) => (
    <a
      className={cn("text-info underline decoration-info/40 underline-offset-2 hover:decoration-info", className)}
      target="_blank"
      rel="noreferrer"
      {...p}
    />
  ),
  blockquote: ({ node: _n, className, ...p }) => (
    <blockquote className={cn("my-3 border-l-2 border-line-strong pl-3 text-muted-foreground", className)} {...p} />
  ),
  hr: ({ node: _n, className, ...p }) => <hr className={cn("my-4 border-line", className)} {...p} />,
  pre: ({ node: _n, className, ...p }) => (
    <pre
      className={cn(
        "my-3 overflow-x-auto rounded-lg border bg-log-bg px-3.5 py-3 font-mono text-[12px] leading-relaxed text-text-2 [&>code]:bg-transparent [&>code]:p-0",
        className,
      )}
      {...p}
    />
  ),
  code: ({ node: _n, className, ...p }) => (
    <code
      className={cn("rounded-[5px] bg-neutral-tint px-1 py-px font-mono text-[12px] text-foreground", className)}
      {...p}
    />
  ),
};

export function Prose({ children, className }: { children: string; className?: string }) {
  return (
    <div className={cn("min-w-0 text-[13px]", className)}>
      <Markdown components={components}>{children}</Markdown>
    </div>
  );
}
