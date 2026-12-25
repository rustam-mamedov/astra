import type { StopLoss } from "@astra/shared";
import { useRef } from "react";
import { Switch } from "@/components/ui/switch";
import { DEFAULT_STOP_LOSS, validStopLoss } from "@/lib/risk-form";

/** What a bot without a stop-loss does (DEC-059), for the risk forms' "off" state. */
export const STOP_LOSS_OFF_TEXT = "Off — the bot keeps trading through any loss, down to its whole budget.";

/**
 * On / off switch of a risk form's stop-loss (DEC-059): off is `null`; on restores the limit last switched off here,
 * else `fallback`, so toggling around doesn't lose an edit. A limit that isn't valid is not restored: off hid its error.
 */
export function StopLossSwitch({
  id,
  value,
  onChange,
  fallback = DEFAULT_STOP_LOSS,
  disabled,
}: {
  id?: string;
  value: StopLoss | null;
  onChange: (value: StopLoss | null) => void;
  fallback?: StopLoss;
  disabled?: boolean;
}) {
  const last = useRef<StopLoss | null>(null);
  const toggle = (on: boolean) => {
    if (on) onChange(last.current && validStopLoss(last.current) ? last.current : fallback);
    else {
      last.current = value;
      onChange(null);
    }
  };
  return (
    <Switch id={id} checked={value !== null} onCheckedChange={toggle} disabled={disabled} aria-label="Stop-loss" />
  );
}
