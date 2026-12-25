import { GROUPS_MAX, type BotGroup } from "@astra/shared";
import { Check, Loader2, Pencil, Plus, Trash2, X } from "lucide-react";
import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useActiveGroup, useBots } from "@/hooks/queries";
import { formatInt } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useCreateGroup, useDeleteGroup, useMoveBots, useRenameGroup } from "./hooks";
import { checkGroupName, groupCounts } from "./lib";
import { useGroupDialogs } from "./store";

/* "New group…" and "Manage groups…": opened from any menu (sidebar, toolbars, bot page), mounted once. */

export function GroupDialogs() {
  const { create: createState, manage, close } = useGroupDialogs();
  // The last opened "New group": the dialog keeps its text while it fades out after closing.
  const [shown, setShown] = useState(createState);
  if (createState !== null && createState !== shown) setShown(createState);
  return (
    <>
      <NewGroupDialog
        open={createState !== null}
        moveBotIds={shown?.moveBotIds}
        onMoved={shown?.onMoved}
        onOpenChange={(o) => !o && close()}
      />
      <ManageGroupsDialog open={manage} onOpenChange={(o) => !o && close()} />
    </>
  );
}

function NewGroupDialog({
  open,
  moveBotIds,
  onMoved,
  onOpenChange,
}: {
  open: boolean;
  moveBotIds: string[] | undefined;
  onMoved: (() => void) | undefined;
  onOpenChange: (open: boolean) => void;
}) {
  const { groups } = useActiveGroup();
  const createGroup = useCreateGroup();
  const move = useMoveBots();
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  // Created, but moving the bots into it failed: a retry only moves (creating again would hit "already exists").
  const [created, setCreated] = useState<BotGroup | null>(null);
  const pending = createGroup.isPending || move.isPending;
  const moving = moveBotIds !== undefined && moveBotIds.length > 0;

  // A fresh form on every open; not on close, so the closing dialog doesn't flash an empty form.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName("");
      setError(null);
      setCreated(null);
    }
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    let group = created;
    if (!group) {
      const checked = checkGroupName(name, groups);
      if ("error" in checked) {
        setError(checked.error);
        return;
      }
      try {
        group = await createGroup.mutateAsync(checked.name);
      } catch {
        return; // toasted by useAction
      }
    }
    if (moving) {
      try {
        await move.mutateAsync({ botIds: moveBotIds, group });
      } catch {
        setCreated(group); // the move error is toasted by useAction
        return;
      }
      onMoved?.();
    } else {
      toast.success(`Created group “${group.name}”`);
    }
    onOpenChange(false);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        onOpenChange(o);
      }}
    >
      <DialogContent className="sm:max-w-[400px]">
        <form onSubmit={(e) => void submit(e)} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New group</DialogTitle>
            <DialogDescription className="text-[13px]">
              {created
                ? `Created “${created.name}”, but moving the bots failed. Try again to move them.`
                : moving
                  ? `The ${moveBotIds.length === 1 ? "bot moves" : `${moveBotIds.length} bots move`} into it. Groups only organize the lists — trading is not affected.`
                  : "A folder for bots. Groups only organize the lists — trading is not affected."}
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor="group-name" className="text-[13px]">
              Name
            </Label>
            <Input
              id="group-name"
              autoFocus
              autoComplete="off"
              placeholder="e.g. Overnight"
              value={created?.name ?? name}
              readOnly={created !== null}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
              aria-invalid={Boolean(error)}
              aria-describedby={error ? "group-name-error" : undefined}
            />
            {error && (
              <p id="group-name-error" className="text-[12.5px] text-loss-text">
                {error}
              </p>
            )}
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={pending}>
              {pending && <Loader2 className="size-4 animate-spin" />}
              {created ? "Move bots" : moving ? "Create and move" : "Create group"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ManageGroupsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { groups, group: active, setGroup } = useActiveGroup();
  const { data: bots } = useBots();
  const counts = groupCounts(
    (bots ?? []).filter((b) => !b.archived),
    groups,
  );
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState<BotGroup | null>(null);
  const createGroup = useCreateGroup();
  const renameGroup = useRenameGroup();
  const deleteGroup = useDeleteGroup();

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          if (!o) {
            setEditing(null);
            setAdding(false);
          }
          onOpenChange(o);
        }}
      >
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader>
            <DialogTitle>Manage groups</DialogTitle>
            <DialogDescription className="text-[13px]">
              A bot is in one group or in none. Groups only organize the lists — trading is not affected.
            </DialogDescription>
          </DialogHeader>
          <div className="-mx-1 max-h-[360px] overflow-y-auto">
            {groups.length === 0 && !adding && (
              <p className="px-1 py-3 text-[13px] text-muted-foreground">No groups yet.</p>
            )}
            <ul className="grid gap-0.5">
              {groups.map((g) =>
                editing === g.id ? (
                  <li key={g.id}>
                    <NameEditor
                      initial={g.name}
                      label={`Rename ${g.name}`}
                      check={(raw) => checkGroupName(raw, groups, g.id)}
                      pending={renameGroup.isPending}
                      onCancel={() => setEditing(null)}
                      onSave={async (name) => {
                        if (name !== g.name) await renameGroup.mutateAsync({ id: g.id, name });
                        setEditing(null);
                      }}
                    />
                  </li>
                ) : (
                  <li
                    key={g.id}
                    className="group/row flex h-9 items-center gap-2 rounded-md px-2 text-[13px] hover:bg-hover"
                  >
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left text-foreground"
                      title={g.name}
                      onClick={() => setEditing(g.id)}
                    >
                      {g.name}
                    </button>
                    <span className="tnum text-[12px] text-muted-foreground">
                      {formatInt(counts.byGroup.get(g.id) ?? 0)}{" "}
                      {(counts.byGroup.get(g.id) ?? 0) === 1 ? "bot" : "bots"}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Rename ${g.name}`}
                      className="opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100"
                      onClick={() => setEditing(g.id)}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Delete ${g.name}`}
                      className="opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100 hover:text-loss-text"
                      onClick={() => setDeleting(g)}
                    >
                      <Trash2 />
                    </Button>
                  </li>
                ),
              )}
              {adding && (
                <li>
                  <NameEditor
                    initial=""
                    label="New group name"
                    placeholder="New group"
                    check={(raw) => checkGroupName(raw, groups)}
                    pending={createGroup.isPending}
                    onCancel={() => setAdding(false)}
                    onSave={async (name) => {
                      await createGroup.mutateAsync(name);
                      setAdding(false);
                    }}
                  />
                </li>
              )}
            </ul>
          </div>
          <DialogFooter className="sm:justify-between">
            <Button
              variant="outline"
              onClick={() => {
                setEditing(null);
                setAdding(true);
              }}
              disabled={adding || groups.length >= GROUPS_MAX}
              title={groups.length >= GROUPS_MAX ? `You can have up to ${GROUPS_MAX} groups` : undefined}
            >
              <Plus className="size-3.5" />
              New group
            </Button>
            <DialogClose asChild>
              <Button variant="outline">Done</Button>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={deleting ? `Delete group “${deleting.name}”?` : ""}
        description="Bots in it become No group. Bots, trading and history are not affected."
        confirmLabel="Delete group"
        onConfirm={async () => {
          if (!deleting) return;
          await deleteGroup.mutateAsync(deleting);
          // The view of a deleted group falls back to all bots on its own; forget it too.
          if (active === deleting.id) setGroup("all");
        }}
      />
    </>
  );
}

