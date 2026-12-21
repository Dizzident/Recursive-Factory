import type { UserRole } from "@/lib/types";

export function canAccessRoute(pathname: string, role: UserRole): boolean {
  if (pathname.startsWith("/admin")) {
    return role === "admin";
  }

  if (pathname.startsWith("/agents") || pathname.startsWith("/improvement-pipeline") || pathname.startsWith("/playbooks")) {
    return role === "power_user" || role === "admin";
  }

  return true;
}

export function hasProjectMembership(projectMembers: Array<{ userId: string; projectId: string }>, userId: string, projectId: string): boolean {
  return projectMembers.some((member) => member.userId === userId && member.projectId === projectId);
}
