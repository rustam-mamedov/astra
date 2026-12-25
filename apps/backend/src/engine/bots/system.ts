/**
 * `system.*` command handlers: the kill switch.
 *
 * - Activation is risk-reducing: the flag, `halted` and the cancels apply synchronously (cancels batched per
 *   account, ≤ 60 ids per `DELETE /orders`, priority lane), then the `system_state` write is awaited ≤ 2 s. The
 *   reply comes right after the initiation; the summary notification is sent when the stops it started are done.
 * - Dismissal is risk-increasing: the row is cleared in the database first, then in memory.
 */
import {
  ACCOUNT_STATUS_LABELS,
  ApiError,
  type BotRisk,
  type KillSwitchResult,
  type SystemState,
  plural,
} from "@astra/shared";
import type { Handlers } from "../handlers.js";
import type { UiEventSink } from "./publisher.js";
import { POLL_MS, RISK_INCREASING_WAIT_MS, RISK_REDUCING_WAIT_MS, type TradingCore } from "./core.js";
import type { BotRuntime } from "./runtime.js";

/** The summary notification waits at most this long for the stop & close procedures it started. */
export const KILL_SWITCH_SUMMARY_WAIT_MS = 120_000;

export interface KillSwitchState {
  activatedAt: number;
  closePositions: boolean;
}

export interface SystemDeps {
  core: TradingCore;
  sink: UiEventSink;
  /** `settings` row (api-owned) for the `system` event. */
  settings(): Promise<{ defaultRisk: BotRisk; timezone: string }>;
  warn(msg: string, err: unknown): void;
}

export class SystemCommands {
  private killSwitch: KillSwitchState | null = null;
  /** `system` events leave in order (each reads the settings first). */
  private publishing: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: SystemDeps) {}

  /** The stored switch at start-up. */
  restore(ks: KillSwitchState | null): void {
    this.killSwitch = ks;
    this.d.core.killSwitchActive = ks !== null;
  }

  state(): KillSwitchState | null {
    return this.killSwitch;
  }

  handlers(): Handlers {
    const core = this.d.core;
    return {
      "system.activateKillSwitch": async (c) => {
        try {
          return await this.activate(c.payload.closePositions, c.id);
        } finally {
          await core.publishNow();
        }
      },
      "system.dismissKillSwitch": (c) => this.dismiss(c.id),
    };
  }

  async activate(closePositions: boolean, group: string): Promise<KillSwitchResult> {
    const core = this.d.core;
    const now = core.clock();
    const result: KillSwitchResult = { paused: 0, stopped: 0, skipped: 0 };
    const skipped: string[] = [];
    const stopping: BotRuntime[] = [];
    /** The switch stops live and paper bots alike; the summary says how many of each. */
    const byMode = { live: 0, paper: 0 };
    core.inGroup(group, () => {
      this.killSwitch = { activatedAt: now, closePositions };
      core.killSwitchActive = true;
      core.enqueue({
        kind: "systemState",
        row: { id: 1, killSwitchActivatedAt: now, killSwitchClosePositions: closePositions, updatedAt: now },
      });
      core.batchCancels(() => {
        for (const rt of [...core.bots.values()]) {
          const s = rt.state;
          if (s.archived) continue;
          if (s.status !== "running" && s.status !== "paused" && s.status !== "error") continue;
          if (closePositions && core.isTradable(s.accountId)) {
            core.beginStop(rt, "kill_switch");
            stopping.push(rt);
            result.stopped++;
            byMode[s.mode ?? "live"]++;
            continue;
          }
          // Selling needs a working account. Halting the strategy and trying to cancel its orders does not.
          let cancelled: boolean;
          if (s.status === "running") {
            cancelled = core.pauseBot(rt, "kill_switch");
            result.paused++;
            byMode[s.mode ?? "live"]++;
          } else {
            cancelled = core.cancelOrders(rt, "kill switch");
          }
          if (closePositions) {
            const message = `Kill switch: cannot close positions — account ${this.accountText(s.accountId)}`;
            core.log(rt.id, "WARN", "RISK", message, { reason: "kill_switch" });
          }
          if (closePositions || !cancelled) {
            result.skipped++;
            skipped.push(s.name);
          }
        }
      });
    });
    this.publish();
    const outcome = await core.wait(group, RISK_REDUCING_WAIT_MS);
    if (outcome === "deadletter") core.writeFailed("system", group);
    void this.summary(result, skipped, stopping, byMode);
    return result;
  }

  async dismiss(group: string): Promise<{ ok: true }> {
    const core = this.d.core;
    const now = core.clock();
    const dismissed = this.killSwitch;
    core.enqueue(
      {
        kind: "systemState",
        row: { id: 1, killSwitchActivatedAt: null, killSwitchClosePositions: null, updatedAt: now },
      },
      group,
    );
    const outcome = await core.wait(group, RISK_INCREASING_WAIT_MS);
    if (outcome === "deadletter") throw new ApiError("INTERNAL", "Could not save the kill switch state — try again");
    // Activated again during the wait: that row was written after this one, the switch stays on.
    if (this.killSwitch !== dismissed) return { ok: true };
    this.killSwitch = null;
    core.killSwitchActive = false;
    this.publish();
    return { ok: true };
  }

  /** The notifications, once the stops the switch started are finished. */
  private async summary(
    result: KillSwitchResult,
    skipped: readonly string[],
    stopping: readonly BotRuntime[],
    byMode: { live: number; paper: number },
  ): Promise<void> {
    const core = this.d.core;
    const until = core.clock() + KILL_SWITCH_SUMMARY_WAIT_MS;
    while (stopping.some((rt) => rt.state.status === "stopping") && core.clock() < until) await core.sleep(POLL_MS * 5);
    const parts: string[] = [];
    if (result.paused) parts.push(`${plural(result.paused, "bot")} paused, positions kept`);
    if (result.stopped) parts.push(`${plural(result.stopped, "bot")} stopping, positions being closed`);
    if (byMode.paper > 0) parts.push(`${byMode.live} live and ${byMode.paper} paper`);
    const key = `kill-switch:${this.killSwitch?.activatedAt ?? core.clock()}`;
    core.notify({
      severity: "warning",
      title: "Kill switch activated",
      message: parts.length ? `${parts.join("; ")}.` : "No active bots to stop. New starts need an extra confirmation.",
      link: "/bots",
      dedupeKey: key,
    });
    if (result.skipped) {
      core.notify({
        severity: "error",
        title: `Kill switch: ${plural(result.skipped, "bot")} could not finish`,
        message: `${skipped.join(", ")}: trading is halted, but the account is not tradable. Orders or positions may still be open. Fix the account connection, then stop ${
          result.skipped === 1 ? "the bot" : "the bots"
        }.`,
        link: "/bots",
        dedupeKey: `${key}:skipped`,
      });
    }
  }

  private accountText(accountId: string): string {
    const a = this.d.core.accounts.get(accountId);
    return a ? ACCOUNT_STATUS_LABELS[a.status].toLowerCase() : "deleted";
  }

  /** `system` event with the full state (the settings part is api-owned, read from the database). */
  private publish(): void {
    const ks = this.killSwitch;
    this.publishing = this.publishing
      .then(() => this.d.settings())
      .then((st) => {
        const state: SystemState = {
          killSwitch: ks
            ? { activatedAt: new Date(ks.activatedAt).toISOString(), closePositions: ks.closePositions }
            : null,
          defaultRisk: st.defaultRisk,
          timezone: st.timezone,
        };
        return this.d.sink.publish("system", { type: "system", state });
      })
      .catch((err: unknown) => this.d.warn("system event publish failed", err));
  }
}
