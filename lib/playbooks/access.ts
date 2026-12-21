import { hasProjectAccess } from "@/lib/mock-db";
import type { User } from "@/lib/types";

/** Admins operate on every project; everyone else needs to be a member. */
export function canAccessPlaybookProject(user: Pick<User, "id" | "role">, projectId: string): boolean {
  return user.role === "admin" || hasProjectAccess(user.id, projectId);
}

export function canManagePlaybooks(user: Pick<User, "role">): boolean {
  return user.role === "admin" || user.role === "power_user";
}
