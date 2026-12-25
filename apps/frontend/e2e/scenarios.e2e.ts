import { expect, test, type Locator, type Page } from "@playwright/test";
import {
  credentials,
  expectNoErrors,
  expectTitle,
  replayedMarket,
  signOut,
  useSharedSession,
  watchRealtime,
} from "./helpers";

/**
 * What the operator does with bots and accounts, performed through the UI against the real api + engine in sim
 * (`apps/backend/test/ui/sim-stack.ts`). Not covered here: Developer tools and Reset demo data, which exist only in the
 * demo mode (the `http` build has neither).
 *
 * The stack is shared by every test (workers: 1) and seeded with one account "Sim main" and these bots:
 *   UI smoke MM, UI peer MM, UI lifecycle MM — running Spread MM on the same market;
 *   UI favorite, UI momentum, UI spare MM — idle, one per strategy;
 *   UI archive MM — stopped, with cash and no positions (its risk limits reject every order).
 * `paper.e2e.ts` runs before this file: it leaves no paper account, an archived paper bot and a paused live bot
 * "UI promoted MM" on "Sim main".
 * Tests run in file order and some build on earlier ones: the wizard test creates "UI wizard MM", the bot page test
 * leaves "UI lifecycle MM" stopped (checked again after a reload), the kill switch test raises the notification the
 * next one reads. Every test leaves "UI smoke MM" running, which `sim.e2e.ts` (run after this file) relies on.
 */
const ADMIN = { username: "admin", password: credentials("UI_ADMIN_PASSWORD", "UI_ADMIN_PASSWORD").password };

const SMOKE = "UI smoke MM";
const PEER = "UI peer MM";
const LIFECYCLE = "UI lifecycle MM";
const FAVORITE = "UI favorite";
const MOMENTUM = "UI momentum";
const SPARE = "UI spare MM";
const ARCHIVE = "UI archive MM";
const WIZARD = "UI wizard MM";
const SECOND_ACCOUNT = "Sim second";

/** Accessible name of a log row that has context (a button): `HH:MM:SS.mmm LEVEL CATEGORY message`. */
const LOG_ROW = /^\d{2}:\d{2}:\d{2}\.\d{3} /;

const hex = (bytes: number) =>
  Array.from({ length: bytes }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, "0"),
  ).join("");

