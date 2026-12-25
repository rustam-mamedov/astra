import type { Bot } from "@astra/shared";
import { useState } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { useBotSelection } from "./selection";

/* The selection belongs to one view — a filter or group change drops it. */

const BOTS = [{ id: "b1" }, { id: "b2" }] as Bot[];

/** Steps through render-phase updates (the server renderer re-renders in place) and logs `ids` per render. */
function Probe({ log }: { log: [number, string[]][] }) {
  const [step, setStep] = useState(0);
  const sel = useBotSelection(BOTS, step < 2 ? "all|running" : "grp_core|running");
  log.push([step, sel.ids]);
  if (step === 0) {
    sel.toggle("b1", true);
    setStep(1);
  } else if (step === 1) setStep(2);
  return null;
}

describe("useBotSelection", () => {
  it("resets when its key changes", () => {
    const log: [number, string[]][] = [];
    renderToStaticMarkup(<Probe log={log} />);
    expect(log.find(([s]) => s === 1)?.[1]).toEqual(["b1"]);
    // No render under the new key shows the old selection.
    for (const [s, ids] of log) if (s === 2) expect(ids).toEqual([]);
    expect(log.at(-1)).toEqual([2, []]);
  });
});
