import Link from "next/link";
import { redirect } from "next/navigation";

import { requireSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import {
  getGithubAppSettingsSummary,
  getGithubAuthorization,
  initializeProjectWithGithub,
  listGithubOrganizationsForUser,
  listProjectsForUser,
  upsertGithubAppCredentials
} from "@/lib/mock-db";
import { createGithubRepositoryRemote, deleteGithubRepositoryRemote } from "@/lib/github";
import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";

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

function isProjectCreateError(error?: string): boolean {
  if (!error) {
    return false;
  }
  return [
    "invalid_project_input",
    "github_not_connected",
    "repository_exists",
    "storage_failure",
    "git_failure",
    "github_api_failure"
  ].includes(error);
}

function createProjectModalErrorMessage(error?: string): string | undefined {
  if (!error || !isProjectCreateError(error)) {
    return undefined;
  }
  if (error === "invalid_project_input") {
    return "Project initialization cannot continue because required fields are missing.";
  }
  return "Project initialization cannot continue due to a system error. Contact an administrator.";
}

async function createProjectAction(formData: FormData) {
  "use server";

  const requestLog = logRequestStart(logger, { route: "/projects:createProjectAction", method: "SERVER_ACTION" });
  const name = String(formData.get("name") || "").trim();
  const description = String(formData.get("description") || "").trim();
  const githubOrg = String(formData.get("githubOrg") || "").trim();
  const grant = formData.get("grant") === "on";
  const userId = String(formData.get("userId") || "").trim();

  if (!name || !description || !githubOrg || !grant || !userId) {
    logRequestEnd(logger, requestLog, 400, { userId, reason: "invalid_project_input" });
    redirect(buildProjectsModalUrl({ error: "invalid_project_input", githubOrg, name, description }));
  }

  let result;
  try {
    result = await initializeProjectWithGithub({
      name,
      description,
      githubOrg,
      createdByUserId: userId,
      createRemoteRepository: createGithubRepositoryRemote,
      deleteRemoteRepository: deleteGithubRepositoryRemote
    });
  } catch (error) {
    logRequestError(logger, requestLog, error, { userId, githubOrg, projectName: name });
    throw error;
  }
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
    logRequestEnd(logger, requestLog, 500, { userId, githubOrg, error: result.error });
    redirect(buildProjectsModalUrl({ error: result.error, githubOrg, name, description }));
  }

  logRequestEnd(logger, requestLog, 201, { userId, projectId: result.value.id });
  redirect(`/projects/${result.value.id}`);
}

async function connectGithubAction(formData: FormData) {
  "use server";

  const nextPath = "/projects?modal=createProjectModal";
  redirect(`/api/github/connect/start?next=${encodeURIComponent(nextPath)}`);
}

async function saveGithubSettingsAction(formData: FormData) {
  "use server";

  const userId = String(formData.get("userId") || "").trim();
  const role = String(formData.get("userRole") || "").trim();
  const clientId = String(formData.get("clientId") || "").trim();
  const clientSecret = String(formData.get("clientSecret") || "").trim();
  const callbackUrl = String(formData.get("callbackUrl") || "").trim();

  if (!userId || ![ "admin", "power_user" ].includes(role)) {
    redirect("/projects?error=github_settings_forbidden");
  }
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
}

