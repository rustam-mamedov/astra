import type { Market } from "@astra/shared";
import { ArrowUpRight } from "lucide-react";
import { cn } from "@/lib/utils";

/** The market's page on Polymarket, when the venue event is known. */
export const polymarketUrl = (m: Pick<Market, "eventSlug"> | undefined): string | undefined =>
  m?.eventSlug ? `https://polymarket.com/event/${encodeURIComponent(m.eventSlug)}` : undefined;

/** `0x9405…c209` for a conditionId; other ids as they are. */
export const shortMarketId = (id: string): string =>
  /^0x[0-9a-f]{16,}$/i.test(id) ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;

/**
 * A market title that opens the market on Polymarket in a new tab: quiet like the text around it, underlined with an
 * arrow on hover / focus. A market not loaded yet shows its short id, muted, until the lookup fills it in.
 */
export function MarketLink({ id, market, className }: { id: string; market: Market | undefined; className?: string }) {
  if (!market) {
    return (
      <span className={cn("block truncate font-mono text-[12px] text-muted-foreground", className)} title={id}>
        {shortMarketId(id)}
      </span>
    );
  }
  const href = polymarketUrl(market);
  if (!href) {
    return (
      <span className={cn("block truncate font-medium", className)} title={market.title}>
        {market.title}
      </span>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={`${market.title} — open on Polymarket`}
      onClick={(e) => e.stopPropagation()}
      className={cn(
        "group/market inline-flex max-w-full min-w-0 items-center gap-0.5 rounded-sm font-medium outline-none",
        "decoration-line-strong underline-offset-2 hover:underline focus-visible:underline focus-visible:ring-2 focus-visible:ring-ring/50",
        className,
      )}
    >
      <span className="truncate">{market.title}</span>
      <ArrowUpRight
        aria-hidden
        strokeWidth={1.75}
        className="size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover/market:opacity-100 group-focus-visible/market:opacity-100"
      />
    </a>
  );
}