/** "$1,234.56" → 123456n cents (money stays out of floats). */
function cents(text: string): bigint {
  const m = /^\$?([\d,]+)\.(\d{2})$/.exec(text.trim());
  if (!m) throw new Error(`not a money amount: ${text}`);
  return BigInt(m[1]!.replace(/,/g, "") + m[2]!);
}
/** 123456n → "1,234.56". */
function fmtCents(c: bigint): string {
  const int = (c / 100n).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${int}.${(c % 100n).toString().padStart(2, "0")}`;
}

function botRow(page: Page, name: string): Locator {
  return page.getByRole("row").filter({ has: page.getByRole("link", { name, exact: true }) });
}

/** The bot page's own header (name, status, actions) — not the app's top bar. */
function botHeader(page: Page): Locator {
  return page.locator("header").filter({ has: page.getByRole("button", { name: "More actions" }) });
}

async function openBot(page: Page, name: string): Promise<void> {
  await page.goto("/bots");
  await page.getByRole("link", { name, exact: true }).first().click();
  await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
  await expectNoErrors(page);
}

async function openTab(page: Page, tab: RegExp): Promise<Locator> {
  await page.getByRole("tab", { name: tab }).click();
  return page.getByRole("tabpanel");
}

/** The tooltip a disabled control explains itself with (`DisabledReason`: a focusable wrapper labelled by the reason). */
async function expectDisabledReason(page: Page, reason: string): Promise<void> {
  const target = page.getByLabel(reason, { exact: true }).first();
  // Leave any open tooltip first, then two moves on the target: Radix ignores the first pointermove that arrives while
  // the pointer is still "in transit" from another trigger. Retried: a live update can re-render the row under the
  // pointer and close the tooltip.
  await expect(async () => {
    await page.mouse.move(0, 0);
    await target.hover({ position: { x: 2, y: 2 } });
    await target.hover();
    await expect(page.getByRole("tooltip").filter({ hasText: reason })).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 20_000 });
}

/**
 * Records every text the element shows from now on (a transient state such as "Stopping…" can be shorter than an
 * assertion's polling interval).
 */
async function recordTexts(target: Locator): Promise<() => Promise<string[]>> {
  // Runs in the page; this config has no DOM lib, so the few browser types used are spelled out.
  type Observed = { textContent: string | null; __seen?: string[] };
  type Observer = new (cb: () => void) => { observe(el: Observed, opts: Record<string, boolean>): void };
  await target.evaluate((el: Observed) => {
    const seen = [el.textContent ?? ""];
    el.__seen = seen;
    const MO = (globalThis as unknown as { MutationObserver: Observer }).MutationObserver;
    new MO(() => seen.push(el.textContent ?? "")).observe(el, { subtree: true, childList: true, characterData: true });
  });
  return () => target.evaluate((el: Observed) => el.__seen ?? []);
}

/** Accessible text of the log rows with context currently rendered (the list is virtualised). */
async function logRows(panel: Locator): Promise<string[]> {
  const texts = await panel.getByRole("button", { name: LOG_ROW }).allInnerTexts();
  return texts.map((t) => t.replace(/\s+/g, " ").trim());
}

async function entries(panel: Locator): Promise<number> {
  const m = /([\d,]+)\+? entries/.exec(await panel.innerText());
  return m ? Number(m[1]!.replace(/,/g, "")) : -1;
}

const LOGIN_TEST = "@sim login with wrong then right credentials lands on Overview, then logout";

/**
 * The api allows 5 login attempts per minute per IP, and a UI sign-in before every test would exceed that: every test
 * but the login one reuses the worker's session (`useSharedSession`, opened by `paper.e2e.ts` when it ran first). The
 * login test signs in and out on its own session, which leaves the shared one valid.
 */
test.beforeEach(async ({ page }, info) => {
  if (info.title === LOGIN_TEST) return;
  await useSharedSession(page, ADMIN);
});

test(LOGIN_TEST, async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible(); // a guarded route sends a guest to login

  await page.getByLabel("Username").fill("admin");
  await page.getByLabel("Password").fill("definitely-wrong");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText(/Invalid username or password/);
  await expect(page).toHaveURL(/\/login/);

  await page.getByLabel("Username").fill("not-admin");
  await page.getByLabel("Password").fill(ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toHaveText(/Invalid username or password/);

  await page.getByLabel("Username").fill(ADMIN.username);
  await page.getByLabel("Password").fill(ADMIN.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "User menu" })).toBeVisible();
  await expectTitle(page, "Overview");
  await expectNoErrors(page);

  await signOut(page);
  await page.goto("/bots");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible(); // the session is gone
});

test("@sim accounts: a bad key fails verification, a valid one saves, a duplicate name is blocked", async ({
  page,
}) => {
  await page.goto("/accounts");
  await expectTitle(page, "Accounts");
  await expect(botRow(page, "Sim main")).toBeVisible();
  // "Add account" offers a Polymarket account or a paper one.
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByRole("menuitem", { name: /^Polymarket account/ }).click();
  await expect(page).toHaveURL(/\/accounts\/new/);

  const form = page.getByRole("form", { name: "Account credentials" });
  const field = (name: string) => form.getByRole("textbox", { name, exact: true });
  const save = page.getByRole("button", { name: "Save account" });

  await field("Wallet address").fill(`0x${hex(20)}`);
  await field("Signer private key").fill("bad-signer-key"); // the sim venue rejects keys starting with "bad"
  await field("Relayer API key").fill(`rk-${hex(8)}`);

  // A duplicate name is refused before anything is sent.
  await field("Name").fill("Sim main");
  await expect(page.getByText("An account with this name already exists")).toBeVisible();
  await expect(page.getByRole("button", { name: "Test connection" })).toBeDisabled();
  await expectDisabledReason(page, "Choose a different name");

  await field("Name").fill(SECOND_ACCOUNT);
  await expect(page.getByText("An account with this name already exists")).toBeHidden();
  await expect(save).toBeDisabled(); // nothing verified yet
  await expectDisabledReason(page, "Test the connection first");
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Connection failed" })).toContainText("Invalid private key");
  await expect(page.getByRole("list", { name: "Connection check" })).toBeVisible();
  await expect(page.getByText("Failed", { exact: true }).first()).toBeVisible();
  await expect(save).toBeDisabled();

  await field("Signer private key").fill(`0x${hex(32)}`);
  await page.getByRole("button", { name: /^Test (again|connection)$/ }).click();
  await expect(page.getByText("Passed", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("$1,000.00").first()).toBeVisible();
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page).toHaveURL(/\/accounts\/[0-9a-f-]{36}/);
  await expect(page.getByText(`${SECOND_ACCOUNT} connected`)).toBeVisible();

  await page.goto("/accounts");
  await expect(botRow(page, SECOND_ACCOUNT)).toBeVisible();
  await expect(botRow(page, "Sim main")).toBeVisible();

  // The new name is taken now as well.
  await page.goto("/accounts/new");
  await field("Name").fill(SECOND_ACCOUNT);
  await expect(page.getByText("An account with this name already exists")).toBeVisible();
});

test("@sim wizard: validation, market limits, params from the manifest, Create & start trades", async ({ page }) => {
  test.setTimeout(150_000);
  const manifests = (await (
    await page.request.get("/api/v1/strategies", { headers: { "x-astra-client": "web" } })
  ).json()) as { strategy: { id: string; name: string; params: { key: string; label: string; type: string }[] } }[];
  const manifest = (id: string) => manifests.find((s) => s.strategy.id === id)!.strategy;

  await page.goto("/bots/new");
  const next = page.getByRole("button", { name: "Next", exact: true });
  const back = page.getByRole("button", { name: "Back", exact: true });

  // Momentum: 1–4 markets, a checkbox each; the params step is built from its manifest.
  await page.getByRole("radio", { name: /^Crypto Up\/Down Momentum/ }).click();
  await next.click();
  await next.click();
  await expect(page.getByRole("alert").filter({ hasText: "Select a market" })).toBeVisible(); // min 1
  const boxes = page.getByRole("table").getByRole("checkbox");
  await expect(boxes).toHaveCount(4);
  for (const box of await boxes.all()) await box.check();
  await expect(page.getByText(/4 selected · 1–4 markets/)).toBeVisible();
  await next.click();
  const momentum = manifest("crypto-updown-momentum");
  await expect(page.getByRole("heading", { name: `${momentum.name} parameters` })).toBeVisible();
  for (const p of momentum.params) await expect(page.getByLabel(new RegExp(`^${p.label}\\s*${p.key}`))).toBeVisible();

  // Spread MM: exactly one market — picking another replaces the first.
  await back.click();
  await back.click();
  await page.getByRole("radio", { name: /^Spread Market Maker/ }).click();
  await next.click();
  await expect(page.getByText(/selected · Exactly 1 market/)).toBeVisible();
  const title = await replayedMarket(page);
  const market = page.getByRole("radio", { name: title });
  const other = page
    .getByRole("table")
    .getByRole("radio", { name: new RegExp(`^(?!.*${title.source})`), disabled: false })
    .first();
  await other.click();
  await market.click();
  await expect(market).toBeChecked();
  await expect(other).not.toBeChecked();
  await expect(page.getByText(/^1 selected · Exactly 1 market/)).toBeVisible();
  await next.click();

  const mm = manifest("spread-market-maker");
  await expect(page.getByRole("heading", { name: `${mm.name} parameters` })).toBeVisible();
  for (const p of mm.params) await expect(page.getByLabel(new RegExp(`^${p.label}\\s*${p.key}`))).toBeVisible();
  await page.getByRole("spinbutton", { name: /^Spread\s*spreadCents/ }).fill("1");
  await page.getByRole("spinbutton", { name: /^Quote size\s*orderSizeShares/ }).fill("5");
  await page.getByRole("spinbutton", { name: /^Max inventory\s*maxInventoryShares/ }).fill("50");
  await page.getByRole("spinbutton", { name: /^Refresh interval\s*refreshIntervalSec/ }).fill("5");
  await next.click();

  // Budget: two accounts now, so pick one; above its unallocated balance is refused.
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(WIZARD);
  await page.getByRole("combobox", { name: "Account" }).click();
  await page.getByRole("option", { name: /^Sim main/ }).click();
  await page.getByRole("spinbutton", { name: "Initial budget" }).fill("5000");
  await next.click();
  await expect(page.getByText(/Exceeds the account's unallocated balance \(\$[\d,.]+\)/)).toBeVisible();
  await page.getByRole("spinbutton", { name: "Initial budget" }).fill("50");
  await next.click();

  await page.getByRole("button", { name: "Create & start" }).click();
  await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}/);
  await expect(page.getByText(`${WIZARD} created and started`)).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: WIZARD })).toBeVisible();
  await expect(botHeader(page)).toContainText("Running");

  await page
    .getByRole("link", { name: /^Bots\b/ })
    .first()
    .click();
  await expect(botRow(page, WIZARD)).toContainText("Running");
  await botRow(page, WIZARD).getByRole("link", { name: WIZARD }).click();

  const logs = await openTab(page, /^Logs/);
  await expect(logs.getByRole("button", { name: /ORDER Placed/ }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("tab", { name: /^Trades\s*[1-9]/ })).toBeVisible({ timeout: 90_000 });
  const trades = await openTab(page, /^Trades/);
  await expect(
    trades
      .getByRole("row")
      .filter({ hasText: /BUY|SELL/ })
      .first(),
  ).toBeVisible();
});

test("@sim bot page: pause/resume, stop modes, read-only settings, CONFIG log, disabled reasons", async ({ page }) => {
  test.setTimeout(150_000);
  await openBot(page, LIFECYCLE);
  const header = botHeader(page);
  await expect(header).toContainText("Running");

  // A running bot: budget and edit are disabled and say why.
  await expect(page.getByRole("button", { name: "Top up" })).toBeDisabled();
  await expectDisabledReason(page, "Pause the bot to top up or withdraw");
  await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeDisabled();
  await expectDisabledReason(page, "Pause the bot to edit settings");

  // Settings are read-only while running.
  let settings = await openTab(page, /^Settings/);
  await expect(settings.getByRole("status").filter({ hasText: "Pause the bot to edit settings" })).toBeVisible();
  await expect(settings.getByRole("spinbutton", { name: /^Spread/ })).toBeDisabled();

  // Pause.
  await header.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(page.getByText(`${LIFECYCLE} paused`)).toBeVisible();
  await expect(header).toContainText("Paused");

  // A paused bot can only be stopped with its positions closed.
  await header.getByRole("button", { name: "Stop…" }).click();
  let dialog = page.getByRole("dialog", { name: `Stop ${LIFECYCLE}?` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("radio")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Stop & close positions" })).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();

  // Settings are editable while paused; the change is logged under CONFIG. The Logs tab is visited first so its
  // query is cached and takes the live line: a logs query first created right after the save loads a REST snapshot
  // that can predate the engine persisting the line, and the live push that arrived before the query existed is lost.
  await expect((await openTab(page, /^Logs/)).getByText("Bot paused (manual)").first()).toBeVisible();
  settings = await openTab(page, /^Settings/);
  const spread = settings.getByRole("spinbutton", { name: /^Spread/ });
  await expect(spread).toBeEnabled();
  await spread.fill("2");
  await settings.getByRole("button", { name: "Review & save" }).click();
  dialog = page.getByRole("dialog", { name: "Review changes" });
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toBeHidden();
  const logs = await openTab(page, /^Logs/);
  await expect(logs.getByText(/^Params changed: /).first()).toBeVisible();
  await expect(logs.getByText("CONFIG", { exact: true }).first()).toBeVisible();

  // Resume.
  await header.getByRole("button", { name: "Resume", exact: true }).click();
  await expect(header).toContainText("Running");

  // Stop on a running bot offers the mode; Stop & close goes through Stopping… to Stopped.
  // Start recording before the dialog opens: the modal hides the page from role queries, so `header` can't resolve then.
  const seen = await recordTexts(header);
  await header.getByRole("button", { name: "Stop…" }).click();
  dialog = page.getByRole("dialog", { name: `Stop ${LIFECYCLE}?` });
  await expect(dialog.getByRole("radio", { name: /^Pause \(keep positions\)/ })).toBeChecked();
  await expect(dialog.getByRole("button", { name: "Pause bot" })).toBeVisible();
  await dialog.getByRole("radio", { name: /^Stop & close all positions/ }).click();
  await dialog.getByRole("button", { name: "Stop & close positions" }).click();
  await expect(header).toContainText("Stopped", { timeout: 60_000 });
  const statuses = (await seen()).map((t) => (/Stopping…|Stopped|Running/.exec(t) ?? [""])[0]);
  expect(statuses).toContain("Stopping…");
  expect(statuses.indexOf("Stopping…")).toBeLessThan(statuses.indexOf("Stopped"));

  // A stopped bot cannot be paused: the disabled Pause/Start swap explains itself.
  await expect(header.getByRole("button", { name: "Stop…" })).toBeDisabled();
  await expectDisabledReason(page, "Only running, paused or errored bots can be stopped");
});

test("@sim top up and withdraw within limits land in the budget ledger", async ({ page }) => {
  await openBot(page, FAVORITE);
  const header = botHeader(page);
  await expect(header).toContainText("Idle");

  await header.getByRole("button", { name: "Top up" }).click();
  let dialog = page.getByRole("dialog", { name: `Top up ${FAVORITE}` });
  const amount = dialog.getByRole("spinbutton", { name: "Amount" });
  await expect(dialog.getByText(/Unallocated: \$[\d,.]+/)).toBeVisible();
  await amount.fill("99999");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByText(/Max \$[\d,.]+/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Top up" })).toBeDisabled();
  await amount.fill("10");
  await expect(dialog.getByRole("button", { name: "Top up" })).toBeEnabled();
  await dialog.getByRole("button", { name: "Top up" }).click();
  await expect(dialog).toBeHidden();

  await header.getByRole("button", { name: "Withdraw" }).click();
  dialog = page.getByRole("dialog", { name: `Withdraw from ${FAVORITE}` });
  await expect(dialog.getByText(/Free cash: \$40\.00/)).toBeVisible(); // 30 initial + 10
  await dialog.getByRole("spinbutton", { name: "Amount" }).fill("40.01");
  await expect(dialog.getByText("Max $40.00")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Withdraw" })).toBeDisabled();
  await dialog.getByRole("spinbutton", { name: "Amount" }).fill("5");
  await dialog.getByRole("button", { name: "Withdraw" }).click();
  await expect(dialog).toBeHidden();

  const budget = await openTab(page, /^Budget/);
  await expect(budget.getByText("Budget ledger")).toBeVisible();
  await expect(budget.getByRole("row").filter({ hasText: "Top up" })).toContainText("+$10.00");
  await expect(budget.getByRole("row").filter({ hasText: "Withdraw" })).toContainText("−$5.00");
  await expect(budget.getByRole("row").filter({ hasText: "Initial" })).toContainText("+$30.00");
});

test("@sim logs: live stream, filters, search, context, pause stream, new-logs jump", async ({ page }) => {
  test.setTimeout(180_000);
  await openBot(page, SMOKE);
  const panel = await openTab(page, /^Logs/);
  const rows = panel.getByRole("button", { name: LOG_ROW });
  await expect(rows.first()).toBeVisible();
  await expect(panel).toContainText("DEBUG hidden");

  // Live: new entries arrive with no reload.
  const before = await entries(panel);
  await expect.poll(() => entries(panel), { timeout: 45_000 }).toBeGreaterThan(before);

  // Level filter.
  const levels = panel.getByRole("group", { name: "Log levels" });
  await levels.getByRole("button", { name: "INFO" }).click();
  await expect(levels.getByRole("button", { name: "INFO" })).toHaveAttribute("aria-pressed", "false");
  await expect(panel.getByRole("button", { name: /^\S+ INFO / })).toHaveCount(0);
  await levels.getByRole("button", { name: "INFO" }).click();
  await levels.getByRole("button", { name: "DEBUG" }).click();
  await expect(panel).not.toContainText("DEBUG hidden");
  await levels.getByRole("button", { name: "DEBUG" }).click();
  await expect(panel).toContainText("DEBUG hidden");

  // Category filter: ORDER only.
  await panel.getByRole("button", { name: /^Category/ }).click();
  await page.getByRole("menuitem", { name: "Clear all" }).click();
  await page.getByRole("menuitemcheckbox", { name: "ORDER" }).click();
  await page.keyboard.press("Escape");
  await expect(panel.getByRole("button", { name: /^Category\s*1 of 8/ })).toBeVisible();
  await expect(rows.first()).toBeVisible();
  for (const name of await logRows(panel)) expect(name).toMatch(/ ORDER /);
  await panel.getByRole("button", { name: /^Category/ }).click();
  await page.getByRole("menuitem", { name: "Select all" }).click();
  await page.keyboard.press("Escape");

  // Search, and an empty result with its reset.
  await panel.getByRole("textbox", { name: "Search logs" }).fill("Placed");
  await expect
    .poll(async () => (await logRows(panel)).every((n) => n.includes("Placed")) && (await logRows(panel)).length > 0)
    .toBe(true);
  await panel.getByRole("textbox", { name: "Search logs" }).fill("no-such-log-line-xyz");
  await expect(panel.getByText("No logs match these filters")).toBeVisible();
  await panel.getByRole("button", { name: "Reset filters" }).click();
  await expect(panel.getByRole("textbox", { name: "Search logs" })).toHaveValue("");
  await expect(rows.first()).toBeVisible();

  // Pause the stream: new lines are held back, then shown on resume.
  await panel.getByRole("button", { name: "Pause stream" }).click();
  await expect(panel.getByText("Paused", { exact: true })).toBeVisible();
  await expect(panel).toContainText(/Stream paused — \d+ held back/, { timeout: 45_000 });

  // Expand a row's context (while paused, so the row stays put).
  const row = rows.first();
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await row.click();
  await expect(panel.getByRole("button", { name: LOG_ROW, expanded: true })).toHaveCount(1);

  await panel.getByRole("button", { name: "Resume stream" }).click();
  await expect(panel.getByText("Streaming", { exact: true })).toBeVisible();
  await expect(panel).not.toContainText("held back");

  // Scroll up: auto-scroll pauses and arrivals are counted on a "N new logs" button that jumps back down. (Retried: a
  // tail scroll still settling from the resume can land after the wheel and re-arm following.)
  const follow = panel.getByRole("switch", { name: "Follow tail" });
  await expect(async () => {
    await rows.first().hover();
    await page.mouse.wheel(0, -1_000);
    await expect(follow).not.toBeChecked({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  const jump = panel.getByRole("button", { name: /^\d+ new logs?$/ });
  await expect(jump).toBeVisible({ timeout: 45_000 });
  await expect(panel).toContainText(/Auto-scroll paused — \d+ new below/);
  await jump.click();
  await expect(follow).toBeChecked();
  await expect(jump).toBeHidden();
});

test("@sim clone prefills the wizard", async ({ page }) => {
  await openBot(page, SMOKE);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Clone bot" }).click();
  await expect(page).toHaveURL(/\/bots\/new\?.*cloneFrom=/);
  await expect(page.getByText(`Cloning ${SMOKE}`)).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(`${SMOKE} (copy)`);
  await expect(page.getByRole("combobox", { name: "Account" })).toContainText("Sim main");
  await expect(page.getByRole("spinbutton", { name: "Initial budget" })).toHaveValue(""); // Re-confirm the budget

  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("spinbutton", { name: /^Spread\s*spreadCents/ })).toHaveValue("1");
  await expect(page.getByRole("spinbutton", { name: /^Quote size\s*orderSizeShares/ })).toHaveValue("5");
  await expect(page.getByRole("spinbutton", { name: /^Refresh interval\s*refreshIntervalSec/ })).toHaveValue("5");
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("radio", { name: await replayedMarket(page) })).toBeChecked();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  await expect(page.getByRole("radio", { name: /^Spread Market Maker/ })).toBeChecked();
});

test("@sim Overview KPIs update in real time without a reload", async ({ page, context }) => {
  const rt = watchRealtime(page);
  let loads = 0;
  page.on("load", () => loads++);
  await page.goto("/");
  await expectTitle(page, "Overview");
  const running = page.locator("main").getByText("Running bots", { exact: true }).locator("..");
  const balance = page.locator("main").getByText("Real balance", { exact: true }).locator("../..");
  await expect(running).toContainText(/\d+ of \d+/);
  const [, runningBefore, total] = /(\d+)\s*of (\d+)/.exec(await running.innerText())!;
  const allocatedBefore = await page.getByRole("img", { name: /^Allocated / }).getAttribute("aria-label");
  const loadsBefore = loads;

  // Another tab acts; this one follows over the socket.
  const other = await context.newPage();
  await other.goto("/bots");
  await other.getByRole("button", { name: `Pause ${PEER}` }).click();
  await expect(running).toContainText(`${Number(runningBefore) - 1} of ${total}`);
  await expect(running).toContainText(/\d+ paused/);

  await openBot(other, SPARE);
  await botHeader(other).getByRole("button", { name: "Top up" }).click();
  await other.getByRole("dialog").getByRole("spinbutton", { name: "Amount" }).fill("7");
  await other.getByRole("dialog").getByRole("button", { name: "Top up" }).click();
  await expect(page.getByRole("img", { name: /^Allocated / })).not.toHaveAttribute("aria-label", allocatedBefore!);
  await expect(balance).toContainText("Allocated");

  await other.goto("/bots");
  await other.getByRole("button", { name: `Resume ${PEER}` }).click();
  await expect(running).toContainText(`${runningBefore} of ${total}`);

  expect(loads).toBe(loadsBefore);
  expect(rt.connected()).toBe(true);
  await other.close();
});

test("@sim kill switch pauses running bots with banner, alert and notification", async ({ page }) => {
  await page.goto("/");
  const bell = page.getByRole("button", { name: /^Notifications, \d+ unread$/ });
  const unreadBefore = Number(/(\d+) unread/.exec((await bell.getAttribute("aria-label"))!)![1]);

  await page.getByRole("button", { name: "Kill switch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Activate kill switch?" });
  await expect(dialog.getByRole("checkbox", { name: "Also close all positions" })).not.toBeChecked();
  await dialog.getByRole("button", { name: "Pause all bots" }).click();
  await expect(page.getByText(/^Kill switch activated — \d+ bots? paused/)).toBeVisible();
  const banner = page.getByRole("alert").filter({ hasText: /Kill switch activated at \d{2}:\d{2}/ });
  await expect(banner).toContainText("running bots paused. Start them manually.");
  await expect(page.getByRole("button", { name: "Kill switch active" }).first()).toBeVisible();
  await expect(page.getByRole("region", { name: "Needs attention" })).toContainText(/Kill switch\s*active/);
  await expect(page.getByRole("button", { name: `Notifications, ${unreadBefore + 1} unread` })).toBeVisible();

  await page
    .getByRole("link", { name: /^Bots\b/ })
    .first()
    .click();
  for (const name of [SMOKE, PEER, WIZARD]) await expect(botRow(page, name)).toContainText("Paused");
  await expect(banner).toBeVisible(); // on every page

  // Starting a bot while the kill switch is active needs a confirmation.
  await page.getByRole("button", { name: `Resume ${SMOKE}` }).click();
  const confirm = page.getByRole("dialog", { name: "Kill switch is active. Start anyway?" });
  await expect(confirm).toBeVisible();
  await confirm.getByRole("button", { name: "Resume anyway" }).click();
  await expect(botRow(page, SMOKE)).toContainText("Running");

  await banner.getByRole("button", { name: "Dismiss" }).click();
  await expect(page.getByText("Kill switch dismissed — start bots manually")).toBeVisible();
  await expect(banner).toBeHidden();
  await expect(page.getByRole("button", { name: "Kill switch", exact: true })).toBeEnabled();

  // Bots are not restarted automatically; once dismissed they start without the confirmation.
  await expect(botRow(page, PEER)).toContainText("Paused");
  for (const name of [PEER, WIZARD]) {
    await page.getByRole("button", { name: `Resume ${name}` }).click();
    await expect(botRow(page, name)).toContainText("Running");
  }
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("@sim notifications from real events: mark as read, the link navigates", async ({ page }) => {
  // The notification the kill switch test raised.
  await page.goto("/accounts");
  const bell = page.getByRole("button", { name: /^Notifications, [1-9]\d* unread$/ });
  await expect(bell).toBeVisible();
  const unread = Number(/(\d+) unread/.exec((await bell.getAttribute("aria-label"))!)![1]);
  await bell.click();
  const popover = page.getByRole("dialog");
  const item = popover.getByRole("button", { name: /^Kill switch activated/ }).first();
  await expect(item).toContainText(/paused/);

  await item.hover();
  await popover.getByRole("button", { name: "Mark “Kill switch activated” as read" }).first().click();
  await expect(page.getByRole("button", { name: `Notifications, ${unread - 1} unread` })).toBeVisible();

  await item.click();
  await expect(page).toHaveURL(/\/bots$/);
  await expectTitle(page, "Bots");

  if (unread - 1 > 0) {
    await page.getByRole("button", { name: /^Notifications,/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Mark all read" }).click();
  }
  await expect(page.getByRole("button", { name: "Notifications, 0 unread" })).toBeVisible();
  await page.getByRole("button", { name: "Notifications, 0 unread" }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "Mark all read" })).toBeDisabled();
});

test("@sim archive a stopped bot with cash, then unarchive it", async ({ page }) => {
  // Seeded stopped, with cash and no positions (a position left by Stop & close would block archiving).
  await openBot(page, ARCHIVE);
  const header = botHeader(page);
  await expect(header).toContainText("Stopped");
  let budget = await openTab(page, /^Budget/);
  await expect(budget).toContainText(/Account unallocated\s*\$/);
  const unallocatedBefore = cents(/Account unallocated\s*(\$[\d,.]+)/.exec(await budget.innerText())![1]!);

  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  const dialog = page.getByRole("dialog", { name: `Archive ${ARCHIVE}?` });
  const confirm = dialog.getByRole("button", { name: /^Withdraw \$[\d,.]+ & archive$/ });
  const cash = cents(/\$([\d,.]+)/.exec((await confirm.innerText()).trim())![0]);
  expect(cash > 0n).toBe(true);
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(header).toContainText("Archived");
  await expect(header.getByRole("button", { name: "Unarchive" })).toBeVisible();

  budget = await openTab(page, /^Budget/);
  await expect(budget.getByRole("row").filter({ hasText: "Withdraw" }).first()).toContainText(`−$${fmtCents(cash)}`);
  await expect(budget).toContainText(/Cash\s*\$0\.00/);
  await expect
    // Not exactly `before + cash`: unallocated = the account's synced cash (every 60 s) − Σ live bot cash, so fills of
    // the other running bots move it between syncs.
    .poll(
      async () => cents(/Account unallocated\s*(\$[\d,.]+)/.exec(await budget.innerText())![1]!) > unallocatedBefore,
    )
    .toBe(true);

  // Archived bots leave the default list.
  await page.goto("/bots");
  await expect(botRow(page, SMOKE)).toBeVisible();
  await expect(botRow(page, ARCHIVE)).toHaveCount(0);

  await page.goBack();
  await expect(page.getByRole("heading", { level: 1, name: ARCHIVE })).toBeVisible();
  await header.getByRole("button", { name: "Unarchive" }).click();
  await expect(header).not.toContainText("Archived");
  await expect(header).toContainText("Stopped");
  budget = await openTab(page, /^Budget/);
  await expect(budget).toContainText(/Cash\s*\$0\.00/);
});

test("@sim leaderboard: sorting, filters, by bot / by strategy, compare", async ({ page }) => {
  test.setTimeout(150_000);
  await page.goto("/leaderboard");
  await expectTitle(page, "Leaderboard");
  await expect(page.getByRole("radio", { name: "By bot" })).toBeChecked();
  await expect(botRow(page, SMOKE)).toBeVisible();

  // Sort by trades, both directions.
  const headers = page.getByRole("columnheader");
  const names = await headers.allInnerTexts();
  const col = names.findIndex((n) => n.trim().startsWith("Trades"));
  const trades = async () =>
    Promise.all(
      (
        await page
          .getByRole("row")
          .filter({ has: page.getByRole("link") })
          .all()
      ).map(async (r) => Number((await r.getByRole("cell").nth(col).innerText()).replace(/[^\d]/g, "") || "0")),
    );
  await page.getByRole("button", { name: "Trades", exact: true }).click();
  await expect(headers.nth(col)).toHaveAttribute("aria-sort", "descending");
  let values = await trades();
  expect(values).toEqual([...values].sort((a, b) => b - a));
  await page.getByRole("button", { name: "Trades", exact: true }).click();
  await expect(headers.nth(col)).toHaveAttribute("aria-sort", "ascending");
  values = await trades();
  expect(values).toEqual([...values].sort((a, b) => a - b));
  // The picked sort survives a reload; the default (ROI) is not back.
  await page.reload();
  await expect(botRow(page, SMOKE)).toBeVisible();
  await expect(headers.nth(col)).toHaveAttribute("aria-sort", "ascending");
  await expect(headers.nth(names.findIndex((n) => n.trim().startsWith("ROI")))).not.toHaveAttribute("aria-sort");
  values = await trades();
  expect(values).toEqual([...values].sort((a, b) => a - b));

  // Filters: strategy, status, account.
  await page.getByRole("combobox", { name: "Strategy" }).click();
  await page.getByRole("option", { name: /^Favorite Near Resolution/ }).click();
  await expect(botRow(page, FAVORITE)).toBeVisible();
  await expect(botRow(page, SMOKE)).toHaveCount(0);
  await page.getByRole("combobox", { name: "Strategy" }).click();
  await page.getByRole("option", { name: "All strategies" }).click();

  await page.getByRole("combobox", { name: "Status" }).click();
  await page.getByRole("option", { name: "Idle", exact: true }).click();
  for (const name of [FAVORITE, MOMENTUM, SPARE]) await expect(botRow(page, name)).toBeVisible();
  await expect(botRow(page, SMOKE)).toHaveCount(0);
  await page.getByRole("combobox", { name: "Status" }).click();
  await page.getByRole("option", { name: "All statuses" }).click();

  await page.getByRole("combobox", { name: "Account" }).click();
  await page.getByRole("option", { name: SECOND_ACCOUNT, exact: true }).click();
  await expect(botRow(page, SMOKE)).toHaveCount(0);
  await page.getByRole("combobox", { name: "Account" }).click();
  await page.getByRole("option", { name: "All accounts" }).click();
  await expect(botRow(page, SMOKE)).toBeVisible();

  // Compare: up to five bots.
  // click + assert rather than check(): live metrics re-render the rows, and check() re-reads a detached node.
  const pick = async (name: string) => {
    const box = page.getByRole("checkbox", { name: `Compare ${name}` });
    await box.click();
    await expect(box).toBeChecked();
  };
  const picks = [SMOKE, PEER, WIZARD, LIFECYCLE, FAVORITE];
  await pick(picks[0]!);
  await pick(picks[1]!);
  await expect(page.getByText(/2\s*of 5 selected/)).toBeVisible();
  for (const name of picks.slice(2)) await pick(name);
  await expect(page.getByText(/5\s*of 5 selected/)).toBeVisible();
  await expect(page.getByRole("checkbox", { name: `Compare ${MOMENTUM}` })).toBeDisabled();
  await expectDisabledReason(page, "Up to 5 bots can be compared");
  await page.getByRole("link", { name: "Compare 5 bots" }).click();
  await expect(page).toHaveURL(/ids=/);
  await expect(page.getByText("ROI over time")).toBeVisible();
  await expect(page.getByText("Metrics", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("heading", { name: "Settings diff" })).toBeVisible();
  const legend = page.getByRole("list", { name: "Legend" });
  for (const name of picks) await expect(legend).toContainText(name);

  // By strategy.
  await page.goto("/leaderboard");
  await page.getByRole("radio", { name: "By strategy" }).click();
  await expect(page).toHaveURL(/view=strategy/);
  await expect(page.getByText("Strategies", { exact: true }).first()).toBeVisible();
  for (const s of ["Spread Market Maker", "Favorite Near Resolution", "Crypto Up/Down Momentum"])
    await expect(page.getByRole("row").filter({ hasText: s }).first()).toBeVisible();
  await page.getByRole("link", { name: /^Compare the top \d+ bots of Spread Market Maker/ }).click();
  await expect(page).toHaveURL(/ids=/);
  await expect(page.getByRole("list", { name: "Legend" })).toBeVisible();
});

test("@sim column order: drag a header, keep it across a reload, Alt+arrow, reset from the header menu", async ({
  page,
}) => {
  await page.goto("/leaderboard");
  await expect(botRow(page, SMOKE)).toBeVisible();
  const ids = () => page.locator("thead th").evaluateAll((ths) => ths.map((th) => th.getAttribute("data-col-id")));
  const initial = await ids();
  expect(initial.slice(0, 4)).toEqual(["select", "rank", "name", "status"]);
  const sorted = await page.locator("thead th[aria-sort]").getAttribute("data-col-id");

  // Drag "Trades" onto the left half of "Status": it lands third, and the drop does not sort by it.
  const trades = (await page.locator("thead th[data-col-id=trades]").boundingBox())!;
  const status = (await page.locator("thead th[data-col-id=status]").boundingBox())!;
  await page.mouse.move(trades.x + trades.width / 2, trades.y + trades.height / 2);
  await page.mouse.down();
  await page.mouse.move(trades.x + trades.width / 2 - 10, trades.y + trades.height / 2, { steps: 3 });
  await page.mouse.move(status.x + 6, status.y + status.height / 2, { steps: 10 });
  await page.mouse.up();
  const moved = ["select", "rank", "name", "trades", "status", ...initial.slice(4).filter((id) => id !== "trades")];
  await expect.poll(ids).toEqual(moved);
  await expect(page.locator("thead th[aria-sort]")).toHaveAttribute("data-col-id", sorted!);
  // The cells moved with the header.
  const cells = botRow(page, SMOKE).getByRole("cell");
  await expect(cells.nth(3)).toHaveText(/^\d[\d,]*$/);

  await page.reload();
  await expect(botRow(page, SMOKE)).toBeVisible();
  await expect.poll(ids).toEqual(moved);

  // Keyboard: Alt+→ on the header moves it one step right, focus stays on it.
  await page.getByRole("button", { name: "Trades", exact: true }).focus();
  await page.keyboard.press("Alt+ArrowRight");
  await expect.poll(ids).toEqual(["select", "rank", "name", "status", "trades", ...moved.slice(5)]);
  await expect(page.getByRole("button", { name: "Trades", exact: true })).toBeFocused();
  await expect(page).toHaveURL(/\/leaderboard/);

  // Esc cancels a drag; letting go over the header afterwards doesn't sort by it either.
  const box = (await page.locator("thead th[data-col-id=trades]").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(status.x + 6, status.y + status.height / 2, { steps: 10 });
  await page.keyboard.press("Escape");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator("thead th[aria-sort]")).toHaveAttribute("data-col-id", sorted!);
  await expect.poll(ids).toEqual(["select", "rank", "name", "status", "trades", ...moved.slice(5)]);

  // From the header menu: the column moves and keyboard focus comes back to its header.
  await page.locator("thead th[data-col-id=trades]").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Move left" }).press("Enter");
  await expect.poll(ids).toEqual(moved);
  await expect(page.getByRole("button", { name: "Trades", exact: true })).toBeFocused();

  // A pinned column offers no moves; "Reset column order" from any header brings the default back.
  await page.locator("thead th[data-col-id=rank]").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Move left" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.locator("thead th[data-col-id=status]").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Reset column order" }).click();
  await expect.poll(ids).toEqual(initial);
  await page.reload();
  await expect(botRow(page, SMOKE)).toBeVisible();
  await expect.poll(ids).toEqual(initial);
  await expectNoErrors(page);
});

test("@sim state survives a page reload", async ({ page }) => {
  // Bot page on a deep-linked tab.
  await openBot(page, SMOKE);
  await openTab(page, /^Logs/);
  await expect(page).toHaveURL(/tab=logs/);
  await page.reload();
  await expect(page.getByRole("button", { name: "User menu" })).toBeVisible(); // still signed in
  await expect(page.getByRole("heading", { level: 1, name: SMOKE })).toBeVisible();
  await expect(page.getByRole("tab", { name: /^Logs/ })).toHaveAttribute("aria-selected", "true");
  await expect(botHeader(page)).toContainText("Running");
  await expect(page.getByRole("tabpanel").getByRole("button", { name: LOG_ROW }).first()).toBeVisible();

  // Server state from earlier scenarios: statuses, the settings edit, the new account, read notifications.
  await openBot(page, LIFECYCLE);
  await page.reload();
  await expect(botHeader(page)).toContainText("Stopped");
  const settings = await openTab(page, /^Settings/);
  await expect(settings.getByRole("spinbutton", { name: /^Spread/ })).toHaveValue("2");
  await expect(page.getByRole("button", { name: "Notifications, 0 unread" })).toBeVisible();

  await page.goto("/bots");
  await page.reload();
  await expect(botRow(page, WIZARD)).toContainText("Running");
  await expect(botRow(page, FAVORITE)).toContainText("Idle");

  await page.goto("/accounts");
  await page.reload();
  await expect(botRow(page, SECOND_ACCOUNT)).toBeVisible();

  // URL-held view state.
  await page.goto("/leaderboard?view=strategy");
  await page.reload();
  await expect(page.getByRole("radio", { name: "By strategy" })).toBeChecked();
  await expectNoErrors(page);
});

test("@sim groups: create-and-move from the list, the shared switcher on Bots / Leaderboard, bot page, delete", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const GROUP = "UI core";
  await page.goto("/bots");
  await expectTitle(page, "Bots");
  await expect(botRow(page, FAVORITE)).toBeVisible();

  // Bulk: select two bots, "Move to…" → "New group…" creates the group and moves them.
  for (const name of [SMOKE, PEER]) {
    const box = page.getByRole("checkbox", { name: `Select ${name}` });
    await box.click();
    await expect(box).toBeChecked();
  }
  const bulk = page.getByRole("group", { name: "Selected bots" });
  await expect(bulk).toContainText("2 selected");
  await bulk.getByRole("button", { name: "Move to…" }).click();
  await page.getByRole("menuitem", { name: "New group…" }).click();
  const dialog = page.getByRole("dialog", { name: "New group" });
  await dialog.getByLabel("Name").fill(GROUP);
  await dialog.getByRole("button", { name: "Create and move" }).click();
  await expect(dialog).toBeHidden();
  await expect(bulk).toBeHidden(); // the selection clears after the move

  // The sidebar switcher filters the list; the toolbar filter shows the same group.
  const switcher = page.getByRole("button", { name: /^Group: / }).first();
  await expect(switcher).toHaveAccessibleName("Group: All bots");
  await switcher.click();
  await page.getByRole("menuitemradio", { name: new RegExp(`^${GROUP}`) }).click();
  await expect(switcher).toHaveAccessibleName(`Group: ${GROUP}`);
  await expect(botRow(page, SMOKE)).toBeVisible();
  await expect(botRow(page, PEER)).toBeVisible();
  await expect(botRow(page, FAVORITE)).toHaveCount(0);

  // The same view on the Leaderboard.
  await page
    .getByRole("link", { name: /^Leaderboard/ })
    .first()
    .click();
  await expectTitle(page, "Leaderboard");
  await expect(botRow(page, SMOKE)).toBeVisible();
  await expect(botRow(page, FAVORITE)).toHaveCount(0);

  // Overview renders in the group view without errors.
  await page
    .getByRole("link", { name: /^Overview/ })
    .first()
    .click();
  await expectTitle(page, "Overview");
  await expectNoErrors(page);

  // No group: the rest.
  await page.goto("/bots");
  await switcher.click();
  await page.getByRole("menuitemradio", { name: /^No group/ }).click();
  await expect(botRow(page, FAVORITE)).toBeVisible();
  await expect(botRow(page, SMOKE)).toHaveCount(0);

  // The bot page shows its group and moves it out.
  await switcher.click();
  await page.getByRole("menuitemradio", { name: /^All bots/ }).click();
  await openBot(page, PEER);
  const control = page.getByRole("button", { name: `Group: ${GROUP}. Move to another group` });
  await control.click();
  await page.getByRole("menuitem", { name: "No group" }).click();
  await expect(page.getByRole("button", { name: "Group: No group. Move to another group" })).toBeVisible();

  // Delete the group: its bots go to No group, the list is whole again.
  await page.goto("/bots");
  await switcher.click();
  await page.getByRole("menuitem", { name: "Manage groups…" }).click();
  const manage = page.getByRole("dialog", { name: "Manage groups" });
  await expect(manage).toContainText(`${GROUP}1 bot`);
  await manage.getByRole("button", { name: `Delete ${GROUP}` }).click();
  await page
    .getByRole("dialog", { name: `Delete group “${GROUP}”?` })
    .getByRole("button", { name: "Delete group" })
    .click();
  await expect(manage).toContainText("No groups yet.");
  await manage.getByRole("button", { name: "Done" }).click();
  await expect(switcher).toHaveAccessibleName("Group: All bots");
  for (const name of [SMOKE, PEER, FAVORITE]) await expect(botRow(page, name)).toBeVisible();
  await expect(botRow(page, SMOKE)).toContainText(/Running/i);
});

test("@sim stop-loss off: switch it off in Settings, logged, Overview says No limit, back on restores the limit", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await openBot(page, SPARE); // idle: settings are editable
  // Logs first so its query is cached and takes the live CONFIG line.
  await expect((await openTab(page, /^Logs/)).getByText("Bot created").first()).toBeVisible();

  let settings = await openTab(page, /^Settings/);
  const toggle = settings.getByRole("switch", { name: "Stop-loss" });
  const value = settings.locator("input#risk-sl");
  await expect(toggle).toBeChecked();
  await expect(value).toHaveValue("50");
  // Toggling within the form keeps the edit: off → on brings 50% back.
  await toggle.click();
  await expect(value).toHaveCount(0);
  await toggle.click();
  await expect(value).toHaveValue("50");
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(value).toHaveCount(0);
  await expect(settings).toContainText("Off — the bot keeps trading through any loss");
  await settings.getByRole("button", { name: "Review & save" }).click();
  let dialog = page.getByRole("dialog", { name: "Review changes" });
  await expect(dialog).toContainText("Stop-loss");
  await expect(dialog).toContainText("Off");
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toBeHidden();

  const logs = await openTab(page, /^Logs/);
  await expect(logs.getByText(/^Risk limits changed: stop-loss 50% \(pause\) → off/).first()).toBeVisible();
  const overview = await openTab(page, /^Overview/);
  await expect(overview.getByText("No limit", { exact: true })).toBeVisible();

  // Back on from a fresh form: it starts from the default limit, edited back to 50% → Pause.
  settings = await openTab(page, /^Settings/);
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(value).toHaveValue("20");
  await value.fill("50");
  await settings.getByRole("radio", { name: "Pause", exact: true }).click();
  await settings.getByRole("button", { name: "Review & save" }).click();
  dialog = page.getByRole("dialog", { name: "Review changes" });
  await dialog.getByRole("button", { name: "Save changes" }).click();
  await expect(dialog).toBeHidden();
  await expect(
    (await openTab(page, /^Logs/)).getByText(/^Risk limits changed: stop-loss off → 50% \(pause\)/).first(),
  ).toBeVisible();
});
