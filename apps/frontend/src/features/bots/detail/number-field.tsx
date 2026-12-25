import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { useNumberText, type NumberMode } from "@/hooks/use-number-text";
import { cn } from "@/lib/utils";

/**
 * Numeric input bound to an RHF field; `mode` maps the text to the stored value (`Dec` string, price in
 * cents, or integer — see `useNumberText`).
 */
export function NumberField({
  id,
  name,
  value,
  onChange,
  onBlur,
  mode = "dec",
  prefix,
  suffix,
  step,
  min,
  invalid,
  className,
}: {
  id: string;
  name: string;
  value: unknown;
  onChange: (v: unknown) => void;
  onBlur?: () => void;
  mode?: NumberMode;
  prefix?: string;
  suffix?: string;
  step?: string | number;
  min?: string | number;
  invalid?: boolean;
  className?: string;
}) {
  const { text, read } = useNumberText(value, mode);

  return (
    <InputGroup className={cn("w-full", className)}>
      {prefix && <InputGroupAddon>{prefix}</InputGroupAddon>}
      <InputGroupInput
        id={id}
        name={name}
        type="number"
        inputMode={mode === "int" ? "numeric" : "decimal"}
        step={step ?? (mode === "int" ? 1 : "any")}
        min={min}
        value={text}
        aria-invalid={invalid || undefined}
        className="tnum"
        onChange={(e) => onChange(read(e.target))}
        onBlur={onBlur}
      />
      {suffix && <InputGroupAddon align="inline-end">{suffix}</InputGroupAddon>}
    </InputGroup>
  );
}
