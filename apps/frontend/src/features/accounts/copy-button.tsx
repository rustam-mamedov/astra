import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Hint } from "@/components/hint";
import { cn } from "@/lib/utils";

/** Icon button that copies `value`; flips to a check for a moment. */
export function CopyButton({
  value,
  label = "Copy",
  className,
}: {
  value: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      toast.error("Couldn't copy to clipboard");
    }
  };
  return (
    <Hint content={copied ? "Copied" : label}>
      <button
        type="button"
        onClick={(e) => void copy(e)}
        aria-label={label}
        className={cn(
          "inline-flex size-6 shrink-0 items-center justify-center rounded-md text-tertiary transition-colors outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
          className,
        )}
      >
        {copied ? (
          <Check className="size-3.5 text-gain" strokeWidth={1.75} />
        ) : (
          <Copy className="size-3.5" strokeWidth={1.75} />
        )}
      </button>
    </Hint>
  );
}
