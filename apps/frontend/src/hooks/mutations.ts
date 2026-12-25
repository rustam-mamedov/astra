import { ApiError, type Account, type ApiErrorCode, type Bot } from "@astra/shared";
import { useMutation, useQueryClient, type QueryClient, type UseMutationOptions } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { invalidateLive, patchQuery, putQuery } from "@/lib/live-query";
import { qk } from "@/lib/query";

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return "Something went wrong";
}

/** The API rejected the call with `code` (an `ApiError` from the HTTP client or the mock). */
export function hasErrorCode(err: unknown, code: ApiErrorCode): boolean {
  return err instanceof ApiError && err.code === code;
}

/*
 * A mutation response updates the screen at once, but it may be older than an event that overtook it (`stopping` in
 * the response, `stopped` already received), so what it wrote is also read again.
 */

/** Writes a mutated bot into every cache entry that holds it. */
export function putBot(client: QueryClient, bot: Bot) {
  putQuery<Bot>(client, qk.bot(bot.id), bot);
  patchQuery<Bot[]>(client, qk.bots, (list) => replaceOrAppend(list, bot));
  invalidateLive(client, { queryKey: qk.bot(bot.id), exact: true });
  invalidateLive(client, { queryKey: qk.bots });
}

export function putAccount(client: QueryClient, account: Account) {
  putQuery<Account>(client, qk.account(account.id), account);
  patchQuery<Account[]>(client, qk.accounts, (list) => replaceOrAppend(list, account));
  invalidateLive(client, { queryKey: qk.account(account.id), exact: true });
  invalidateLive(client, { queryKey: qk.accounts });
}

const replaceOrAppend = <T extends { id: string }>(list: T[], item: T): T[] =>
  list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item];

/**
 * Idempotency key of a money mutation (create bot, top up, withdraw, archive, close position):
 * one uuid per dialog opening. It stays the same while the dialog is open, so a retry after an error
 * reuses it, and is renewed when the dialog opens again. Pass it in the mutation variables.
 */
export function useIdempotencyKey(open: boolean): string {
  const [state, setState] = useState(() => ({ open, key: crypto.randomUUID() }));
  if (open !== state.open) {
    // Adjusting state while rendering (react.dev "storing information from previous renders").
    setState({ open, key: open ? crypto.randomUUID() : state.key });
  }
  return state.key;
}

/** Variables of a money mutation. */
export type Idempotent<T = object> = T & { idempotencyKey: string };

interface ActionOptions<TVars, TResult> {
  fn: (vars: TVars) => Promise<TResult>;
  /** Toast text on success; a function receives the result. Omit to stay silent. */
  success?: string | ((result: TResult, vars: TVars) => string);
  onSuccess?: (result: TResult, vars: TVars, client: QueryClient) => void;
  /** Runs before the error toast (e.g. refetch what the error says is stale). */
  onError?: (err: unknown, vars: TVars, client: QueryClient) => void;
  /**
   * The variables or the result carry a secret. TanStack Query keeps both in its mutation cache for five minutes
   * after the form is gone; with this flag they are dropped as soon as nothing shows them.
   */
  secret?: boolean;
}

/**
 * Every user action goes through this: toast on success / error, cache patch on success.
 * Errors from the API (including Developer tools "Fail next action") surface as error toasts.
 */
export function useAction<TVars = void, TResult = unknown>(opts: ActionOptions<TVars, TResult>) {
  return useMutation(actionOptions(useQueryClient(), opts));
}

export function actionOptions<TVars, TResult>(
  client: QueryClient,
  opts: ActionOptions<TVars, TResult>,
): UseMutationOptions<TResult, Error, TVars> {
  return {
    mutationFn: opts.fn,
    ...(opts.secret ? { gcTime: 0 } : {}),
    onSuccess: (result, vars) => {
      if (result && typeof result === "object" && "strategyId" in result && "metrics" in result) {
        putBot(client, result as unknown as Bot);
      } else if (result && typeof result === "object" && "kind" in result && "realCash" in result) {
        // Both account kinds; a paper account has no wallet fields.
        putAccount(client, result as unknown as Account);
      }
      opts.onSuccess?.(result, vars, client);
      const msg = typeof opts.success === "function" ? opts.success(result, vars) : opts.success;
      if (msg) toast.success(msg);
    },
    onError: (err, vars) => {
      opts.onError?.(err, vars, client);
      toast.error(errorMessage(err));
    },
  };
}
