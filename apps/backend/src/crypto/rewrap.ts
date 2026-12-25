import { and, eq, isNotNull } from "drizzle-orm";
import type { Db } from "../db/client.js";
import * as s from "../db/schema.js";
import type { SecretBox } from "./envelope.js";

export interface RewrapReport {
  /** Records rewrapped under the current key. */
  rewrapped: number;
  /** Records already under the current key. */
  current: number;
  /** Ids that could not be opened with any loaded key (left unchanged). */
  failed: string[];
}

/**
 * Master key rotation: rewraps every stored data key under `box`'s current master key. Each row is
 * rewritten in its own transaction with `FOR UPDATE`; the secret fields keep their ciphertexts. Rows of deleted
 * accounts have no secrets. Idempotent: a second run finds everything current.
 */
export async function rewrapAllSecrets(db: Db, box: SecretBox): Promise<RewrapReport> {
  const report: RewrapReport = { rewrapped: 0, current: 0, failed: [] };
  const ids = await db.select({ id: s.accounts.id }).from(s.accounts).where(isNotNull(s.accounts.secrets));
  for (const { id } of ids) {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select({ secrets: s.accounts.secrets })
        .from(s.accounts)
        .where(and(eq(s.accounts.id, id), isNotNull(s.accounts.secrets)))
        .for("update");
      if (!row?.secrets) return;
      let next: Buffer;
      try {
        if (box.keyIdOf(row.secrets) === box.currentKeyId) {
          report.current++;
          return;
        }
        next = box.rewrap(id, row.secrets);
      } catch {
        report.failed.push(id);
        return;
      }
      await tx.update(s.accounts).set({ secrets: next }).where(eq(s.accounts.id, id));
      report.rewrapped++;
    });
  }
  return report;
}
