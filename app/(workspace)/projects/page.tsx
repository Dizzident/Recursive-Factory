import Link from "next/link";

import { FeedbackSlot } from "@/components/feedback-slot";
import { Dialog } from "@/components/dialog";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { requireSessionUser } from "@/lib/auth";
import {
  getGithubAppSettingsSummary,
  getGithubAuthorization,
  listGithubConnectionsForUser,
  listGithubOrganizationsForUser,
  listProjectsForUser
} from "@/lib/mock-db";
import {
  createProjectAction,
  connectGithubAction,
  disconnectGithubAction,
  removeGithubWithoutRevokingAction,
  saveGithubSettingsAction
} from "./actions";

const CREATE_PROJECT_ERRORS: Record<string, string> = {
  invalid_project_input: "Project initialization cannot continue because required fields are missing.",
  github_not_connected: "Connect GitHub before creating or importing a project.",
  repository_exists: "A repository with this project's name already exists in that GitHub account. Choose another name or import the existing repository.",
  invalid_repository_reference: "Enter the existing repository as owner/name or a github.com URL.",
  repository_not_found: "That repository was not found, or your GitHub connection cannot access it. Reconnect GitHub with access to it.",
  repository_archived: "Archived repositories are read-only and cannot be imported.",
  repository_already_imported: "That repository is already the parent repository of another project.",
  git_failure: "The repository could not be cloned. Check the GitHub connection and try again.",
  github_api_failure: "GitHub rejected the request. Check the GitHub connection and try again.",
  storage_failure: "Project initialization cannot continue due to a system error. Contact an administrator."
};

function createProjectModalErrorMessage(error?: string): string | undefined {
  return error ? CREATE_PROJECT_ERRORS[error] : undefined;
}

