import { useId, useState, type ReactNode } from "react";
import { Icon } from "./Icon";

// A section that stays folded until it's tapped -- for tools that are only
// needed now and then (the host's suggested matches and custom match builder,
// the account's change-password form), so they don't push what's used all
// the time off the screen.
//
// variant "card": the whole thing sits in a card (account settings).
// variant "section" (default): a heading row with a line under it, and the
// contents unboxed below -- for contents that are cards themselves.
export function Fold({
  title,
  meta,
  defaultOpen = false,
  variant = "section",
  tone,
  children,
}: {
  title: ReactNode;
  // Small text on the right of the heading (a count, a hint).
  meta?: ReactNode;
  defaultOpen?: boolean;
  variant?: "section" | "card";
  // "danger" tints the title red (Delete account).
  tone?: "danger";
  children: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const cls = ["fold", variant, open && "open", tone].filter(Boolean).join(" ");
  return (
    <div className={cls}>
      <button
        type="button"
        className="fold-head"
        aria-expanded={open}
        aria-controls={open ? bodyId : undefined}
        onClick={() => setOpen(!open)}
      >
        <span className="fold-title">{title}</span>
        {meta != null && <span className="fold-meta">{meta}</span>}
        <Icon name="chevron-down" size={20} className="fold-chev" />
      </button>
      {open && (
        <div className="fold-body" id={bodyId}>
          {children}
        </div>
      )}
    </div>
  );
}
