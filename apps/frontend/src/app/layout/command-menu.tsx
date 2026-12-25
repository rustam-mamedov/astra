import {
  Bot,
  FlaskConical,
  Layers,
  LayoutGrid,
  Plus,
  Settings,
  Store,
  Trophy,
  Wallet,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate, type NavigateFunction } from "react-router";
import { Kbd } from "@/components/kbd";
import { BotStatusPill, PaperBadge } from "@/components/status";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@/components/ui/command";
import { useAccounts, useBots, useMarkets, usePaperEnabled, useStrategies } from "@/hooks/queries";
import { CREATE_PAPER_PATH } from "@/lib/paper";
import { cn, MOD_KEY } from "@/lib/utils";
import { useUiStore } from "@/stores/ui";

interface Entry {
  /** "bot:<id>" etc. — also the key stored in the recent list. */
  key: string;
  to: string;
  label: string;
  icon: LucideIcon;
  meta?: ReactNode;
}

/**
 * ⌘K: jump to any bot, account, strategy, market series or page — keyboard first.
 * ↑↓ move (wraps), ⌥↑↓ jump between groups, ↵ open, ⌘↵ open in a new tab, esc clears the query, then closes.
 * Also owns the global shortcuts: ⌘K and / open it, G then a letter goes to a page.
 */
