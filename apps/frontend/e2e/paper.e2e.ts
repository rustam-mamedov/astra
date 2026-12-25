import { expect, test, type Locator, type Page } from "@playwright/test";
import { credentials, expectNoErrors, expectTitle, replayedMarket, useSharedSession } from "./helpers";

/**
 * Paper trading through the UI against the real api + engine in sim (`apps/backend/test/ui/sim-stack.ts`,
 * `PAPER_ENABLED=true`): a paper account with the default $10,000, a paper bot from the wizard that trades on the
 * paper venue, virtual deposit / withdraw, the Live | Paper scope of Overview / Leaderboard / Strategies, Promote to
 * live, and deleting the paper account.
 *
 * Runs before `scenarios.e2e.ts` (file order) on the same stack. It leaves the paper account deleted, its bot archived
 * and one extra live bot "UI promoted MM" on "Sim main", paused. The tests build on each other: serial, and the first
 * failure skips the rest.
 */
const ADMIN = { username: "admin", password: credentials("UI_ADMIN_PASSWORD", "UI_ADMIN_PASSWORD").password };

const LIVE_ACCOUNT = "Sim main";
const LIVE_BOT = "UI smoke MM";
const PAPER_ACCOUNT = "UI paper lab";
const PAPER_BOT = "UI paper MM";
const PROMOTED = "UI promoted MM";

test.describe.configure({ mode: "serial" });

/* ---------------------------------------------------------------- helpers */

/** The first "$1,234.56" / "−$5.00" in `text` → cents (money stays out of floats). */
function cents(text: string): bigint {
  const m = /([−-])?\$([\d,]+)\.(\d{2})/.exec(text);
  if (!m) throw new Error(`no money amount in: ${text}`);
  const v = BigInt(m[2]!.replace(/,/g, "") + m[3]!);
  return m[1] ? -v : v;
}

/**
 * Live money totals move a little on their own while the stack runs (the seeded live bots keep trading on the sim
 * book). A paper amount leaking into them would move them by $1,000 or more (the paper bot's budget, the account's
 * $10,000), so they are compared within $100.
 */
const TOL = 10_000n;
function expectNear(actual: bigint, expected: bigint, what: string): void {
  const d = actual > expected ? actual - expected : expected - actual;
  expect(d <= TOL, `${what}: ${actual} vs ${expected} cents (±${TOL})`).toBe(true);
}

/** A table row holding a link named `name` (bot or account). */
function row(root: Page | Locator, name: string): Locator {
  const page = "page" in root && typeof root.page === "function" ? (root as Locator).page() : (root as Page);
  return root.getByRole("row").filter({ has: page.getByRole("link", { name, exact: true }) });
}

/** A `Card` (a `section`) whose header is `heading`. */
function card(page: Page, heading: string | RegExp): Locator {
  const name = typeof heading === "string" ? { name: heading, exact: true } : { name: heading };
  return page.locator("main section").filter({ has: page.getByRole("heading", name) });
}

/** An Overview KPI card: its text starts with the label. */
function kpi(page: Page, label: string): Locator {
  return page.locator("main section").filter({ hasText: new RegExp(`^${label}`) });
}

/** The bot page's own header (name, status, actions) — not the app's top bar. */
function botHeader(page: Page): Locator {
  return page.locator("header").filter({ has: page.getByRole("button", { name: "More actions" }) });
}

/** "Live equity $X" in the top bar. */
async function topBarLiveEquity(page: Page): Promise<bigint> {
  const el = page.getByRole("banner").getByText(/^Live equity/);
  await expect(el).toContainText("$");
  return cents(await el.innerText());
}

/** Accounts page summary: "1 live account · Real cash $X · Allocated $Y". */
async function accountsSummary(page: Page): Promise<{ count: string; cash: bigint; allocated: bigint }> {
  const el = page.locator("main").getByText(/live accounts? · Real cash/);
  await expect(el).toContainText("Allocated $");
  const [, count, cash, allocated] = /^(\d+ live accounts?) · Real cash (\S+) · Allocated (\S+)/.exec(
    (await el.innerText()).replace(/\s+/g, " "),
  )!;
  return { count: count!, cash: cents(cash!), allocated: cents(allocated!) };
}

