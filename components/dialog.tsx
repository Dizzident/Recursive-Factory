"use client";

import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

const TABBABLE = 'a[href], button, input, select, textarea, summary, [tabindex]';

/** The controls Tab can reach inside `root`, in document order. */
function tabbable(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter(
    (element) =>
      !element.matches(':disabled, input[type="hidden"], [tabindex="-1"]') &&
      !element.closest("[hidden], [inert]") &&
      (element.checkVisibility?.({ visibilityProperty: true }) ?? true)
  );
}

/**
 * The one blocking pop-up: a full-screen layer, drawn in the page itself so a server-rendered pop-up shows before
 * scripts load. `className` styles the layer, `labelledBy` is the id of the visible heading. Escape goes to
 * `closeHref` or calls `onEscape`; it never submits a form or clicks a button. Focus stays inside while it is open.
 */
export function Dialog({
  labelledBy,
  className,
  children,
  closeHref,
  onEscape,
  escapeDisabled = false,
  focusKey
}: {
  labelledBy: string;
  className: string;
  children: ReactNode;
  escapeDisabled?: boolean;
  /** When this changes the content is about something else, so focus goes back to the dialog itself. */
  focusKey?: string;
} & ({ closeHref: string; onEscape?: never } | { onEscape: () => void; closeHref?: never })) {
  const router = useRouter();
  const ref = useRef<HTMLDivElement>(null);
  // Read while first rendering: an autoFocus inside the dialog moves focus before any effect runs.
  const [opener] = useState(() => (typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null)));
  const shownKey = useRef(focusKey);
  const escape = useRef<() => void>(() => {});

  useLayoutEffect(() => {
    escape.current = () => {
      if (escapeDisabled) return;
      if (onEscape) onEscape();
      else router.push(closeHref!);
    };
  });

  // A layout effect, so no keypress can reach a button of the old content after the new content is shown.
  useLayoutEffect(() => {
    if (shownKey.current === focusKey) return;
    shownKey.current = focusKey;
    ref.current?.focus();
  }, [focusKey]);

  useEffect(() => {
    const node = ref.current!;
    if (!node.contains(document.activeElement)) node.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        // A held key, and the Escape that ends text composition (229 in some browsers), are not a request to close.
        if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) return;
        event.preventDefault();
        escape.current();
        return;
      }
      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
      const items = tabbable(node);
      const active = document.activeElement;
      const edge = event.shiftKey ? items[0] : items[items.length - 1];
      const wrap = !items.length || active === edge || !node.contains(active) || (event.shiftKey && active === node);
      if (!wrap) return;
      event.preventDefault();
      (items[event.shiftKey ? items.length - 1 : 0] ?? node).focus();
    };

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Element;
      // Leave another modal dialog alone: two that pull focus from each other would never stop.
      if (!node.contains(target) && !target.closest('[aria-modal="true"]')) node.focus();
    };

    // A focused control that is removed or disabled drops focus without a focusin.
    const observer = new MutationObserver(() => {
      const active = document.activeElement;
      if (!active || active === document.body || (node.contains(active) && active.matches(":disabled"))) node.focus();
    });
    observer.observe(node, { subtree: true, childList: true, attributes: true, attributeFilter: ["disabled", "hidden"] });

    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("focusin", onFocusIn);
    return () => {
      observer.disconnect();
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("focusin", onFocusIn);
      // After the commit: a dialog that is still in the page (React re-running effects) must keep its focus.
      queueMicrotask(() => {
        const active = document.activeElement;
        if (!node.isConnected && opener?.isConnected && (!active || active === document.body)) opener.focus();
      });
    };
  }, [opener]);

  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-labelledby={labelledBy} tabIndex={-1} className={`${className} outline-none`}>
      {children}
    </div>
  );
}
