import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeClob } from "../../../test/fakes/fake-clob.js";
import { testKey } from "../../../test/fixtures/polymarket/golden.js";
import { HeartbeatChain } from "../../engine/accounts/heartbeat-chain.js";
import { HttpTransport, ServerClock } from "../transport.js";
import type { AccountHandle, VerifiedAccount } from "../types.js";
import { CONNECTION_ERRORS, PolymarketAccounts } from "./accounts.js";
import { ClobClient } from "./clob.js";
import type { DataApiClient } from "./data-api.js";
import type { OnchainClient } from "./onchain.js";
import { deriveDepositWallet } from "./wallet.js";

/**
 * Accounts against the fake CLOB: the real client derives the Astra key (nonce 1) with an L1 signature,
 * checks L2 and close-only, and keeps the dead-man switch chain alive with the fake's heartbeat ids.
 */

const KEY = testKey("accounts-owner");
const SIGNER = privateKeyToAccount(KEY).address;
const WALLET = deriveDepositWallet(SIGNER, "beacon");

let fake: FakeClob;
let transport: HttpTransport;
let venue: PolymarketAccounts;

const onchain = {
  balancesAndApprovals: async () => ({ cash: 3_000_000n, approvals: { ok: true } }),
  approvals: async () => ({ ok: true }),
  pusdBalance: async () => 3_000_000n,
};
const data = { value: async () => 0n, positions: async () => [] };

beforeAll(async () => {
  fake = new FakeClob();
  await fake.start();
  transport = new HttpTransport({ origin: fake.url, service: "clob", connections: 2 });
  venue = new PolymarketAccounts({
    clob: new ClobClient({ transport, clock: new ServerClock() }),
    onchain: onchain as unknown as OnchainClient,
    data: data as unknown as DataApiClient,
    relayerTransport: transport,
    clobKeyNonce: 1,
    stepTimeoutMs: 5_000,
  });
  fake.registerAccount(SIGNER, WALLET);
});
afterAll(async () => {
  await transport.close();
  await fake.stop();
});
beforeEach(() => {
  fake.closedOnly = false;
});

async function verify(): Promise<VerifiedAccount> {
  const out = await venue.verifyAccount(
    { walletAddress: WALLET, privateKey: KEY, relayerApiKey: "relayer-key" },
    () => {},
  );
  if (!out.ok) throw new Error(`${out.failedStep}: ${out.error}`);
  return out.account;
}

describe("PolymarketAccounts against the fake CLOB", () => {
  let handle: AccountHandle;

  it("derives the nonce-1 key and passes the connection test", async () => {
    const v = await verify();
    expect(v).toMatchObject({ walletAddress: WALLET, signerAddress: SIGNER, cash: 3_000_000n, approvalsOk: true });
    // The same key comes back on a second test (derive, not a new one).
    expect((await verify()).clobCreds).toEqual(v.clobCreds);
    handle = venue.open("acc-1", {
      walletAddress: WALLET,
      signerAddress: SIGNER,
      privateKey: KEY,
      relayerApiKey: "relayer-key",
      clobCreds: v.clobCreds,
    });
    expect(await venue.closedOnly(handle)).toBe(false);
    const l1 = fake.requests.filter((r) => r.path.startsWith("/auth/") && r.path !== "/auth/ban-status/closed-only");
    expect(l1.length).toBeGreaterThan(0);
    expect(l1.map((r) => r.headers.poly_nonce ?? r.headers.POLY_NONCE)).toEqual(l1.map(() => "1"));
  });

  it("fails the CLOB step in close-only mode", async () => {
    fake.closedOnly = true;
    const out = await venue.verifyAccount(
      { walletAddress: WALLET, privateKey: KEY, relayerApiKey: "relayer-key" },
      () => {},
    );
    expect(out).toEqual({ ok: false, failedStep: "clob", error: CONNECTION_ERRORS.closeOnly });
  });

  it("keeps a heartbeat chain accepted and recovers from a stale id", async () => {
    const warn = vi.fn();
    const chain = new HeartbeatChain({ send: (id) => venue.heartbeat(handle, id), onWarn: warn, intervalMs: 50 });
    chain.start();
    await vi.waitFor(() => expect(chain.lastAcceptedAt).not.toBeNull());
    const first = chain.lastAcceptedAt ?? 0;
    await vi.waitFor(() => expect(chain.lastAcceptedAt ?? 0).toBeGreaterThan(first));
    await chain.stop();
    // A new chain on the same key starts with "" and gets the id the venue expects (400), then continues.
    const again = new HeartbeatChain({ send: (id) => venue.heartbeat(handle, id), onWarn: warn, intervalMs: 50 });
    again.start();
    await vi.waitFor(() => expect(again.lastAcceptedAt).not.toBeNull());
    await again.stop();
    expect(warn).not.toHaveBeenCalled();
  });

  it("reports a revoked key as an auth error and re-derives it", async () => {
    fake.fail("GET /auth/ban-status/closed-only", { status: 401, body: { error: "Unauthorized/Invalid api key" } });
    await expect(venue.closedOnly(handle)).rejects.toMatchObject({ kind: "auth" });
    const creds = await venue.deriveCreds(handle);
    expect(creds.apiKey).toBeTruthy();
    expect(await venue.closedOnly(handle)).toBe(false);
  });
});
