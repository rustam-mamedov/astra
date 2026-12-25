import type { Scope } from "@astra/shared";
import { FlaskConical, Plus } from "lucide-react";
import { useMemo, type ReactNode } from "react";
import { Link } from "react-router";
import { Card } from "@/components/card";
import { EmptyState } from "@/components/empty-state";
import { Segmented } from "@/components/segmented";
import { PaperBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { useAccounts, useBots, usePaperEnabled } from "@/hooks/queries";
import { CREATE_PAPER_PATH, scopeSwitchState } from "@/lib/paper";
import { useScope } from "@/lib/scope";

/*
 * Live | Paper scope of the aggregate pages (Overview, Leaderboard, Strategies, strategy page).
 * The scope lives in `?scope=` only; while the switch is hidden (paper off and no paper data) it is Live.
 */

export interface PageScope {
  scope: Scope;
  setScope: (s: Scope) => void;
  state: "on" | "off" | "hidden";
  /** Some paper account exists (paper-scope empty state otherwise). */
  hasPaperAccounts: boolean;
}

export function usePageScope(): PageScope {
  const [raw, setScope] = useScope();
  const paperEnabled = usePaperEnabled();
  const { data: accounts } = useAccounts();
  const { data: bots } = useBots();
  const hasPaperAccounts = useMemo(() => (accounts ?? []).some((a) => a.kind === "paper" && !a.deleted), [accounts]);
  const hasPaperBots = useMemo(() => (bots ?? []).some((b) => b.mode === "paper"), [bots]);
  const state = scopeSwitchState(paperEnabled, hasPaperAccounts || hasPaperBots);
  return { scope: state === "hidden" ? "live" : raw, setScope, state, hasPaperAccounts };
}

const OPTIONS = [
  { value: "live", label: "Live" },
  { value: "paper", label: "Paper" },
] as const;

export function ScopeSwitch({ page, className }: { page: PageScope; className?: string }) {
  if (page.state === "hidden") return null;
  return (
    <span className="inline-flex items-center gap-2.5">
      <Segmented
        aria-label="Live or paper"
        value={page.scope}
        onChange={page.setScope}
        options={OPTIONS}
        className={className}
      />
      {page.state === "off" && <span className="text-[12.5px] text-muted-foreground">Paper trading is turned off</span>}
    </span>
  );
}

/** Tinted PAPER tag for headings and KPI labels in paper scope; nothing in live scope. */
export function ScopeTag({ scope }: { scope: Scope }) {
  return scope === "paper" ? <PaperBadge size="sm" /> : null;
}

/** A KPI label with the scope tag. */
export function scopedLabel(label: ReactNode, scope: Scope): ReactNode {
  if (scope !== "paper") return label;
  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
      {label}
      <PaperBadge size="sm" />
    </span>
  );
}

/** Page toolbar: the switch on the left, the paper note next to it, `right` on the right. */
export function ScopeBar({ page, left, right }: { page: PageScope; left?: ReactNode; right?: ReactNode }) {
  if (page.state === "hidden" && left === undefined && right === undefined) return null;
  return (
    <div className="flex min-h-7 items-center gap-3">
      <ScopeSwitch page={page} />
      {left !== undefined && page.state !== "hidden" && <div className="h-5 w-px bg-line" />}
      {left}
      {page.scope === "paper" && (
        <span className="inline-flex items-center gap-2 text-[13px] text-muted-foreground">
          <PaperBadge size="sm" />
          Virtual money on live prices
        </span>
      )}
      {right !== undefined && <div className="ml-auto flex items-center gap-2">{right}</div>}
    </div>
  );
}

/** "No paper accounts yet — Create paper account". */
export function PaperScopeEmpty({ enabled, children }: { enabled: boolean; children?: ReactNode }) {
  return (
    <Card>
      <EmptyState
        icon={FlaskConical}
        title="No paper accounts yet"
        description={
          enabled
            ? "Create a paper account to run bots with virtual money on live Polymarket prices."
            : "Paper trading is turned off."
        }
        action={
          enabled ? (
            <Button asChild>
              <Link to={CREATE_PAPER_PATH}>
                <Plus className="size-4" />
                Create paper account
              </Link>
            </Button>
          ) : undefined
        }
      />
      {children}
    </Card>
  );
}
