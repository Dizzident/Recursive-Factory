import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { createGithubRepositoryRemote, deleteGithubRepositoryRemote } from "@/lib/github";
import { createModuleRepositoryWithGithub, getProjectById, hasProjectAccess } from "@/lib/mock-db";

interface CreateModuleBody {
  name?: unknown;
  description?: unknown;
}

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }) {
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

  let body: CreateModuleBody;
  try {
    body = (await request.json()) as CreateModuleBody;
  } catch {
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  if (!name || !description) {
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
    return NextResponse.json(
      {
        error: result.error,
        error_description: result.errorDescription
      },
      { status }
    );
  }

  return NextResponse.json(
    {
      projectId,
      moduleRepository: result.value
    },
    { status: 201 }
  );
}
