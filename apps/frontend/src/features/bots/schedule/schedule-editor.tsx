import {
  describeSchedule,
  SCHEDULE_PRESETS,
  timezoneCity,
  TradingScheduleSchema,
  type ScheduleMode,
  type TradingSchedule,
  type TradingWindow,
} from "@astra/shared";
import { Check, ChevronsUpDown, Plus, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Hint } from "@/components/hint";
import { Segmented } from "@/components/segmented";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { useNow } from "@/hooks/use-now";
import { browserTimezone, timezoneLabel } from "@/lib/schedule";
import { cn } from "@/lib/utils";
import {
  addWindow,
  customSeed,
  DAY_NAMES,
  initialSchedule,
  isOvernight,
  MAX_WINDOWS,
  normalizeTimeText,
  patchWindow,
  presetHours,
  presetIdOf,
  previewRows,
  removeWindow,
  scheduleErrors,
  setMode,
  setTimezone,
  statusText,
  stretchLabel,
  timezoneOptions,
  toggleDay,
  type TzOption,
  type WindowErrors,
} from "./model";

export type { ScheduleErrors } from "./model";

const MODE_OPTIONS: { value: ScheduleMode; label: string }[] = [
  { value: "block", label: "Block entries during" },
  { value: "allow", label: "Allow entries only during" },
];

/**
 * Trading schedule editor: off / on, presets, mode, timezone, up to 8 weekly windows, a week preview and
 * the bot's state right now. `null` is "off". Errors come from the value itself, live as you edit (`scheduleErrors`).
 * `disabled` locks the editing controls only — the preview's time toggle and the preset hints stay usable.
 */
