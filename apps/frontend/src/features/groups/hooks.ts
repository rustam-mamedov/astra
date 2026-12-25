import type { BotGroup } from "@astra/shared";
import type { QueryClient } from "@tanstack/react-query";
import { api } from "@/api";
import { hasErrorCode, useAction } from "@/hooks/mutations";
import { invalidateGroups, qk } from "@/lib/query";
import { moveInChunks, movedMessage } from "./lib";

/* Group mutations. Results are groups, never bots, so `useAction` leaves the bot caches alone. */

/** A group (or bot) another tab or device removed: the cached groups are stale, refetch them. */
const refetchIfGone = (err: unknown, _vars: unknown, client: QueryClient) => {
  if (hasErrorCode(err, "NOT_FOUND")) invalidateGroups(client);
};

export const useCreateGroup = () =>
  useAction({
    fn: (name: string) => api.groups.create(name),
    onSuccess: (_g, _name, client) => invalidateGroups(client),
    // NAME_TAKEN: another tab may have created it.
    onError: (err, _name, client) => {
      if (hasErrorCode(err, "NAME_TAKEN")) invalidateGroups(client);
    },
  });

export const useRenameGroup = () =>
  useAction({
    fn: ({ id, name }: { id: string; name: string }) => api.groups.rename(id, name),
    success: (g) => `Renamed to “${g.name}”`,
    // The new name at once (the editor closes on success), then the refetch.
    onSuccess: (g, _vars, client) => {
      client.setQueryData<BotGroup[]>(qk.groups, (list) => list?.map((x) => (x.id === g.id ? g : x)));
      invalidateGroups(client);
    },
    onError: refetchIfGone,
  });

export const useDeleteGroup = () =>
  useAction({
    // Already deleted elsewhere: the outcome the user asked for.
    fn: (group: BotGroup) =>
      api.groups.remove(group.id).catch((err: unknown) => {
        if (!hasErrorCode(err, "NOT_FOUND")) throw err;
      }),
    success: (_r, group) => `Deleted group “${group.name}”`,
    onSuccess: (_r, _group, client) => invalidateGroups(client),
  });

/**
 * `group: null` → No group. Sent in chunks of `GROUP_MOVE_MAX`; the response is the whole list, written straight
 * into `qk.groups`. Any failure refetches: some chunks may have gone through, or the group is gone.
 */
export const useMoveBots = () =>
  useAction({
    fn: ({ botIds, group }: { botIds: string[]; group: BotGroup | null }) =>
      moveInChunks(botIds, (chunk) => api.groups.move(chunk, group?.id ?? null)),
    success: (_list, { botIds, group }) => movedMessage(botIds.length, group),
    onSuccess: (list, _vars, client) => {
      client.setQueryData<BotGroup[]>(qk.groups, list);
      // A groups fetch already in flight would land the older membership on top: cancel it (that reverts the cache
      // to its state before the fetch) and write the list again.
      void client.cancelQueries({ queryKey: qk.groups }).then(() => client.setQueryData<BotGroup[]>(qk.groups, list));
      void client.invalidateQueries({ queryKey: ["overview"] });
    },
    onError: (_err, _vars, client) => invalidateGroups(client),
  });