export function CommandMenu({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const navigate = useNavigate();
  const { data: bots } = useBots();
  const { data: accounts } = useAccounts();
  const { data: strategies } = useStrategies();
  const { data: markets } = useMarkets();
  const paperEnabled = usePaperEnabled();
  const recent = useUiStore((s) => s.recent);
  const pushRecent = useUiStore((s) => s.pushRecent);
  const [search, setSearch] = useState("");
  // Whether the pending selection was made with ⌘/Ctrl held (↵ or click) → open in a new tab.
  const newTab = useRef(false);

  useGlobalShortcuts(open, onOpenChange, navigate);

  // Every opening starts from an empty query, however the palette was opened.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setSearch("");
  }

  const go = (to: string, recentKey?: string) => {
    if (recentKey) pushRecent(recentKey);
    onOpenChange(false);
    if (newTab.current) window.open(to, "_blank", "noopener");
    else void navigate(to);
  };

  const botEntries: Entry[] = (bots ?? []).map((b) => ({
    key: `bot:${b.id}`,
    to: `/bots/${b.id}`,
    label: b.name,
    icon: Bot,
    meta: (
      <>
        {b.mode === "paper" && <PaperBadge size="sm" />}
        {b.archived ? (
          <span className="text-[12px] text-muted-foreground">Archived</span>
        ) : (
          <BotStatusPill status={b.status} />
        )}
      </>
    ),
  }));
  const accountEntries: Entry[] = (accounts ?? []).map((a) => ({
    key: `account:${a.id}`,
    to: `/accounts/${a.id}`,
    label: a.name,
    icon: a.kind === "paper" ? FlaskConical : Wallet,
    meta: a.kind === "paper" ? <PaperBadge size="sm" /> : undefined,
  }));
  const strategyEntries: Entry[] = (strategies ?? []).map((s) => ({
    key: `strategy:${s.strategy.id}`,
    to: `/strategies/${s.strategy.id}`,
    label: s.strategy.name,
    icon: Layers,
  }));
  const byKey = new Map([...botEntries, ...accountEntries, ...strategyEntries].map((e) => [e.key, e]));
  const recentEntries = recent.flatMap((k) => byKey.get(k) ?? []);
  const query = search.trim();

  // Open markets that live bots trade (a series appears once, as its current window); selecting jumps to the bot.
  const liveBots = (bots ?? []).filter((b) => !b.archived);
  const marketHits = (markets ?? [])
    .filter((m) => m.status === "open")
    .sort((a, b) => a.endDate.localeCompare(b.endDate))
    .flatMap((m) => {
      const key = m.seriesId ?? m.id;
      const traders = liveBots.filter((b) => b.marketIds.includes(key));
      return traders.length ? [{ market: m, key, traders }] : [];
    })
    .filter((hit, i, all) => all.findIndex((h) => h.key === hit.key) === i)
    .slice(0, 40);

  const entryItems = (entries: Entry[], prefix = "") =>
    entries.map((e) => (
      <CommandItem key={e.key} value={prefix + e.key} keywords={[e.label]} onSelect={() => go(e.to, e.key)}>
        <e.icon className="size-4" />
        <span className="flex-1 truncate">{e.label}</span>
        {e.meta}
      </CommandItem>
    ));

  const pagesGroup = (
    <CommandGroup heading="Go to">
      {PAGES.map(({ to, label, icon: Icon, key }) => (
        <CommandItem key={to} value={`page:${to}`} keywords={[label]} onSelect={() => go(to)}>
          <Icon className="size-4" />
          <span className="flex-1">{label}</span>
          <CommandShortcut className="flex gap-1 tracking-normal" aria-label={`Shortcut: G then ${key}`}>
            <Kbd>G</Kbd>
            <Kbd>{key.toUpperCase()}</Kbd>
          </CommandShortcut>
        </CommandItem>
      ))}
      {paperEnabled && (
        <CommandItem
          value="action:create-paper"
          keywords={["Create paper account", "paper"]}
          onSelect={() => go(CREATE_PAPER_PATH)}
        >
          <FlaskConical className="size-4" />
          <span className="flex-1">Create paper account</span>
        </CommandItem>
      )}
    </CommandGroup>
  );

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Search"
      description="Search bots, accounts, strategies, markets and pages"
      className="sm:max-w-[580px]"
      onEscapeKeyDown={(e) => {
        if (!search) return;
        e.preventDefault();
        setSearch("");
      }}
    >
      <Command
        filter={matchWords}
        loop
        onKeyDown={(e) => {
          if (e.key === "Enter") newTab.current = e.metaKey || e.ctrlKey;
        }}
        onClickCapture={(e) => {
          newTab.current = e.metaKey || e.ctrlKey;
        }}
      >
        <CommandInput value={search} onValueChange={setSearch} placeholder="Search or jump to…" />
        <CommandList className="max-h-[min(420px,55vh)] scroll-py-2">
          <CommandEmpty className="py-10">
            <div className="text-[13px] text-foreground">No results for “{query}”</div>
            <div className="mt-1 text-[12.5px] text-muted-foreground">
              Try a bot, account, strategy, market or page name.
            </div>
          </CommandEmpty>
          {!query && recentEntries.length > 0 && (
            <CommandGroup heading="Recent">{entryItems(recentEntries, "recent:")}</CommandGroup>
          )}
          {/* With an empty query pages come first; while searching cmdk ranks groups by best match. */}
          {!query && pagesGroup}
          {!query && <CommandSeparator />}
          <CommandGroup heading="Bots">{entryItems(botEntries)}</CommandGroup>
          <CommandGroup heading="Accounts">{entryItems(accountEntries)}</CommandGroup>
          <CommandGroup heading="Strategies">{entryItems(strategyEntries)}</CommandGroup>
          {query && marketHits.length > 0 && (
            <CommandGroup heading="Markets">
              {marketHits.map(({ market: m, key, traders }) => (
                <CommandItem
                  key={key}
                  value={`market:${key}`}
                  keywords={[m.title, m.category, ...traders.map((b) => b.name)]}
                  onSelect={() => go(`/bots/${traders[0]!.id}?tab=positions`)}
                >
                  <Store className="size-4" />
                  <span className="flex-1 truncate">{m.title}</span>
                  <span className="shrink-0 text-[12px] text-muted-foreground">
                    {traders.length === 1 ? traders[0]!.name : `${traders[0]!.name} +${traders.length - 1}`}
                  </span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          {query && pagesGroup}
        </CommandList>
        <div className="-mx-1 mt-1 -mb-1 flex h-10 items-center gap-4 border-t border-line px-3.5 text-[12px] text-muted-foreground">
          <KeyHint keys={["↑", "↓"]}>Navigate</KeyHint>
          <KeyHint keys={["↵"]}>Open</KeyHint>
          <KeyHint keys={[MOD_KEY, "↵"]}>New tab</KeyHint>
          <KeyHint keys={["esc"]} className="ml-auto">
            {search ? "Clear" : "Close"}
          </KeyHint>
        </div>
      </Command>
    </CommandDialog>
  );
}

function KeyHint({ keys, children, className }: { keys: string[]; children: ReactNode; className?: string }) {
  return (
    <span className={cn("flex items-center gap-1.5", className)}>
      <span className="flex gap-0.5">
        {keys.map((k) => (
          <Kbd key={k}>{k}</Kbd>
        ))}
      </span>
      {children}
    </span>
  );
}

/** `key`: second key of the "G then …" shortcut. */
const PAGES: { to: string; label: string; icon: LucideIcon; key: string }[] = [
  { to: "/", label: "Overview", icon: LayoutGrid, key: "o" },
  { to: "/bots", label: "Bots", icon: Bot, key: "b" },
  { to: "/bots/new", label: "New bot", icon: Plus, key: "n" },
  { to: "/leaderboard", label: "Leaderboard", icon: Trophy, key: "l" },
  { to: "/strategies", label: "Strategies", icon: Layers, key: "s" },
  { to: "/accounts", label: "Accounts", icon: Wallet, key: "a" },
  { to: "/accounts/new", label: "Connect account", icon: Wallet, key: "c" },
  { to: "/settings", label: "Settings", icon: Settings, key: "," },
];

/** How long the second key of a "G then …" sequence is awaited. */
const SEQUENCE_MS = 1200;

/**
 * ⌘K / Ctrl+K toggles the palette anywhere. `/` opens it and `G`+letter goes to a page, but only when the
 * user isn't typing and no dialog, menu or popover is open.
 */
function useGlobalShortcuts(open: boolean, onOpenChange: (o: boolean) => void, navigate: NavigateFunction) {
  useEffect(() => {
    let gPressedAt = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const key = e.key.toLowerCase();
      if (key === "k" && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        onOpenChange(!open);
        return;
      }
      if (open || e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target) || overlayOpen()) {
        gPressedAt = 0;
        return;
      }
      if (gPressedAt && e.timeStamp - gPressedAt < SEQUENCE_MS) {
        gPressedAt = 0;
        const page = PAGES.find((p) => p.key === key);
        if (page) {
          e.preventDefault();
          void navigate(page.to);
        }
        return;
      }
      gPressedAt = 0;
      if (key === "/") {
        e.preventDefault();
        onOpenChange(true);
      } else if (key === "g" && !e.shiftKey) {
        gPressedAt = e.timeStamp;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onOpenChange, navigate]);
}

function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable || target.closest("input, textarea, select, [role=combobox]") !== null)
  );
}

function overlayOpen(): boolean {
  return document.querySelector("[role=dialog], [role=alertdialog], [role=menu], [role=listbox]") !== null;
}

/**
 * Every query word must appear in the item's keywords (cmdk's default fuzzy scoring matches scattered
 * letters, so "btc" found unrelated bots). Items whose keyword starts with the query rank first.
 */
function matchWords(_value: string, search: string, keywords?: string[]): number {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 1;
  const hay = (keywords ?? []).map((k) => k.toLowerCase());
  const all = hay.join(" ");
  if (!words.every((w) => all.includes(w))) return 0;
  const q = words.join(" ");
  if (hay.some((k) => k === q)) return 1;
  if (hay.some((k) => k.startsWith(q))) return 0.9;
  return hay[0]?.includes(q) ? 0.7 : 0.5;
}
