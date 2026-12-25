import type { Logger } from "pino";
import {
  geoblockedMessage,
  geoblockLogFields,
  geoRestricted,
  type GeoblockResult,
} from "../venues/polymarket/geoblock.js";

/** `unknown` until the first answer; the risk gate lets a live order through only when it is `allowed`. */
export type LocationState = "allowed" | "blocked" | "unknown";

const RECHECK_MS = 3_600_000;
/** Pauses after a failed check; the last one repeats. */
const RETRY_MS = [5_000, 10_000, 20_000, 40_000, 60_000] as const;

export interface LocationCheckOptions {
  check: () => Promise<GeoblockResult>;
  log: Logger;
  /** The restriction appeared, went away or changed its text: the accounts show it. */
  onChange: () => void;
}

/**
 * Asks the venue whether this host may trade: at start, then every hour. Until the first answer live orders are
 * refused; the bots stay as they are, so a venue that answers a minute later does not leave them all in `error`.
 * A failed check after that keeps the last answer.
 */
export class LocationCheck {
  private current: LocationState = "unknown";
  private text: string | null = null;
  private failures = 0;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(private readonly o: LocationCheckOptions) {}

  get state(): LocationState {
    return this.current;
  }

  /** Account error text while this host may not trade; `null` when it may or the answer is not known yet. */
  get message(): string | null {
    return this.text;
  }

  /** The first check; the later ones run on their own. Never rejects. */
  async start(): Promise<void> {
    await this.run();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
  }

  private async run(): Promise<void> {
    const before = this.text;
    let next = RECHECK_MS;
    try {
      const r = await this.o.check();
      this.failures = 0;
      this.text = geoRestricted(r) ? geoblockedMessage(r) : null;
      this.current = this.text === null ? "allowed" : "blocked";
      if (this.text) this.o.log.error(geoblockLogFields(r), "server location is geoblocked: trading is disabled");
      else this.o.log.info(geoblockLogFields(r), "geoblock check passed");
    } catch (err) {
      next = RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)]!;
      this.o.log.warn(
        { err: err instanceof Error ? err.message : String(err), state: this.current, retryInMs: next },
        this.current === "unknown"
          ? "geoblock check failed: live orders are refused until it succeeds"
          : "geoblock check failed; the last answer stays",
      );
    }
    if (this.stopped) return;
    this.timer = setTimeout(() => void this.run(), next);
    this.timer.unref();
    if (this.text !== before) this.o.onChange();
  }
}
