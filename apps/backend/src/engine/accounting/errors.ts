/**
 * An accounting input that cannot be booked (oversell, fill on a closed / resolved position, malformed fill).
 * Never a rounding issue: the functions of `accounting/` are exact. The caller logs it (`TRADE` / `RECONCILE`,
 * ERROR) and leaves the state untouched — every function validates before it mutates.
 */
export class AccountingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountingError";
  }
}
