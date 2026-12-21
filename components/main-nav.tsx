import Link from "next/link";

import type { UserRole } from "@/lib/types";

interface Item {
  href: string;
  label: string;
  roles?: UserRole[];
}

const items: Item[] = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/projects", label: "Projects" },
  { href: "/investigations", label: "Investigations" },
  { href: "/improvement-pipeline", label: "Improvement Pipeline", roles: ["power_user", "admin"] },
  { href: "/playbooks", label: "Playbooks", roles: ["power_user", "admin"] },
  { href: "/agents", label: "Agents", roles: ["power_user", "admin"] },
  { href: "/admin", label: "Admin", roles: ["admin"] }
];

export function MainNav({ role, attentionCount = 0 }: { role: UserRole; attentionCount?: number }) {
  const visible = items.filter((item) => !item.roles || item.roles.includes(role));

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
          {item.href === "/dashboard" && attentionCount > 0 ? (
            <span
              className="rounded-full bg-danger px-1.5 py-0.5 text-[10px] font-bold leading-none text-black"
              title={`${attentionCount} open attention item${attentionCount === 1 ? "" : "s"}`}
              aria-label={`${attentionCount} open attention items`}
            >
              {attentionCount}
            </span>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}