export function ScheduleEditor({
  value,
  onChange,
  onBlur,
  systemTz,
  running = false,
  disabled = false,
  idPrefix = "schedule",
  now: nowProp,
}: {
  value: TradingSchedule | null | undefined;
  onChange: (value: TradingSchedule | null) => void;
  onBlur?: () => void;
  /** `SystemState.timezone`: zone of new custom schedules and of the "Weekdays only" preset. */
  systemTz: string;
  /** The bot runs now — the status line reads "Now: …" instead of "If running now: …". */
  running?: boolean;
  disabled?: boolean;
  idPrefix?: string;
  /** Fixed clock (tests). */
  now?: number;
}) {
  const ticking = useNow();
  const now = nowProp ?? ticking;
  const on = Boolean(value);
  const errors = useMemo(() => scheduleErrors(value), [value]);
  const presetId = value ? presetIdOf(value, systemTz) : null;
  // The last schedule before "off", and the last custom one, so toggling around doesn't lose an edit.
  const lastOn = useRef<TradingSchedule | null>(null);
  const lastCustom = useRef<TradingSchedule | null>(null);
  useEffect(() => {
    if (value && presetIdOf(value, systemTz) === "custom") lastCustom.current = value;
  }, [value, systemTz]);

  const set = (next: TradingSchedule | null) => {
    onChange(next);
    onBlur?.();
  };
  const toggle = (checked: boolean) => {
    if (checked) set(lastOn.current ?? initialSchedule(systemTz));
    else {
      lastOn.current = value ?? null;
      set(null);
    }
  };

  return (
    <div className="grid gap-4">
      <label className="flex w-fit items-center gap-2.5 text-[13px]">
        <Switch
          id={`${idPrefix}-on`}
          checked={on}
          onCheckedChange={toggle}
          disabled={disabled}
          aria-label="Trading schedule"
        />
        {on ? (
          <span className="font-medium">On</span>
        ) : (
          <span className="text-muted-foreground">Off — the bot may open new positions at any time</span>
        )}
      </label>

      {value && (
        <>
          <PresetChips
            presetId={presetId!}
            systemTz={systemTz}
            now={now}
            disabled={disabled}
            onPick={(id) => {
              if (id === presetId) return;
              const preset = SCHEDULE_PRESETS.find((p) => p.id === id);
              set(preset ? preset.build(systemTz) : (lastCustom.current ?? customSeed(value.mode, systemTz)));
            }}
          />

          <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
            <div className="grid gap-2">
              <Label id={`${idPrefix}-mode-label`} className="text-[13px] font-medium">
                Windows
              </Label>
              <Segmented
                aria-label="Windows"
                size="md"
                value={value.mode}
                onChange={(m) => set(setMode(value, m))}
                options={MODE_OPTIONS}
                disabled={disabled}
              />
            </div>
            <div className="grid min-w-0 gap-2">
              <Label id={`${idPrefix}-tz-label`} className="text-[13px] font-medium">
                Timezone
              </Label>
              <TimezoneCombobox
                id={`${idPrefix}-tz`}
                labelledBy={`${idPrefix}-tz-label`}
                value={value.timezone}
                systemTz={systemTz}
                now={now}
                invalid={Boolean(errors?.timezone)}
                disabled={disabled}
                onChange={(tz) => set(setTimezone(value, tz))}
              />
            </div>
          </div>
          {errors?.mode?.message && <ErrorText>{errors.mode.message}</ErrorText>}
          {errors?.timezone?.message && <ErrorText>{errors.timezone.message}</ErrorText>}

          <div className="grid gap-2">
            {value.windows.map((w, i) => (
              <WindowRow
                key={i}
                index={i}
                window={w}
                errors={errors?.windows?.[i]}
                canRemove={!disabled && value.windows.length > 1}
                disabled={disabled}
                idPrefix={idPrefix}
                onPatch={(patch) => onChange(patchWindow(value, i, patch))}
                onToggleDay={(d) => set(toggleDay(value, i, d))}
                onRemove={() => set(removeWindow(value, i))}
                onBlur={onBlur}
              />
            ))}
            {(errors?.windows?.message ?? errors?.windows?.root?.message) && (
              <ErrorText>{errors.windows.message ?? errors.windows.root?.message}</ErrorText>
            )}
            {errors?.message && <ErrorText>{errors.message}</ErrorText>}
            {!disabled && value.windows.length < MAX_WINDOWS && (
              <div>
                <Button type="button" variant="ghost" size="xs" onClick={() => set(addWindow(value))}>
                  <Plus /> Add window
                </Button>
              </div>
            )}
          </div>

          <WeekPreview value={value} now={now} />
          <StatusLine value={value} now={now} running={running} />

          <p className="text-[12.5px] text-muted-foreground">
            Only new entries are affected. When a block starts, the bot's resting buy orders are cancelled; open
            positions keep their take-profit, stop-loss and resolution.
          </p>
        </>
      )}
    </div>
  );
}

function ErrorText({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="text-[12.5px] text-loss-text">
      {children}
    </p>
  );
}

/* ---------------------------------------------------------------- presets */

function PresetChips({
  presetId,
  systemTz,
  now,
  disabled,
  onPick,
}: {
  presetId: string;
  systemTz: string;
  now: number;
  disabled: boolean;
  onPick: (id: string) => void;
}) {
  const yourTz = browserTimezone();
  // Hours change only with DST; recomputed per render of the chip row is cheap enough but not per tick.
  const nowHour = Math.floor(now / 3_600_000);
  const hours = useMemo(
    () => new Map(SCHEDULE_PRESETS.map((p) => [p.id, presetHours(p, systemTz, nowHour * 3_600_000, yourTz)])),
    [systemTz, nowHour, yourTz],
  );
  return (
    <div role="group" aria-label="Schedule presets" className="flex flex-wrap gap-1.5">
      {SCHEDULE_PRESETS.map((p) => {
        const h = hours.get(p.id)!;
        return (
          <Hint
            key={p.id}
            content={
              <span className="grid max-w-72 gap-1">
                <span>{p.description}</span>
                {h.utc && (
                  <span className="tnum">
                    {h.utc} UTC{h.local !== h.utc && ` · ${h.local} your time`}
                  </span>
                )}
                {h.dst && <span>{h.dst}.</span>}
              </span>
            }
          >
            <Chip pressed={presetId === p.id} locked={disabled} onClick={() => onPick(p.id)}>
              {p.name}
            </Chip>
          </Hint>
        );
      })}
      <Hint content={`Your own days and hours — up to ${MAX_WINDOWS} windows.`}>
        <Chip pressed={presetId === "custom"} locked={disabled} onClick={() => onPick("custom")}>
          Custom
        </Chip>
      </Hint>
    </div>
  );
}

