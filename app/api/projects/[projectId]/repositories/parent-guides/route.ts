import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import {
  getParentRepositoryByProjectId,
  getProjectById,
  hasProjectAccess,
  updateParentRepositoryGuideContent
} from "@/lib/mock-db";

interface UpdateGuidesBody {
  content?: unknown;
}
const logger = getLogger("api.projects.repositories.parent-guides");

function buildGuidePayload(projectId: string) {
  const parentRepository = getParentRepositoryByProjectId(projectId);
  if (!parentRepository) {
    return undefined;
  }
  return {
    projectId,
    parentRepositoryId: parentRepository.id,
    agentsMdContent: parentRepository.agentsMdContent,
    claudeMdContent: parentRepository.claudeMdContent,
    updatedAt: parentRepository.updatedAt
  };
}

export async function GET(_request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, { route: "/api/projects/[projectId]/repositories/parent-guides", method: "GET", projectId });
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

  const payload = buildGuidePayload(projectId);
  if (!payload) {
    logRequestEnd(logger, requestLog, 404, { userId: user.id, reason: "parent_repository_not_found" });
    return NextResponse.json({ error: "not_found", error_description: "Parent repository not found." }, { status: 404 });
  }
  logRequestEnd(logger, requestLog, 200, { userId: user.id, parentRepositoryId: payload.parentRepositoryId });
  return NextResponse.json(payload);
}

export async function PUT(request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const requestLog = logRequestStart(logger, { route: "/api/projects/[projectId]/repositories/parent-guides", method: "PUT", projectId });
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

  let body: UpdateGuidesBody;
  try {
    body = (await request.json()) as UpdateGuidesBody;
  } catch {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_json" });
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const content = typeof body.content === "string" ? body.content : "";
  if (!content.trim()) {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_request" });
    return NextResponse.json({ error: "invalid_request", error_description: "content is required." }, { status: 400 });
  }

  const updated = updateParentRepositoryGuideContent(projectId, content);
  if (!updated) {
    logRequestEnd(logger, requestLog, 500, { userId: user.id, reason: "update_failed" });
    return NextResponse.json(
      { error: "update_failed", error_description: "Unable to update parent repository guides." },
      { status: 500 }
    );
  }

  logRequestEnd(logger, requestLog, 200, { userId: user.id, parentRepositoryId: updated.id });
  return NextResponse.json({
    projectId,
    parentRepositoryId: updated.id,
    agentsMdContent: updated.agentsMdContent,
    claudeMdContent: updated.claudeMdContent,
    updatedAt: updated.updatedAt
  });
}
