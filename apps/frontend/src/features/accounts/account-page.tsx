import {
  isLiveAccount,
  isPaperAccount,
  isPositiveDec,
  negDec,
  PLATFORM_LABELS,
  WALLET_TYPE_LABELS,
  type Account,
  type PaperAccount,
} from "@astra/shared";
import { KeyRound, Loader2, Minus, Pencil, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { api } from "@/api";
import { EntityNotFound } from "@/app/not-found";
import { Banner } from "@/components/banner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DisabledReason, Hint } from "@/components/hint";
import { AccountStatusPill, PaperBadge } from "@/components/status";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { useAction } from "@/hooks/mutations";
import {
  useAccount,
  useAccounts,
  useBots,
  usePaperEnabled,
  usePaperOff,
  useUnattributedPositions,
} from "@/hooks/queries";
import { formatDate, formatFullDateTime, formatMoney, formatRelative, isShort, signOf } from "@/lib/format";
import { qk } from "@/lib/query";
import {
  AccountBotsCard,
  BalanceStrip,
  CredentialsCard,
  PaperBalanceStrip,
  UnattributedCard,
} from "./account-sections";
import { accountAllocation, deleteBlockedReason } from "./balances";
import { CredentialsForm } from "./credentials-form";
import { PaperLedgerCard, PaperTransferDialog, type PaperTransferKind } from "./paper";
import { RenameAccountDialog } from "./rename-dialog";

/** Account page. */
export function AccountPage() {
  const { id = "" } = useParams();
  const accounts = useAccounts();
  const account = useAccount(id);
  const [deleted, setDeleted] = useState(false);

  const listed = accounts.data?.find((a) => a.id === id && !a.deleted);
  const data = account.data ?? listed;

  if (deleted) return null;
  if ((accounts.isSuccess && !listed && !account.data) || data?.deleted) {
    return <EntityNotFound what="Account" backTo="/accounts" backLabel="Back to accounts" />;
  }
  if (!data) {
    if (account.isError && accounts.isError) {
      return (
        <Banner
          tone="loss"
          title="Couldn't load the account"
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => void Promise.all([account.refetch(), accounts.refetch()])}
            >
              Retry
            </Button>
          }
        >
          {account.error.message}
        </Banner>
      );
    }
    return <AccountSkeleton />;
  }
  // Keyed so that an open transfer or delete dialog never carries over to another account.
  return <AccountView key={data.id} account={data} onDeleted={() => setDeleted(true)} />;
}