/**
 * Preset toggle, styled like the log-level filters. Takes the tooltip trigger's props and ref (`Hint`). `locked`
 * (read-only) uses `aria-disabled`, not `disabled`: a disabled button gets no hover / focus, so its hint would never show.
 */
function Chip({
  pressed,
  locked,
  onClick,
  className,
  ...props
}: React.ComponentProps<"button"> & { pressed: boolean; locked: boolean }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      aria-disabled={locked || undefined}
      onClick={locked ? undefined : onClick}
      className={cn(
        "inline-flex h-7 items-center rounded-lg border px-2.5 text-[12.5px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
        pressed
          ? "border-line-strong bg-hover text-foreground"
          : "border-dashed border-line-strong text-muted-foreground hover:text-foreground",
        locked && "cursor-not-allowed opacity-50 hover:text-muted-foreground",
        className,
      )}
      {...props}
    />
  );
}

/* ---------------------------------------------------------------- timezone */

function TimezoneCombobox({
  id,
  labelledBy,
  value,
  systemTz,
  now,
  invalid,
  disabled,
  onChange,
}: {
  id: string;
  labelledBy: string;
  value: string;
  systemTz: string;
  now: number;
  invalid: boolean;
  disabled: boolean;
  onChange: (tz: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const label = (() => {
    try {
      return timezoneLabel(value, now);
    } catch {
      return value;
    }
  })();
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant="outline"
          role="combobox"
          aria-expanded={open}
          aria-labelledby={`${labelledBy} ${id}`}
          aria-invalid={invalid || undefined}
          disabled={disabled}
          className="w-80 min-w-0 justify-between text-[13px] font-normal"
        >
          <span className="truncate">{label}</span>
          <ChevronsUpDown className="text-muted-foreground" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-96 p-0">
        {open && (
          <TimezoneList value={value} systemTz={systemTz} now={now} onPick={(tz) => (onChange(tz), setOpen(false))} />
        )}
      </PopoverContent>
    </Popover>
  );
}

function TimezoneList({
  value,
  systemTz,
  now,
  onPick,
}: {
  value: string;
  systemTz: string;
  now: number;
  onPick: (tz: string) => void;
}) {
  const { pinned, all } = useMemo(() => timezoneOptions(systemTz, browserTimezone(), now), [systemTz, now]);
  const item = (o: TzOption, prefix: string) => (
    <CommandItem
      key={o.tz}
      value={`${prefix}${o.tz}`}
      keywords={[o.tz, o.tz.replace(/_/g, " "), o.label, ...(o.aliases ?? []), ...(o.note ? [o.note] : [])]}
      onSelect={() => onPick(o.tz)}
      className="text-[13px]"
    >
      <Check className={cn("size-3.5", o.tz === value ? "opacity-100" : "opacity-0")} />
      <span className="min-w-0 truncate">{o.label}</span>
      {o.note && <span className="ml-auto shrink-0 text-[12px] text-muted-foreground">{o.note}</span>}
    </CommandItem>
  );
  return (
    <Command>
      <CommandInput placeholder="Search timezones…" />
      <CommandList>
        <CommandEmpty>No timezone found.</CommandEmpty>
        <CommandGroup heading="Suggested">{pinned.map((o) => item(o, "pin:"))}</CommandGroup>
        {all.length > 0 && <CommandGroup heading="All timezones">{all.map((o) => item(o, "tz:"))}</CommandGroup>}
      </CommandList>
    </Command>
  );
}

/* ---------------------------------------------------------------- windows */

function WindowRow({
  index,
  window: w,
  errors,
  canRemove,
  disabled,
  idPrefix,
  onPatch,
  onToggleDay,
  onRemove,
  onBlur,
}: {
  index: number;
  window: TradingWindow;
  errors?: WindowErrors;
  canRemove: boolean;
  disabled: boolean;
  idPrefix: string;
  onPatch: (patch: Partial<TradingWindow>) => void;
  onToggleDay: (day: number) => void;
  onRemove: () => void;
  onBlur?: () => void;
}) {
  const n = index + 1;
  const messages = [errors?.days?.message, errors?.start?.message, errors?.end?.message, errors?.message].filter(
    (m, i, a): m is string => Boolean(m) && a.indexOf(m) === i,
  );
  return (
    <div className="grid gap-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div role="group" aria-label={`Window ${n} start days`} className="flex gap-0.5">
          {DAY_NAMES.map((name, i) => {
            const day = i + 1;
            const pressed = w.days.includes(day);
            return (
              <button
                key={day}
                type="button"
                aria-pressed={pressed}
                aria-label={name}
                title={name}
                disabled={disabled}
                onClick={() => onToggleDay(day)}
                className={cn(
                  "size-7 rounded-md text-[12px] font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50",
                  pressed
                    ? "bg-seg-on text-foreground ring-1 ring-line-strong ring-inset"
                    : "bg-track text-muted-foreground hover:text-foreground",
                  errors?.days && "ring-1 ring-destructive ring-inset",
                )}
              >
                {name.slice(0, 2)}
              </button>
            );
          })}
        </div>
        <div className="flex items-center gap-1.5 text-[13px]">
          <TimeInput
            id={`${idPrefix}-w${n}-start`}
            label={`Window ${n} start`}
            value={w.start}
            isEnd={false}
            invalid={Boolean(errors?.start)}
            disabled={disabled}
            onCommit={(start) => onPatch({ start })}
            onBlur={onBlur}
          />
          <span className="text-muted-foreground">–</span>
          <TimeInput
            id={`${idPrefix}-w${n}-end`}
            label={`Window ${n} end`}
            value={w.end}
            isEnd
            invalid={Boolean(errors?.end)}
            disabled={disabled}
            onCommit={(end) => onPatch({ end })}
            onBlur={onBlur}
          />
          {isOvernight(w) && <span className="text-[12.5px] text-muted-foreground">→ next day</span>}
        </div>
        {canRemove && (
          <Button type="button" variant="ghost" size="icon-xs" aria-label={`Remove window ${n}`} onClick={onRemove}>
            <X />
          </Button>
        )}
      </div>
      {messages.map((m) => (
        <ErrorText key={m}>{m}</ErrorText>
      ))}
    </div>
  );
}

/** `HH:MM` text input: typed freely, normalised on blur / Enter (`930` → `09:30`). */
function TimeInput({
  id,
  label,
  value,
  isEnd,
  invalid,
  disabled,
  onCommit,
  onBlur,
}: {
  id: string;
  label: string;
  value: string;
  isEnd: boolean;
  invalid: boolean;
  disabled: boolean;
  onCommit: (value: string) => void;
  onBlur?: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft !== null) {
      const next = normalizeTimeText(draft, isEnd);
      if (next !== value) onCommit(next);
      setDraft(null);
    }
    onBlur?.();
  };
  return (
    <Input
      id={id}
      aria-label={label}
      inputMode="numeric"
      autoComplete="off"
      placeholder={isEnd ? "17:00" : "09:00"}
      maxLength={5}
      value={draft ?? value}
      aria-invalid={invalid || undefined}
      disabled={disabled}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        }
      }}
      className="tnum h-7 w-16 bg-card text-center text-[13px]"
    />
  );
}

