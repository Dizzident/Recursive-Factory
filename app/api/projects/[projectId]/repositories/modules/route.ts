import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { createGithubRepositoryRemote, deleteGithubRepositoryRemote } from "@/lib/github";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { createModuleRepositoryWithGithub, getProjectById, hasProjectAccess } from "@/lib/mock-db";

interface CreateModuleBody {
  name?: unknown;
  description?: unknown;
}
const logger = getLogger("api.projects.repositories.modules");

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, { route: "/api/projects/[projectId]/repositories/modules", method: "POST", projectId });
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

  let body: CreateModuleBody;
  try {
    body = (await request.json()) as CreateModuleBody;
  } catch {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_json" });
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (!name || !description) {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_request" });
    return NextResponse.json(
      { error: "invalid_request", error_description: "name and description are required." },
      { status: 400 }
    );
  }

  const result = await createModuleRepositoryWithGithub({
    projectId,
    userId: user.id,
    name,
    description,
    createRemoteRepository: createGithubRepositoryRemote,
    deleteRemoteRepository: deleteGithubRepositoryRemote
  });
  if (!result.ok) {
    const status =
      result.error === "github_not_connected"
        ? 400
        : result.error === "repository_exists"
          ? 409
          : result.error === "github_api_failure"
            ? 502
            : 500;
    logRequestEnd(logger, requestLog, status, { userId: user.id, error: result.error });
    return NextResponse.json(
      {
        error: result.error,
        error_description: result.errorDescription
      },
      { status }
    );
  }

  logRequestEnd(logger, requestLog, 201, { userId: user.id, repositoryId: result.value.id });
  return NextResponse.json(
    {
      projectId,
      moduleRepository: result.value
    },
    { status: 201 }
  );
}
