import { create } from "zustand";

/* Which group dialog is open: "New group…" and "Manage groups…" open from any menu, mount once. */

interface CreateOpts {
  moveBotIds?: string[];
  onMoved?: () => void;
}

interface GroupDialogsState {
  /** Open "New group"; `moveBotIds`: move these bots into the new group right after, then `onMoved`. */
  create: CreateOpts | null;
  manage: boolean;
  openCreate: (opts?: CreateOpts) => void;
  openManage: () => void;
  close: () => void;
}

export const useGroupDialogs = create<GroupDialogsState>()((set) => ({
  create: null,
  manage: false,
  openCreate: (opts = {}) => set({ create: opts, manage: false }),
  openManage: () => set({ manage: true, create: null }),
  close: () => set({ create: null, manage: false }),
}));
