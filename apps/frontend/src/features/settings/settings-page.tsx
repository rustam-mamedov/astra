import { LogOut, Moon, RotateCcw, Sun } from "lucide-react";
import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
import { useLocation } from "react-router";
import { api } from "@/api";
import { isMockMode } from "@/app/config";
import { Card, CardBody, CardHeader } from "@/components/card";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Segmented } from "@/components/segmented";
import { ConnectionPill, Pill } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useSystemState } from "@/hooks/queries";
import { errorMessage, useAction } from "@/hooks/mutations";
import { formatFullDateTime, formatTime } from "@/lib/format";
import { qk } from "@/lib/query";
import { cn } from "@/lib/utils";
import type { DemoScenario } from "@/mock/seed/scenario";
import { useConnectionStore } from "@/stores/connection";
import { useDevToolsStore } from "@/stores/devtools";
import { useLogout } from "@/features/auth/use-logout";
import { useSessionStore } from "@/stores/session";
import { useUiStore, type Theme } from "@/stores/ui";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { RiskDefaultsForm } from "./risk-defaults-form";

/** Mock mode only: the panel drives the in-browser mock backend, a chunk an `http` build never loads. */
const DevToolsPanel =
  import.meta.env.VITE_API_MODE !== "http"
    ? lazy(() => import("./devtools-panel").then((m) => ({ default: m.DevToolsPanel })))
    : () => null;

const ALL_SECTIONS = [
  { id: "profile", label: "Profile" },
  { id: "risk-limits", label: "Default risk limits" },
  { id: "appearance", label: "Appearance" },
  { id: "kill-switch", label: "Kill switch" },
  { id: "demo-data", label: "Demo data", mockOnly: true },
  { id: "developer-tools", label: "Developer tools", mockOnly: true },
] as const;
/** Demo data and Developer tools drive the in-browser mock backend; the real backend has neither. */
const SECTIONS = ALL_SECTIONS.filter((s) => isMockMode || !("mockOnly" in s));

/** Global settings — `/settings`. */
export function SettingsPage() {
  const active = useActiveSection();
  return (
    <div className="grid grid-cols-[180px_minmax(0,1fr)] items-start gap-8">
      <nav aria-label="Settings sections" className="sticky top-0 flex flex-col gap-0.5 pt-1">
        {SECTIONS.map((s) => (
          <a
            key={s.id}
            href={`#${s.id}`}
            onClick={(e) => {
              e.preventDefault();
              document.getElementById(s.id)?.scrollIntoView({ behavior: "smooth", block: "start" });
              history.replaceState(null, "", `#${s.id}`);
            }}
            className={cn(
              "rounded-md px-2.5 py-1.5 text-[13px] text-muted-foreground transition-colors hover:bg-hover hover:text-foreground",
              active === s.id && "bg-nav-active font-medium text-foreground",
            )}
          >
            {s.label}
          </a>
        ))}
      </nav>
      <div className="flex max-w-[880px] flex-col gap-5">
        <ProfileSection />
        <Section id="risk-limits">
          <CardHeader title="Default risk limits" meta="Prefilled in the Risk step when you create a bot" />
          <div className="border-t border-line">
            <RiskDefaultsForm />
          </div>
        </Section>
        <AppearanceSection />
        <KillSwitchSection />
        {isMockMode && (
          <>
            <DemoDataSection />
            <Section id="developer-tools">
              <CardHeader
                title="Developer tools"
                meta="Demo mode only — also available from the wrench button in the corner"
              />
              <CardBody className="border-t border-line pb-1">
                <Suspense fallback={<Skeleton className="h-40" />}>
                  <DevToolsPanel wide />
                </Suspense>
              </CardBody>
            </Section>
          </>
        )}
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------- helpers */

function Section({ id, children }: { id: string; children: ReactNode }) {
  return (
    <Card id={id} className="scroll-mt-5">
      {children}
    </Card>
  );
}

/** Highlights the sub-nav item for the section at the top of the scroll area; honours `#hash` on entry. */
function useActiveSection(): string {
  const { hash } = useLocation();
  const [active, setActive] = useState<string>(SECTIONS[0]!.id);

  useEffect(() => {
    const id = hash.slice(1);
    if (!id) return;
    // Wait a frame so lazily rendered cards have their final layout.
    const raf = requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "start" }));
    return () => cancelAnimationFrame(raf);
  }, [hash]);

  useEffect(() => {
    const root = document.getElementById("main");
    if (!root) return;
    // The section whose top has passed ~120px below the scroll area's top is active; at the very bottom
    // the last section wins (short trailing sections can never reach the top).
    const update = () => {
      const top = root.getBoundingClientRect().top + 120;
      let current: string = SECTIONS[0]!.id;
      for (const s of SECTIONS) {
        const el = document.getElementById(s.id);
        if (el && el.getBoundingClientRect().top <= top) current = s.id;
      }
      if (root.scrollTop + root.clientHeight >= root.scrollHeight - 4) current = SECTIONS[SECTIONS.length - 1].id;
      setActive(current);
    };
    update();
    root.addEventListener("scroll", update, { passive: true });
    return () => root.removeEventListener("scroll", update);
  }, []);

  return active;
}

