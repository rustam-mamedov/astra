import { zodResolver } from "@hookform/resolvers/zod";
import {
  AccountCredentialsInputSchema,
  CONNECTION_STEPS,
  PLATFORM_LABELS,
  PLATFORMS,
  WALLET_TYPE_LABELS,
  isLiveAccount,
  type Account,
  type AccountCredentialsInput,
  type LiveAccount,
  type ConnectionStep,
  type TestConnectionResult,
} from "@astra/shared";
import { useQuery } from "@tanstack/react-query";
import { Eye, EyeOff, ExternalLink, Loader2, PlugZap } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { api } from "@/api";
import { Banner } from "@/components/banner";
import { Card, CardBody, CardHeader } from "@/components/card";
import { DisabledReason, Hint } from "@/components/hint";
import { Money } from "@/components/num";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { errorMessage, useAction } from "@/hooks/mutations";
import { useDebounced } from "@/hooks/use-debounced";
import { shortAddress } from "@/lib/format";
import { qk } from "@/lib/query";
import { cn } from "@/lib/utils";
import { fakeSignerAddress } from "@/mock/crypto";
import { isMockMode } from "@/app/config";
import { ConnectionSteps, type StepMap } from "./connection-steps";
import { credentialsKey, POLYMARKET_SETTINGS_URL } from "./connection";
import { CopyButton } from "./copy-button";

/* ---------------------------------------------------------------- helpers */

const nameAvailableKey = (name: string, excludeId?: string) =>
  [...qk.accounts, "name-available", name.toLowerCase(), excludeId ?? ""] as const;

function Field({
  id,
  label,
  hint,
  error,
  children,
  below,
}: {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: string;
  children: ReactNode;
  below?: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id} className="text-[13px]">
        {label}
      </Label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="text-[12.5px] text-loss-text">
          {error}
        </p>
      ) : (
        below
      )}
      {hint && <p className="text-[12px] leading-snug text-muted-foreground">{hint}</p>}
    </div>
  );
}

function SecretInput({
  id,
  invalid,
  placeholder,
  ...field
}: React.ComponentProps<"input"> & { id: string; invalid: boolean }) {
  const [shown, setShown] = useState(false);
  return (
    <InputGroup>
      <InputGroupInput
        id={id}
        type={shown ? "text" : "password"}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={invalid}
        aria-describedby={invalid ? `${id}-error` : undefined}
        placeholder={placeholder}
        className="font-mono text-[12.5px]"
        {...field}
      />
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          size="icon-xs"
          aria-label={shown ? "Hide" : "Show"}
          aria-pressed={shown}
          onClick={() => setShown((s) => !s)}
        >
          {shown ? <EyeOff strokeWidth={1.75} /> : <Eye strokeWidth={1.75} />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}

function ExtLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="inline-flex items-center gap-0.5 text-text-2 underline decoration-line-strong underline-offset-2 hover:text-foreground"
    >
      {children}
      <ExternalLink className="size-3" strokeWidth={1.75} />
    </a>
  );
}

/* ---------------------------------------------------------------- guide */

