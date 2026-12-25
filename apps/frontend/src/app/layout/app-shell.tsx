import { lazy, Suspense, useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router";
import { isMockMode } from "@/app/config";
import { GroupDialogs } from "@/features/groups/dialogs";
import { KillSwitchBanner } from "./kill-switch";
import { CommandMenu } from "./command-menu";
import { Sidebar } from "./sidebar";
import { TopBar } from "./top-bar";
import { PageSkeleton } from "./page-skeleton";

// Mock mode only: a separate chunk that an `http` build never contains.
// `import.meta.env` directly: Vite folds it and an `http` build has no devtools chunk.
const DevToolsFab =
  import.meta.env.VITE_API_MODE !== "http"
    ? lazy(() => import("@/features/settings/devtools-fab").then((m) => ({ default: m.DevToolsFab })))
    : () => null;

/** Sidebar on the page background, content in an inset panel (Graphite). */
export function AppShell() {
  const [search, setSearch] = useState(false);
  const { pathname } = useLocation();
  // The inset panel scrolls, not the window: reset it on navigation.
  useEffect(() => {
    document.getElementById("main")?.scrollTo({ top: 0 });
  }, [pathname]);
  return (
    <div className="flex h-dvh min-w-[1280px] bg-background">
      <Sidebar onSearch={() => setSearch(true)} />
      <div className="my-2 mr-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-[14px] border border-line bg-panel">
        <TopBar />
        {/* `relative` keeps absolutely positioned children (hidden native inputs of Radix controls) inside this scroller;
            without it they stretch the document and the whole shell scrolls. */}
        <main id="main" className="relative min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-4 px-6 pt-5 pb-14">
            <KillSwitchBanner />
            <Suspense fallback={<PageSkeleton />}>
              <Outlet />
            </Suspense>
          </div>
        </main>
      </div>
      <CommandMenu open={search} onOpenChange={setSearch} />
      <GroupDialogs />
      {isMockMode && (
        <Suspense fallback={null}>
          <DevToolsFab />
        </Suspense>
      )}
    </div>
  );
}
