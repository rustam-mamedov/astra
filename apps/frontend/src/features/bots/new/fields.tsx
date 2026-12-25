import { Info } from "lucide-react";
import type { ReactNode } from "react";
import { Hint } from "@/components/hint";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { useNumberText, type NumberMode } from "@/hooks/use-number-text";
import { cn } from "@/lib/utils";

/** Label row + control + help / error line. */
export function Field({
  id,
  label,
  hint,
  aside,
  help,
  error,
  children,
  className,
}: {
  id?: string;
  label: ReactNode;
  /** Tooltip next to the label. */
  hint?: ReactNode;
  /** Right side of the label row (e.g. "Available $636.33"). */
  aside?: ReactNode;
  help?: ReactNode;
  error?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("grid content-start gap-1.5", className)}>
      <div className="flex min-h-4 items-center gap-1.5">
        <Label htmlFor={id} className="text-[13px] font-medium">
          {label}
        </Label>
        {hint && (
          <Hint content={hint}>
            <button
              type="button"
              tabIndex={-1}
              className="text-tertiary hover:text-muted-foreground"
              aria-label="More info"
            >
              <Info className="size-3.5" />
            </button>
          </Hint>
        )}
        {aside && <div className="ml-auto text-[12.5px] text-muted-foreground">{aside}</div>}
      </div>
      {children}
      {error ? (
        <p role="alert" className="text-[12.5px] text-loss-text">
          {error}
        </p>
      ) : help ? (
        <p className="text-[12.5px] text-muted-foreground">{help}</p>
      ) : null}
    </div>
  );
}

/**
 * Numeric input bound to a form value; `mode` maps the text to the stored value — `Dec` strings kept as typed,
 * `price` params typed in cents, integers (NaN = empty); see `useNumberText`. `step` / `min` / `max` are
 * in the unit the user types.
 */
export function NumberInput({
  id,
  value,
  onChange,
  onBlur,
  mode = "dec",
  prefix,
  suffix,
  step,
  min,
  max,
  invalid,
  placeholder,
  className,
  disabled,
  inputClassName,
}: {
  id?: string;
  value: unknown;
  onChange: (value: unknown) => void;
  onBlur?: () => void;
  mode?: NumberMode;
  prefix?: ReactNode;
  suffix?: ReactNode;
  step?: string | number;
  min?: string | number;
  max?: string | number;
  invalid?: boolean;
  placeholder?: string;
  className?: string;
  inputClassName?: string;
  disabled?: boolean;
}) {
  const { text, read } = useNumberText(value, mode);
  return (
    <InputGroup className={cn("bg-card", className)} data-disabled={disabled || undefined}>
      {prefix !== undefined && (
        <InputGroupAddon>
          <InputGroupText className="text-[13px]">{prefix}</InputGroupText>
        </InputGroupAddon>
      )}
      <InputGroupInput
        id={id}
        type="number"
        inputMode="decimal"
        value={text}
        step={step ?? "any"}
        min={min}
        max={max}
        placeholder={placeholder}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        onBlur={onBlur}
        onChange={(e) => onChange(read(e.target))}
        className={cn("tnum text-[13px]", inputClassName)}
      />
      {suffix !== undefined && (
        <InputGroupAddon align="inline-end">
          <InputGroupText className="text-[13px]">{suffix}</InputGroupText>
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}

/** Card-like section inside a wizard step. */
export function Section({
  title,
  description,
  right,
  children,
  className,
}: {
  title: ReactNode;
  description?: ReactNode;
  right?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("grid gap-4", className)}>
      <header className="flex items-start gap-3">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold">{title}</h3>
          {description && <p className="mt-0.5 text-[12.5px] text-muted-foreground">{description}</p>}
        </div>
        {right && <div className="ml-auto flex shrink-0 items-center gap-2">{right}</div>}
      </header>
      {children}
    </section>
  );
}
