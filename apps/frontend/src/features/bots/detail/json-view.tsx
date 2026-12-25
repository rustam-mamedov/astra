import { Check, Copy } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g;

/** Pretty JSON with key / string / number colouring (log context). */
export function JsonView({ value, className }: { value: unknown; className?: string }) {
  const text = useMemo(() => JSON.stringify(value, null, 2) ?? "", [value]);
  const nodes = useMemo(() => highlight(text), [text]);
  const [copied, setCopied] = useState(false);

  const copy = () => {
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      })
      .catch(() => {});
  };

  return (
    <div className={cn("relative rounded-lg border border-line bg-panel", className)}>
      <Button
        variant="ghost"
        size="xs"
        className="absolute top-1.5 right-1.5 font-sans text-muted-foreground"
        onClick={(e) => {
          e.stopPropagation();
          copy();
        }}
      >
        {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
        {copied ? "Copied" : "Copy"}
      </Button>
      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[12px] leading-[1.65] whitespace-pre text-text-2">
        {nodes}
      </pre>
    </div>
  );
}

function highlight(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  let last = 0;
  let i = 0;
  for (const m of text.matchAll(TOKEN)) {
    const start = m.index;
    if (start > last) out.push(text.slice(last, start));
    const [whole, str, colon, keyword] = m;
    if (str !== undefined && colon !== undefined) {
      out.push(
        <span key={i++} className="text-muted-foreground">
          {str}
        </span>,
        colon,
      );
    } else if (str !== undefined) {
      out.push(
        <span key={i++} className="text-json-str">
          {str}
        </span>,
      );
    } else if (keyword !== undefined) {
      out.push(
        <span key={i++} className="text-json-num">
          {keyword}
        </span>,
      );
    } else {
      out.push(
        <span key={i++} className="text-json-num">
          {whole}
        </span>,
      );
    }
    last = start + whole.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