interface LiveKpis {
  /** "Capital $X · N bots" — capital is budgets, which trading doesn't move. */
  capital: string;
  /** "N of M". */
  running: string;
  /** "N account(s)". */
  accounts: string;
  equity: bigint;
  balance: bigint;
}

/** Overview in Live scope: the KPIs that paper activity must not touch. */
async function liveKpis(page: Page): Promise<LiveKpis> {
  const equity = kpi(page, "Total equity");
  const balance = kpi(page, "Real balance");
  await expect(equity).toContainText(/Capital \$[\d,.]+ · \d+ bots?/);
  await expect(balance).toContainText("$");
  const equityText = (await equity.innerText()).replace(/\s+/g, " ");
  const balanceText = (await balance.innerText()).replace(/\s+/g, " ");
  const runningText = (await kpi(page, "Running bots").innerText()).replace(/\s+/g, " ");
  return {
    capital: /Capital \$[\d,.]+ · \d+ bots?/.exec(equityText)![0],
    running: /\d+ of \d+/.exec(runningText)![0],
    accounts: /\d+ accounts?/.exec(balanceText)![0],
    equity: cents(equityText),
    balance: cents(balanceText),
  };
}

function scopeRadio(page: Page, scope: "Live" | "Paper"): Locator {
  return page
    .locator("main")
    .getByRole("radiogroup", { name: "Live or paper" })
    .getByRole("radio", { name: scope, exact: true });
}

async function setScope(page: Page, scope: "Live" | "Paper"): Promise<void> {
  await scopeRadio(page, scope).click();
  await expect(scopeRadio(page, scope)).toHaveAttribute("aria-checked", "true");
  if (scope === "Paper") await expect(page).toHaveURL(/[?&]scope=paper\b/);
  else await expect(page).not.toHaveURL(/[?&]scope=/);
}

/* ---------------------------------------------------------------- session */

// The api allows 5 login attempts per minute per IP: one UI sign-in per worker, shared with the later spec
// files.
test.beforeEach(async ({ page }) => {
  await useSharedSession(page, ADMIN);
});

/** Live aggregates before any paper activity (test 1), compared again by test 4. */
let baseline:
  | { kpis: LiveKpis; topBar: bigint; accounts: Awaited<ReturnType<typeof accountsSummary>>; strategies: string }
  | undefined;
let paperAccountPath = "";
let paperBotPath = "";

const STRATEGIES_SUMMARY = /\d+ strateg(?:y|ies) · \d+ active (?:paper )?bots/;

/* ---------------------------------------------------------------- tests */

