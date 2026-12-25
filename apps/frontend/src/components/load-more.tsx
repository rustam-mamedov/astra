import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Footer of a paginated (cursor) table: fetches the next page of older rows. Renders nothing on the last page. */
export function LoadMore({
  hasNextPage,
  isFetchingNextPage,
  fetchNextPage,
  label = "Load more",
}: {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => unknown;
  label?: string;
}) {
  if (!hasNextPage) return null;
  return (
    <div className="flex justify-center border-t border-line px-[18px] py-2.5">
      <Button variant="ghost" size="sm" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
        {isFetchingNextPage && <Loader2 className="size-3.5 animate-spin" />}
        {label}
      </Button>
    </div>
  );
}
