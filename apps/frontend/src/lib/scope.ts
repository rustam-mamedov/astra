import { DEFAULT_SCOPE, type Scope } from "@astra/shared";
import { useCallback } from "react";
import { useSearchParams } from "react-router";

/*
 * Live | Paper scope of the aggregates (DEC-047). Lives only in the URL (`?scope=paper`); absent or anything
 * else is Live, so an old link or a typo never shows paper numbers as live ones. No localStorage.
 */

export const SCOPE_PARAM = "scope";

export function parseScope(raw: string | null | undefined): Scope {
  return raw === "paper" ? "paper" : DEFAULT_SCOPE;
}

/** `?scope=paper` for paper, nothing for live (the default); for links that keep the current scope. */
export function scopeSearch(scope: Scope): string {
  return scope === "paper" ? `?${SCOPE_PARAM}=paper` : "";
}

export function useScope(): [Scope, (next: Scope) => void] {
  const [params, setParams] = useSearchParams();
  const scope = parseScope(params.get(SCOPE_PARAM));
  const set = useCallback(
    (next: Scope) =>
      setParams(
        (prev) => {
          const p = new URLSearchParams(prev);
          if (next === DEFAULT_SCOPE) p.delete(SCOPE_PARAM);
          else p.set(SCOPE_PARAM, next);
          return p;
        },
        { replace: true },
      ),
    [setParams],
  );
  return [scope, set];
}
