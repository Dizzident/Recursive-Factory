import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";

interface DeleteRepositoryBody {
  repositoryNameConfirmation?: unknown;
  deleteRemoteRepository?: unknown;
}

export async function DELETE(request: Request, context: { params: Promise<{ projectId: string; repoId: string }> }) {
  const { projectId, repoId } = await context.params;
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  let body: DeleteRepositoryBody;
  try {
    body = (await request.json()) as DeleteRepositoryBody;
  } catch {
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const repositoryNameConfirmation = typeof body.repositoryNameConfirmation === "string" ? body.repositoryNameConfirmation.trim() : "";
  const deleteRemoteRaw = body.deleteRemoteRepository;
  const deleteRemoteRepository =
    typeof deleteRemoteRaw === "boolean" ? deleteRemoteRaw : deleteRemoteRaw === undefined ? false : null;

  if (!repositoryNameConfirmation || deleteRemoteRepository === null) {
    return NextResponse.json(
      {
        error: "invalid_request",
        error_description: "repositoryNameConfirmation is required and deleteRemoteRepository must be a boolean when provided."
      },
      { status: 400 }
    );
  }

  const [{ deleteProjectRepositoryWithOptions }, { deleteGithubRepositoryRemote }] = await Promise.all([
    import("@/lib/mock-db"),
    import("@/lib/github")
  ]);
  if (typeof deleteProjectRepositoryWithOptions !== "function") {
    return NextResponse.json(
      {
        error: "storage_failure",
        error_description: "Repository deletion runtime was not initialized correctly."
      },
      { status: 500 }
    );
  }

  const result = await deleteProjectRepositoryWithOptions({
    projectId,
    repositoryId: repoId,
    actorUserId: user.id,
    repositoryNameConfirmation,
    deleteRemoteRepository,
    deleteRemoteRepositoryFn: deleteGithubRepositoryRemote
  });

  if (!result.ok) {
    if (result.error === "not_found") {
      return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 404 });
    }
    if (result.error === "project_access_denied" || result.error === "forbidden_role" || result.error === "parent_delete_forbidden") {
      return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 403 });
    }
    if (result.error === "repository_name_mismatch" || result.error === "github_not_connected") {
      return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 400 });
    }
    if (result.error === "github_api_failure") {
      return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 502 });
    }
    if (result.error === "git_failure") {
      return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 500 });
    }
    return NextResponse.json({ error: result.error, error_description: result.errorDescription }, { status: 500 });
  }

  return NextResponse.json({
    ok: true,
    projectId: result.value.projectId,
    repositoryId: result.value.repositoryId,
    deletedRemoteRepository: result.value.deletedRemoteRepository
  });
}
