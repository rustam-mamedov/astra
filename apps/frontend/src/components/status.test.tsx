import { SCHEDULE_PRESETS, type Bot } from "@astra/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotStatus, ModeBadge, PaperBadge } from "./status";

/* PAPER is an accent-tinted sibling of LIVE; `sm` fits table cells. */

describe("mode badges", () => {
  it("renders PAPER with the virtual-money hint", () => {
    const html = renderToStaticMarkup(<PaperBadge />);
    expect(html).toContain(">PAPER<");
    expect(html).toContain('title="Paper trading: virtual money"');
    expect(html).toContain("bg-info-tint");
    expect(html).toContain("h-[22px]");
  });

  it("has a compact size", () => {
    const html = renderToStaticMarkup(<PaperBadge size="sm" />);
    expect(html).toContain("h-[18px]");
    expect(html).not.toContain("h-[22px]");
  });

  it("picks the badge by mode", () => {
    expect(renderToStaticMarkup(<ModeBadge mode="paper" size="sm" />)).toContain(">PAPER<");
    const live = renderToStaticMarkup(<ModeBadge mode="live" />);
    expect(live).toContain(">LIVE<");
    expect(live).not.toContain("PAPER");
  });
});

/* A running bot outside its trading schedule says so next to its status. */

describe("bot status — trading schedule", () => {
  afterEach(() => vi.useRealTimers());

  const usOpen = SCHEDULE_PRESETS.find((p) => p.id === "skip-us-open")!.build("UTC");
  const bot = (status: Bot["status"], over: Partial<Bot> = {}) =>
    ({ status, archived: false, ...over }) as Pick<Bot, "status" | "statusReason" | "errorMessage" | "archived">;
  const at = (iso: string) => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse(iso));
  };

  it("shows blocked entries while outside the schedule", () => {
    at("2026-10-08T13:00:00Z"); // Thu 09:00 New York
    const html = renderToStaticMarkup(<BotStatus bot={bot("running")} risk={{ schedule: usOpen }} />);
    expect(html).toContain(">Blocked · until ");
    expect(html).toContain('title="New entries blocked until ');
    expect(html).toContain("outside the trading schedule: Block entries Mon–Fri 08:00–12:00 · New York.");
    expect(html).toContain('aria-label="New entries blocked until ');
    expect(html).toContain("text-muted-foreground");
  });

  it("says nothing while entries are allowed, when not running, or without detail", () => {
    at("2026-10-08T17:00:00Z");
    expect(renderToStaticMarkup(<BotStatus bot={bot("running")} risk={{ schedule: usOpen }} />)).not.toContain(
      "Blocked",
    );
    at("2026-10-08T13:00:00Z");
    expect(renderToStaticMarkup(<BotStatus bot={bot("paused")} risk={{ schedule: usOpen }} />)).not.toContain(
      "Blocked",
    );
    expect(
      renderToStaticMarkup(<BotStatus bot={bot("running")} risk={{ schedule: usOpen }} showDetail={false} />),
    ).not.toContain("Blocked");
    expect(renderToStaticMarkup(<BotStatus bot={bot("running")} />)).not.toContain("Blocked");
  });

  it("warns about a stored schedule that doesn't parse", () => {
    at("2026-10-08T13:00:00Z");
    const html = renderToStaticMarkup(
      <BotStatus bot={bot("running")} risk={{ schedule: { ...usOpen, timezone: "Mars/Olympus" } }} />,
    );
    expect(html).toContain(">Schedule invalid<");
    expect(html).toContain('aria-label="Schedule invalid, new entries blocked. ');
    expect(html).toContain("text-warn");
  });
});
