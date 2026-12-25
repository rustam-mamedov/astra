import { formatDec, PAPER_ACCOUNTS_MAX } from "@astra/shared";
import { isVenueError } from "../../venues/errors.js";

export const ACCOUNT_MESSAGES = {
  walletTaken: (name: string) => `This wallet is already connected as “${name}”`,
  walletImmutable: "The wallet address of an existing account can't be changed — add a new account instead",
  walletImmutableShort: "The wallet address of an existing account can't be changed",
  nameTaken: (name: string) => `An account named “${name}” already exists`,
  noMasterKey: "Account credentials can't be stored: ASTRA_MASTER_KEY is not configured",
  undecryptable: "Stored credentials can't be decrypted — check ASTRA_MASTER_KEY",
  authRejected: "Credentials rejected (401)",
  closeOnly: "Account is in close-only mode",
  banned: "Address is banned by Polymarket",
  networkDown: "Polymarket is unreachable for more than 60 s",
  approvalsMissing: "Trading approvals are not set up for this wallet",
  updateCredentialsFirst: "Update the account credentials first",
  inUse: "Archive all bots of this account before deleting it",
  /** The paper venue is down (or not enabled): paper accounts are in `error` until it answers. */
  paperUnavailable: "Paper trading is unavailable",
  /** Same texts as the API's `LIVE_ONLY` / `PAPER_ONLY` (it checks first; the engine checks again). */
  liveOnly: "Paper accounts have no wallet, credentials or approvals",
  paperOnly: "Only paper accounts support virtual deposits and withdrawals",
  paperWithdrawTooMuch: "Only unallocated funds can be withdrawn",
  paperLimit: `At most ${PAPER_ACCOUNTS_MAX} paper accounts can exist at a time`,
  paperCashCap: "A paper account can hold at most $100,000,000",
} as const;

/** `••••a3f9` — how stored credentials are shown. */
export const maskSecret = (secret: string): string => `••••${secret.trim().slice(-4).toLowerCase()}`;

/** `$1,234.56` (cents, half-even unless `ceil`: a shortfall is never shown as `$0.00`), for status messages. */
export function fmtUsd(micros: bigint, rounding: "halfEven" | "ceil" = "halfEven"): string {
  const abs = micros < 0n ? -micros : micros;
  const shown = rounding === "ceil" ? ((abs + 9_999n) / 10_000n) * 10_000n : abs;
  const [int = "0", frac = "00"] = formatDec(shown, 6, { fixed: 2 }).split(".");
  return `${micros < 0n ? "−" : ""}$${int.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}.${frac}`;
}

/** Log / API text of an error. Venue and envelope errors never carry secrets; anything else is reduced to its message. */
export function errText(err: unknown): string {
  if (err instanceof Error) return err.message.slice(0, 300);
  return String(err).slice(0, 300);
}

/**
 * The Relayer key is only exercised by the first Relayer transaction, so its named errors
 * surface here; anything else is `Relayer transaction failed: <msg>`.
 */
export function relayerErrorText(err: unknown): string {
  const msg = errText(err);
  if (/not (belong|associated)|owner mismatch|signer mismatch|different (signer|owner)/i.test(msg))
    return "Relayer API key does not belong to this signer";
  if (isVenueError(err) && err.kind === "auth") return "Relayer API key rejected";
  return `Relayer transaction failed: ${msg}`;
}
