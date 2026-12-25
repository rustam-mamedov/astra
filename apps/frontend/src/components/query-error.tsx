import { RotateCw } from "lucide-react";
import { Banner } from "@/components/banner";
import { Button } from "@/components/ui/button";

/** Inline load error with retry. */
export function QueryError({ what, onRetry, retrying }: { what: string; onRetry: () => void; retrying?: boolean }) {
  return (
    <Banner
      tone="loss"
      title={`Couldn't load ${what}`}
      action={
        <Button variant="outline" size="sm" onClick={onRetry} disabled={retrying}>
          <RotateCw className={retrying ? "size-3.5 animate-spin" : "size-3.5"} />
          Retry
        </Button>
      }
    >
      Check your connection and try again.
    </Banner>
  );
}
