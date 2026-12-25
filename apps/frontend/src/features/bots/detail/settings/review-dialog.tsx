import type { Bot } from "@astra/shared";
import { ArrowRight, Loader2 } from "lucide-react";
import { useMemo } from "react";
import { Banner } from "@/components/banner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { RangeText } from "../../schedule/range-text";
import type { SettingsChange } from "./diff";

/** The last step before saving: every changed setting, was and now. */
export function ReviewDialog({
  bot,
  open,
  changes,
  removed,
  stillBreached,
  pending,
  onOpenChange,
  onConfirm,
}: {
  bot: Bot;
  open: boolean;
  changes: SettingsChange[];
  removed: string[];
  stillBreached: boolean;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const groups = useMemo(() => {
    const m = new Map<SettingsChange["group"], SettingsChange[]>();
    for (const c of changes) m.set(c.group, [...(m.get(c.group) ?? []), c]);
    return [...m.entries()];
  }, [changes]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px]" onInteractOutside={(e) => pending && e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Review changes</DialogTitle>
          <DialogDescription className="text-[13px]">
            {changes.length} {changes.length === 1 ? "change" : "changes"} to {bot.name}. The diff is recorded in the
            bot log under CONFIG.
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-[50dvh] overflow-y-auto rounded-[10px] border border-line">
          <table className="w-full table-fixed text-[12.5px]">
            <thead className="bg-thead text-[12px] text-muted-foreground">
              <tr>
                <th className="w-[36%] px-3 py-2 text-left font-normal">Setting</th>
                <th className="px-3 py-2 text-left font-normal">Before</th>
                <th className="w-6" />
                <th className="px-3 py-2 text-left font-normal">After</th>
              </tr>
            </thead>
            {groups.map(([group, rows]) => (
              <tbody key={group} className="border-t border-line">
                <tr>
                  <td colSpan={4} className="px-3 pt-2 pb-1 text-[12px] text-muted-foreground">
                    {group}
                  </td>
                </tr>
                {rows.map((c) => (
                  <tr key={c.key}>
                    <td className={cn("truncate px-3 py-1.5", c.mono && "font-mono text-[12px] text-text-2")}>
                      {c.label}
                    </td>
                    <td
                      className={cn(
                        "tnum px-3 py-1.5 text-muted-foreground line-through decoration-line-strong",
                        c.wrap ? "break-words whitespace-normal" : "truncate",
                      )}
                      title={c.from}
                    >
                      {c.wrap ? <RangeText>{c.from}</RangeText> : c.from}
                    </td>
                    <td className="text-muted-foreground">
                      <ArrowRight className="size-3" />
                    </td>
                    <td
                      className={cn(
                        "tnum px-3 py-1.5 font-medium",
                        c.wrap ? "break-words whitespace-normal" : "truncate",
                      )}
                      title={c.to}
                    >
                      {c.wrap ? <RangeText>{c.to}</RangeText> : c.to}
                    </td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>

        {removed.length > 0 && bot.metrics.openPositions > 0 && (
          <p className="text-[12.5px] text-muted-foreground">
            Positions already held in removed markets stay with the bot until they are closed or resolved.
          </p>
        )}
        {stillBreached && (
          <Banner tone="warn">Stop-loss is still met with these limits — the bot won't be able to resume.</Banner>
        )}

        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" disabled={pending}>
              Back to editing
            </Button>
          </DialogClose>
          <Button type="button" onClick={onConfirm} disabled={pending}>
            {pending && <Loader2 className="size-3.5 animate-spin" />}
            Save changes
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
