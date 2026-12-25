import { timingSafeEqual } from "node:crypto";
import type { AccountCredentialsInput } from "@astra/shared";
import type { Redis } from "ioredis";
import { KEYS } from "../../bus/keys.js";
import { ApiError } from "../../common/errors.js";
import { newId } from "../../common/ids.js";
import type { TransitCipher } from "../../crypto/transit.js";
import type { Address, ClobCredentials, VerifiedAccount } from "../../venues/types.js";

/** A verification lives 10 minutes and is used once. */
export const VERIFICATION_TTL_MS = 10 * 60_000;
const VERIFICATION_EXPIRED_MESSAGE = "Test the connection again before saving";

interface Stored {
  fp: string;
  accountId: string | null;
  walletAddress: Address;
  signerAddress: Address;
  clobCreds: ClobCredentials;
  cash: string;
  positionsValue: string;
  approvalsOk: boolean;
}

/**
 * Successful connection tests, kept until `account.create` / `account.updateCredentials`. The value
 * holds the derived CLOB credentials, so it is encrypted with the transit key (AAD = id) and bound to the
 * exact credentials by a keyed fingerprint (`TransitCipher.mac`); the name is not part of it. `take` deletes the
 * entry whatever the outcome (GETDEL): a mismatched attempt burns it.
 */
export class VerificationStore {
  constructor(
    private readonly redis: Redis,
    private readonly cipher: TransitCipher,
    private readonly ttlMs = VERIFICATION_TTL_MS,
  ) {}

  private fingerprint(input: AccountCredentialsInput): string {
    return this.cipher.mac(
      `astra/verification/v1\0${input.walletAddress.trim().toLowerCase()}\0${input.privateKey.trim()}\0${input.relayerApiKey.trim()}`,
    );
  }

  async put(input: AccountCredentialsInput, accountId: string | null, v: VerifiedAccount): Promise<string> {
    const id = newId();
    const stored: Stored = {
      fp: this.fingerprint(input),
      accountId,
      walletAddress: v.walletAddress,
      signerAddress: v.signerAddress,
      clobCreds: v.clobCreds,
      cash: v.cash.toString(),
      positionsValue: v.positionsValue.toString(),
      approvalsOk: v.approvalsOk,
    };
    await this.redis.set(
      KEYS.verification(id),
      this.cipher.encrypt(JSON.stringify(stored), `verification|${id}`),
      "PX",
      this.ttlMs,
    );
    return id;
  }

  /** The verified data, or `VERIFICATION_EXPIRED` when missing, expired, for other credentials or another account. */
  async take(id: string, input: AccountCredentialsInput, accountId: string | null): Promise<VerifiedAccount> {
    const expired = () => new ApiError("VERIFICATION_EXPIRED", VERIFICATION_EXPIRED_MESSAGE);
    const raw = await this.redis.getdel(KEYS.verification(id));
    if (!raw) throw expired();
    let s: Stored;
    try {
      s = JSON.parse(this.cipher.decrypt(raw, `verification|${id}`)) as Stored;
    } catch {
      throw expired();
    }
    const fp = Buffer.from(this.fingerprint(input), "utf8");
    const got = Buffer.from(typeof s.fp === "string" ? s.fp : "", "utf8");
    if (got.length !== fp.length || !timingSafeEqual(got, fp) || s.accountId !== accountId) throw expired();
    return {
      walletAddress: s.walletAddress,
      walletType: "DEPOSIT_WALLET",
      signerAddress: s.signerAddress,
      clobCreds: s.clobCreds,
      cash: BigInt(s.cash),
      positionsValue: BigInt(s.positionsValue),
      approvalsOk: s.approvalsOk,
    };
  }
}