function AccountView({ account, onDeleted }: { account: Account; onDeleted: () => void }) {
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const [renameOpen, setRenameOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [transfer, setTransfer] = useState<PaperTransferKind | null>(null);
  const paperEnabled = usePaperEnabled();
  const paperOff = usePaperOff();
  // A paper account has no wallet, credentials, approvals or unattributed positions.
  const live = isLiveAccount(account) ? account : undefined;
  const paper = isPaperAccount(account) ? account : undefined;

  const bots = useBots();
  const unattributed = useUnattributedPositions(account.id, Boolean(live));
  const accountBots = useMemo(() => bots.data?.filter((b) => b.accountId === account.id), [bots.data, account.id]);
  const alloc = useMemo(() => accountAllocation(account, bots.data), [account, bots.data]);
  const openUnattributed = useMemo(
    () => (unattributed.data ?? []).filter((p) => p.status !== "closed" && isPositiveDec(p.shares)),
    [unattributed.data],
  );

  // `?panel=credentials` is ignored for paper accounts.
  const credentialsOpen = Boolean(live) && params.get("panel") === "credentials";
  const setCredentialsOpen = (open: boolean) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (open) n.set("panel", "credentials");
        else n.delete("panel");
        return n;
      },
      { replace: true },
    );

  const sync = useAction({ fn: () => api.accounts.sync(account.id), success: "Balance synced" });
  const approvals = useAction({
    fn: () => api.accounts.setupApprovals(account.id),
    success: "Trading approvals set",
  });
  const del = useAction({
    fn: () => api.accounts.delete(account.id),
    success: `${account.name} deleted`,
    onSuccess: (_r, _v, client) => {
      onDeleted();
      void navigate("/accounts", { replace: true });
      void client.invalidateQueries({ queryKey: qk.accounts });
      void client.invalidateQueries({ queryKey: qk.bots });
    },
  });

  const deleteReason = bots.data ? deleteBlockedReason(alloc) : "Loading bots…";
  const mismatch = isShort(alloc.unallocated);

  const approvalsButton = (variant: "outline" | "default") => (
    <Button
      variant={variant}
      size={variant === "default" ? "sm" : "default"}
      disabled={approvals.isPending}
      onClick={() => approvals.mutate()}
    >
      {approvals.isPending ? (
        <Loader2 className="size-4 animate-spin" />
      ) : (
        <ShieldCheck className="size-4" strokeWidth={1.75} />
      )}
      {approvals.isPending ? "Setting up approvals…" : "Set up trading approvals"}
    </Button>
  );

  return (
    <>
      {/* entity header */}
      <div className="flex items-start gap-4">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2.5">
            <h2 className="truncate text-[22px] leading-8 font-semibold tracking-[-0.01em]">{account.name}</h2>
            {paper && <PaperBadge />}
            <Hint content="Rename">
              <Button variant="ghost" size="icon-xs" aria-label="Rename account" onClick={() => setRenameOpen(true)}>
                <Pencil strokeWidth={1.75} />
              </Button>
            </Hint>
            {paper && paperOff ? (
              <span className="text-[13px] text-muted-foreground">Paper trading is turned off</span>
            ) : (
              <>
                <AccountStatusPill status={account.status} />
                {account.statusMessage && account.status !== "balance_mismatch" && (
                  <span className="truncate text-[13px] text-muted-foreground">{account.statusMessage}</span>
                )}
              </>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-muted-foreground">
            {live ? (
              <>
                <span>{PLATFORM_LABELS[account.platform]}</span>
                <span className="text-faint">·</span>
                <span>{WALLET_TYPE_LABELS[live.walletType]}</span>
                <span className="text-faint">·</span>
                <span>Connected {formatDate(account.createdAt)}</span>
                <span className="text-faint">·</span>
                <Hint content={formatFullDateTime(account.lastSyncedAt)}>
                  <span>Synced {formatRelative(account.lastSyncedAt)}</span>
                </Hint>
              </>
            ) : (
              <>
                <span>Paper · virtual money on {PLATFORM_LABELS[account.platform]} prices</span>
                <span className="text-faint">·</span>
                <span>Created {formatDate(account.createdAt)}</span>
              </>
            )}
          </div>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {live && !live.approvalsOk && account.status === "error" && approvalsButton("outline")}
          {paper ? (
            <>
              <DisabledReason reason={paperOff ? "Paper trading is turned off" : undefined} side="bottom">
                <Button variant="outline" disabled={!paperEnabled} onClick={() => setTransfer("deposit")}>
                  <Plus className="size-4" />
                  Deposit
                </Button>
              </DisabledReason>
              <DisabledReason
                reason={
                  paperOff
                    ? "Paper trading is turned off"
                    : signOf(account.unallocated) > 0
                      ? undefined
                      : "No unallocated virtual cash to withdraw"
                }
                side="bottom"
              >
                <Button
                  variant="outline"
                  disabled={!paperEnabled || signOf(account.unallocated) <= 0}
                  onClick={() => setTransfer("withdraw")}
                >
                  <Minus className="size-4" />
                  Withdraw
                </Button>
              </DisabledReason>
            </>
          ) : (
            <>
              <Button variant="outline" disabled={sync.isPending} onClick={() => sync.mutate()}>
                <RefreshCw className={sync.isPending ? "size-4 animate-spin" : "size-4"} strokeWidth={1.75} />
                {sync.isPending ? "Syncing…" : "Sync now"}
              </Button>
              <Button variant="outline" onClick={() => setCredentialsOpen(true)}>
                <KeyRound className="size-4" strokeWidth={1.75} />
                Update credentials
              </Button>
            </>
          )}
          <DisabledReason reason={deleteReason} side="bottom">
            <Button variant="destructive" disabled={Boolean(deleteReason)} onClick={() => setDeleteOpen(true)}>
              <Trash2 className="size-4" strokeWidth={1.75} />
              Delete
            </Button>
          </DisabledReason>
        </div>
      </div>

      {/* status banners */}
      {paper && paperOff && (
        <Banner tone="info" title="Paper trading is turned off">
          Paper bots don&apos;t trade until it&apos;s turned on again. Balances and history are kept.
        </Banner>
      )}
      {account.status === "error" && (paperEnabled || live) && (
        <Banner
          tone="loss"
          title="Account error"
          action={
            live ? (
              <Button variant="outline" size="sm" onClick={() => setCredentialsOpen(true)}>
                Update credentials
              </Button>
            ) : undefined
          }
        >
          {account.statusMessage ?? (live ? "Polymarket rejected the credentials" : "Paper trading is unavailable")}.
          Bots on this account can&apos;t trade.
        </Banner>
      )}
      {mismatch && (
        <Banner tone="warn" title="Balance mismatch">
          {paper ? "Virtual" : "Real"} cash is{" "}
          <span className="tnum font-medium text-foreground">
            {formatMoney(negDec(alloc.unallocated), { up: true })}
          </span>{" "}
          below the cash allocated to bots. Orders that need it will be rejected.
        </Banner>
      )}
      {live && !live.approvalsOk && account.status !== "error" && (
        <Banner tone="warn" title="Trading approvals are not set" action={approvalsButton("default")}>
          Bots on this account won&apos;t start until approvals are set. It&apos;s a gasless transaction (~5–15 s).
        </Banner>
      )}

      {paper ? <PaperBalanceStrip account={paper} alloc={alloc} /> : <BalanceStrip account={account} alloc={alloc} />}

      {live ? (
        <div className="grid grid-cols-[minmax(0,1fr)_340px] items-start gap-4">
          <div className="grid min-w-0 gap-4">
            <AccountBotsCard account={account} bots={accountBots} isLoading={bots.isPending} />
            {openUnattributed.length > 0 && <UnattributedCard positions={openUnattributed} />}
            {unattributed.isError && (
              <Banner
                tone="loss"
                title="Couldn't load unattributed positions"
                action={
                  <Button variant="outline" size="sm" onClick={() => void unattributed.refetch()}>
                    Retry
                  </Button>
                }
              />
            )}
          </div>
          <CredentialsCard account={live} onUpdate={() => setCredentialsOpen(true)} />
        </div>
      ) : (
        paper && (
          <div className="grid grid-cols-[minmax(0,1fr)_380px] items-start gap-4">
            <AccountBotsCard account={account} bots={accountBots} isLoading={bots.isPending} />
            <PaperLedgerCard account={paper} />
          </div>
        )
      )}

      <RenameAccountDialog account={account} open={renameOpen} onOpenChange={setRenameOpen} />

      {paper ? (
        <DeletePaperDialog
          account={paper}
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          onConfirm={() => del.mutateAsync()}
        />
      ) : (
        <ConfirmDialog
          open={deleteOpen}
          onOpenChange={setDeleteOpen}
          title={`Delete ${account.name}?`}
          description={
            <>
              The account disappears from lists and its stored credentials are discarded. Archived bots keep its name
              for history. Funds on Polymarket aren&apos;t touched.
            </>
          }
          confirmLabel="Delete account"
          onConfirm={() => del.mutateAsync()}
        />
      )}

      {paper && <PaperTransferDialog account={paper} kind={transfer} onClose={() => setTransfer(null)} />}

      {live && (
        <Sheet open={credentialsOpen} onOpenChange={setCredentialsOpen}>
          <SheetContent className="w-[560px] gap-0 overflow-y-auto sm:max-w-[560px]">
            <SheetHeader className="px-5 pt-5 pb-3">
              <SheetTitle>Update credentials</SheetTitle>
              <SheetDescription className="text-[13px]">
                Enter the signer private key and Relayer API key again. They&apos;re tested before saving; the wallet
                stays the same.
              </SheetDescription>
            </SheetHeader>
            <div className="px-5 pb-6">
              <CredentialsForm
                layout="sheet"
                account={live}
                onSaved={() => setCredentialsOpen(false)}
                onCancel={() => setCredentialsOpen(false)}
              />
            </div>
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}

/** Deleting a paper account discards its virtual balance and history — confirmed by typing its name. */
function DeletePaperDialog({
  account,
  open,
  onOpenChange,
  onConfirm,
}: {
  account: PaperAccount;
  open: boolean;
  onOpenChange: (o: boolean) => void;
  onConfirm: () => Promise<unknown>;
}) {
  const [typed, setTyped] = useState("");
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(o) => {
        if (!o) setTyped("");
        onOpenChange(o);
      }}
      title={`Delete ${account.name}?`}
      description={
        <>
          The virtual balance ({formatMoney(account.realCash)}) and history of this paper account will be discarded.
          Archived bots keep its name for history.
        </>
      }
      confirmLabel="Delete paper account"
      confirmDisabled={typed.trim() !== account.name}
      onConfirm={onConfirm}
    >
      <div className="grid gap-1.5">
        <Label htmlFor="delete-paper-name" className="text-[13px]">
          Type <span className="font-semibold">{account.name}</span> to confirm
        </Label>
        <Input id="delete-paper-name" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
      </div>
    </ConfirmDialog>
  );
}

function AccountSkeleton() {
  return (
    <div className="grid gap-4" aria-busy="true" aria-label="Loading account">
      <div className="flex items-center gap-3">
        <Skeleton className="h-7 w-40" />
        <Skeleton className="h-5 w-20 rounded-full" />
        <div className="ml-auto flex gap-2">
          <Skeleton className="h-8 w-24" />
          <Skeleton className="h-8 w-36" />
        </div>
      </div>
      <Skeleton className="h-[92px] rounded-xl" />
      <div className="grid grid-cols-[minmax(0,1fr)_340px] gap-4">
        <Skeleton className="h-[260px] rounded-xl" />
        <Skeleton className="h-[420px] rounded-xl" />
      </div>
    </div>
  );
}
