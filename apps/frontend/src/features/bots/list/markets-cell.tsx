import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { Dash } from "@/components/num";

/** Markets column: the title for a single market, otherwise the count with the list on hover. */
export function MarketsCell({ titles }: { titles: string[] }) {
  if (titles.length === 0) return <Dash />;
  if (titles.length === 1) {
    return (
      <span
        className="block max-w-[124px] laptop:max-w-[104px] sized:max-w-full truncate text-text-2"
        title={titles[0]}
      >
        {titles[0]}
      </span>
    );
  }
  return (
    <HoverCard openDelay={120} closeDelay={60}>
      <HoverCardTrigger asChild>
        <button
          type="button"
          onClick={(e) => e.stopPropagation()}
          className="tnum max-w-full truncate rounded-sm text-text-2 underline decoration-line-strong decoration-dotted underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {titles.length} markets
        </button>
      </HoverCardTrigger>
      <HoverCardContent align="start" className="w-72 p-0">
        <div className="border-b border-line px-3 py-2 text-[12px] text-muted-foreground">{titles.length} markets</div>
        <ul className="max-h-64 overflow-y-auto py-1">
          {titles.map((t) => (
            <li key={t} className="truncate px-3 py-1 text-[13px]">
              {t}
            </li>
          ))}
        </ul>
      </HoverCardContent>
    </HoverCard>
  );
}