export default async function ProjectsPage({
  searchParams
}: {
  searchParams: Promise<{
    error?: string;
    toast?: string;
    modal?: "createProjectModal" | "githubSettingsModal";
    githubConnected?: string;
    githubOrg?: string;
    name?: string;
    description?: string;
  }>;
}) {
  const user = await requireSessionUser();
  const projects = listProjectsForUser(user.id);
  const params = await searchParams;
  const githubOrganizations = listGithubOrganizationsForUser(user.id);
  const githubSettingsSummary = getGithubAppSettingsSummary();
  const selectedGithubOrg = params.githubOrg ?? githubOrganizations[0] ?? "";
  const requestedProjectName = params.name ?? "";
  const requestedProjectDescription = params.description ?? "";
  const githubAuthorization = selectedGithubOrg ? getGithubAuthorization(user.id, selectedGithubOrg) : undefined;
  const hasGithubConnection = githubOrganizations.length > 0 && Boolean(githubAuthorization);
  const canEditGithubSettings = user.role === "admin" || user.role === "power_user";
  const createProjectModalError = createProjectModalErrorMessage(params.error);

  return (
    <section className="space-y-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-3xl font-bold uppercase tracking-wider">PROJECT_REGISTRY</h1>
          <p className="text-sm text-muted">Manage active development environments.</p>
        </div>
        <div className="flex gap-2">
          <Link href="/projects?modal=githubSettingsModal" className="rf-button-secondary">
            GitHub Settings
          </Link>
          <Link href="/projects?modal=createProjectModal" className="rf-button-primary">
            New Project
          </Link>
        </div>
      </div>

      {params.toast === "github_settings_saved" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">GitHub settings saved.</p>
      ) : null}
      {params.toast === "project_deleted" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Project deleted.</p>
      ) : null}
      {params.error ? <p className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">{errorMessage(params.error)}</p> : null}

      <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-3">
        {projects.map((project) => (
          <article key={project.id} className="rf-panel rf-clip relative p-6">
            <div className="mb-3 flex items-start justify-between">
              <span
                className={`px-2 py-1 text-[10px] font-bold uppercase ${
                  project.status === "active" ? "bg-success text-black" : "bg-warning text-black"
                }`}
              >
                {project.status}
              </span>
              <span className="text-xs text-muted">ID: {project.id}</span>
            </div>
            <h3 className="text-lg font-bold">
              <Link href={`/projects/${project.id}`} className="hover:text-accent">
                {project.name}
              </Link>
            </h3>
            <p className="mt-2 line-clamp-3 text-sm text-muted">{project.description}</p>
            <div className="mt-5 flex flex-wrap items-center gap-4 text-xs text-muted">
              <span>{new Date(project.lastActivityAt).toLocaleString()}</span>
              <a href={`https://github.com/${project.githubOrg}/${project.githubRepoName}`} target="_blank" rel="noreferrer" className="text-accent">
                Parent Repo
              </a>
            </div>
          </article>
        ))}
      </div>

      {params.modal === "createProjectModal" ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/85 p-4">
          <form action={createProjectAction} className="rf-panel rf-clip w-full max-w-xl p-6">
            <div className="mb-5 flex items-center justify-between">
              <h2 className="text-lg uppercase tracking-wider text-accent">Initialize New Project</h2>
              <Link href="/projects" className="text-muted hover:text-accent">
                Close
              </Link>
            </div>
            <input type="hidden" name="userId" value={user.id} />
            {createProjectModalError ? (
              <p className="mb-4 border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">{createProjectModalError}</p>
            ) : null}
            <div className="space-y-4">
              <label className="block text-xs uppercase tracking-wider text-accent">
                Project Designation
                <input name="name" required defaultValue={requestedProjectName} className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Description
                <textarea name="description" required rows={4} defaultValue={requestedProjectDescription} className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                GitHub Organization
                <select name="githubOrg" required defaultValue={selectedGithubOrg} className="rf-input mt-2">
                  <option value="">Select organization</option>
                  {githubOrganizations.map((organization) => (
                    <option key={organization} value={organization}>
                      {organization}
                    </option>
                  ))}
                </select>
              </label>
              <div className="rounded border border-border bg-panel/70 p-3 text-xs">
                <p className="font-semibold text-text">GitHub Connection</p>
                <p className="mt-1 text-muted">Connect GitHub first to fetch your organizations. Authorization is stored for future repo operations.</p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button type="submit" formAction={connectGithubAction} formNoValidate className="rf-button-secondary">
                    Connect GitHub
                  </button>
                  {hasGithubConnection ? (
                    <span className="text-success">Connected. {githubOrganizations.length} organization(s) available.</span>
                  ) : (
                    <span className="text-warning">Not connected. Connect to load organizations.</span>
                  )}
                  {params.githubConnected === "1" ? <span className="text-success">Authorization saved.</span> : null}
                </div>
              </div>
              <label className="flex items-center gap-2 text-xs text-text">
                <input type="checkbox" name="grant" required />
                Grant Recursive Factory write access to repositories
              </label>
              <div className="flex gap-2 pt-2">
                <Link href="/projects" className="rf-button-secondary flex-1">
                  Abort
                </Link>
                <button type="submit" className="rf-button-primary flex-1" disabled={!hasGithubConnection || !selectedGithubOrg}>
                  Initialize
                </button>
              </div>
            </div>
          </form>
        </div>
      ) : null}

      {params.modal === "githubSettingsModal" ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/85 p-4">
          <form action={saveGithubSettingsAction} className="rf-panel rf-clip w-full max-w-xl p-6">
            <div className="mb-5 flex items-center justify-between">
              <h2 className="text-lg uppercase tracking-wider text-accent">GitHub OAuth App Settings</h2>
              <Link href="/projects" className="text-muted hover:text-accent">
                Close
              </Link>
            </div>
            <input type="hidden" name="userId" value={user.id} />
            <input type="hidden" name="userRole" value={user.role} />
            <div className="space-y-4">
              <div className="rounded border border-border bg-panel/70 p-3 text-xs text-muted">
                <p>Status: {githubSettingsSummary.configured ? "Configured" : "Not configured"}</p>
                <p>Client ID: {githubSettingsSummary.clientIdMasked || "not set"}</p>
                <p>Callback URL: {githubSettingsSummary.callbackUrl || "not set"}</p>
                <p>Client Secret: {githubSettingsSummary.hasClientSecret ? "set" : "not set"}</p>
              </div>
              <label className="block text-xs uppercase tracking-wider text-accent">
                GITHUB_CLIENT_ID
                <input name="clientId" required className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                GITHUB_CLIENT_SECRET
                <input name="clientSecret" required type="password" className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                GITHUB_OAUTH_CALLBACK_URL
                <input name="callbackUrl" required type="url" className="rf-input mt-2" />
              </label>
              {!canEditGithubSettings ? (
                <p className="text-warning">Only admin and power users can update these settings.</p>
              ) : null}
              <div className="flex gap-2 pt-2">
                <Link href="/projects" className="rf-button-secondary flex-1">
                  Cancel
                </Link>
                <button type="submit" className="rf-button-primary flex-1" disabled={!canEditGithubSettings}>
                  Save Settings
                </button>
              </div>
            </div>
          </form>
        </div>
      ) : null}
    </section>
  );
}

