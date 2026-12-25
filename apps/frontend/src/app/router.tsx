import { createBrowserRouter } from "react-router";
import { LoginPage } from "@/features/auth/login-page";
import { AppShell } from "./layout/app-shell";
import type { RouteHandle } from "./layout/top-bar";
import { AccountCrumb, BotCrumb, CompareCrumb, ConnectAccountCrumb, NewBotCrumb, StrategyCrumb } from "./crumbs";
import { AppError, NotFoundPage, RouteError } from "./not-found";
import { RequireAuth } from "./require-auth";

const h = (handle: RouteHandle) => handle;

/** Routes. Data is loaded by TanStack Query inside pages — no loaders/actions. */
export const router = createBrowserRouter([
  {
    // Last-resort boundary for the shell and the login screen; pages have their own (RouteError).
    ErrorBoundary: AppError,
    children: [
      { path: "/login", Component: LoginPage },
      {
        Component: RequireAuth,
        // First load of a lazy route: keep the app background until the chunk arrives.
        HydrateFallback: () => <div className="h-screen bg-background" />,
        children: [
          {
            Component: AppShell,
            children: [
              {
                // Pathless layout route: errors render inside the shell, keeping sidebar and top bar.
                ErrorBoundary: RouteError,
                children: [
                  {
                    index: true,
                    handle: h({ title: "Overview" }),
                    lazy: () =>
                      import("@/features/overview/overview-page").then((m) => ({
                        Component: m.OverviewPage,
                      })),
                  },
                  {
                    path: "bots",
                    handle: h({ title: "Bots" }),
                    lazy: () => import("@/features/bots/bots-page").then((m) => ({ Component: m.BotsPage })),
                  },
                  {
                    path: "bots/new",
                    handle: h({ title: "Bots", to: "/bots", Crumb: NewBotCrumb }),
                    lazy: () =>
                      import("@/features/bots/new-bot-page").then((m) => ({
                        Component: m.NewBotPage,
                      })),
                  },
                  {
                    path: "bots/:id",
                    handle: h({ title: "Bots", to: "/bots", Crumb: BotCrumb }),
                    lazy: () => import("@/features/bots/bot-page").then((m) => ({ Component: m.BotPage })),
                  },
                  {
                    path: "leaderboard",
                    handle: h({ title: "Leaderboard" }),
                    lazy: () =>
                      import("@/features/leaderboard/leaderboard-page").then((m) => ({
                        Component: m.LeaderboardPage,
                      })),
                  },
                  {
                    path: "leaderboard/compare",
                    handle: h({ title: "Leaderboard", to: "/leaderboard", Crumb: CompareCrumb }),
                    lazy: () =>
                      import("@/features/leaderboard/compare-page").then((m) => ({
                        Component: m.ComparePage,
                      })),
                  },
                  {
                    path: "strategies",
                    handle: h({ title: "Strategies" }),
                    lazy: () =>
                      import("@/features/strategies/strategies-page").then((m) => ({
                        Component: m.StrategiesPage,
                      })),
                  },
                  {
                    path: "strategies/:id",
                    handle: h({ title: "Strategies", to: "/strategies", Crumb: StrategyCrumb }),
                    lazy: () =>
                      import("@/features/strategies/strategy-page").then((m) => ({
                        Component: m.StrategyPage,
                      })),
                  },
                  {
                    path: "accounts",
                    handle: h({ title: "Accounts" }),
                    lazy: () =>
                      import("@/features/accounts/accounts-page").then((m) => ({
                        Component: m.AccountsPage,
                      })),
                  },
                  {
                    path: "accounts/new",
                    handle: h({ title: "Accounts", to: "/accounts", Crumb: ConnectAccountCrumb }),
                    lazy: () =>
                      import("@/features/accounts/connect-account-page").then((m) => ({
                        Component: m.ConnectAccountPage,
                      })),
                  },
                  {
                    path: "accounts/:id",
                    handle: h({ title: "Accounts", to: "/accounts", Crumb: AccountCrumb }),
                    lazy: () =>
                      import("@/features/accounts/account-page").then((m) => ({
                        Component: m.AccountPage,
                      })),
                  },
                  {
                    path: "settings",
                    handle: h({ title: "Settings" }),
                    lazy: () =>
                      import("@/features/settings/settings-page").then((m) => ({
                        Component: m.SettingsPage,
                      })),
                  },
                  { path: "*", handle: h({ title: "Not found" }), Component: NotFoundPage },
                ],
              },
            ],
          },
        ],
      },
    ],
  },
]);