/** "How to get these credentials" and the security note, shown above the form. */
export function CredentialsGuide({ compact = false }: { compact?: boolean }) {
  const steps = [
    {
      title: "Wallet address",
      body: (
        <>
          On <ExtLink href="https://polymarket.com">polymarket.com</ExtLink> open the profile menu and copy the address.
        </>
      ),
    },
    {
      title: "Signer private key",
      body: (
        <>
          Email / Google account: <ExtLink href={POLYMARKET_SETTINGS_URL}>Settings</ExtLink> → Export Private Key.
          MetaMask / Rabby: that wallet&apos;s key.
        </>
      ),
    },
    {
      title: "Relayer API key",
      body: (
        <>
          <ExtLink href={POLYMARKET_SETTINGS_URL}>Settings</ExtLink> → API Keys → Relayer API Keys. Copy the API Key;
          the Signer Address is derived for you.
        </>
      ),
    },
  ];
  return (
    <div className="grid gap-3">
      <Banner tone="warn" title="Use a dedicated wallet">
        The signer private key gives full control of the wallet, including withdrawals. It&apos;s stored encrypted and
        never shown again. Connect a separate account with a limited balance, not your main wallet.
      </Banner>
      <Card>
        <CardHeader
          title="How to get these credentials"
          meta="CLOB API keys and wallet type are derived automatically"
        />
        <CardBody className={cn("grid gap-4", compact ? "grid-cols-1" : "grid-cols-3")}>
          {steps.map((s, i) => (
            <div key={s.title} className="flex gap-3">
              <span className="tnum flex size-5 shrink-0 items-center justify-center rounded-md border border-line-strong text-[11.5px] font-medium text-text-2">
                {i + 1}
              </span>
              <div className="min-w-0">
                <div className="text-[13px] font-medium">{s.title}</div>
                <div className="mt-0.5 text-[12.5px] leading-snug text-muted-foreground">{s.body}</div>
              </div>
            </div>
          ))}
        </CardBody>
      </Card>
    </div>
  );
}

/* ---------------------------------------------------------------- form */

interface Tested {
  key: string;
  result: TestConnectionResult;
}

/**
 * Connecting an account and updating its credentials share this form. Save stays locked until a test with the
 * *current* credentials succeeds (a warning about approvals still counts as success).
 */
