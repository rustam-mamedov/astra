import { Wrench } from "lucide-react";
import { useEffect } from "react";
import { Link, useLocation } from "react-router";
import { Hint } from "@/components/hint";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn, IS_MAC } from "@/lib/utils";
import { useConnectionStore } from "@/stores/connection";
import { useDevToolsStore } from "@/stores/devtools";
import { DevToolsPanel } from "./devtools-panel";

const SHORTCUT_LABEL = IS_MAC ? "⌘." : "Ctrl+.";

/**
 * Floating Developer tools entry (demo mode only): quiet button bottom-right on every app page,
 * opens the same panel as Settings → Developer tools. Toggle with ⌘. / Ctrl+.
 */
export function DevToolsFab() {
  const { pathname } = useLocation();
  const open = useDevToolsStore((s) => s.panelOpen);
  const setOpen = useDevToolsStore((s) => s.setPanelOpen);
  const connection = useConnectionStore((s) => s.state);
  const simulatorPaused = useDevToolsStore((s) => s.simulatorPaused);
  const failNextAction = useDevToolsStore((s) => s.failNextAction);
  const hidden = pathname === "/login";

  useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "." && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setOpen(!useDevToolsStore.getState().panelOpen);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hidden, setOpen]);

  if (hidden) return null;

  // A dot on the button reminds that the demo is running in a non-default simulated state.
  const tampered = connection !== "live" || simulatorPaused || failNextAction;

  return (
    <>
      <Hint content={`Developer tools (${SHORTCUT_LABEL})`} side="left">
        <button
          type="button"
          aria-label="Developer tools"
          onClick={() => setOpen(true)}
          className={cn(
            "fixed right-5 bottom-5 z-40 flex size-9 items-center justify-center rounded-full border border-line-strong bg-card text-muted-foreground shadow-sm transition-colors outline-none hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50",
            open && "invisible",
          )}
        >
          <Wrench className="size-4" strokeWidth={1.75} />
          {tampered && <span className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-warn" />}
        </button>
      </Hint>
      {/* Non-modal: the page stays visible (no dimming) so triggered effects can be watched live. */}
      <Sheet open={open} onOpenChange={setOpen} modal={false}>
        <SheetContent side="right" className="w-[400px] gap-0 border-line-strong bg-panel sm:max-w-[400px]">
          <SheetHeader className="border-b border-line px-5 py-4">
            <SheetTitle className="flex items-center gap-2 text-[14px]">
              <Wrench className="size-3.5 text-muted-foreground" strokeWidth={1.75} />
              Developer tools
            </SheetTitle>
            <SheetDescription className="text-[12px]">
              Demo mode only. Simulates real-time conditions and events.{" "}
              <kbd className="rounded border border-line px-1 font-mono text-[11px]">{SHORTCUT_LABEL}</kbd> toggles this
              panel.
            </SheetDescription>
          </SheetHeader>
          <div className="min-h-0 flex-1 overflow-y-auto px-5">
            <DevToolsPanel />
          </div>
          <div className="border-t border-line px-5 py-3 text-[12px] text-muted-foreground">
            Reset demo data and default risk limits live in{" "}
            <Link to="/settings#demo-data" onClick={() => setOpen(false)} className="text-foreground hover:underline">
              Settings
            </Link>
            .
          </div>
        </SheetContent>
      </Sheet>
    </>
  );
}
