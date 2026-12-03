import type { ReactNode } from "react";

// A row of 2-4 joined buttons where exactly one is chosen -- the app's one
// style for "pick one of these" switches (Active / Resting / Inactive, All
// matches / My matches, Select my name / Request to join, ...). Before this,
// each of those was two separate buttons, one green and one dark, which read
// as two unrelated actions rather than one switch.
//
// `tone` colours the chosen option: "good" (green, the default), "warn"
// (yellow, e.g. Resting) or "muted" (grey, e.g. Inactive).
export interface SegmentedOption<T extends string> {
  id: T;
  label: ReactNode;
  tone?: "good" | "warn" | "muted";
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  disabled,
  className,
}: {
  options: SegmentedOption<T>[];
  value: T;
  onChange: (id: T) => void;
  // What the switch is about, for screen readers ("My status").
  label: string;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <div className={className ? `seg ${className}` : "seg"} role="group" aria-label={label}>
      {options.map((o) => {
        const on = o.id === value;
        return (
          <button
            key={o.id}
            type="button"
            className={on ? `seg-btn on ${o.tone ?? "good"}` : "seg-btn"}
            aria-pressed={on}
            disabled={disabled}
            onClick={() => {
              if (!on) onChange(o.id);
            }}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