/* ---------------------------------------------------------------- preview */

const TICKS = [0, 6, 12, 18, 24];

function WeekPreview({ value, now }: { value: TradingSchedule; now: number }) {
  const yourTz = browserTimezone();
  const [view, setView] = useState<"schedule" | "local">("schedule");
  const tz = view === "schedule" ? value.timezone : yourTz;
  const valid = TradingScheduleSchema.safeParse(value).success;
  const rows = useMemo(() => (valid ? previewRows(value, tz, now) : []), [valid, value, tz, now]);
  const block = value.mode === "block";
  // Blocked time looks the same in both modes; the mode only says which side your windows are.
  const blocked = "hatch bg-warn-tint text-warn/45";

  return (
    <div className="grid gap-2 rounded-lg border border-line p-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="text-[12.5px] font-medium">This week</span>
        <span className="flex flex-wrap items-center gap-3 text-[12px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className={cn("size-2.5 rounded-xs", blocked)} />
            {block ? "Entries blocked — your windows" : "Entries blocked"}
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-xs bg-track ring-1 ring-line ring-inset" />
            {block ? "Entries allowed" : "Entries allowed — your windows"}
          </span>
        </span>
        <Segmented
          aria-label="Preview timezone"
          className="ml-auto"
          value={view}
          onChange={setView}
          options={[
            { value: "schedule", label: "Schedule time" },
            { value: "local", label: "Your time" },
          ]}
        />
      </div>
      {rows.length === 0 ? (
        <p className="text-[12.5px] text-muted-foreground">Fix the schedule to see the week.</p>
      ) : (
        <div className="grid gap-1" role="img" aria-label={`Week preview: ${describeSchedule(value)}`}>
          {rows.map((r) => (
            <div key={r.label} className="flex items-center gap-2">
              <span className="w-8 shrink-0 text-[11.5px] text-muted-foreground">{r.label}</span>
              <div className="relative h-3.5 flex-1 overflow-hidden rounded-sm bg-track">
                {r.segments
                  .filter((s) => !s.open)
                  .map((s) => (
                    <span
                      key={s.from}
                      title={segmentTitle(s, value.timezone, yourTz)}
                      className={cn("absolute inset-y-0", blocked)}
                      style={{ left: `${s.left}%`, width: `${s.width}%` }}
                    />
                  ))}
                {r.now !== undefined && (
                  <span
                    title="Now"
                    className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-foreground"
                    style={{ left: `${r.now}%` }}
                  />
                )}
              </div>
            </div>
          ))}
          <div className="flex gap-2">
            <span className="w-8 shrink-0" />
            <div className="relative h-3.5 flex-1 text-[11px] text-tertiary">
              {TICKS.map((h) => (
                <span
                  key={h}
                  className={cn(
                    "tnum absolute top-0",
                    h === 0 ? "" : h === 24 ? "-translate-x-full" : "-translate-x-1/2",
                  )}
                  style={{ left: `${(h / 24) * 100}%` }}
                >
                  {String(h).padStart(2, "0")}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

/** `Mon 08:00–12:00 New York · Mon 15:00–19:00 your time · entries blocked`. */
function segmentTitle(s: { from: number; to: number; open: boolean }, scheduleTz: string, yourTz: string): string {
  const sched = `${stretchLabel(s.from, s.to, scheduleTz)} ${timezoneCity(scheduleTz)}`;
  const yours = scheduleTz === yourTz ? "" : ` · ${stretchLabel(s.from, s.to, yourTz)} your time`;
  return `${sched}${yours} · entries ${s.open ? "allowed" : "blocked"}`;
}

/* ---------------------------------------------------------------- status */

function StatusLine({ value, now, running }: { value: TradingSchedule; now: number; running: boolean }) {
  const text = statusText(value, now, running);
  if (!text) return null;
  return (
    <p role="status" className="text-[13px] text-text-2">
      {text} <span className="text-muted-foreground">(your time)</span>
    </p>
  );
}