test("@sim paper account: created with the $10,000 default, listed under Paper, live totals untouched", async ({
  page,
}) => {
  // The live aggregates before anything paper exists.
  await page.goto("/");
  await expectTitle(page, "Overview");
  await expect(scopeRadio(page, "Live")).toHaveAttribute("aria-checked", "true"); // the switch shows: paper is on
  const kpis = await liveKpis(page);
  const topBar = await topBarLiveEquity(page);
  await page.goto("/strategies");
  await expectTitle(page, "Strategies");
  const summary = page.locator("main").getByText(STRATEGIES_SUMMARY);
  await expect(summary).toBeVisible();
  const strategies = STRATEGIES_SUMMARY.exec((await summary.innerText()).replace(/\s+/g, " "))![0];

  await page.goto("/accounts");
  await expectTitle(page, "Accounts");
  const accounts = await accountsSummary(page);
  baseline = { kpis, topBar, accounts, strategies };
  const paperGroup = card(page, /^Paper/);
  const liveGroup = card(page, "Live");
  await expect(paperGroup).toContainText("No paper accounts yet");

  // Add account → Paper account: the dialog, with the $10,000 default.
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByRole("menuitem", { name: /^Paper account/ }).click();
  await expect(page).toHaveURL(/[?&]create=paper\b/);
  const dialog = page.getByRole("dialog", { name: "New paper account" });
  await expect(dialog.getByRole("spinbutton", { name: "Starting balance" })).toHaveValue("10000");
  const create = dialog.getByRole("button", { name: "Create paper account" });
  await expect(create).toBeDisabled(); // no name yet
  const name = dialog.getByRole("textbox", { name: "Name" });
  await name.fill(LIVE_ACCOUNT); // names are unique across live and paper
  await create.click();
  await expect(dialog.getByText("An account with this name already exists")).toBeVisible();
  await name.fill(PAPER_ACCOUNT);
  await create.click();

  // Lands on the new account's page.
  await expect(page.getByText(`${PAPER_ACCOUNT} created`)).toBeVisible();
  await expect(page).toHaveURL(/\/accounts\/[0-9a-f-]{36}$/);
  paperAccountPath = new URL(page.url()).pathname;
  const title = page.getByRole("heading", { level: 2, name: PAPER_ACCOUNT });
  await expect(title).toBeVisible();
  await expect(title.locator("..")).toContainText("PAPER");
  await expect(page.locator("main")).toContainText("Deposited $10,000.00 · withdrawn $0.00");
  await expectNoErrors(page);

  // Listed in the Paper group (tagged PAPER), not under Live; the page's live totals and the top bar don't move.
  await page.goto("/accounts");
  await expect(paperGroup.getByRole("heading")).toContainText("PAPER");
  await expect(row(paperGroup, PAPER_ACCOUNT)).toContainText("Paper · virtual money");
  await expect(row(paperGroup, PAPER_ACCOUNT)).toContainText("$10,000.00");
  await expect(paperGroup).toContainText(/1 account · Virtual cash \$10,000\.00 · In bots \$0\.00/);
  await expect(row(liveGroup, PAPER_ACCOUNT)).toHaveCount(0);
  await expect(row(liveGroup, LIVE_ACCOUNT)).toBeVisible();
  const after = await accountsSummary(page);
  expect(after.count).toBe(accounts.count);
  expectNear(after.cash, accounts.cash, "Accounts: real cash");
  expectNear(after.allocated, accounts.allocated, "Accounts: allocated");
  expectNear(await topBarLiveEquity(page), topBar, "Top bar: live equity");
});

test("@sim paper bot: the wizard in Paper mode, PAPER on review, Create & start trades on the paper venue", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await page.goto("/bots/new");
  const next = page.getByRole("button", { name: "Next", exact: true });

  await page.getByRole("radio", { name: /^Spread Market Maker/ }).click();
  await next.click();
  await page.getByRole("radio", { name: await replayedMarket(page) }).click();
  await next.click();
  await page.getByRole("spinbutton", { name: /^Spread\s*spreadCents/ }).fill("1");
  await page.getByRole("spinbutton", { name: /^Quote size\s*orderSizeShares/ }).fill("5");
  await page.getByRole("spinbutton", { name: /^Max inventory\s*maxInventoryShares/ }).fill("50");
  await page.getByRole("spinbutton", { name: /^Refresh interval\s*refreshIntervalSec/ }).fill("5");
  await next.click();

  // Budget: Live by default; Paper offers only the paper account (picked, being the only one).
  const mode = page.locator("main").getByRole("radiogroup", { name: "Live or paper" });
  await expect(mode.getByRole("radio", { name: "Live" })).toHaveAttribute("aria-checked", "true");
  await mode.getByRole("radio", { name: "Paper" }).click();
  await expect(mode.getByRole("radio", { name: "Paper" })).toHaveAttribute("aria-checked", "true");
  await expect(page.getByText(/^Virtual money on live Polymarket prices; fills are simulated/)).toBeVisible();
  const account = page.getByRole("combobox", { name: "Account" });
  await expect(account).toContainText(PAPER_ACCOUNT);
  await account.click();
  await expect(page.getByRole("option")).toHaveCount(1);
  await expect(page.getByRole("option", { name: new RegExp(`^${PAPER_ACCOUNT}`) })).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(PAPER_BOT);
  // More than the paper account's unallocated virtual cash is refused, as for a live account.
  const budget = page.getByRole("spinbutton", { name: "Initial budget" });
  await budget.fill("20000");
  await next.click();
  await expect(page.getByText("Exceeds the account's unallocated balance ($10,000.00)")).toBeVisible();
  await budget.fill("1000");
  await next.click();

  // Review: PAPER, virtual money, the paper account.
  const start = page.getByRole("button", { name: "Create & start" });
  await expect(start).toBeVisible();
  const main = page.locator("main");
  await expect(main.getByText("Virtual money", { exact: true }).locator("..")).toContainText("PAPER");
  await expect(main.getByText("Real money", { exact: true })).toHaveCount(0);
  await expect(main).toContainText(PAPER_ACCOUNT);

  // No real-money confirmation for a paper bot.
  await start.click();
  await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}/);
  paperBotPath = new URL(page.url()).pathname;
  await expect(page.getByText(`${PAPER_BOT} created and started`)).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: PAPER_BOT })).toBeVisible();
  const header = botHeader(page);
  await expect(header).toContainText("PAPER");
  await expect(header).not.toContainText("LIVE");
  await expect(header).toContainText("Running");
  await expect(header.getByRole("link", { name: PAPER_ACCOUNT })).toBeVisible();

  // It trades on the paper venue: quotes placed, then fills (the Trades count).
  await page.getByRole("tab", { name: /^Logs/ }).click();
  await expect(
    page
      .getByRole("tabpanel")
      .getByRole("button", { name: /ORDER Placed/ })
      .first(),
  ).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("tab", { name: /^Trades\s*[1-9]/ })).toBeVisible({ timeout: 90_000 });
  await page.getByRole("tab", { name: /^Trades/ }).click();
  await expect(
    page
      .getByRole("tabpanel")
      .getByRole("row")
      .filter({ hasText: /BUY|SELL/ })
      .first(),
  ).toBeVisible();
  await expect(header).toContainText("Running");
  await expectNoErrors(page);

  // Bots list: the paper bot carries the PAPER tag, a live one doesn't.
  await page.goto("/bots");
  await expect(row(page, PAPER_BOT)).toContainText("PAPER");
  await expect(row(page, LIVE_BOT)).not.toContainText("PAPER");
});

