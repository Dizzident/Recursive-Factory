import Link from "next/link";

import { AttentionBadge, visibleNavItems } from "@/components/nav-items";
import type { UserRole } from "@/lib/types";

export function MainNav({ role, attentionCount = 0 }: { role: UserRole; attentionCount?: number }) {
  const visible = visibleNavItems(role);

  return (
    <nav className="hidden items-center gap-4 md:flex xl:gap-5">
      {visible.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          className="group flex items-center gap-2 whitespace-nowrap text-xs uppercase tracking-wider text-text transition hover:text-accent"
        >
          <span className="opacity-70 group-hover:opacity-100">{item.label}</span>
          {item.roles ? <span className="text-[10px] text-cyan-400">[ADMIN]</span> : null}
          {item.href === "/dashboard" && attentionCount > 0 ? <AttentionBadge count={attentionCount} /> : null}
        </Link>
      ))}
    </nav>
  );
}
