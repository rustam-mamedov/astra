import type { Period } from "@astra/shared";
import { ArrowRight, X } from "lucide-react";
import { Link } from "react-router";
import { MAX_SERIES } from "@/components/charts/palette";
import { DisabledReason } from "@/components/hint";
import { Button } from "@/components/ui/button";
import { useBotsById } from "@/hooks/queries";
import { compareHref, removeFromSlots, slotColor, slotIds, type Slots } from "./lib";

/** Sticky footer while bots are selected: the chosen set (with its compare colours) and the Compare CTA. */
export function CompareBar({
  slots,
  onSlotsChange,
  period,
}: {
  slots: Slots;
  onSlotsChange: (s: Slots) => void;
  period: Period;
}) {
  const botsById = useBotsById();
  const ids = slotIds(slots);
  if (ids.length === 0) return null;
  const n = ids.length;
  const reason = n < 2 ? "Select at least 2 bots to compare" : undefined;

  return (
    <div className="sticky bottom-4 z-20 mt-1 flex items-center gap-3 rounded-xl border border-line-strong bg-card px-4 py-2.5 shadow-lg shadow-black/20">
      <span className="shrink-0 text-[13px] text-muted-foreground">
        <span className="tnum font-medium text-foreground">{n}</span> of {MAX_SERIES} selected
      </span>
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
        {slots.map((id, slot) =>
          id === null ? null : (
            <span
              key={id}
              className="inline-flex h-6 max-w-52 items-center gap-1.5 rounded-md border border-line pr-1 pl-2 text-[12.5px]"
            >
              <span aria-hidden className="size-2 shrink-0 rounded-full" style={{ background: slotColor(slot) }} />
              <span className="truncate">{botsById.get(id)?.name ?? id}</span>
              <button
                type="button"
                aria-label={`Remove ${botsById.get(id)?.name ?? id} from selection`}
                onClick={() => onSlotsChange(removeFromSlots(slots, id))}
                className="rounded-sm p-0.5 text-muted-foreground outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <X className="size-3" />
              </button>
            </span>
          ),
        )}
      </div>
      <Button variant="ghost" size="sm" onClick={() => onSlotsChange([])}>
        Clear
      </Button>
      <DisabledReason reason={reason}>
        {reason ? (
          <Button size="sm" disabled>
            Compare {n} {n === 1 ? "bot" : "bots"}
          </Button>
        ) : (
          <Button size="sm" asChild>
            <Link to={compareHref(slots, period)}>
              Compare {n} bots <ArrowRight />
            </Link>
          </Button>
        )}
      </DisabledReason>
    </div>
  );
}
