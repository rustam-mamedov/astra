import { expect, test, type Page } from "@playwright/test";
import { credentials, expectNoErrors, expectTitle, signIn, signOut, useSharedSession, watchRealtime } from "./helpers";

/**
 * Smoke against a deployed instance (`pnpm e2e:prod` with `ASTRA_URL`, `ASTRA_USERNAME`, `ASTRA_PASSWORD`), READ-ONLY: it
 * signs in, opens every page and checks that nothing failed to load, then signs out. It makes no assumption about the
 * accounts and bots that exist and never presses anything that changes one; the scope test also aborts any api write
 * and asserts there was none.
 */
const assets = new Set<string>();

async function open(page: Page, link: string, title: string): Promise<void> {
  // The sidebar comes first in the DOM; a link's name may carry a counter ("Bots 8"); Settings sits below the nav.
  await page
    .getByRole("link", { name: new RegExp(`^${link}\\b`) })
    .first()
    .click();
  await expectTitle(page, title);
  await page.waitForLoadState("networkidle");
  await expectNoErrors(page);
}

test("@prod every page loads its data from the backend", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  page.on("request", (r) => {
    if (["script", "stylesheet"].includes(r.resourceType())) assets.add(new URL(r.url()).pathname);
  });
  const api: number[] = [];
  page.on("response", (r) => {
    if (new URL(r.url()).pathname.startsWith("/api/v1/")) api.push(r.status());
  });
  const rt = watchRealtime(page);

  await signIn(page, credentials("ASTRA_USERNAME", "ASTRA_PASSWORD"));
  consoleErrors.length = 0; // the signed-out session probe (`/auth/me` → 401) before the login is expected
  await expectTitle(page, "Overview");
  await page.waitForLoadState("networkidle");
  await expectNoErrors(page);

  await open(page, "Accounts", "Accounts");
  await open(page, "Strategies", "Strategies");
  for (const name of ["Spread Market Maker", "Crypto Up/Down Momentum", "Favorite Near Resolution"]) {
    await expect(page.getByText(name, { exact: false }).first()).toBeVisible();
  }

  await open(page, "Leaderboard", "Leaderboard");

  await open(page, "Bots", "Bots");
  const bot = page.locator("main table").getByRole("link").first();
  if ((await bot.count()) > 0) {
    await bot.click();
    await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}/);
    for (const tab of [/^Positions/, /^Orders/, /^Trades/, /^Logs/, /^Budget/, /^Settings/]) {
      await page.getByRole("tab", { name: tab }).click();
      await expect(page.getByRole("tabpanel")).toBeVisible();
      await page.waitForLoadState("networkidle");
      await expectNoErrors(page);
    }
  }

  await open(page, "Settings", "Settings");

  // The realtime channel is up (socket.io over the same origin) and the build is the http one: no mock/devtools chunks.
  await expect.poll(() => rt.connected(), { timeout: 20_000 }).toBe(true);
  await expect(page.getByRole("banner").getByText("Live", { exact: true })).toBeVisible();
  expect([...assets].filter((p) => /mock|devtools/i.test(p))).toEqual([]);
  expect(api.filter((s) => s >= 500)).toEqual([]);
  expect(consoleErrors).toEqual([]);

  await signOut(page);
});

/**
 * Live | Paper scope on Overview, READ-ONLY: the switch renders and flips the URL-held scope; every `/api/v1`
 * write is aborted and recorded (none is expected — the scope is only a query parameter). Also tagged `@sim` so the
 * same read-only check runs against the sim stack (admin credentials there).
 */
test("@prod @sim Overview Live | Paper switch renders and switches without writes", async ({ page }, info) => {
  const consoleErrors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  const api: number[] = [];
  page.on("response", (r) => {
    if (new URL(r.url()).pathname.startsWith("/api/v1/")) api.push(r.status());
  });

  // Nothing may write for the whole session, the first render after the login included: a non-GET api call other than
  // the login itself is aborted and recorded.
  const writes: string[] = [];
  await page.route("**/api/v1/**", (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (["GET", "HEAD", "OPTIONS"].includes(req.method()) || (req.method() === "POST" && path === "/api/v1/auth/login"))
      return route.fallback();
    writes.push(`${req.method()} ${path}`);
    return route.abort();
  });

  // Prod: its own sign-in (and sign-out below). Sim: the worker's shared session, which the later spec files reuse, so
  // no sign-out there.
  const prod = info.project.name === "prod";
  if (prod) await signIn(page, credentials("ASTRA_USERNAME", "ASTRA_PASSWORD"));
  else {
    await useSharedSession(page, {
      username: "admin",
      password: credentials("UI_ADMIN_PASSWORD", "UI_ADMIN_PASSWORD").password,
    });
    await page.goto("/");
  }
  consoleErrors.length = 0; // the signed-out session probe (`/auth/me` → 401) before the login is expected

  await expectTitle(page, "Overview");
  await page.waitForLoadState("networkidle");
  const main = page.locator("main");
  const toggle = main.getByRole("radiogroup", { name: "Live or paper" });
  const live = toggle.getByRole("radio", { name: "Live", exact: true });
  const paper = toggle.getByRole("radio", { name: "Paper", exact: true });
  await expect(toggle).toBeVisible();
  await expect(live).toHaveAttribute("aria-checked", "true");
  await expect(main.getByText("Real balance", { exact: true })).toBeVisible();
  await expectNoErrors(page);

  await paper.click();
  await expect(page).toHaveURL(/[?&]scope=paper\b/);
  await expect(paper).toHaveAttribute("aria-checked", "true");
  // The paper note, then one of: the paper KPIs (each tagged PAPER, "Virtual cash"), "Create your first paper bot"
  // (paper accounts, no paper bot), or "No paper accounts yet".
  await expect(main.getByText(/^PAPER\s*Virtual money on live prices$/)).toBeVisible();
  const kpis = main.locator("section").filter({ hasText: /^Virtual cash/ });
  await expect(
    kpis.or(main.getByText("Create your first paper bot")).or(main.getByText("No paper accounts yet")).first(),
  ).toBeVisible();
  if ((await kpis.count()) > 0) await expect(kpis).toContainText("PAPER");
  await expect(main.getByText("Real balance", { exact: true })).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await expectNoErrors(page);

  await live.click();
  await expect(page).not.toHaveURL(/[?&]scope=/);
  await expect(live).toHaveAttribute("aria-checked", "true");
  await expect(main.getByText("Real balance", { exact: true })).toBeVisible();
  await expect(main.getByText("PAPER", { exact: true })).toHaveCount(0);
  await page.waitForLoadState("networkidle");
  await expectNoErrors(page);

  expect(writes).toEqual([]);
  expect(api.filter((s) => s >= 500)).toEqual([]);
  expect(consoleErrors).toEqual([]);

  await page.unroute("**/api/v1/**");
  if (prod) await signOut(page);
});
