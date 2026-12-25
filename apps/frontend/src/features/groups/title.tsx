/**
 * A KPI / section title in a group view: "Equity · Core". A long group name truncates (`title` shows it
 * whole) and the title stays on one line; without a group, just the title.
 */
export function GroupTitle({ title, group }: { title: string; group: string | undefined }) {
  if (group === undefined) return title;
  return (
    <span className="flex min-w-0 items-baseline gap-1 whitespace-nowrap">
      <span className="shrink-0">{title}</span>
      <span className="min-w-0 max-w-40 truncate" title={group}>
        · {group}
      </span>
    </span>
  );
}
