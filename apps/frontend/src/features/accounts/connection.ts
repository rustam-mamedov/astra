import type { AccountCredentialsInput, ConnectionStep } from "@astra/shared";

export const POLYMARKET_SETTINGS_URL = "https://polymarket.com/settings";

/** What each verification step checks, and how to fix it when it fails. */
export const STEP_COPY: Record<ConnectionStep, { checks: string; fix: string }> = {
  signer: {
    checks: "Key is valid and the signer address is derived from it",
    fix: "Paste the key from polymarket.com → Settings → Export Private Key: 64 hex characters, the leading 0x is optional.",
  },
  wallet: {
    checks: "Wallet found, type detected, signer owns it",
    fix: "Copy the wallet address from the profile menu on polymarket.com and use the private key of the same account.",
  },
  clob: {
    checks: "CLOB API credentials derived, private request passes",
    fix: "Polymarket CLOB didn't respond. Check your connection and run the test again in a minute.",
  },
  relayer: {
    checks: "Relayer API key accepted for the derived signer",
    fix: "Create the Relayer API key in the same Polymarket account: Settings → API Keys → Relayer API Keys.",
  },
  approvals: {
    checks: "pUSD and Conditional Tokens approved for the exchange",
    fix: "You can save now, but bots on this account won't start until approvals are set. Setting them up is a gasless transaction (~5–15 s).",
  },
};

/** Test results are tied to the credentials they were run with; name changes don't invalidate them. */
export function credentialsKey(v: Partial<AccountCredentialsInput>): string {
  return JSON.stringify([
    v.platform ?? "",
    (v.walletAddress ?? "").trim().toLowerCase(),
    (v.privateKey ?? "").trim(),
    (v.relayerApiKey ?? "").trim(),
  ]);
}
