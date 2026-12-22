import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { filterNames, pageSize, parseListParams } from "@/lib/list-query";
import { memberScope } from "@/lib/list-scope";
import { getProjectById, hasProjectAccess, pageRepositories } from "@/lib/mock-db";

const logger = getLogger("api.projects.repositories");

export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }) {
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

  const { filters, page } = parseListParams("plain", new URL(request.url).searchParams);
  const result = pageRepositories(memberScope(user), projectId, filters, page);
  logRequestEnd(logger, requestLog, 200, { userId: user.id, repositoryCount: result.items.length, filters: filterNames(filters), pageSize: pageSize(page.limit) });
  return NextResponse.json({
    project,
    repositories: result.items,
    nextCursor: result.nextCursor ?? null
  });
}