test("@sim paper account page: deposit $500, withdraw $200, the ledger and the balance strip follow", async ({
  page,
}) => {
  await page.goto(paperAccountPath);
  await expect(page.getByRole("heading", { level: 2, name: PAPER_ACCOUNT })).toBeVisible();
  const main = page.locator("main");
  // No wallet sync or credentials on a paper account.
  await expect(page.getByRole("button", { name: "Update credentials" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^Sync now/ })).toHaveCount(0);
  // The balance strip (not the "Virtual cash history" card below it).
  const strip = main.locator("section").filter({ hasText: /^Virtual cash\$/ });
  await expect(strip).toContainText("Deposited $10,000.00 · withdrawn $0.00");
  // In bots: the bot's capital — its $1,000 budget plus the P&L so far.
  const inBots = strip.locator("> div").filter({ hasText: /^In bots/ });
  await expect(inBots).toContainText("1 bot");
  expectNear(cents(await inBots.innerText()), 100_000n, "In bots");
  const ledger = card(page, "Virtual cash history");
  const ledgerRow = (type: string) => ledger.getByRole("row").filter({ hasText: type });
  await expect(ledgerRow("Starting balance")).toContainText("+$10,000.00");

  // Deposit $500.
  await page.getByRole("button", { name: "Deposit", exact: true }).click();
  let dialog = page.getByRole("dialog", { name: `Deposit to ${PAPER_ACCOUNT}` });
  await dialog.getByRole("spinbutton", { name: "Amount" }).fill("500");
  await dialog.getByRole("button", { name: "Deposit $500.00" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(`Deposited $500.00 to ${PAPER_ACCOUNT}`)).toBeVisible();
  await expect(strip).toContainText("Deposited $10,500.00 · withdrawn $0.00");
  await expect(ledgerRow("Deposit")).toContainText("+$500.00");

  // Withdraw: more than the unallocated cash is refused in the form, and the button stays disabled.
  await page.getByRole("button", { name: "Withdraw", exact: true }).click();
  dialog = page.getByRole("dialog", { name: `Withdraw from ${PAPER_ACCOUNT}` });
  const unallocated = cents(await dialog.getByText(/^Unallocated: /).innerText());
  expect(unallocated > 900_000n, `unallocated ${unallocated}`).toBe(true); // 10,000 + 500 − the bot's 1,000
  const amount = dialog.getByRole("spinbutton", { name: "Amount" });
  await amount.fill("50000");
  await expect(amount).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByText(/^Max \$[\d,.]+ — only unallocated funds can be withdrawn$/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: /^Withdraw/ })).toBeDisabled();

  await amount.fill("200");
  await expect(amount).toHaveAttribute("aria-invalid", "false");
  await dialog.getByRole("button", { name: "Withdraw $200.00" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText(`Withdrew $200.00 from ${PAPER_ACCOUNT}`)).toBeVisible();
  await expect(strip).toContainText("Deposited $10,500.00 · withdrawn $200.00");
  await expect(ledgerRow("Withdrawal")).toContainText("−$200.00");
  await expect(ledger.getByRole("row").filter({ hasText: /Starting balance|Deposit|Withdrawal/ })).toHaveCount(3);
  await expectNoErrors(page);

  // A reload shows the same server state.
  await page.reload();
  await expect(strip).toContainText("Deposited $10,500.00 · withdrawn $200.00");
  await expect(ledgerRow("Withdrawal")).toContainText("−$200.00");
});

