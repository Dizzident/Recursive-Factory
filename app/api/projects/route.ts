import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { createGithubRepositoryRemote, deleteGithubRepositoryRemote } from "@/lib/github";
import { initializeProjectWithGithub, listProjectsForUser } from "@/lib/mock-db";

interface CreateProjectBody {
  name?: unknown;
  description?: unknown;
  githubOrg?: unknown;
}

export async function GET() {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  return NextResponse.json({
    projects: listProjectsForUser(user.id)
  });
}

export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  let body: CreateProjectBody;
  try {
    body = (await request.json()) as CreateProjectBody;
  } catch {
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const githubOrg = typeof body.githubOrg === "string" ? body.githubOrg.trim() : "";
  if (!name || !description || !githubOrg) {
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
    console.error("[api:projects:create] failed", {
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
    return NextResponse.json(
      {
        error: result.error,
        error_description: result.errorDescription
      },
      { status }
    );
  }

  return NextResponse.json({ project: result.value }, { status: 201 });
}