export default async function ProjectsPage({
  searchParams
}: {
  searchParams: Promise<{
    error?: string;
    toast?: string;
    cleanup?: string;
    modal?: "createProjectModal" | "githubSettingsModal";
    githubConnected?: string;
    githubOrg?: string;
    githubResult?: string;
    name?: string;
    description?: string;
    repoSource?: string;
    existingRepository?: string;
  }>;
}) {
  const user = await requireSessionUser();
  const projects = listProjectsForUser(user.id);
  const params = await searchParams;
  const githubOrganizations = listGithubOrganizationsForUser(user.id);
  const githubSettingsSummary = getGithubAppSettingsSummary();
  const githubConnections = listGithubConnectionsForUser(user.id);
  const githubResult =
    params.githubResult && Object.hasOwn(GITHUB_DISCONNECT_RESULTS, params.githubResult) ? GITHUB_DISCONNECT_RESULTS[params.githubResult] : undefined;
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
      {params.toast === "project_deleted" && params.cleanup === "pending" ? (
        <p className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">Some of its files on the server are not removed yet. The app keeps trying.</p>
      ) : null}
      {params.toast === "project_deleted" && params.cleanup === "refused" ? (
        <p role="alert" className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
          A folder on the server was left in place: it could hold a hard link to another owner&apos;s file, or could not be checked. The server
          operator has to look at it.
        </p>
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

      <FeedbackSlot subjectType="page" subjectId="/projects" pagePath="/projects" />

      {params.modal === "createProjectModal" ? (
        <Dialog
          labelledBy="create-project-title"
          closeHref="/projects"
          className="fixed inset-0 z-20 flex items-center justify-center bg-black/85 p-4"
        >
          <form action={createProjectAction} className="rf-panel rf-clip w-full max-w-xl p-6">
            <div className="mb-5 flex items-center justify-between">
              <h2 id="create-project-title" className="text-lg uppercase tracking-wider text-accent">Initialize New Project</h2>
              <Link href="/projects" className="text-muted hover:text-accent">
                Close
              </Link>
            </div>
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
              <fieldset className="space-y-2 text-xs">
                <legend className="uppercase tracking-wider text-accent">Parent Repository</legend>
                <label className="flex items-center gap-2 text-text">
                  <input type="radio" name="repoSource" value="new" defaultChecked={params.repoSource !== "existing"} />
                  Create a new parent repository in the selected account
                </label>
                <label className="flex items-center gap-2 text-text">
                  <input type="radio" name="repoSource" value="existing" defaultChecked={params.repoSource === "existing"} />
                  Use an existing repository (it is never deleted by Recursive Factory)
                </label>
                <input
                  name="existingRepository"
                  defaultValue={params.existingRepository ?? ""}
                  placeholder="owner/repository or https://github.com/owner/repository"
                  className="rf-input"
                  aria-label="Existing repository"
                />
              </fieldset>
              <label className="block text-xs uppercase tracking-wider text-accent">
                GitHub Account
                <select name="githubOrg" defaultValue={selectedGithubOrg} className="rf-input mt-2">
                  <option value="">Select account or organization</option>
                  {githubOrganizations.map((organization) => (
                    <option key={organization} value={organization}>
                      {organization}
                    </option>
                  ))}
                </select>
              </label>
              <div className="rounded-sm border border-border bg-panel/70 p-3 text-xs">
                <p className="font-semibold text-text">GitHub Connection</p>
                <p className="mt-1 text-muted">Connect GitHub first to fetch your account and organizations. Authorization is stored for future repo operations.</p>
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <button type="submit" formAction={connectGithubAction} formNoValidate className="rf-button-secondary">
                    Connect GitHub
                  </button>
                  {hasGithubConnection ? (
                    <span className="text-success">Connected. {githubOrganizations.length} account(s) available.</span>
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
        </Dialog>
      ) : null}

      {params.modal === "githubSettingsModal" ? (
        <Dialog
          labelledBy="github-settings-title"
          closeHref="/projects"
          className="fixed inset-0 z-20 flex items-center justify-center bg-black/85 p-4"
        >
          <div className="rf-panel rf-clip max-h-[90vh] w-full max-w-xl overflow-y-auto p-6">
            <div className="mb-5 flex items-center justify-between">
              <h2 id="github-settings-title" className="text-lg uppercase tracking-wider text-accent">GitHub OAuth App Settings</h2>
              <Link href="/projects" className="text-muted hover:text-accent">
                Close
              </Link>
            </div>
            <form action={saveGithubSettingsAction} className="space-y-4">
              <div className="rounded-sm border border-border bg-panel/70 p-3 text-xs text-muted">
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
            </form>

            <div className="mt-6 space-y-3 border-t border-border pt-4">
              <h3 className="text-sm uppercase tracking-wider text-accent">Your GitHub Accounts</h3>
              {githubResult ? (
                <p role={githubResult.tone === "danger" ? "alert" : "status"} className={`border px-3 py-2 text-sm ${RESULT_TONE_CLASSES[githubResult.tone]}`}>
                  {githubResult.message}
                </p>
              ) : null}
              {githubConnections.length === 0 ? <p className="text-xs text-muted">No accounts connected.</p> : null}
              <ul className="space-y-3">
                {githubConnections.map((connection) => (
                  <li key={connection.githubOrg} className="border border-border bg-panel/70 p-3 text-xs">
                    <div className="flex items-center justify-between gap-3">
                      <span>
                        {connection.githubOrg}{" "}
                        <span className="text-muted">{connection.status === "connected" ? "Connected" : "Unreadable: re-connect or remove"}</span>
                      </span>
                      <form action={disconnectGithubAction}>
                        <input type="hidden" name="githubOrg" value={connection.githubOrg} />
                        <PendingSubmitButton pendingLabel={connection.status === "connected" ? "Disconnecting…" : "Removing…"} className={DESTRUCTIVE_BUTTON}>
                          {connection.status === "connected" ? "Disconnect" : "Remove"}
                        </PendingSubmitButton>
                      </form>
                    </div>
                    {connection.status === "unreadable" ? (
                      <p className="mt-2 text-muted">The app cannot read this token, so it cannot revoke it. Revoke it in GitHub&apos;s own settings.</p>
                    ) : null}
                    {connection.revokeFailed ? (
                      <form action={removeGithubWithoutRevokingAction} className="mt-2 space-y-2">
                        <input type="hidden" name="githubOrg" value={connection.githubOrg} />
                        <p className="text-warning">
                          Revoking failed. If you remove it without revoking, the token still works at GitHub until you revoke it in
                          GitHub&apos;s settings.
                        </p>
                        <PendingSubmitButton pendingLabel="Removing…" className={DESTRUCTIVE_BUTTON}>
                          Remove without revoking
                        </PendingSubmitButton>
                      </form>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}

const DESTRUCTIVE_BUTTON = "border border-danger px-3 py-2 text-xs font-semibold uppercase tracking-wider text-danger hover:bg-danger hover:text-black";

const RESULT_TONE_CLASSES = {
  success: "border-success bg-success/10 text-success",
  warning: "border-warning bg-warning/10 text-warning",
  danger: "border-danger bg-danger/10 text-danger"
};

const GITHUB_DISCONNECT_RESULTS: Record<string, { tone: keyof typeof RESULT_TONE_CLASSES; message: string }> = {
  disconnected: { tone: "success", message: "Disconnected: the token was revoked at GitHub and removed here." },
  removed_shared: { tone: "success", message: "Removed. Its token was not revoked, because another connection still uses it." },
  removed_unrevoked: { tone: "warning", message: "Removed without revoking. The token still works at GitHub until you revoke it in GitHub's settings." },
  revoke_failed: { tone: "danger", message: "The token could not be revoked, so the connection was kept." },
  changed: { tone: "danger", message: "The connection changed while GitHub was answering. Check it and try again." },
  not_allowed: { tone: "danger", message: "Try to disconnect first." },
  not_found: { tone: "danger", message: "That connection no longer exists." }
};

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
