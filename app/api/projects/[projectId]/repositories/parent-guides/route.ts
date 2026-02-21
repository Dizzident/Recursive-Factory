import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import {
  getParentRepositoryByProjectId,
  getProjectById,
  hasProjectAccess,
  updateParentRepositoryGuideContent
} from "@/lib/mock-db";

interface UpdateGuidesBody {
  content?: unknown;
}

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

  const payload = buildGuidePayload(projectId);
  if (!payload) {
    return NextResponse.json({ error: "not_found", error_description: "Parent repository not found." }, { status: 404 });
  }
  return NextResponse.json(payload);
}

export async function PUT(request: Request, context: { params: Promise<{ projectId: string }> }) {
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

  let body: UpdateGuidesBody;
  try {
    body = (await request.json()) as UpdateGuidesBody;
  } catch {
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const content = typeof body.content === "string" ? body.content : "";
  if (!content.trim()) {
    return NextResponse.json({ error: "invalid_request", error_description: "content is required." }, { status: 400 });
  }

  const updated = updateParentRepositoryGuideContent(projectId, content);
  if (!updated) {
    return NextResponse.json(
      { error: "update_failed", error_description: "Unable to update parent repository guides." },
      { status: 500 }
    );
  }

  return NextResponse.json({
    projectId,
    parentRepositoryId: updated.id,
    agentsMdContent: updated.agentsMdContent,
    claudeMdContent: updated.claudeMdContent,
    updatedAt: updated.updatedAt
  });
}
