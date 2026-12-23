/** The main navigation's links and attention badge, shared by the wide menu and the phone menu. */
import type { UserRole } from "@/lib/types";

export interface NavItem {
  href: string;
  label: string;
  roles?: UserRole[];
}

const items: NavItem[] = [
  { href: "/dashboard", label: "Dashboard" },
  { href: "/projects", label: "Projects" },
  { href: "/investigations", label: "Investigations" },
  { href: "/improvement-pipeline", label: "Improvement Pipeline", roles: ["power_user", "admin"] },
  { href: "/playbooks", label: "Playbooks", roles: ["power_user", "admin"] },
  { href: "/agents", label: "Agents", roles: ["power_user", "admin"] },
  { href: "/admin", label: "Admin", roles: ["admin"] }
];

export function visibleNavItems(role: UserRole): NavItem[] {
  return items.filter((item) => !item.roles || item.roles.includes(role));
}

export function AttentionBadge({ count }: { count: number }) {
  return (
    <span
      className="rounded-full bg-danger px-1.5 py-0.5 text-[10px] font-bold leading-none text-black"
      title={`${count} open attention item${count === 1 ? "" : "s"}`}
      aria-label={`${count} open attention items`}
    >
      {count}
    </span>
  );
}
