import { redirect } from "next/navigation";

import { hasProjectAccess } from "@/lib/mock-db";
import { requireSessionUser } from "@/lib/auth";

export async function requireProjectAccess(projectId: string) {
  const user = await requireSessionUser();
  if (!hasProjectAccess(user.id, projectId)) {
    redirect("/projects?error=project_access_denied");
  }

  return user;
}
