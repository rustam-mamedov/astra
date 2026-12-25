import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { FakeClob } from "../../../../test/fakes/fake-clob.js";
import type { RateLimitInfo } from "../../../venues/transport.js";
import { deriveDepositWallet } from "../../../venues/polymarket/wallet.js";
import type { ExecTimings, ExecutionAccountKeys, SignedMsg, SubmitCallbacks, SubmitIntent, SubmitOutcome } from "../../ports.js";

/**
 * Shared setup of the execution tests: a local fake CLOB (independent HMAC / signature / hash checks), a
 * throwaway account generated with viem, a temp journal root and an intent factory.
 */

export const CONDITION = `0x${"ab".repeat(32)}` as const;
export const UP = "71321045679252212594626385532706912750332728571942532289631379312455583992563";
export const DOWN = "52114319501245915516055106046884209969926127482827954674443846427813813222426";

export interface ExecFixture {
  fake: FakeClob;
  keys: ExecutionAccountKeys;
  root: string;
  intent(over?: Partial<SubmitIntent>): SubmitIntent;
  /** Every secret string of the account: none may appear in the journal, logs or inspect output. */
  secrets: string[];
  stop(): Promise<void>;
}

let seq = 0;

export async function execFixture(accountId = "acc-1"): Promise<ExecFixture> {
  const fake = new FakeClob({ pageSize: 2 });
  await fake.start();
  fake.addMarket({ conditionId: CONDITION, tokens: [UP, DOWN], tickSize: "0.01", minOrderSize: "5", negRisk: false });
  const privateKey = generatePrivateKey();
  const owner = privateKeyToAccount(privateKey);
  const walletAddress = deriveDepositWallet(owner.address, "beacon");
  const creds = fake.registerAccount(owner.address, walletAddress);
  const keys: ExecutionAccountKeys = { accountId, privateKey, walletAddress, signerAddress: owner.address, creds: { ...creds } };
  const root = await mkdtemp(join(tmpdir(), "astra-journal-"));
  return {
    fake,
    keys,
    root,
    secrets: [privateKey, privateKey.slice(2), creds.secret, creds.passphrase, creds.apiKey],
    intent: (over = {}) => ({
      clientOrderId: `co-${process.pid}-${++seq}`,
      botId: "bot-1",
      accountId,
      tokenId: UP,
      side: "BUY",
      kind: "limit",
      priceMicros: 500_000n,
      sizeMicros: 10_000_000n,
      tif: "GTC",
      postOnly: false,
      negRisk: false,
      tick: "0.01",
      expiration: 0,
      tDecisionNs: process.hrtime.bigint(),
      ...over,
    }),
    stop: async () => {
      await fake.stop();
      await rm(root, { recursive: true, force: true });
    },
  };
}

export interface Collected {
  cb: SubmitCallbacks;
  /** `signed:<id>` / `result` in arrival order. */
  events: string[];
  signed: SignedMsg[];
  result: Promise<{ outcomes: SubmitOutcome[]; timings: ExecTimings; rateLimit: RateLimitInfo | null }>;
}

export function collect(): Collected {
  const events: string[] = [];
  const signed: SignedMsg[] = [];
  let resolve!: (v: { outcomes: SubmitOutcome[]; timings: ExecTimings; rateLimit: RateLimitInfo | null }) => void;
  const result = new Promise<{ outcomes: SubmitOutcome[]; timings: ExecTimings; rateLimit: RateLimitInfo | null }>((r) => (resolve = r));
  return {
    events,
    signed,
    result,
    cb: {
      onSigned: (m) => {
        events.push(`signed:${m.clientOrderId}`);
        signed.push(m);
      },
      onResult: (outcomes, timings, rateLimit) => {
        events.push("result");
        resolve({ outcomes, timings, rateLimit });
      },
    },
  };
}

/** Captures `ExecLogger` calls as JSON lines. */
export function captureLogger(): { lines: string[]; logger: { info(o: object, m?: string): void; warn(o: object, m?: string): void; error(o: object, m?: string): void } } {
  const lines: string[] = [];
  const push = (level: string) => (o: object, m?: string) => lines.push(JSON.stringify({ level, m, ...o }, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v)));
  return { lines, logger: { info: push("info"), warn: push("warn"), error: push("error") } };
}

export const until = async (cond: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 5));
  }
};
