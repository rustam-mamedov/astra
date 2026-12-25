import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it, vi } from "vitest";
import { VenueError } from "../errors.js";
import type { HttpTransport } from "../transport.js";
import type { Address, ConnectionStepName, ConnectionStepState } from "../types.js";
import { APPROVALS_MISSING, CONNECTION_ERRORS, PolymarketAccounts, RELAYER_UNVERIFIED } from "./accounts.js";
import type { ClobClient } from "./clob.js";
import type { DataApiClient } from "./data-api.js";
import type { OnchainClient } from "./onchain.js";
import { deriveDepositWallet } from "./wallet.js";

const KEY = `0x${"4c".repeat(32)}` as const;
const SIGNER = privateKeyToAccount(KEY).address;
const WALLET = deriveDepositWallet(SIGNER, "beacon");
const CREDS = { apiKey: "11111111-2222-4333-8444-555555555555", secret: "c2VjcmV0", passphrase: "pass" };

function setup(
  over: {
    closedOnly?: boolean;
    clobError?: Error;
    approvalsOk?: boolean;
    rpcError?: Error;
    code?: `0x${string}` | null;
  } = {},
) {
  const clob = {
    clock: { nowSec: () => 1_800_000_000 },
    syncTime: vi.fn(async () => 1_800_000_000),
    createOrDeriveApiKey: vi.fn(async (_account: unknown, _nonce: number) => {
      if (over.clobError) throw over.clobError;
      return CREDS;
    }),
    balanceAllowance: vi.fn(async () => ({ balance: 0n })),
    closedOnly: vi.fn(async () => over.closedOnly ?? false),
  };
  const ok = over.approvalsOk ?? true;
  const onchain = {
    balancesAndApprovals: vi.fn(async () => {
      if (over.rpcError) throw over.rpcError;
      return { cash: 7_500_000n, approvals: { ok, collateral: { exchange: 0n, negRiskExchange: 0n }, ctf: {} } };
    }),
    getCode: vi.fn(async () => over.code ?? null),
    contractOwner: vi.fn(async () => null),
  };
  const data = { value: vi.fn(async () => 1_250_000n) };
  const venue = new PolymarketAccounts({
    clob: clob as unknown as ClobClient,
    onchain: onchain as unknown as OnchainClient,
    data: data as unknown as DataApiClient,
    relayerTransport: {} as HttpTransport,
    clobKeyNonce: 1,
    stepTimeoutMs: 1_000,
  });
  const steps: string[] = [];
  const cb = (step: ConnectionStepName, state: ConnectionStepState, message?: string) =>
    steps.push(`${step}:${state}${message ? `:${message}` : ""}`);
  return { venue, clob, onchain, steps, cb };
}

const input = (o: Partial<{ privateKey: string; walletAddress: string }> = {}) => ({
  walletAddress: o.walletAddress ?? WALLET,
  privateKey: o.privateKey ?? KEY,
  relayerApiKey: "relayer-key",
});

describe("PolymarketAccounts.verifyAccount", () => {
  it("passes the five steps with the Astra nonce; relayer is a warning", async () => {
    const { venue, clob, steps, cb } = setup();
    const out = await venue.verifyAccount(input(), cb);
    expect(out).toEqual({
      ok: true,
      account: {
        walletAddress: WALLET,
        walletType: "DEPOSIT_WALLET",
        signerAddress: SIGNER,
        clobCreds: CREDS,
        cash: 7_500_000n,
        positionsValue: 1_250_000n,
        approvalsOk: true,
      },
    });
    expect(clob.createOrDeriveApiKey.mock.calls[0]?.[1]).toBe(1);
    expect(steps).toContain(`relayer:warning:${RELAYER_UNVERIFIED}`);
    expect(steps.at(-1)).toBe("approvals:ok:Trading approvals are set");
  });

  it("accepts a key without 0x and warns about missing approvals", async () => {
    const { venue, steps, cb } = setup({ approvalsOk: false });
    const out = await venue.verifyAccount(input({ privateKey: KEY.slice(2) }), cb);
    expect(out).toMatchObject({ ok: true, account: { approvalsOk: false } });
    expect(steps.at(-1)).toBe(`approvals:warning:${APPROVALS_MISSING}`);
  });

  it.each([
    ["an invalid key", { privateKey: "0x1234" }, "signer", CONNECTION_ERRORS.invalidKey],
    ["a malformed wallet address", { walletAddress: "0x1234" }, "wallet", CONNECTION_ERRORS.invalidWallet],
    ["an EOA wallet", { walletAddress: SIGNER }, "wallet", CONNECTION_ERRORS.eoa],
    [
      "a wallet without code",
      { walletAddress: "0x000000000000000000000000000000000000dEaD" },
      "wallet",
      CONNECTION_ERRORS.noWallet,
    ],
  ] as const)("fails on %s", async (_n, o, step, error) => {
    const { venue, cb } = setup();
    expect(await venue.verifyAccount(input(o), cb)).toEqual({ ok: false, failedStep: step, error });
  });

  it("fails the wallet step on a conflict from the caller", async () => {
    const { venue, cb } = setup();
    const out = await venue.verifyAccount(input(), cb, { checkWallet: async (w: Address) => `taken ${w}` });
    expect(out).toEqual({ ok: false, failedStep: "wallet", error: `taken ${WALLET}` });
  });

  it("maps CLOB failures and close-only", async () => {
    const auth = setup({ clobError: new VenueError("auth", "Unauthorized/Invalid api key", 401) });
    expect(await auth.venue.verifyAccount(input(), auth.cb)).toEqual({
      ok: false,
      failedStep: "clob",
      error: "CLOB authentication failed: Unauthorized/Invalid api key",
    });
    const net = setup({ clobError: new VenueError("network", "ECONNRESET") });
    expect(await net.venue.verifyAccount(input(), net.cb)).toEqual({
      ok: false,
      failedStep: "clob",
      error: CONNECTION_ERRORS.network,
    });
    const co = setup({ closedOnly: true });
    expect(await co.venue.verifyAccount(input(), co.cb)).toEqual({
      ok: false,
      failedStep: "clob",
      error: CONNECTION_ERRORS.closeOnly,
    });
  });

  it("fails approvals on an RPC outage", async () => {
    const { venue, cb } = setup({ rpcError: Object.assign(new Error("fetch failed"), { name: "HttpRequestError" }) });
    expect(await venue.verifyAccount(input(), cb)).toEqual({
      ok: false,
      failedStep: "approvals",
      error: CONNECTION_ERRORS.network,
    });
  });

  it("never passes the private key to a step message", async () => {
    const { venue, steps, cb } = setup();
    await venue.verifyAccount(input(), cb);
    expect(steps.join("\n")).not.toContain(KEY.slice(2));
  });

  it("opens a handle that hides its signer from JSON and inspection", () => {
    const { venue } = setup();
    const h = venue.open("acc-1", {
      walletAddress: WALLET,
      signerAddress: SIGNER,
      privateKey: KEY,
      relayerApiKey: "relayer-key",
      clobCreds: CREDS,
    });
    expect(JSON.stringify(h)).not.toContain(KEY.slice(2));
    expect(JSON.stringify(h)).not.toContain(CREDS.secret);
    expect(h.walletAddress).toBe(WALLET);
  });
});