export function CredentialsForm({
  account,
  onSaved,
  onCancel,
  layout = "page",
}: {
  /** Present in update mode: the name is kept, the wallet address is locked. */
  account?: LiveAccount;
  onSaved: (account: Account) => void;
  onCancel?: () => void;
  layout?: "page" | "sheet";
}) {
  const uid = useId();
  const isUpdate = Boolean(account);
  const form = useForm<AccountCredentialsInput>({
    resolver: zodResolver(AccountCredentialsInputSchema),
    mode: "onChange",
    defaultValues: {
      name: account?.name ?? "",
      platform: account?.platform ?? "polymarket",
      walletAddress: account?.walletAddress ?? "",
      privateKey: "",
      relayerApiKey: "",
    },
  });
  const { errors, isValid } = form.formState;
  const values = useWatch({ control: form.control });

  /* name uniqueness, checked as you type */
  const name = (values.name ?? "").trim();
  const debouncedName = useDebounced(name, 300);
  const nameCheck = useQuery({
    queryKey: nameAvailableKey(debouncedName, account?.id),
    queryFn: () => api.accounts.isNameAvailable(debouncedName, account?.id),
    enabled: !isUpdate && debouncedName.length > 0,
    staleTime: 0,
  });
  const nameSettled = name === debouncedName && !nameCheck.isFetching;
  const nameTaken = !isUpdate && nameSettled && nameCheck.data === false;
  const nameChecking = !isUpdate && name.length > 0 && !nameSettled;

  /* verification */
  const [steps, setSteps] = useState<StepMap>({});
  const [tested, setTested] = useState<Tested | null>(null);
  const currentKey = credentialsKey(values);
  const stale = tested !== null && tested.key !== currentKey;
  const result = tested && !stale ? tested.result : undefined;
  const passed = Boolean(result?.ok && result.verificationId);
  const approvalsWarning = passed && result?.approvalsOk === false;

  const test = useAction({
    secret: true,
    fn: async (input: AccountCredentialsInput) => {
      setTested(null);
      setSteps(Object.fromEntries(CONNECTION_STEPS.map((s) => [s, { state: "pending" }])) as StepMap);
      try {
        const r = await api.accounts.testConnection(
          input,
          (p) => setSteps((prev) => ({ ...prev, [p.step]: { state: p.state, message: p.message } })),
          account ? { accountId: account.id } : undefined,
        );
        setSteps((prev) => finalizeSteps(prev, r));
        return { key: credentialsKey(input), result: r };
      } catch (err) {
        setSteps((prev) => failRunning(prev, errorMessage(err)));
        throw err;
      }
    },
    onSuccess: (t) => setTested(t),
  });

  const save = useAction({
    secret: true,
    fn: async ({ input, withApprovals }: { input: AccountCredentialsInput; withApprovals: boolean }) => {
      const vid = result?.verificationId;
      if (!vid) throw new Error("Test the connection before saving");
      const saved = account
        ? await api.accounts.updateCredentials(account.id, input, vid)
        : await api.accounts.create(input, vid);
      if (!withApprovals) return saved;
      try {
        return await api.accounts.setupApprovals(saved.id);
      } catch (err) {
        toast.error(errorMessage(err));
        return saved;
      }
    },
    success: (a, v) =>
      account
        ? "Credentials updated"
        : `${a.name} connected${v.withApprovals && isLiveAccount(a) && a.approvalsOk ? " · approvals set" : ""}`,
    onSuccess: (a, _v, client) => {
      void client.invalidateQueries({ queryKey: qk.accounts });
      onSaved(a);
    },
  });

  const busy = test.isPending || save.isPending;
  const canTest = isValid && !nameTaken && !nameChecking && !busy;
  const testReason = !isValid
    ? "Fill in all fields first"
    : nameTaken
      ? "Choose a different name"
      : nameChecking
        ? "Checking name…"
        : undefined;
  const saveReason = !passed
    ? stale
      ? "Credentials changed — test the connection again"
      : "Test the connection first"
    : nameTaken
      ? "Choose a different name"
      : undefined;
  const canSave = passed && !nameTaken && !nameChecking && !busy;

  const runTest = form.handleSubmit((v) => test.mutate(v));
  const runSave = (withApprovals: boolean) => form.handleSubmit((input) => save.mutate({ input, withApprovals }))();

  const pk = (values.privateKey ?? "").trim();
  // The mock derives a fake signer locally; with the real backend the signer is known after the check.
  const derivedSigner = pk ? (result?.signerAddress ?? (isMockMode ? fakeSignerAddress(pk) : undefined)) : undefined;
  const id = (f: string) => `${uid}-${f}`;

  const fields = (
    <form onSubmit={(e) => void runTest(e)} noValidate className="grid gap-4" aria-label="Account credentials">
      {!isUpdate && (
        <Field
          id={id("name")}
          label="Name"
          error={errors.name?.message ?? (nameTaken ? "An account with this name already exists" : undefined)}
          below={nameChecking ? <p className="text-[12px] text-muted-foreground">Checking availability…</p> : undefined}
        >
          <Input
            id={id("name")}
            autoFocus
            placeholder="e.g. Main"
            aria-invalid={Boolean(errors.name) || nameTaken}
            aria-describedby={errors.name || nameTaken ? `${id("name")}-error` : undefined}
            {...form.register("name")}
          />
        </Field>
      )}

      <Field id={id("platform")} label="Platform">
        <Controller
          control={form.control}
          name="platform"
          render={({ field }) => (
            <Select value={field.value} onValueChange={field.onChange} disabled={isUpdate}>
              <SelectTrigger id={id("platform")} className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PLATFORMS.map((p) => (
                  <SelectItem key={p} value={p}>
                    {PLATFORM_LABELS[p]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
      </Field>

      <Field
        id={id("wallet")}
        label="Wallet address"
        error={errors.walletAddress?.message}
        hint={
          isUpdate
            ? "The wallet can't be changed — a different wallet is a different account."
            : "Profile menu on polymarket.com → copy address."
        }
      >
        <Input
          id={id("wallet")}
          readOnly={isUpdate}
          placeholder="0x…"
          spellCheck={false}
          autoComplete="off"
          className={cn("font-mono text-[12.5px]", isUpdate && "text-muted-foreground")}
          aria-invalid={Boolean(errors.walletAddress)}
          aria-describedby={errors.walletAddress ? `${id("wallet")}-error` : undefined}
          {...form.register("walletAddress")}
        />
      </Field>

      <Field
        id={id("pk")}
        label="Signer private key"
        error={errors.privateKey?.message}
        below={
          derivedSigner ? (
            <p className="flex items-center gap-1.5 text-[12.5px] text-text-2">
              Signer:
              <Hint content={derivedSigner}>
                <span className="font-mono">{shortAddress(derivedSigner)}</span>
              </Hint>
            </p>
          ) : undefined
        }
        hint={
          <>
            Should match the Signer Address shown for your Relayer API key.{" "}
            <ExtLink href={POLYMARKET_SETTINGS_URL}>Export Private Key</ExtLink>
          </>
        }
      >
        <SecretInput
          id={id("pk")}
          invalid={Boolean(errors.privateKey)}
          placeholder={isUpdate ? `Stored ${account?.credentialsMasked.privateKey} — enter again` : "0x…"}
          {...form.register("privateKey")}
        />
      </Field>

      <Field
        id={id("relayer")}
        label="Relayer API key"
        error={errors.relayerApiKey?.message}
        hint="Settings → API Keys → Relayer API Keys."
      >
        <SecretInput
          id={id("relayer")}
          invalid={Boolean(errors.relayerApiKey)}
          placeholder={isUpdate ? `Stored ${account?.credentialsMasked.relayerApiKey} — enter again` : undefined}
          {...form.register("relayerApiKey")}
        />
      </Field>
      {/* Enter in any field runs the test. */}
      <button type="submit" hidden tabIndex={-1} aria-hidden />
    </form>
  );

  const hasRun = Object.keys(steps).length > 0;

  const verification = (
    <div className="grid min-w-0 grid-cols-1 gap-3">
      {hasRun ? (
        <ConnectionSteps steps={steps} dimmed={stale} />
      ) : (
        <div className="flex items-start gap-3 rounded-lg border border-dashed border-line-strong px-3 py-3 text-[12.5px] text-muted-foreground">
          <PlugZap className="mt-px size-4 shrink-0" strokeWidth={1.75} />
          <span>
            Test connection checks the signer key, wallet, CLOB API, Relayer API and trading approvals. Saving is
            possible only after a successful test.
          </span>
        </div>
      )}

      {stale && (
        <Banner tone="neutral" icon="info">
          Credentials changed since the last test — run it again.
        </Banner>
      )}

      {result && !result.ok && !test.isPending && (
        <Banner tone="loss" title="Connection failed">
          {result.error ?? "Check the credentials and try again."}
        </Banner>
      )}

      {passed && result && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-lg border bg-panel px-3.5 py-3 text-[13px]">
          {result.walletAddress && (
            <>
              <dt className="text-muted-foreground">Wallet</dt>
              <dd className="flex min-w-0 items-center justify-end gap-1 font-mono text-[12.5px]">
                <Hint content={result.walletAddress}>
                  <span className="truncate">{shortAddress(result.walletAddress)}</span>
                </Hint>
                <CopyButton value={result.walletAddress} label="Copy wallet address" className="-my-1" />
              </dd>
            </>
          )}
          {result.walletType && (
            <>
              <dt className="text-muted-foreground">Wallet type</dt>
              <dd className="text-right">{WALLET_TYPE_LABELS[result.walletType]}</dd>
            </>
          )}
          {result.signerAddress && (
            <>
              <dt className="text-muted-foreground">Signer</dt>
              <dd className="text-right font-mono text-[12.5px]">{shortAddress(result.signerAddress)}</dd>
            </>
          )}
          {result.cash !== undefined && (
            <>
              <dt className="text-muted-foreground">Cash</dt>
              <dd className="text-right font-medium">
                <Money value={result.cash} />
              </dd>
            </>
          )}
          {result.positionsValue !== undefined && (
            <>
              <dt className="text-muted-foreground">Positions value</dt>
              <dd className="text-right">
                <Money value={result.positionsValue} />
              </dd>
            </>
          )}
        </dl>
      )}

      {isMockMode && !hasRun && (
        <p className="text-[12px] leading-snug text-tertiary">
          Demo mode: private keys starting with <code className="font-mono">bad</code>,{" "}
          <code className="font-mono">nowallet</code> or <code className="font-mono">noapprove</code> simulate failures.
        </p>
      )}
    </div>
  );

  const actions = (
    <div className="flex flex-wrap items-center gap-2">
      <DisabledReason reason={canTest || busy ? undefined : testReason}>
        <Button
          type="button"
          variant={passed ? "outline" : "default"}
          disabled={!canTest}
          onClick={() => void runTest()}
        >
          {test.isPending ? (
            <Loader2 className="size-4 animate-spin" />
          ) : (
            <PlugZap className="size-4" strokeWidth={1.75} />
          )}
          {test.isPending ? "Testing…" : hasRun ? "Test again" : "Test connection"}
        </Button>
      </DisabledReason>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
        {onCancel && (
          <Button type="button" variant="ghost" onClick={onCancel} disabled={save.isPending}>
            Cancel
          </Button>
        )}
        {approvalsWarning && (
          <Button
            type="button"
            variant="outline"
            disabled={!canSave}
            onClick={() => runSave(true)}
            title="Saves the account, then sends a gasless approvals transaction (~5–15 s)"
          >
            {save.isPending && save.variables?.withApprovals && <Loader2 className="size-4 animate-spin" />}
            Save & set up approvals
          </Button>
        )}
        <DisabledReason reason={canSave || busy ? undefined : saveReason}>
          <Button
            type="button"
            variant={passed ? "default" : "outline"}
            disabled={!canSave}
            onClick={() => runSave(false)}
          >
            {save.isPending && !save.variables?.withApprovals && <Loader2 className="size-4 animate-spin" />}
            {isUpdate ? "Save credentials" : "Save account"}
          </Button>
        </DisabledReason>
      </div>
    </div>
  );

  if (layout === "sheet") {
    return (
      <div className="grid gap-5">
        {fields}
        <div className="grid gap-2">
          <div className="text-[13px] font-medium">Verification</div>
          {verification}
        </div>
        {actions}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(320px,380px)] items-start gap-4">
      <Card>
        <CardHeader title="Credentials" meta={PLATFORM_LABELS[values.platform ?? "polymarket"]} />
        <CardBody className="pt-1">{fields}</CardBody>
      </Card>
      <Card className="sticky top-0">
        <CardHeader
          title="Verification"
          meta={
            test.isPending
              ? "Running…"
              : passed
                ? approvalsWarning
                  ? "Passed with a warning"
                  : "Passed"
                : result && !result.ok
                  ? "Failed"
                  : undefined
          }
        />
        <CardBody className="grid grid-cols-1 gap-4 pt-1">
          {verification}
          <div className="border-t border-line pt-3.5">{actions}</div>
        </CardBody>
      </Card>
    </div>
  );
}

/* ---------------------------------------------------------------- step bookkeeping */

/** Make sure the final state is visible even if the progress stream skipped a step. */
function finalizeSteps(prev: StepMap, r: TestConnectionResult): StepMap {
  const next: StepMap = { ...prev };
  if (!r.ok && r.failedStep) {
    const failedAt = CONNECTION_STEPS.indexOf(r.failedStep);
    next[r.failedStep] = { state: "error", message: r.error ?? prev[r.failedStep]?.message };
    for (const s of CONNECTION_STEPS.slice(0, failedAt)) {
      if (next[s]?.state !== "warning") next[s] = { state: "ok", message: next[s]?.message };
    }
    return next;
  }
  if (r.ok) {
    for (const s of CONNECTION_STEPS) {
      const cur = next[s];
      if (s === "approvals" && r.approvalsOk === false) {
        next[s] = { state: "warning", message: cur?.message ?? "Trading approvals are not set" };
      } else if (!cur || cur.state === "pending" || cur.state === "running") {
        next[s] = { state: "ok", message: cur?.message };
      }
    }
  }
  return next;
}

function failRunning(prev: StepMap, message: string): StepMap {
  const running = CONNECTION_STEPS.find((s) => prev[s]?.state === "running") as ConnectionStep | undefined;
  const target = running ?? CONNECTION_STEPS.find((s) => !prev[s] || prev[s]?.state === "pending");
  return target ? { ...prev, [target]: { state: "error", message } } : prev;
}
