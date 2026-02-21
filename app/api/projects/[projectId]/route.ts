import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";

interface DeleteProjectBody {
  projectNameConfirmation?: unknown;
  deleteRepositories?: unknown;
}

export async function DELETE(request: Request, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  let body: DeleteProjectBody;
  try {
    body = (await request.json()) as DeleteProjectBody;
  } catch {
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const projectNameConfirmation = typeof body.projectNameConfirmation === "string" ? body.projectNameConfirmation.trim() : "";
  const deleteRepositoriesRaw = body.deleteRepositories;
  const deleteRepositories =
    typeof deleteRepositoriesRaw === "boolean" ? deleteRepositoriesRaw : deleteRepositoriesRaw === undefined ? false : null;

  if (!projectNameConfirmation || deleteRepositories === null) {
    return NextResponse.json(
      {
        error: "invalid_request",
        error_description: "projectNameConfirmation is required and deleteRepositories must be a boolean when provided."
      },
      { status: 400 }
    );
  }

  const [{ deleteProjectWithOptions }, { deleteGithubRepositoryRemote }] = await Promise.all([import("@/lib/mock-db"), import("@/lib/github")]);
  if (typeof deleteProjectWithOptions !== "function") {
    return NextResponse.json(
      {
        error: "storage_failure",
        error_description: "Project deletion runtime was not initialized correctly."
      },
      { status: 500 }
    );
  }

  const result = await deleteProjectWithOptions({
    projectId,
    actorUserId: user.id,
    projectNameConfirmation,
    deleteRepositories,
    deleteRemoteRepository: deleteGithubRepositoryRemote
  });
  if (!result.ok) {
    if (result.error === "project_not_found") {
      return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 404 });
    }
    if (result.error === "project_access_denied" || result.error === "forbidden_role") {
      return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 403 });
    }
    if (result.error === "project_name_mismatch" || result.error === "github_not_connected") {
      return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 400 });
    }
    if (result.error === "github_api_failure") {
      return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 502 });
    }
    return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    projectId: result.value.projectId,
    deletedRepositories: result.value.deletedRepositories
  });
}
