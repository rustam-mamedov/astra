import { negDec, type Account } from "@astra/shared";
import { ChevronRight } from "lucide-react";
import { Link } from "react-router";
import { KILL_SWITCH_BANNER_ID } from "@/app/layout/kill-switch";
import { Banner } from "@/components/banner";
import { toneDot } from "@/components/status";
import { Button } from "@/components/ui/button";
import { formatMoney, isShort } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { AttentionItem } from "./derive";

// Paper accounts hold virtual cash.
const cashWord = (a: Account) => (a.kind === "paper" ? "Virtual" : "Real");

/** A warning banner with the size of the gap (server-computed `unallocated` < 0) for every account in Balance mismatch. */
export function MismatchBanners({ accounts }: { accounts: Account[] }) {
  const hits = accounts.filter((a) => a.status === "balance_mismatch");
  if (hits.length === 0) return null;
  return (
    <>
      {hits.map((a) => {
        const short = isShort(a.unallocated);
        return (
          <Banner
            key={a.id}
            tone="warn"
            title={`Balance mismatch on ${a.name}`}
            action={
              <Button asChild variant="ghost" size="sm">
                <Link to={`/accounts/${a.id}`}>
                  Review account
                  <ChevronRight className="size-3.5" />
                </Link>
              </Button>
            }
          >
            {short
              ? `${cashWord(a)} cash is ${formatMoney(negDec(a.unallocated), { up: true })} below the cash allocated to bots. Orders that need it will be rejected.`
              : (a.statusMessage ?? `${cashWord(a)} cash is below the cash allocated to bots.`)}
          </Banner>
        );
      })}
    </>
  );
}

const chip =
  "inline-flex h-[26px] items-center gap-1.5 rounded-[7px] bg-hover px-2.5 text-[12.5px] whitespace-nowrap text-text-2 outline-none transition-colors hover:bg-track hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50";

/** One-line alert strip; each chip leads to the entity. Hidden when nothing needs attention. */
export function AttentionStrip({ items }: { items: AttentionItem[] }) {
  if (items.length === 0) return null;
  return (
    <section
      aria-label="Needs attention"
      className="flex items-start gap-3 rounded-[10px] border bg-card py-[9px] pr-3 pl-3.5 text-[13px]"
    >
      <span className="flex h-[26px] shrink-0 items-center font-medium">
        {items.length} {items.length === 1 ? "thing needs" : "things need"} attention
      </span>
      <ul className="flex min-w-0 flex-wrap gap-1.5">
        {items.map((it) => {
          const body = (
            <>
              <span className={cn("size-1.5 rounded-full", toneDot(it.tone))} />
              <span className="font-medium text-foreground">{it.name}</span>
              <span className="text-muted-foreground">{it.what}</span>
              {it.group !== undefined && (
                <>
                  <span aria-hidden className="text-muted-foreground">
                    ·
                  </span>
                  <span className="max-w-40 truncate text-muted-foreground" title={it.group}>
                    {it.group}
                  </span>
                </>
              )}
            </>
          );
          return (
            <li key={it.id}>
              {it.to ? (
                <Link to={it.to} className={chip}>
                  {body}
                </Link>
              ) : (
                <button
                  type="button"
                  className={chip}
                  onClick={() =>
                    document
                      .getElementById(KILL_SWITCH_BANNER_ID)
                      ?.scrollIntoView({ behavior: "smooth", block: "center" })
                  }
                >
                  {body}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