function errorMessage(error: string): string {
  if (error === "github_not_connected") {
    return "Connect GitHub authorization for the selected organization before creating the project.";
  }
  if (error === "repository_exists") {
    return "Parent repository creation failed because the repository already exists in GitHub.";
  }
  if (error === "storage_failure") {
    return "Project initialization failed due to a system error. Please retry or contact an administrator.";
  }
  if (error === "git_failure") {
    return "Project initialization failed due to a system error. Please retry or contact an administrator.";
  }
  if (error === "missing_github_org") {
    return "Connect GitHub first so organizations can be loaded.";
  }
  if (error === "github_authorization_denied") {
    return "GitHub authorization was denied. Please retry and grant access.";
  }
  if (error === "github_state_missing" || error === "github_state_invalid" || error === "github_session_mismatch") {
    return "GitHub authorization state was invalid or expired. Please connect again.";
  }
  if (error === "github_code_missing" || error === "github_token_exchange_failed") {
    return "GitHub callback failed while exchanging authorization. Please reconnect.";
  }
  if (error === "github_config_missing") {
    return "GitHub integration is not configured. Open Projects > GitHub Settings and save credentials.";
  }
  if (error === "github_no_orgs") {
    return "GitHub authorization succeeded, but no organizations are available for this account.";
  }
  if (error === "github_api_failure") {
    return "GitHub repository operation failed. Verify app permissions and organization access.";
  }
  if (error === "invalid_github_settings") {
    return "GitHub settings are invalid. Provide client id, client secret, and an http(s) callback URL.";
  }
  if (error === "github_settings_forbidden") {
    return "Only admin and power users can update GitHub settings.";
  }
  if (error === "project_delete_failed") {
    return "Project deletion failed. Review the confirmation inputs and repository access, then try again.";
  }
  return "Fill out all fields, connect GitHub, and grant repository permissions.";
}
