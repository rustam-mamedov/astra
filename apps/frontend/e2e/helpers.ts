import { expect, test, type BrowserContext, type Page } from "@playwright/test";

/** Credentials from the environment only: never logged, never written into a report or trace. */
export function credentials(user: string, pass: string): { username: string; password: string } {
  const username = process.env[user];
  const password = process.env[pass];
  if (!username || !password) throw new Error(`${user} / ${pass} are not set`);
  return { username, password };
}

/**
 * Signs in through the login form. The api allows 5 attempts per minute per IP and the whole sim run (the
 * stack's seeding included) can make more within one minute: on "Too many login attempts" wait for the window to pass
 * and submit again, extending the test's timeout by the wait.
 */
export async function signIn(page: Page, c: { username: string; password: string }): Promise<void> {
  await page.goto("/login");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await page.getByLabel("Username").fill(c.username);
  await page.getByLabel("Password").fill(c.password);
  const deadline = Date.now() + 75_000;
  for (;;) {
    const login = page.waitForResponse((r) => r.url().includes("/auth/login") && r.request().method() === "POST");
    await page.getByRole("button", { name: "Sign in" }).click();
    if ((await login).status() !== 429 || Date.now() > deadline) break;
    await expect(page.getByRole("alert")).toContainText("Too many login attempts");
    test.info().setTimeout(test.info().timeout + 10_000);
    await page.waitForTimeout(10_000);
  }
  await expect(page.getByRole("button", { name: "User menu" })).toBeVisible();
}

type Session = Awaited<ReturnType<BrowserContext["storageState"]>>;
/** Kept per worker process, so every spec file the worker runs shares it (a failed test restarts the worker). */
let shared: Session | undefined;

/**
 * One UI sign-in per worker instead of one per test or per file: the 5 login attempts a minute are shared by
 * the stack's seeding, every spec's session and the login scenario. The first caller signs in; later ones get the
 * same session (cookie + persisted username). A test using it must not sign out.
 */
export async function useSharedSession(page: Page, c: { username: string; password: string }): Promise<void> {
  if (!shared) {
    await signIn(page, c);
    shared = await page.context().storageState();
    return;
  }
  await page.context().addCookies(shared.cookies);
  const storage = shared.origins.flatMap((o) => o.localStorage);
  await page.addInitScript((items) => {
    const store = (globalThis as unknown as { localStorage: { setItem: (k: string, v: string) => void } }).localStorage;
    for (const { name, value } of items) store.setItem(name, value);
  }, storage);
}

/**
 * Name matcher for the Spread Market Maker market that has a book in sim. The replay fixture carries one of the
 * strategy's markets, the first Yes/No one of its list (`apps/backend/src/scripts/sim-fixture-identities.ts`), and the
 * stack seeds its Spread MM bots on it. Needs a signed-in page.
 */
export async function replayedMarket(page: Page): Promise<RegExp> {
  const response = await page.request.get("/api/v1/strategies", { headers: { "x-astra-client": "web" } });
  const strategies = (await response.json()) as {
    strategy: { id: string; markets: { kind: string; title: string; outcomes?: string[] }[] };
  }[];
  const market = strategies
    .find((s) => s.strategy.id === "spread-market-maker")
    ?.strategy.markets.find((m) => m.kind === "market" && m.outcomes?.[0] === "Yes");
  if (!market) throw new Error("the Spread Market Maker lists no Yes/No market");
  return new RegExp(market.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
}

export async function signOut(page: Page): Promise<void> {
  await page.getByRole("button", { name: "User menu" }).click();
  await page.getByRole("menuitem", { name: "Log out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
}

/** Page title in the top bar (the route's `handle.title`). */
export async function expectTitle(page: Page, title: string): Promise<void> {
  await expect(page.locator("header h1").first()).toHaveText(title);
}

/** Nothing on the page reports a failed query or a crashed route. */
export async function expectNoErrors(page: Page): Promise<void> {
  await expect(page.getByText(/Couldn't load|Something went wrong|This page couldn't load/)).toHaveCount(0);
}

/**
 * Watches the socket.io handshake of the realtime namespace (`/rt`) and counts the events the server pushes on it
 * (Engine.IO message packets, `42/rt,…`). Attach before the page connects.
 */
export function watchRealtime(page: Page): {
  connected: () => boolean;
  events: () => number;
  names: () => Set<string>;
} {
  let connected = false;
  let events = 0;
  const names = new Set<string>();
  page.on("websocket", (ws) => {
    if (!ws.url().includes("/socket.io/")) return;
    ws.on("framereceived", ({ payload }) => {
      const text = typeof payload === "string" ? payload : payload.toString("utf8");
      if (text.startsWith("40/rt,")) connected = true; // the namespace accepted the session
      const m = /^42\/rt,(?:\d+)?\["([^"]+)"/.exec(text);
      if (!m) return;
      events++;
      names.add(m[1]!);
    });
  });
  return { connected: () => connected, events: () => events, names: () => names };
}
