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
  { href: "/agents", label: "Agents", roles: ["power_user", "admin"] },
  { href: "/admin", label: "Admin", roles: ["admin"] }
];

export function MainNav({ role }: { role: UserRole }) {
  const visible = items.filter((item) => !item.roles || item.roles.includes(role));

  return (
    <nav className="hidden items-center gap-5 md:flex">
      {visible.map((item) => (
        <Link
          key={item.href}
          href={item.href}
          className="group flex items-center gap-2 text-xs uppercase tracking-wider text-text transition hover:text-accent"
        >
          <span className="opacity-70 group-hover:opacity-100">{item.label}</span>
          {item.roles ? <span className="text-[10px] text-cyan-400">[ADMIN]</span> : null}
        </Link>
      ))}
    </nav>
  );
}
