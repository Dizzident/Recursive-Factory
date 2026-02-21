import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { getProjectById, hasProjectAccess, listProjectRepositories } from "@/lib/mock-db";

export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  if (!hasProjectAccess(user.id, projectId)) {
    return NextResponse.json({ error: "forbidden", error_description: "Project access denied." }, { status: 403 });
  }

  const project = getProjectById(projectId);
  if (!project) {
    return NextResponse.json({ error: "not_found", error_description: "Project not found." }, { status: 404 });
  }

  const repositories = listProjectRepositories(projectId);
  return NextResponse.json({
    project,
    parentRepository: repositories.parent,
    moduleRepositories: repositories.modules
  });
}
