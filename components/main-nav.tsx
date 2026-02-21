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
    <nav className="flex flex-wrap items-center gap-5">
      {visible.map((item) => (
        <Link key={item.href} href={item.href} className="text-sm font-medium text-slate-700 hover:text-accent">
          {item.label}
        </Link>
      ))}
    </nav>
  );
}
