"use server";

import { notFound, redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { runLoggedAction } from "@/lib/actions/run-action";
import { getLogger } from "@/lib/logging/logger";
import {
  createSession,
  getProjectById,
  hasUsableSetupRecord,
  isProjectInitializationRequired,
  listRepositoriesForProject,
  listSessionsForProject
} from "@/lib/mock-db";

const logger = getLogger("action.session-creator");

export async function startSessionAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  await runLoggedAction(logger, { route: "/projects/[projectId]/sessions/new#startSession", projectId }, async (_log, setMeta) => {
    // The session owner is always the signed-in user, never a form field.
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    if (!getProjectById(projectId)) {
      notFound();
    }

    const projectPath = `/projects/${encodeURIComponent(projectId)}`;
    const prompt = String(formData.get("prompt") || "").trim();

    if (!hasUsableSetupRecord(projectId)) {
      setMeta({ rejected: "missing_setup_record" });
      redirect(`${projectPath}/sessions/new?error=setup_record`);
    }
    if (!prompt) {
      redirect(`${projectPath}/sessions/new?error=invalid_input`);
    }
    if (isProjectInitializationRequired(projectId)) {
      redirect(`${projectPath}/initialize`);
    }

    // Only link sessions and repositories that belong to this project.
    const projectSessionIds = new Set(listSessionsForProject(projectId).map((session) => session.id));
    const projectRepositoryIds = new Set(listRepositoriesForProject(projectId).map((repository) => repository.id));
    const linkedSessionIds = formData
      .getAll("linkedSessionIds")
      .map((value) => String(value))
      .filter((id) => projectSessionIds.has(id));
    const linkedRepositoryIds = formData
      .getAll("linkedRepositoryIds")
      .map((value) => String(value))
      .filter((id) => projectRepositoryIds.has(id));

    const session = createSession({
      projectId,
      userId: actor.id,
      initialPrompt: prompt,
      context: {
        includeParentRepositoryHistory: formData.get("includeParentRepositoryHistory") === "on",
        analyzeDependentServices: formData.get("analyzeDependentServices") === "on",
        fetchLatestDocumentation: formData.get("fetchLatestDocumentation") === "on",
        enableExternalApiAccess: formData.get("enableExternalApiAccess") === "on",
        linkedSessionIds,
        linkedRepositoryIds
      }
    });

    setMeta({ sessionId: session.id });
    redirect(`${projectPath}/sessions/${encodeURIComponent(session.id)}`);
  });
}