test("@sim Live | Paper scope: Overview, Leaderboard, Strategies; live numbers unchanged, activity not mixed", async ({
  page,
}) => {
  expect(baseline, "the first test captured the live baseline").toBeDefined();
  const b = baseline!;
  const main = page.locator("main");
  const feed = card(page, "Activity");

  // Overview, Live (the default): the live KPIs as before any paper activity.
  await page.goto("/");
  await expectTitle(page, "Overview");
  await expect(scopeRadio(page, "Live")).toHaveAttribute("aria-checked", "true");
  const live = await liveKpis(page);
  expect(live.capital).toBe(b.kpis.capital);
  expect(live.running).toBe(b.kpis.running);
  expect(live.accounts).toBe(b.kpis.accounts);
  expectNear(live.equity, b.kpis.equity, "Overview: total equity");
  expectNear(live.balance, b.kpis.balance, "Overview: real balance");
  expectNear(await topBarLiveEquity(page), b.topBar, "Top bar: live equity");
  await expect(main.getByText("PAPER", { exact: true })).toHaveCount(0);
  await expect(feed.getByRole("link").first()).toBeVisible();
  await expect(feed).not.toContainText(PAPER_BOT);

  // Paper: in the URL, every KPI tagged PAPER, virtual cash instead of the real balance, only the paper bot.
  await setScope(page, "Paper");
  await expect(main.getByText(/^PAPER\s*Virtual money on live prices$/)).toBeVisible();
  await expect(kpi(page, "Real balance")).toHaveCount(0);
  for (const label of ["Total equity", "Total PnL", "Running bots", "Virtual cash"]) {
    await expect(kpi(page, label)).toContainText("PAPER");
  }
  await expect(kpi(page, "Total equity")).toContainText(/Capital \$1,000\.00 · 1 bot\b/);
  await expect(kpi(page, "Running bots")).toContainText(/1\s*of 1/);
  await expect(kpi(page, "Virtual cash")).toContainText("1 account");
  await expect(feed.getByRole("link", { name: new RegExp(PAPER_BOT) }).first()).toBeVisible();
  await expect(feed).not.toContainText(LIVE_BOT);
  await expectNoErrors(page);
  // The scope lives in the URL: a reload keeps it.
  await page.reload();
  await expect(scopeRadio(page, "Paper")).toHaveAttribute("aria-checked", "true");
  await expect(kpi(page, "Virtual cash")).toBeVisible();

  // Back to Live: the live numbers again, no paper items in the feed.
  await setScope(page, "Live");
  const back = await liveKpis(page);
  expect(back.capital).toBe(b.kpis.capital);
  expect(back.running).toBe(b.kpis.running);
  expect(back.accounts).toBe(b.kpis.accounts);
  expectNear(back.balance, b.kpis.balance, "Overview: real balance");
  await expect(main.getByText("PAPER", { exact: true })).toHaveCount(0);
  await expect(feed.getByRole("link").first()).toBeVisible();
  await expect(feed).not.toContainText(PAPER_BOT);

  // Leaderboard: the live bots in Live, the paper bot (tagged) in Paper; the account filter follows the scope.
  await page.goto("/leaderboard");
  await expectTitle(page, "Leaderboard");
  await expect(row(page, LIVE_BOT)).toBeVisible();
  await expect(row(page, PAPER_BOT)).toHaveCount(0);
  await setScope(page, "Paper");
  await expect(row(page, PAPER_BOT)).toContainText("PAPER");
  await expect(row(page, LIVE_BOT)).toHaveCount(0);
  await page.getByRole("combobox", { name: "Account" }).click();
  await expect(page.getByRole("option", { name: PAPER_ACCOUNT, exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: LIVE_ACCOUNT, exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expectNoErrors(page);
  await setScope(page, "Live");
  await expect(row(page, LIVE_BOT)).toBeVisible();
  await expect(row(page, PAPER_BOT)).toHaveCount(0);

  // Strategies: the counts cover the bots of the scope.
  await page.goto("/strategies");
  await expectTitle(page, "Strategies");
  const summary = main.getByText(STRATEGIES_SUMMARY);
  await expect(summary).toContainText(b.strategies);
  await setScope(page, "Paper");
  await expect(summary).toContainText(/· 1 active paper bots/);
  await expect(main.getByText("PAPER", { exact: true }).first()).toBeVisible();
  const mm = main
    .locator("section")
    .filter({ has: page.getByRole("link", { name: "Spread Market Maker", exact: true }) });
  await expect(mm.getByText("Bots", { exact: true }).locator("..")).toContainText(/1\s*\/ 1/);
  await expectNoErrors(page);
  await setScope(page, "Live");
  await expect(summary).toContainText(b.strategies);
  await expect(main.getByText("PAPER", { exact: true })).toHaveCount(0);
});

test("@sim Promote to live: clone a paper bot to a live account, confirm real money", async ({ page }) => {
  await page.goto(paperBotPath);
  await expect(page.getByRole("heading", { level: 1, name: PAPER_BOT })).toBeVisible();
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Clone to live account" }).click();
  await expect(page).toHaveURL(/\/bots\/new\?.*cloneFrom=[0-9a-f-]{36}/);
  await expect(page).toHaveURL(/[?&]target=live\b/);

  // The promotion notice; it opens on the budget step with the mode fixed to live and the risk limits flagged.
  await expect(page.getByText(`Promoting paper bot “${PAPER_BOT}”`)).toBeVisible();
  await expect(page.getByText("Budget and risk limits were sized for virtual money — review them.")).toBeVisible();
  await expect(page.getByText(`Trades real money — promoted from ${PAPER_BOT}`)).toBeVisible();
  await expect(page.locator("main").getByRole("radiogroup", { name: "Live or paper" })).toHaveCount(0);
  // The wizard's "Risk limits" section (the innermost one: the step card around it is a section too).
  const risk = page
    .locator("main section")
    .filter({ has: page.getByRole("heading", { name: "Risk limits", exact: true }) })
    .filter({ hasNot: page.locator("section") });
  await expect(risk).toContainText("Sized for virtual money on the paper bot — review them before trading real money.");
  await expect(risk).toHaveClass(/border-warn-border/);

  // Only live accounts: the only one is picked; the paper account isn't offered.
  const account = page.getByRole("combobox", { name: "Account" });
  await expect(page.getByText("The only connected Polymarket account was selected.")).toBeVisible();
  await expect(account).toContainText(LIVE_ACCOUNT);
  await account.click();
  await expect(page.getByRole("option", { name: new RegExp(`^${LIVE_ACCOUNT}`) })).toBeVisible();
  await expect(page.getByRole("option", { name: new RegExp(PAPER_ACCOUNT) })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("textbox", { name: "Name", exact: true }).fill(PROMOTED);
  const budget = page.getByRole("spinbutton", { name: "Initial budget" });
  await expect(budget).toHaveValue(""); // re-entered for real money
  await budget.fill("20");
  await page.getByRole("button", { name: "Next", exact: true }).click();
  const start = page.getByRole("button", { name: "Create & start" });
  await expect(start).toBeVisible();
  await expect(page.locator("main").getByText("Real money", { exact: true }).locator("..")).toContainText("LIVE");

  // Create & start asks first; Cancel creates nothing.
  await start.click();
  const confirm = page.getByRole("dialog", { name: "Start trading real money?" });
  await expect(confirm).toContainText(`This bot will trade real money on ${LIVE_ACCOUNT}.`);
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(confirm).toBeHidden();
  await expect(page).toHaveURL(/\/bots\/new\?/);
  const bots = await page.request.get("/api/v1/bots", { headers: { "x-astra-client": "web" } });
  expect(bots.ok()).toBe(true);
  expect(await bots.text()).not.toContain(PROMOTED);

  // "Sim main" is on the sim venue, so confirming is safe here: the new live bot records where it came from.
  await start.click();
  await confirm.getByRole("button", { name: "Create & start" }).click();
  await expect(page).toHaveURL(/\/bots\/[0-9a-f-]{36}/);
  await expect(page.getByText(`${PROMOTED} created and started`)).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: PROMOTED })).toBeVisible();
  const header = botHeader(page);
  await expect(header).toContainText("LIVE");
  await expect(header).not.toContainText("PAPER");
  await expect(header.getByRole("link", { name: LIVE_ACCOUNT })).toBeVisible();
  // "Promoted from" and the link are spaced by a flex gap, not a text space.
  await expect(header).toContainText(new RegExp(`Promoted from\\s*${PAPER_BOT}`));

  // Leave it paused: the scenarios after this file count running live bots.
  await expect(header).toContainText("Running");
  await header.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(header).toContainText("Paused");

  // The link leads back to the paper bot.
  await header.getByRole("link", { name: PAPER_BOT }).click();
  await expect(page.getByRole("heading", { level: 1, name: PAPER_BOT })).toBeVisible();
});

test("@sim delete a paper account: its bot stopped and archived first, then a typed-name confirmation", async ({
  page,
}) => {
  test.setTimeout(150_000);
  // Blocked while a bot is on the account.
  await page.goto(paperAccountPath);
  await expect(page.getByRole("heading", { level: 2, name: PAPER_ACCOUNT })).toBeVisible();
  await expect(page.getByRole("button", { name: "Delete", exact: true })).toBeDisabled();

  // Stop & close the paper bot, then archive it with its cash.
  await page.goto(paperBotPath);
  const header = botHeader(page);
  await expect(header).toContainText("Running");
  await header.getByRole("button", { name: "Stop…" }).click();
  let dialog = page.getByRole("dialog", { name: `Stop ${PAPER_BOT}?` });
  await dialog.getByRole("radio", { name: /^Stop & close all positions/ }).click();
  await dialog.getByRole("button", { name: "Stop & close positions" }).click();
  await expect(header).toContainText("Stopped", { timeout: 90_000 });

  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "Archive" }).click();
  dialog = page.getByRole("dialog", { name: `Archive ${PAPER_BOT}?` });
  await dialog.getByRole("button", { name: /^Withdraw \$[\d,.]+ & archive$/ }).click();
  await expect(dialog).toBeHidden();
  await expect(header).toContainText("Archived");

  // Delete, confirmed by typing the name.
  await page.goto(paperAccountPath);
  const del = page.getByRole("button", { name: "Delete", exact: true });
  await expect(del).toBeEnabled();
  await del.click();
  dialog = page.getByRole("dialog", { name: `Delete ${PAPER_ACCOUNT}?` });
  await expect(dialog).toContainText(/The virtual balance \(\$[\d,.]+\) and history of this paper account will be/);
  const confirm = dialog.getByRole("button", { name: "Delete paper account" });
  await expect(confirm).toBeDisabled();
  const typed = dialog.getByRole("textbox", { name: `Type ${PAPER_ACCOUNT} to confirm` });
  await typed.fill(PAPER_ACCOUNT.slice(0, -1));
  await expect(confirm).toBeDisabled();
  await typed.fill(PAPER_ACCOUNT);
  await expect(confirm).toBeEnabled();
  await confirm.click();

  await expect(page).toHaveURL(/\/accounts$/);
  await expect(page.getByText(`${PAPER_ACCOUNT} deleted`)).toBeVisible();
  await expect(row(page, PAPER_ACCOUNT)).toHaveCount(0);
  await expect(card(page, /^Paper/)).toContainText("No paper accounts yet");
  await expect(row(page, LIVE_ACCOUNT)).toBeVisible();
  await page.reload();
  await expect(row(page, LIVE_ACCOUNT)).toBeVisible();
  await expect(row(page, PAPER_ACCOUNT)).toHaveCount(0);
  await expectNoErrors(page);
});
