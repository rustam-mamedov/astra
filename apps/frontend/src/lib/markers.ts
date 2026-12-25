import { STATUS_REASON_LABELS, type BotMarker } from "@astra/shared";
import type { ChartMarker, MarkerKind } from "@/components/charts/equity-chart";
import { formatMoney } from "@/lib/format";

interface Described {
  kind: MarkerKind;
  verb: string;
  detail?: string;
}

function describe(m: BotMarker): Described | null {
  const reason = m.reason ? STATUS_REASON_LABELS[m.reason] : undefined;
  switch (m.kind) {
    case "started":
      return { kind: "start", verb: "started" };
    case "resumed":
      return { kind: "start", verb: "resumed" };
    case "restart_resumed":
      return { kind: "start", verb: "resumed", detail: "Platform restart" };
    // A stop-loss emits `stop_loss` plus a paused / stopped event with reason stop_loss: one marker, from `stop_loss`.
    case "paused":
      return m.reason === "stop_loss" ? null : { kind: "pause", verb: "paused", detail: reason };
    case "stopped":
      return m.reason === "stop_loss" ? null : { kind: "stop", verb: "stopped", detail: reason };
    case "stop_loss":
      return { kind: "stop_loss", verb: "stop-loss triggered" };
    case "top_up":
      return { kind: "top_up", verb: "top up", detail: m.amount ? formatMoney(m.amount, { sign: true }) : undefined };
    case "withdraw":
      return { kind: "withdraw", verb: "withdraw", detail: m.amount ? formatMoney(m.amount) : undefined };
    case "config":
      return { kind: "config", verb: "settings changed" };
    case "error":
      return { kind: "error", verb: "error" };
  }
}

/**
 * Chart marker for a structured bot event. `subject` starts the label: the bot name on the
 * aggregated chart, "Bot" on the bot page.
 */
export function eventMarker(m: BotMarker, subject: string): ChartMarker | null {
  const d = describe(m);
  if (!d) return null;
  return { id: m.id, ts: Date.parse(m.ts), kind: d.kind, label: `${subject} ${d.verb}`, detail: d.detail };
}
