import { SCHEDULE_PRESETS, TradingScheduleSchema, type TradingSchedule } from "@astra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { renderToStaticMarkup } from "react-dom/server";
import { Controller, useForm } from "react-hook-form";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ScheduleEditor } from "./schedule-editor";

/* Schedule editor, rendered statically (no DOM in the test env): what each state shows. */

const NOW = Date.parse("2026-10-08T13:00:00Z"); // Thu 09:00 New York
const usOpen = SCHEDULE_PRESETS.find((p) => p.id === "skip-us-open")!.build("UTC");

function render(value: TradingSchedule | null | undefined, opts: { running?: boolean; disabled?: boolean } = {}) {
  return renderToStaticMarkup(
    <TooltipProvider>
      <ScheduleEditor value={value} onChange={() => {}} systemTz="UTC" now={NOW} {...opts} />
    </TooltipProvider>,
  );
}

describe("schedule editor", () => {
  it("shows only the switch while off", () => {
    const html = render(undefined);
    expect(html).toContain('role="switch"');
    expect(html).toContain('aria-checked="false"');
    expect(html).toContain("Off — the bot may open new positions at any time");
    expect(html).not.toContain("Schedule presets");
    expect(render(null)).toContain('aria-checked="false"');
  });

  it("marks the matching preset and the picked days", () => {
    const html = render(usOpen);
    expect(html).toContain('aria-checked="true"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>Skip US open</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Custom</);
    expect(html).toContain('role="group" aria-label="Window 1 start days"');
    expect(html).toContain('aria-pressed="true" aria-label="Monday"');
    expect(html).toContain('aria-pressed="false" aria-label="Saturday"');
    expect(html).toMatch(/aria-label="Window 1 start"[^>]*value="08:00"/);
    expect(html).toMatch(/aria-label="Window 1 end"[^>]*value="12:00"/);
    expect(html).toContain("New York · America/New_York · UTC−4");
    expect(html).toMatch(/role="radio" aria-checked="true"[^>]*>Block entries during</);
    // A single window can't be removed.
    expect(html).not.toContain("Remove window 1");
    expect(html).toContain("Add window");
  });

  it("shows custom windows, overnight rows and per-window errors", () => {
    const custom: TradingSchedule = {
      mode: "block",
      timezone: "UTC",
      windows: [
        { days: [5], start: "22:00", end: "02:00" },
        { days: [], start: "9", end: "12:00" },
      ],
    };
    // No errors prop: the editor reads them off the value, so they show while editing, before any submit.
    const html = render(custom);
    expect(html).toMatch(/aria-pressed="true"[^>]*>Custom</);
    expect(html).toContain("→ next day");
    expect(html).toContain("Remove window 2");
    expect(html).toContain("Pick at least one day");
    expect(html).toContain("Use HH:MM");
    // Invalid: no preview, no status.
    expect(html).toContain("Fix the schedule to see the week.");
    expect(html).not.toContain("entries allowed");
  });

  it("shows schedule-level errors", () => {
    expect(render({ ...usOpen, timezone: "Mars/Olympus" })).toContain("Unknown timezone");
    const always = {
      ...usOpen,
      windows: [{ days: [1, 2, 3, 4, 5, 6, 7], start: "00:00", end: "24:00" }],
    };
    expect(render(always)).toContain("The schedule never allows new entries");
    expect(render({ ...usOpen, mode: "sometimes" as never })).toMatch(/Invalid option/i);
  });

  it("previews the week and the state now", () => {
    const html = render(usOpen);
    expect(html).toContain('aria-label="Week preview: Block entries Mon–Fri 08:00–12:00 · New York"');
    expect(html).toContain("Entries blocked — your windows");
    expect(html).toContain("Entries allowed<");
    const allow = render({ ...usOpen, mode: "allow" });
    expect(allow).toContain("Entries allowed — your windows");
    expect(allow).toMatch(/role="radio" aria-checked="true"[^>]*>Allow entries only during</);
    expect(html).toContain(">Schedule time<");
    expect(html).toContain('title="Now"');
    expect(html).toContain("If running now: entries blocked · allowed from");
    expect(render(usOpen, { running: true })).toContain("Now: entries blocked · allowed from");
    expect(html).toContain("resting buy orders are cancelled");
  });

  it("locks the editing controls when disabled, but not the preview toggle or the preset hints", () => {
    const two: TradingSchedule = {
      ...usOpen,
      windows: [usOpen.windows[0]!, { days: [6], start: "10:00", end: "12:00" }],
    };
    const html = render(two, { disabled: true });
    expect(html).toMatch(/role="switch"[^>]*disabled=""/);
    expect(html).toMatch(/aria-disabled="true"[^>]*>Skip US open</);
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Skip US open</);
    expect(html).toMatch(/role="radio"[^>]*disabled=""[^>]*>Block entries during</);
    expect(html).toMatch(/aria-label="Monday"[^>]*disabled=""/);
    expect(html).toMatch(/aria-label="Window 1 start"[^>]*disabled=""/);
    expect(html).toMatch(/id="schedule-tz"[^>]*disabled=""/);
    expect(html).not.toContain("Add window");
    expect(html).not.toContain("Remove window");
    expect(html).not.toMatch(/disabled=""[^>]*>Schedule time</);
    expect(html).not.toMatch(/disabled=""[^>]*>Your time</);
  });

  it("passes the tooltip trigger's props through to a preset chip", () => {
    const html = render(usOpen);
    // `Hint` → `TooltipTrigger asChild` merges data-slot / data-state into the chip button.
    expect(html).toMatch(/<button[^>]*data-slot="tooltip-trigger"[^>]*>Skip US open</);
  });

  it("shows a schedule's errors inside a react-hook-form form before any validation ran", () => {
    // The risk form's schedule field (lib/risk-form.ts).
    const Schema = z.object({
      risk: z.object({ schedule: TradingScheduleSchema.nullable().optional() }),
    });
    function Form() {
      const form = useForm<z.infer<typeof Schema>>({
        resolver: zodResolver(Schema) as never,
        mode: "onChange",
        defaultValues: {
          risk: {
            schedule: {
              mode: "block",
              timezone: "UTC",
              windows: [{ days: [], start: "9", end: "12:00" }],
            },
          },
        },
      });
      return (
        <Controller
          control={form.control}
          name="risk.schedule"
          render={({ field }) => (
            <ScheduleEditor
              value={field.value}
              onChange={field.onChange}
              onBlur={field.onBlur}
              systemTz="UTC"
              now={NOW}
            />
          )}
        />
      );
    }
    const html = renderToStaticMarkup(
      <TooltipProvider>
        <Form />
      </TooltipProvider>,
    );
    expect(html).toContain("Pick at least one day");
    expect(html).toContain("Use HH:MM");
    expect(html).toMatch(/aria-label="Window 1 start"[^>]*aria-invalid="true"/);
  });

  it("hides Add window at 8 windows", () => {
    const full: TradingSchedule = {
      ...usOpen,
      windows: Array.from({ length: 8 }, () => usOpen.windows[0]!),
    };
    expect(render(full)).not.toContain("Add window");
  });
});