/** Inline name field: Enter saves, Escape cancels; the error shows under it. */
function NameEditor({
  initial,
  label,
  placeholder,
  check,
  pending,
  onSave,
  onCancel,
}: {
  initial: string;
  label: string;
  placeholder?: string;
  check: (raw: string) => { name: string } | { error: string };
  pending: boolean;
  onSave: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const checked = check(value);
    if ("error" in checked) {
      setError(checked.error);
      return;
    }
    try {
      await onSave(checked.name);
    } catch {
      // toasted by useAction; keep editing
    }
  };
  return (
    <div className="grid gap-1 px-1 py-0.5">
      <div className="flex items-center gap-1">
        <Input
          autoFocus
          autoComplete="off"
          aria-label={label}
          placeholder={placeholder}
          value={value}
          disabled={pending}
          aria-invalid={Boolean(error)}
          className={cn("h-8 text-[13px]")}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void save();
            } else if (e.key === "Escape") {
              // Cancel the edit, not the dialog.
              e.preventDefault();
              e.stopPropagation();
              onCancel();
            }
          }}
        />
        <Button variant="ghost" size="icon-sm" aria-label="Save" disabled={pending} onClick={() => void save()}>
          {pending ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
        </Button>
        <Button variant="ghost" size="icon-sm" aria-label="Cancel" disabled={pending} onClick={onCancel}>
          <X className="size-3.5" />
        </Button>
      </div>
      {error && <p className="px-0.5 text-[12.5px] text-loss-text">{error}</p>}
    </div>
  );
}
