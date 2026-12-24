"use client";

import type { ReactNode } from "react";
import { useFormStatus } from "react-dom";

export function PendingSubmitButton({
  children,
  pendingLabel,
  className,
  disabled,
  "aria-describedby": describedBy
}: {
  children: ReactNode;
  pendingLabel: string;
  className?: string;
  /** Disabled for a reason of the page's own, besides the pending submit. */
  disabled?: boolean;
  "aria-describedby"?: string;
}) {
  const { pending } = useFormStatus();

  return (
    <button type="submit" disabled={pending || disabled} aria-busy={pending} aria-describedby={describedBy} className={`${className ?? ""} disabled:cursor-wait disabled:opacity-60`}>
      {pending ? pendingLabel : children}
    </button>
  );
}
