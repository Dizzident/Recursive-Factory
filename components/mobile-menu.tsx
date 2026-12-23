"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

import { AttentionBadge, visibleNavItems } from "@/components/nav-items";
import type { UserRole } from "@/lib/types";

const linkClass =
  "flex items-center gap-2 border-l-2 border-transparent px-6 py-3 text-text hover:text-accent aria-[current]:border-accent aria-[current]:text-accent aria-[current]:underline";

/** "page" for the page itself, "true" for a page inside that section. `pathname` can be null in static rendering. */
function currentMark(pathname: string | null, href: string): "page" | "true" | undefined {
  if (pathname === href) return "page";
  return pathname?.startsWith(`${href}/`) ? "true" : undefined;
}

/** The header's menu below the `md` width: the main navigation links, Account and Sign Out. */
export function MobileMenu({
  role,
  attentionCount,
  email,
  signOutAction
}: {
  role: UserRole;
  attentionCount: number;
  email: string;
  signOutAction: () => Promise<void>;
}) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  const [openedPath, setOpenedPath] = useState(pathname);
  const button = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const countId = useId();

  if (pathname !== openedPath) {
    setOpenedPath(pathname);
    setOpen(false);
  }

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  const close = () => setOpen(false);

  return (
    <div className="md:hidden">
      <button
        ref={button}
        type="button"
        aria-expanded={open}
        aria-controls={panelId}
        aria-describedby={attentionCount > 0 ? countId : undefined}
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 border border-accent bg-black px-3 py-1 text-xs uppercase tracking-wider hover:bg-accent hover:text-black"
      >
        Menu
        {attentionCount > 0 ? (
          <span aria-hidden="true">
            <AttentionBadge count={attentionCount} />
          </span>
        ) : null}
      </button>
      {attentionCount > 0 ? (
        <span id={countId} className="sr-only">
          {attentionCount} open attention item{attentionCount === 1 ? "" : "s"}
        </span>
      ) : null}

      <div id={panelId} hidden={!open} className="absolute inset-x-0 top-full z-15 border-b border-accent bg-panel text-xs uppercase tracking-wider">
        <nav aria-label="Main menu">
          {visibleNavItems(role).map((item) => (
            <Link key={item.href} href={item.href} onClick={close} aria-current={currentMark(pathname, item.href)} className={linkClass}>
              <span>{item.label}</span>
              {item.roles ? <span className="text-[10px] text-cyan-400">[ADMIN]</span> : null}
              {item.href === "/dashboard" && attentionCount > 0 ? <AttentionBadge count={attentionCount} /> : null}
            </Link>
          ))}
        </nav>
        <div className="border-t border-border">
          <Link href="/account" onClick={close} aria-current={currentMark(pathname, "/account")} className={`${linkClass} flex-wrap`}>
            <span>Account</span>
            <span className="min-w-0 break-all normal-case text-muted">{email}</span>
          </Link>
          <form action={signOutAction} className="px-6 py-3">
            <button type="submit" className="border border-accent px-3 py-1 uppercase tracking-wider hover:bg-accent hover:text-black">
              Sign Out
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
