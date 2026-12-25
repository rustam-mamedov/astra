import { CONNECTION_STEP_LABELS, CONNECTION_STEPS, type ConnectionStep, type ConnectionStepState } from "@astra/shared";
import { AlertTriangle, Check, Loader2, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { STEP_COPY } from "./connection";

export type StepStatus = { state: ConnectionStepState; message?: string };
export type StepMap = Partial<Record<ConnectionStep, StepStatus>>;

function StepIcon({ state }: { state: ConnectionStepState }) {
  const cls = "size-3.5";
  return (
    <span
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full",
        state === "ok" && "bg-gain-tint text-gain",
        state === "warning" && "bg-warn-tint text-warn",
        state === "error" && "bg-loss-tint text-loss-text",
        state === "running" && "text-info",
        state === "pending" && "text-tertiary",
      )}
    >
      {state === "ok" && <Check className={cls} strokeWidth={2.25} />}
      {state === "warning" && <AlertTriangle className="size-3" strokeWidth={2} />}
      {state === "error" && <X className={cls} strokeWidth={2.25} />}
      {state === "running" && <Loader2 className={cn(cls, "animate-spin")} strokeWidth={2} />}
      {state === "pending" && <span className="size-2 rounded-full shadow-[inset_0_0_0_1.5px_currentColor]" />}
    </span>
  );
}

/** The five-step check — spinner → ✓ / ✗ per step with a message and a fix hint. */
export function ConnectionSteps({ steps, dimmed = false }: { steps: StepMap; dimmed?: boolean }) {
  const failed = CONNECTION_STEPS.some((s) => steps[s]?.state === "error");
  return (
    <ol className={cn("grid gap-0.5", dimmed && "opacity-55")} aria-label="Connection check">
      {CONNECTION_STEPS.map((step, i) => {
        const st = steps[step] ?? { state: "pending" as const };
        const skipped = failed && st.state === "pending";
        const showFix = st.state === "error" || st.state === "warning";
        return (
          <li
            key={step}
            className="flex gap-3 rounded-lg px-2 py-2"
            aria-live={st.state === "running" ? "polite" : undefined}
          >
            <div className="flex flex-col items-center pt-px">
              <StepIcon state={st.state} />
              {i < CONNECTION_STEPS.length - 1 && <span className="mt-1 w-px flex-1 bg-line" />}
            </div>
            <div className="min-w-0 flex-1 pb-0.5">
              <div className="flex items-baseline gap-2">
                <span
                  className={cn(
                    "text-[13px] font-medium",
                    st.state === "pending" ? "text-muted-foreground" : "text-foreground",
                  )}
                >
                  {CONNECTION_STEP_LABELS[step]}
                </span>
                {skipped && <span className="text-[12px] text-tertiary">Skipped</span>}
                {st.state === "running" && <span className="text-[12px] text-info">Checking…</span>}
              </div>
              <div
                className={cn(
                  "mt-0.5 text-[12.5px] leading-snug",
                  st.state === "error"
                    ? "text-loss-text"
                    : st.state === "warning"
                      ? "text-warn"
                      : st.state === "ok"
                        ? "text-text-2"
                        : "text-muted-foreground",
                )}
              >
                {st.message ?? STEP_COPY[step].checks}
              </div>
              {showFix && (
                <div className="mt-1 text-[12px] leading-snug text-muted-foreground">{STEP_COPY[step].fix}</div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
