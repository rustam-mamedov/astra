import { describe, expect, it } from "vitest";
import { takerDelayOfRow } from "./mappers.js";
import { paperState } from "./read.service.js";

/** `GET /system/state` paper fields from the engine's `astra:engine:paper` value. */
describe("paperState", () => {
  it("absent or unreadable: paper off, no taker fields", () => {
    expect(paperState(null)).toEqual({ paperEnabled: false });
    expect(paperState("not json")).toEqual({ paperEnabled: false });
    expect(paperState("42")).toEqual({ paperEnabled: false });
  });

  it("passes a well-formed value through", () => {
    expect(paperState(JSON.stringify({ paperEnabled: true, takerDelayMs: 150, takerDelaySource: "config" }))).toEqual({
      paperEnabled: true,
      takerDelayMs: 150,
      takerDelaySource: "config",
    });
    expect(
      paperState(JSON.stringify({ paperEnabled: true, takerDelayMs: 0, takerDelaySource: "calibrated" })),
    ).toMatchObject({ takerDelayMs: 0 });
  });

  it("drops a malformed taker delay but keeps the flag", () => {
    for (const bad of [
      { takerDelayMs: -1, takerDelaySource: "config" },
      { takerDelayMs: 1.5, takerDelaySource: "config" },
      { takerDelayMs: 150, takerDelaySource: "guess" },
      { takerDelayMs: 150 },
    ]) {
      expect(paperState(JSON.stringify({ paperEnabled: true, ...bad }))).toEqual({ paperEnabled: true });
    }
    expect(paperState(JSON.stringify({ paperEnabled: "yes" }))).toEqual({ paperEnabled: false });
  });
});

/** `Market.takerDelayMs` from `markets.taker_delay_mode` / `taker_delay_ms` and the engine's itode delay. */
describe("takerDelayOfRow", () => {
  it("itode: the engine's current delay, else the stored one; sports: the stored hold; none: absent", () => {
    expect(takerDelayOfRow({ takerDelayMode: "sync", takerDelayMs: 150 }, 180)).toBe(180);
    expect(takerDelayOfRow({ takerDelayMode: "sync", takerDelayMs: 150 })).toBe(150);
    expect(takerDelayOfRow({ takerDelayMode: "async", takerDelayMs: 3000 }, 180)).toBe(3000);
    expect(takerDelayOfRow({ takerDelayMode: null, takerDelayMs: null }, 180)).toBeUndefined();
    expect(takerDelayOfRow({ takerDelayMode: "sync", takerDelayMs: 150 }, 0)).toBeUndefined();
    expect(takerDelayOfRow({ takerDelayMode: "async", takerDelayMs: null })).toBeUndefined();
  });
});