function SettingRow({
  label,
  description,
  children,
  className,
}: {
  label: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center gap-6 px-[18px] py-4", className)}>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{label}</div>
        {description && <div className="mt-0.5 text-[12.5px] leading-relaxed text-muted-foreground">{description}</div>}
      </div>
      {children && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </div>
  );
}

/* ---------------------------------------------------------------- sections */

function ProfileSection() {
  const username = useSessionStore((s) => s.username) ?? "";
  const logout = useLogout();
  return (
    <Section id="profile">
      <CardHeader title="Profile" />
      <div className="border-t border-line">
        <SettingRow
          label={
            <span className="flex items-center gap-2.5">
              <span className="flex size-7 items-center justify-center rounded-full bg-seg-on text-[12px] font-semibold uppercase">
                {username.slice(0, 1)}
              </span>
              {username}
            </span>
          }
          description={
            isMockMode
              ? "Demo mode: a single user, with the credentials from the app config."
              : "Single-user app. The password is set on the server."
          }
        >
          <Button variant="outline" onClick={logout}>
            <LogOut className="size-3.5" />
            Log out
          </Button>
        </SettingRow>
      </div>
    </Section>
  );
}

const THEMES = [
  {
    value: "dark",
    label: (
      <span className="flex items-center gap-1.5">
        <Moon className="size-3.5" strokeWidth={1.75} /> Dark
      </span>
    ),
  },
  {
    value: "light",
    label: (
      <span className="flex items-center gap-1.5">
        <Sun className="size-3.5" strokeWidth={1.75} /> Light
      </span>
    ),
  },
] as const satisfies readonly { value: Theme; label: ReactNode }[];

function AppearanceSection() {
  const theme = useUiStore((s) => s.theme);
  const setTheme = useUiStore((s) => s.setTheme);
  return (
    <Section id="appearance">
      <CardHeader title="Appearance" />
      <div className="border-t border-line">
        <SettingRow label="Theme" description="Dark is the default. Saved in this browser.">
          <Segmented aria-label="Theme" size="md" value={theme} onChange={setTheme} options={THEMES} />
        </SettingRow>
      </div>
    </Section>
  );
}

function KillSwitchSection() {
  const { data: system, isPending } = useSystemState();
  const connection = useConnectionStore((s) => s.state);
  const ks = system?.killSwitch;
  const dismiss = useAction({
    fn: () => api.system.dismissKillSwitch(),
    success: "Kill switch dismissed — start bots manually",
    onSuccess: (_r, _v, client) => {
      void client.invalidateQueries({ queryKey: qk.system });
    },
  });

  return (
    <Section id="kill-switch">
      <CardHeader
        title="Kill switch"
        right={
          isPending ? (
            <Skeleton className="h-[22px] w-20 rounded-full" />
          ) : !system ? (
            <Pill tone="warn">Unknown</Pill>
          ) : ks ? (
            <Pill tone="loss">Active</Pill>
          ) : (
            <Pill tone="neutral" dot="ring">
              Inactive
            </Pill>
          )
        }
      />
      <div className="border-t border-line">
        {ks && (
          <SettingRow
            label={`Activated at ${formatTime(ks.activatedAt)}`}
            description={
              <>
                {formatFullDateTime(ks.activatedAt)} ·{" "}
                {ks.closePositions ? "bots stopped and positions closed" : "running bots paused, positions kept"}.
                Dismissing does not restart any bot.
              </>
            }
          >
            <Button variant="outline" onClick={() => dismiss.mutate()} disabled={dismiss.isPending}>
              {dismiss.isPending ? "Dismissing…" : "Dismiss"}
            </Button>
          </SettingRow>
        )}
        <div
          className={cn(
            "grid grid-cols-2 gap-6 px-[18px] py-4 text-[12.5px] leading-relaxed",
            ks && "border-t border-line",
          )}
        >
          <div>
            <div className="mb-1 text-[13px] font-medium text-foreground">Default</div>
            <p className="text-muted-foreground">
              Cancels every open bot order and pauses all running bots with reason <em>kill switch</em>. Manual orders
              on your accounts are not touched; orders on accounts in Error can’t be cancelled and stay with a warning.
            </p>
          </div>
          <div>
            <div className="mb-1 text-[13px] font-medium text-foreground">Also close all positions</div>
            <p className="text-muted-foreground">
              Running, paused and errored bots go to stopping → stopped and sell their positions. Bots on accounts that
              can’t trade are halted, keep their positions and are reported.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-6 border-t border-line px-[18px] py-3 text-[12.5px] text-muted-foreground">
          <p className="min-w-0 flex-1 leading-relaxed">
            Activate it with the <span className="font-medium text-loss-text">Kill switch</span> button in the top bar.
            While active, a banner stays on every page and starting a bot needs an extra confirmation.
          </p>
          <span className="flex shrink-0 items-center gap-2">
            Real-time
            <ConnectionPill state={connection} />
          </span>
        </div>
      </div>
    </Section>
  );
}

const SCENARIO_OPTIONS = [
  { value: "healthy", label: "Healthy" },
  { value: "incidents", label: "With incidents" },
] as const satisfies readonly { value: DemoScenario; label: string }[];

function DemoDataSection() {
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const scenario = useDevToolsStore((s) => s.scenario);
  const setScenario = useDevToolsStore((s) => s.setScenario);

  const reset = async () => {
    try {
      if (import.meta.env.VITE_API_MODE !== "http") {
        const { resetDemoData } = await import("@/mock/devtools");
        await resetDemoData();
      }
      await client.invalidateQueries();
      toast.success("Demo data reset to the initial seed");
    } catch (err) {
      toast.error(errorMessage(err));
      throw err;
    }
  };

  return (
    <Section id="demo-data">
      <CardHeader title="Demo data" meta="Demo mode only" />
      <div className="border-t border-line">
        <SettingRow
          label="Starting state"
          description="With incidents: rejected credentials, missing approvals and a balance mismatch. Applies at the next reset."
        >
          <Segmented
            aria-label="Starting state of the demo data"
            size="md"
            value={scenario}
            onChange={setScenario}
            options={SCENARIO_OPTIONS}
          />
        </SettingRow>
        <SettingRow
          label="Reset demo data"
          description="Deletes the saved snapshot (accounts, bots, markets, history, logs, notifications) and regenerates everything from the fixed seed."
        >
          <Button variant="destructive" onClick={() => setOpen(true)}>
            <RotateCcw className="size-3.5" />
            Reset demo data
          </Button>
        </SettingRow>
      </div>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Reset demo data?"
        description="Everything you changed in this demo — new accounts and bots, trades, logs, notifications and settings — is replaced by the initial demo data. This can’t be undone."
        confirmLabel="Reset demo data"
        onConfirm={reset}
      />
    </Section>
  );
}
