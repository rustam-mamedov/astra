import { expect, test } from "@playwright/test";
import { credentials, expectNoErrors, expectTitle, signIn, signOut, watchRealtime } from "./helpers";

/**
 * Smoke against the real api + engine in sim: login, the bots list, a bot page that updates live over
 * socket.io without reloading. The stack (`ui:sim-stack`) seeds one sim account and a running Spread MM bot.
 */
const BOT = "UI smoke MM";

test("@sim rejects a wrong password", async ({ page }) => {
  await page.goto("/login");
  await page.getByLabel("Username").fill("admin");
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page).toHaveURL(/\/login/);
});

test("@sim login, bots list, a bot page updating live, logout", async ({ page }) => {
  const rt = watchRealtime(page);
  let loads = 0;
  page.on("load", () => loads++);

  await signIn(page, {
    username: "admin",
    password: credentials("UI_ADMIN_PASSWORD", "UI_ADMIN_PASSWORD").password,
  });
  await expectTitle(page, "Overview");
  await expectNoErrors(page);

  await page
    .getByRole("link", { name: /^Bots\b/ })
    .first()
    .click(); // the nav link carries a count once bots load
  await expectTitle(page, "Bots");
  const row = page.getByRole("row").filter({ has: page.getByRole("link", { name: BOT }) });
  await expect(row).toBeVisible();
  await expect(row).toContainText(/Running/i);

  await row.getByRole("link", { name: BOT }).click();
  await expect(page.getByRole("heading", { level: 1, name: BOT })).toBeVisible();
  await expectNoErrors(page);
  const loadsBefore = loads;

  // Logs arrive over the socket: new lines appear in the open tab with no reload and no refetch by the test.
  await page.getByRole("tab", { name: /^Logs/ }).click();
  const panel = page.getByRole("tabpanel");
  await expect(panel).toContainText(/Placed|Quot|Cancel/i);
  // The counter first: a frame that lands between the two reads is then counted as new, not before.
  const eventsBefore = rt.events();
  const first = await panel.innerText();
  await expect
    .poll(async () => rt.events() > eventsBefore && (await panel.innerText()) !== first, { timeout: 45_000 })
    .toBe(true);
  expect(rt.connected()).toBe(true);
  expect(loads).toBe(loadsBefore);

  // The order and trade counters on the tab bar follow the engine as well.
  await page.getByRole("tab", { name: /^Orders/ }).click();
  await expect(page.getByRole("tabpanel")).toContainText(/BUY|SELL/);

  await signOut(page);
});
