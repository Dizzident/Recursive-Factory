import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { getProjectById, hasProjectAccess, listRepositoriesForProject } from "@/lib/mock-db";

const logger = getLogger("api.projects.repositories");

export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, { route: "/api/projects/[projectId]/repositories", method: "GET", projectId });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  if (!hasProjectAccess(user.id, projectId)) {
    logRequestEnd(logger, requestLog, 403, { userId: user.id });
    return NextResponse.json({ error: "forbidden", error_description: "Project access denied." }, { status: 403 });
  }

  const project = getProjectById(projectId);
  if (!project) {
    logRequestEnd(logger, requestLog, 404, { userId: user.id });
    return NextResponse.json({ error: "not_found", error_description: "Project not found." }, { status: 404 });
  }

  const repositories = listRepositoriesForProject(projectId);
  logRequestEnd(logger, requestLog, 200, { userId: user.id, repositoryCount: repositories.length });
  return NextResponse.json({
    project,
    repositories
  });
}
