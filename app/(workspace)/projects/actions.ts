"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser } from "@/lib/auth";
import { createGithubRepositoryRemote, deleteGithubRepositoryRemote, fetchGithubRepository } from "@/lib/github";
import { disconnectGithubAccount, removeGithubAccountWithoutRevoking } from "@/lib/github-disconnect";
import { getLogger } from "@/lib/logging/logger";
import { importProjectFromGithub, initializeProjectWithGithub, upsertGithubAppCredentials } from "@/lib/mock-db";

const logger = getLogger("workspace.projects");

function buildProjectsModalUrl(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams({ modal: "createProjectModal" });
  for (const [key, value] of Object.entries(params)) {
    if (value) {
      search.set(key, value);
    }
  }
  return `/projects?${search.toString()}`;
}

export async function createProjectAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/projects#createProject" }, async (requestLog, setMeta) => {
    // The creator is always the signed-in user, never a form field.
    const actor = await requireSessionUser();
    const userId = actor.id;
    setMeta({ userId });

    const name = String(formData.get("name") || "").trim();
    const description = String(formData.get("description") || "").trim();
    const githubOrg = String(formData.get("githubOrg") || "").trim();
    const grant = formData.get("grant") === "on";
    const repoSource = formData.get("repoSource") === "existing" ? "existing" : "new";
    const existingRepository = String(formData.get("existingRepository") || "").trim();

    if (repoSource === "existing") {
      if (!name || !description || !existingRepository || !grant) {
        setMeta({ reason: "invalid_project_input" });
        redirect(buildProjectsModalUrl({ error: "invalid_project_input", repoSource, existingRepository, name, description }));
      }
      const imported = await importProjectFromGithub({
        name,
        description,
        repository: existingRepository,
        createdByUserId: userId,
        fetchRepository: fetchGithubRepository
      });
      if (!imported.ok) {
        logger.error("project import failed", {
          requestId: requestLog.requestId,
          error: imported.error,
          errorDescription: imported.errorDescription,
          repository: existingRepository,
          userId
        });
        setMeta({ error: imported.error });
        redirect(buildProjectsModalUrl({ error: imported.error, repoSource, existingRepository, name, description }));
      }
      setMeta({ projectId: imported.value.id, imported: true, canPush: imported.canPush });
      redirect(`/projects/${encodeURIComponent(imported.value.id)}`);
    }

    if (!name || !description || !githubOrg || !grant) {
      setMeta({ reason: "invalid_project_input" });
      redirect(buildProjectsModalUrl({ error: "invalid_project_input", githubOrg, name, description }));
    }

    const result = await initializeProjectWithGithub({
      name,
      description,
      githubOrg,
      createdByUserId: userId,
      createRemoteRepository: createGithubRepositoryRemote,
      deleteRemoteRepository: deleteGithubRepositoryRemote
    });
    if (!result.ok) {
      // Keep UI messaging generic for internal failures, but log root cause server-side.
      logger.error("project initialization failed", {
        requestId: requestLog.requestId,
        error: result.error,
        errorDescription: result.errorDescription,
        githubOrg,
        userId,
        projectName: name
      });
      setMeta({ githubOrg, error: result.error });
      redirect(buildProjectsModalUrl({ error: result.error, githubOrg, name, description }));
    }

    setMeta({ projectId: result.value.id });
    redirect(`/projects/${encodeURIComponent(result.value.id)}`);
  });
}

export async function connectGithubAction() {
  await runLoggedAction(logger, { route: "/projects#connectGithub" }, async (_log, setMeta) => {
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id });
    const nextPath = "/projects?modal=createProjectModal";
    redirect(`/api/github/connect/start?next=${encodeURIComponent(nextPath)}`);
  });
}

/** A user's own connections only: the user id comes from the session, never from the form. */
async function changeGithubConnection(route: string, formData: FormData, change: (userId: string, githubOrg: string) => string | Promise<string>) {
  await runLoggedAction(logger, { route }, async (_log, setMeta) => {
    const actor = await requireSessionUser();
    const githubOrg = String(formData.get("githubOrg") || "").trim();
    const result = await change(actor.id, githubOrg);
    setMeta({ userId: actor.id, result });
    redirect(`/projects?${new URLSearchParams({ modal: "githubSettingsModal", githubResult: result }).toString()}`);
  });
}

export async function disconnectGithubAction(formData: FormData) {
  await changeGithubConnection("/projects#disconnectGithub", formData, disconnectGithubAccount);
}

export async function removeGithubWithoutRevokingAction(formData: FormData) {
  await changeGithubConnection("/projects#removeGithubWithoutRevoking", formData, removeGithubAccountWithoutRevoking);
}

export async function saveGithubSettingsAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/projects#saveGithubSettings" }, async (_log, setMeta) => {
    // Role comes from the session; the form used to supply it.
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id });
    if (actor.role !== "admin" && actor.role !== "power_user") {
      redirect("/projects?error=github_settings_forbidden");
    }

    const clientId = String(formData.get("clientId") || "").trim();
    const clientSecret = String(formData.get("clientSecret") || "").trim();
    const callbackUrl = String(formData.get("callbackUrl") || "").trim();

    if (!clientId || !clientSecret || !callbackUrl) {
      redirect("/projects?modal=githubSettingsModal&error=invalid_github_settings");
    }

    try {
      const callback = new URL(callbackUrl);
      if (!["http:", "https:"].includes(callback.protocol)) {
        throw new Error("invalid protocol");
      }
    } catch {
      redirect("/projects?modal=githubSettingsModal&error=invalid_github_settings");
    }

    upsertGithubAppCredentials({ clientId, clientSecret, callbackUrl });
    redirect("/projects?toast=github_settings_saved");
  });
}
