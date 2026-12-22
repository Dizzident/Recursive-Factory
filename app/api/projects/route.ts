import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { createGithubRepositoryRemote, deleteGithubRepositoryRemote } from "@/lib/github";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { filterNames, pageSize, parseListParams } from "@/lib/list-query";
import { memberScope } from "@/lib/list-scope";
import { initializeProjectWithGithub, pageProjects } from "@/lib/mock-db";

interface CreateProjectBody {
  name?: unknown;
  description?: unknown;
  githubOrg?: unknown;
}

const logger = getLogger("api.projects");

export async function GET(request: Request) {
  const requestLog = logRequestStart(logger, { route: "/api/projects", method: "GET" });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  // `limit` (default 50, at most 100), `cursor` and `q`; the filter names and the page size are all that is logged.
  const { filters, page } = parseListParams("plain", new URL(request.url).searchParams);
  const result = pageProjects(memberScope(user), filters, page);
  logRequestEnd(logger, requestLog, 200, { userId: user.id, filters: filterNames(filters), pageSize: pageSize(page.limit) });
  return NextResponse.json({
    projects: result.items,
    nextCursor: result.nextCursor ?? null
  });
}

export async function POST(request: Request) {
  const requestLog = logRequestStart(logger, { route: "/api/projects", method: "POST" });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  let body: CreateProjectBody;
  try {
    body = (await request.json()) as CreateProjectBody;
  } catch {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_json" });
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const githubOrg = typeof body.githubOrg === "string" ? body.githubOrg.trim() : "";
  if (!name || !description || !githubOrg) {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_request" });
    return NextResponse.json(
      { error: "invalid_request", error_description: "name, description, and githubOrg are required." },
      { status: 400 }
    );
  }

  const result = await initializeProjectWithGithub({
    name,
    description,
    githubOrg,
    createdByUserId: user.id,
    createRemoteRepository: createGithubRepositoryRemote,
    deleteRemoteRepository: deleteGithubRepositoryRemote
  });
  if (!result.ok) {
    logger.error("project create failed", {
      requestId: requestLog.requestId,
      userId: user.id,
      githubOrg,
      name,
      error: result.error,
      errorDescription: result.errorDescription
    });
    const status =
      result.error === "storage_failure" || result.error === "git_failure"
        ? 500
        : result.error === "github_api_failure"
          ? 502
          : result.error === "github_not_connected"
            ? 400
            : 409;
    logRequestEnd(logger, requestLog, status, { userId: user.id, error: result.error });
    return NextResponse.json(
      {
        error: result.error,
        error_description: result.errorDescription
      },
      { status }
    );
  }

  logRequestEnd(logger, requestLog, 201, { userId: user.id, projectId: result.value.id });
  return NextResponse.json({ project: result.value }, { status: 201 });
}
