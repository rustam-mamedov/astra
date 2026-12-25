/// <reference lib="dom" />
/**
 * Regenerates the README screenshots in `docs/images`: `pnpm --filter @astra/frontend screenshots`.
 *
 * Runs the dashboard in its default mock mode (synthetic data, no backend) in headless Chromium with a fixed clock,
 * timezone and seed and with the simulator paused, so a rerun shows the same numbers. Needs the Playwright browser:
 * `pnpm --filter @astra/frontend exec playwright install chromium`.
 */
import path from "node:path";
import { chromium, expect, type Browser, type Page } from "@playwright/test";
import { createServer } from "vite";
import type { DemoScenario } from "../src/mock/seed/scenario.ts";

const FRONTEND = path.resolve(import.meta.dirname, "..");
const OUT = path.resolve(FRONTEND, "../../docs/images");
/** 11 minutes into a 15-minute window, so the momentum bots hold positions and orders. */
const NOW = new Date("2026-10-20T14:41:00Z");

type Theme = "dark" | "light";

async function openDemo(
  browser: Browser,
  origin: string,
  theme: Theme,
  scenario: DemoScenario = "healthy",
): Promise<Page> {
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    timezoneId: "UTC",
    locale: "en-US",
    colorScheme: theme,
    reducedMotion: "reduce",
  });
  await context.addInitScript(
    (stored) => {
      for (const [key, state] of Object.entries(stored)) {
        if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ state, version: 0 }));
      }
    },
    { "astra.ui": { theme }, "astra.devtools": { simulatorPaused: true, rareEvents: false, scenario } },
  );
  const page = await context.newPage();
  page.on("pageerror", (err) => {
    throw err;
  });
  await page.clock.setFixedTime(NOW);
  await page.goto("/login");
  await page.getByLabel("Username").fill("admin");
  await page.getByLabel("Password").fill("astra");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "User menu" })).toBeVisible();
  return page;
}

async function shoot(page: Page, name: string, height = 900): Promise<void> {
  await page.setViewportSize({ width: 1440, height });
  // The floating developer-tools button exists only in mock mode; toasts and tooltips are transient.
  await page.addStyleTag({ content: `button[aria-label="Developer tools"] { display: none !important; }` });
  await page.mouse.move(0, 0);
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
    // Chromium formats number inputs with the operating system's decimal separator; text inputs show the raw value.
    for (const input of document.querySelectorAll<HTMLInputElement>("input[type=number]")) input.type = "text";
  });
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1_500);
  await page.screenshot({ path: path.join(OUT, `${name}.png`) });
  console.log(`docs/images/${name}.png`);
}

/** Navigates inside the app: a page load would restart the simulator and fill the feed with "resumed" lines. */
async function go(page: Page, section: "Overview" | "Bots" | "Leaderboard"): Promise<void> {
  await page.getByRole("navigation").getByRole("link", { name: section }).first().click();
}

async function openBot(page: Page, name: string): Promise<void> {
  await go(page, "Bots");
  await page.getByRole("link", { name, exact: true }).first().click();
  await expect(page.getByRole("heading", { level: 1, name, exact: true })).toBeVisible();
}

async function compare(page: Page, names: string[]): Promise<void> {
  await go(page, "Leaderboard");
  for (const name of names) await page.getByRole("checkbox", { name: `Compare ${name}`, exact: true }).click();
  await page.getByRole("link", { name: /^Compare/ }).click();
  await expect(page.getByText("ROI over time")).toBeVisible();
}

const server = await createServer({
  root: FRONTEND,
  mode: "development",
  logLevel: "error",
  server: { port: 5299, strictPort: false, host: "127.0.0.1" },
});
await server.listen();
const browser = await chromium.launch();
try {
  const origin = server.resolvedUrls!.local[0]!;

  for (const theme of ["dark", "light"] as const) {
    const page = await openDemo(browser, origin, theme);
    await expect(page.getByText("Total equity")).toBeVisible();
    await shoot(page, `overview-${theme}`, 1010);
    await page.context().close();
  }

  const incidents = await openDemo(browser, origin, "dark", "incidents");
  await expect(incidents.getByText("Balance mismatch on Research")).toBeVisible();
  await shoot(incidents, "alerts-dark", 760);
  await incidents.context().close();

  const dark = await openDemo(browser, origin, "dark");
  await openBot(dark, "btc-momo-fast");
  await shoot(dark, "bot-dark");
  await compare(dark, ["btc-momo-fast", "mm-research", "mm-fed-rates", "favorites-sports"]);
  await shoot(dark, "compare-dark");
  await dark.context().close();

  const light = await openDemo(browser, origin, "light");
  await go(light, "Leaderboard");
  await shoot(light, "leaderboard-light", 640);
  await light.getByRole("link", { name: "New bot" }).first().click();
  await expect(light).toHaveURL(/\/bots\/new/);
  await light.getByRole("main").getByText("Crypto Up/Down Momentum", { exact: true }).first().click();
  const next = light.getByRole("button", { name: "Next" });
  await next.click();
  await light.getByRole("row").filter({ hasText: "BTC Up or Down 15m" }).getByRole("checkbox").click();
  await next.click();
  await expect(light.getByText("Step 3 of 5")).toBeVisible();
  await shoot(light, "wizard-light");
  await light.context().close();
} finally {
  await browser.close();
  await server.close();
}
