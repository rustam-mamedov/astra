import type { ReactNode } from "react";
import { Label } from "@/components/ui/label";

/** A labelled form control with its key, hint and error. */
export function Field({
  id,
  label,
  keyName,
  help,
  aside,
  error,
  children,
}: {
  id: string;
  label: string;
  keyName?: string;
  help?: string;
  aside?: ReactNode;
  error?: string;
  children: ReactNode;
}) {
  return (
    <div className="grid min-w-0 content-start gap-1.5">
      <div className="flex min-h-6 items-start justify-between gap-2">
        <div className="grid min-w-0">
          <Label htmlFor={id} className="text-[13px] leading-5 font-medium">
            {label}
          </Label>
          {keyName && (
            <span className="truncate font-mono text-[11.5px] leading-4 text-tertiary" title={keyName}>
              {keyName}
            </span>
          )}
        </div>
        {aside !== undefined &&
          (typeof aside === "string" ? (
            <span className="tnum shrink-0 text-[12px] text-tertiary">{aside}</span>
          ) : (
            <span className="shrink-0">{aside}</span>
          ))}
      </div>
      {children}
      <FieldError message={error} />
      {help && !error && <p className="text-[12px] leading-snug text-muted-foreground">{help}</p>}
    </div>
  );
}

export function FieldError({ message }: { message?: string }) {
  return message ? <p className="text-[12px] text-loss-text">{message}</p> : null;
}

/** One line of a side card. */
export function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right">{children}</dd>
    </div>
  );
}
