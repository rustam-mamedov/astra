import { Power } from "lucide-react";
import { useState } from "react";
import { api } from "@/api";
import { Banner } from "@/components/banner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { useSystemState } from "@/hooks/queries";
import { useAction } from "@/hooks/mutations";
import { formatTime } from "@/lib/format";
import { qk } from "@/lib/query";

export const KILL_SWITCH_BANNER_ID = "kill-switch-banner";

/** Top-bar button: activates with confirmation; while active, scrolls to the banner instead. */
export function KillSwitchButton() {
  const { data: system } = useSystemState();
  const [open, setOpen] = useState(false);
  const [closePositions, setClosePositions] = useState(false);

  const activate = useAction({
    fn: (close: boolean) => api.system.activateKillSwitch({ closePositions: close }),
    success: (r, close) => {
      const touched = close ? `${r.stopped} bots stopping` : `${r.paused} bots paused`;
      return r.skipped > 0
        ? `Kill switch activated — ${touched}, ${r.skipped} may still have open orders or positions`
        : `Kill switch activated — ${touched}`;
    },
    onSuccess: (_r, _v, client) => {
      void client.invalidateQueries({ queryKey: qk.system });
    },
  });

  if (system?.killSwitch) {
    return (
      <Button
        variant="danger"
        onClick={() =>
          document.getElementById(KILL_SWITCH_BANNER_ID)?.scrollIntoView({ behavior: "smooth", block: "center" })
        }
      >
        <Power className="size-3.5" />
        Kill switch active
      </Button>
    );
  }

  return (
    <>
      <Button variant="destructive" onClick={() => setOpen(true)} disabled={!system}>
        <Power className="size-3.5" />
        Kill switch
      </Button>
      <ConfirmDialog
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) setClosePositions(false);
        }}
        title="Activate kill switch?"
        description={
          closePositions
            ? "Every running, paused and errored bot cancels its orders and sells all positions at market. Bots on accounts that can't trade are halted, but keep their positions."
            : "Cancels all open bot orders and pauses every running bot. Positions are kept. Manual orders on your accounts are not touched."
        }
        confirmLabel={closePositions ? "Stop all & close positions" : "Pause all bots"}
        onConfirm={() => activate.mutateAsync(closePositions)}
      >
        <Label className="flex cursor-pointer items-center gap-2.5 rounded-[10px] border border-line p-3 text-[13px] font-normal">
          <Checkbox checked={closePositions} onCheckedChange={(v) => setClosePositions(v === true)} />
          Also close all positions
        </Label>
        <p className="text-[12.5px] text-muted-foreground">
          The kill switch stays active until you dismiss it. Bots are not restarted automatically.
        </p>
      </ConfirmDialog>
    </>
  );
}

/** Red banner under the top bar on every page while the kill switch is active. */
export function KillSwitchBanner() {
  const { data: system } = useSystemState();
  const dismiss = useAction({
    fn: () => api.system.dismissKillSwitch(),
    success: "Kill switch dismissed — start bots manually",
    onSuccess: (_r, _v, client) => {
      void client.invalidateQueries({ queryKey: qk.system });
    },
  });
  const ks = system?.killSwitch;
  if (!ks) return null;
  return (
    <Banner
      id={KILL_SWITCH_BANNER_ID}
      tone="loss"
      icon="power"
      title={`Kill switch activated at ${formatTime(ks.activatedAt)}`}
      action={
        <Button variant="outline" size="sm" onClick={() => dismiss.mutate()} disabled={dismiss.isPending}>
          Dismiss
        </Button>
      }
    >
      {ks.closePositions
        ? "bots stopped and positions closed. Start them manually."
        : "running bots paused. Start them manually."}
    </Banner>
  );
}
