import type { ProbeContext } from "./context.js";
import { errorText, type ProbeResult } from "./result.js";

/**
 * P7 relayer auth: read-only Relayer calls with the correct `RELAYER_API_KEY` +
 * `RELAYER_API_KEY_ADDRESS` pair, a wrong address, a wrong key and no headers, against the authenticated
 * nonce endpoint and `/deployed`. Answers: does the pair authenticate, is the address checked, which
 * endpoints need auth at all. No transaction is submitted; money at risk: none.
 */

const WRONG_ADDRESS = "0x000000000000000000000000000000000000dEaD";
const WRONG_KEY = "00000000-0000-0000-0000-000000000000";
const ACCEPT = [400, 401, 403, 404, 405, 422, 429, 500, 502, 503];

interface Call {
  endpoint: string;
  variant: string;
  status: number | null;
  body: unknown;
  error?: string;
  ms: number | null;
}

export async function run(ctx: ProbeContext): Promise<ProbeResult> {
  const { creds, relayerTransport: t } = ctx.services;
  const wallet = await ctx.services.wallet();
  ctx.rec.note("wallet", { address: wallet.wallet, kind: wallet.kind, deployed: wallet.deployed });

  const endpoints = [
    { name: "nonce", path: "/v1/account/transactions/params", query: { address: creds.signerAddress, type: "WALLET" } },
    { name: "deployed", path: "/deployed", query: { address: wallet.wallet, type: "WALLET" } },
  ];
  const variants: { name: string; headers: Record<string, string> }[] = [
    { name: "correct", headers: creds.relayerHeaders() },
    { name: "wrong_address", headers: creds.relayerHeaders({ apiKeyAddress: WRONG_ADDRESS }) },
    { name: "wrong_key", headers: creds.relayerHeaders({ apiKey: WRONG_KEY }) },
    { name: "none", headers: {} },
  ];
  const calls: Call[] = [];
  for (const e of endpoints) {
    for (const v of variants) {
      if (ctx.signal.aborted) break;
      try {
        const r = await t.request({ method: "GET", path: e.path, query: e.query, headers: v.headers, accept: ACCEPT });
        calls.push({
          endpoint: e.name,
          variant: v.name,
          status: r.status,
          body: typeof r.body === "string" ? r.body.slice(0, 300) : r.body,
          ms: Number(r.durationMs.toFixed(1)),
        });
      } catch (err) {
        calls.push({ endpoint: e.name, variant: v.name, status: null, body: null, error: errorText(err), ms: null });
      }
    }
  }
  for (const c of calls) ctx.rec.push(`${c.endpoint}/${c.variant}`, c);
  const matrix: Record<string, Record<string, number | string>> = {};
  for (const c of calls) (matrix[c.endpoint] ??= {})[c.variant] = c.status ?? `error: ${c.error}`;
  ctx.rec.note("matrix", matrix);

  const ok = (s: number | string | undefined) => typeof s === "number" && s >= 200 && s < 300;
  const denied = (s: number | string | undefined) => typeof s === "number" && (s === 401 || s === 403 || s === 400);
  const authEndpoints = Object.entries(matrix)
    .filter(([, m]) => ok(m.correct) && denied(m.wrong_key))
    .map(([k]) => k);
  const openEndpoints = Object.entries(matrix)
    .filter(([, m]) => ok(m.none))
    .map(([k]) => k);
  const addressChecked = Object.entries(matrix).some(([, m]) => ok(m.correct) && denied(m.wrong_address));
  ctx.rec.note("summary", { authenticated: authEndpoints, public: openEndpoints, addressChecked });

  if (!Object.values(matrix).some((m) => ok(m.correct))) {
    return ctx.rec.finish("FAIL", `The correct key pair was not accepted anywhere: ${JSON.stringify(matrix)}`);
  }
  if (authEndpoints.length === 0) {
    return ctx.rec.finish(
      "FINDING",
      `No endpoint rejected a wrong key (public: ${openEndpoints.join(", ") || "-"}); the pair cannot be verified read-only — ${JSON.stringify(matrix)}`,
    );
  }
  return ctx.rec.finish(
    addressChecked ? "PASS" : "FINDING",
    `Key pair accepted; a wrong key is rejected on ${authEndpoints.join(", ")}; the key address is ${addressChecked ? "checked" : "NOT checked (any address passes)"}; public: ${openEndpoints.join(", ") || "-"}`,
  );
}
