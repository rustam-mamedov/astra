import type { Query, QueryClient, QueryFilters, QueryKey } from "@tanstack/react-query";

/*
 * Writing live events into a cache that is also filled over REST.
 *
 * A response describes the moment the server read it, so one that arrives after an event may still be older than it.
 * Nothing in this app expires by itself (`staleTime` is infinite), so an older copy written over a newer one would
 * stay on screen until the next event. The rule: whoever touches a query while a fetch is running asks for one more
 * fetch after it. Repeats coalesce, so a query has at most one fetch running and one waiting.
 */

/** Per client: hashes of the queries to fetch once more when their running fetch succeeds. */
const waiting = new WeakMap<QueryClient, Set<string>>();

function fetchAgainAfter(client: QueryClient, query: Query): void {
  let hashes = waiting.get(client);
  if (!hashes) {
    const set = new Set<string>();
    waiting.set(client, set);
    client.getQueryCache().subscribe(({ type, query: q }) => {
      if (type === "removed") set.delete(q.queryHash);
      if (type !== "updated" || q.state.fetchStatus !== "idle" || !set.delete(q.queryHash)) return;
      // A failed fetch has overwritten nothing.
      if (q.state.status === "success") void client.invalidateQueries({ queryKey: q.queryKey, exact: true });
    });
    hashes = set;
  }
  hashes.add(query.queryHash);
}

/**
 * Applies a live update to one cached query; `patch` runs only when it has data. `periodic` marks updates that are
 * sent again every few seconds (metrics, prices): losing one to a running fetch is not worth another fetch.
 */
export function patchQuery<T>(
  client: QueryClient,
  queryKey: QueryKey,
  patch: (data: T) => T,
  { periodic = false }: { periodic?: boolean } = {},
): void {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (!query) return;
  if (!periodic && query.state.fetchStatus === "fetching") fetchAgainAfter(client, query);
  if (query.state.data === undefined) return;
  const stale = query.state.isInvalidated;
  client.setQueryData<T>(queryKey, (data) => (data === undefined ? data : patch(data)));
  // `setQueryData` marks the query fresh, but a patch repairs only what it carries: what was missed is still missing.
  if (stale) query.invalidate();
}

/** `patchQuery` for every cached query under `filters`; `patch` also gets the key, which holds the query's filters. */
export function patchQueries<T>(
  client: QueryClient,
  filters: QueryFilters,
  patch: (data: T, queryKey: QueryKey) => T,
): void {
  for (const { queryKey } of client.getQueryCache().findAll(filters)) {
    patchQuery<T>(client, queryKey, (data) => patch(data, queryKey));
  }
}

/** Stores a complete entity: nothing of the previous copy is left, so this also clears a pending staleness. */
export function putQuery<T>(client: QueryClient, queryKey: QueryKey, data: T): void {
  const query = client.getQueryCache().find({ queryKey, exact: true });
  if (query?.state.fetchStatus === "fetching") fetchAgainAfter(client, query);
  client.setQueryData<T>(queryKey, data);
}

/**
 * `invalidateQueries` that also covers a query still loading for the first time: TanStack Query does not restart such
 * a fetch, and its result, read before the invalidation, would count as fresh.
 */
export function invalidateLive(client: QueryClient, filters: QueryFilters): void {
  for (const query of client.getQueryCache().findAll(filters)) {
    if (query.state.fetchStatus === "fetching" && query.state.data === undefined) fetchAgainAfter(client, query);
  }
  void client.invalidateQueries(filters);
}
