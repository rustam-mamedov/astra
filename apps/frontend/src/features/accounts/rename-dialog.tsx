import { zodResolver } from "@hookform/resolvers/zod";
import { AccountCredentialsInputSchema, type Account } from "@astra/shared";
import { Loader2 } from "lucide-react";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { api } from "@/api";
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
import { useAction } from "@/hooks/mutations";

const RenameSchema = AccountCredentialsInputSchema.pick({ name: true });
type RenameValues = z.infer<typeof RenameSchema>;

/** Rename — names are unique among accounts. */
export function RenameAccountDialog({
  account,
  open,
  onOpenChange,
}: {
  account: Account;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const form = useForm<RenameValues>({
    resolver: zodResolver(RenameSchema),
    values: { name: account.name },
    resetOptions: { keepDirtyValues: true },
  });
  const { errors, isSubmitting, isDirty } = form.formState;
  const rename = useAction({
    fn: (name: string) => api.accounts.rename(account.id, name),
    success: (a) => `Renamed to ${a.name}`,
  });

  const onSubmit = form.handleSubmit(async ({ name }) => {
    if (name === account.name) {
      onOpenChange(false);
      return;
    }
    const available = await api.accounts.isNameAvailable(name, account.id).catch(() => true);
    if (!available) {
      form.setError("name", { message: "An account with this name already exists" });
      return;
    }
    try {
      await rename.mutateAsync(name);
      onOpenChange(false);
    } catch {
      // toasted by useAction
    }
  });

  const pending = isSubmitting || rename.isPending;

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (pending) return;
        if (!o) form.reset({ name: account.name });
        onOpenChange(o);
      }}
    >
      <DialogContent>
        <form onSubmit={(e) => void onSubmit(e)} noValidate className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Rename account</DialogTitle>
            <DialogDescription className="text-[13px]">
              Archived bots keep showing the account under its current name.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor="account-name" className="text-[13px]">
              Name
            </Label>
            <Input
              id="account-name"
              autoFocus
              aria-invalid={Boolean(errors.name)}
              aria-describedby={errors.name ? "account-name-error" : undefined}
              {...form.register("name")}
            />
            {errors.name && (
              <p id="account-name-error" className="text-[12.5px] text-loss-text">
                {errors.name.message}
              </p>
            )}
          </div>
          <DialogFooter>
            <DialogClose asChild>
              <Button type="button" variant="outline" disabled={pending}>
                Cancel
              </Button>
            </DialogClose>
            <Button type="submit" disabled={pending || !isDirty}>
              {pending && <Loader2 className="size-4 animate-spin" />}
              Rename
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
