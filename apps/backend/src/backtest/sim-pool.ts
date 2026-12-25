import { buildOrderInput } from "../engine/execution/executor.js";
import type {
  CancelOutcome,
  ExecTimings,
  ExecutionAccountKeys,
  ExecutionPool,
  SignedMsg,
  SubmitCallbacks,
  SubmitIntent,
  SubmitOutcome,
} from "../engine/ports.js";
import { PAPER_CONTRACTS } from "../venues/paper/domain.js";
import { classifyVenueError, VenueError } from "../venues/errors.js";
import { orderPayload, parseSubmitResult } from "../venues/polymarket/clob.js";
import { OrderSigner } from "../venues/polymarket/order-signing.js";
import type { SimExchangeCore } from "../venues/sim/exchange/core.js";
import type { SimWallets } from "../venues/sim/wallets.js";
import type { SignedOrder } from "../venues/types.js";

/**
 * `ExecutionPool` of a backtest: the executor's steps without the wire — sign under the paper EIP-712 domain
 * (`buildOrderInput` with the virtual time), `onSigned`, then `SimExchangeCore.place` with the exact `orderPayload`
 * body, and the answer parsed by the production `parseSubmitResult`. A rejected single order becomes the venue's
 * HTTP 400 error, as `postOrders` classifies it. Callbacks run on a later microtask, never inside the caller's frame
 * (like the inline pool).
 *
 * `latency` is the way to the exchange: a placement and a cancel both take effect that much later than the engine
 * sent them, in the order they were sent. The way back is not modelled.
 */

const ZERO: ExecTimings = { tSignedNs: 0n, tSentNs: 0n, tRespNs: 0n };

function signedMsg(clientOrderId: string, o: SignedOrder): SignedMsg {
  return {
    clientOrderId,
    orderHash: o.orderHash,
    salt: o.order.salt,
    signedTs: Number(o.order.timestamp),
    makerAmount: o.makerAmount,
    takerAmount: o.takerAmount,
  };
}

export class SimPool implements ExecutionPool {
  private readonly accounts = new Map<string, { signer: OrderSigner; apiKey: string }>();
  private pending = 0;
  /** Orders sent to the exchange (diagnostics). */
  sent = 0;

  constructor(
    private readonly core: SimExchangeCore,
    private readonly wallets: SimWallets,
    private readonly now: () => number,
    private readonly latency?: { ms: number; after(ms: number, fn: () => void): void },
  ) {}

  /** Resolves when a request sent now reaches the exchange. */
  private arrival(): Promise<void> {
    const l = this.latency;
    return l && l.ms > 0 ? new Promise((resolve) => l.after(l.ms, resolve)) : Promise.resolve();
  }

  get healthy(): boolean {
    return true;
  }

  async start(): Promise<void> {}

  setAccount(keys: ExecutionAccountKeys): void {
    const signer = new OrderSigner({
      privateKey: keys.privateKey,
      wallet: keys.walletAddress,
      exchanges: PAPER_CONTRACTS,
    });
    this.accounts.set(keys.accountId, { signer, apiKey: keys.creds.apiKey });
  }

  removeAccount(accountId: string): void {
    this.accounts.delete(accountId);
  }

  hasAccount(accountId: string): boolean {
    return this.accounts.has(accountId);
  }

  submit(intents: readonly SubmitIntent[], cb: SubmitCallbacks): void {
    if (!intents.length) return;
    this.pending++;
    void Promise.resolve()
      .then(() => this.send(intents, cb))
      .catch((err: unknown) => {
        const error = new VenueError("unknown", err instanceof Error ? err.message : String(err));
        cb.onResult(
          intents.map((i) => ({ clientOrderId: i.clientOrderId, ok: false, error, lost: false })),
          ZERO,
          null,
        );
      })
      .finally(() => this.pending--);
  }

  private async send(intents: readonly SubmitIntent[], cb: SubmitCallbacks): Promise<void> {
    const outcomes: SubmitOutcome[] = new Array(intents.length);
    const acc = this.accounts.get(intents[0]!.accountId);
    const key = acc ? this.wallets.byApiKey(acc.apiKey) : undefined;
    const signed: { slot: number; order: SignedOrder }[] = [];
    for (let i = 0; i < intents.length; i++) {
      const intent = intents[i]!;
      if (!acc || !key || intent.accountId !== intents[0]!.accountId) {
        outcomes[i] = {
          clientOrderId: intent.clientOrderId,
          ok: false,
          error: new VenueError("validation", "Account is not loaded"),
          lost: false,
        };
        continue;
      }
      try {
        signed.push({ slot: i, order: await acc.signer.sign(buildOrderInput(intent, this.now())) });
      } catch (err) {
        outcomes[i] = {
          clientOrderId: intent.clientOrderId,
          ok: false,
          error: new VenueError("validation", String(err)),
          lost: false,
        };
      }
    }
    for (const s of signed) cb.onSigned(signedMsg(intents[s.slot]!.clientOrderId, s.order));
    if (signed.length) await this.arrival();
    for (const s of signed) {
      const clientOrderId = intents[s.slot]!.clientOrderId;
      const body = await this.core.place(key!, orderPayload(s.order, acc!.apiKey));
      this.sent++;
      if (!body.success && signed.length === 1) {
        const error = classifyVenueError({ status: 400, message: body.errorMsg, body });
        outcomes[s.slot] = { clientOrderId, ok: false, error, lost: false };
        continue;
      }
      const result = parseSubmitResult(body);
      outcomes[s.slot] = result.ok
        ? { clientOrderId, ok: true, result }
        : { clientOrderId, ok: false, error: result.error!, lost: false };
    }
    cb.onResult(outcomes, ZERO, null);
  }

  cancel(accountId: string, _botId: string, orderIds: readonly string[], cb: (o: CancelOutcome) => void): void {
    this.pending++;
    void this.arrival()
      .then(() => {
        const acc = this.accounts.get(accountId);
        const key = acc ? this.wallets.byApiKey(acc.apiKey) : undefined;
        if (!key) {
          cb({
            ok: false,
            result: null,
            error: new VenueError("validation", "Account is not loaded"),
            rateLimit: null,
            timings: ZERO,
          });
          return;
        }
        const result = { canceled: [] as string[], notCanceled: {} as Record<string, string> };
        for (const id of new Set(orderIds)) {
          const reason = this.core.cancel(key, id);
          if (reason === null) result.canceled.push(id);
          else result.notCanceled[id] = reason;
        }
        cb({ ok: true, result, error: null, rateLimit: null, timings: ZERO });
      })
      .finally(() => this.pending--);
  }

  /** Nothing is journaled: a resend (after a lost outcome) cannot happen here. */
  resend(_accountId: string, _botId: string, clientOrderId: string, cb: SubmitCallbacks): void {
    queueMicrotask(() =>
      cb.onResult(
        [
          {
            clientOrderId,
            ok: false,
            error: new VenueError("validation", `Order ${clientOrderId} is not in the journal`),
            lost: false,
          },
        ],
        ZERO,
        null,
      ),
    );
  }

  prepare(): void {}

  submitPrepared(): boolean {
    return false;
  }

  onWorkerLost(): void {}

  inFlight(): number {
    return this.pending;
  }

  async close(): Promise<void> {}
}
