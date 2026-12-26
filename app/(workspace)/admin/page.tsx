import Link from "next/link";

import { FeedbackSlot } from "@/components/feedback-slot";
import { getAgentHostHealth } from "@/lib/agent-host/update";
import { requireRole } from "@/lib/auth";
import { requireSessionUser } from "@/lib/auth";
import { Dialog } from "@/components/dialog";
import { ListPager } from "@/components/list-pager";
import type { RawParams } from "@/components/list-filters";
import { adminErrorSentence } from "@/lib/error-messages";
import { parseListParams } from "@/lib/list-query";
import { adminScope } from "@/lib/list-scope";
import { ACCOUNT_KIND_LABELS } from "@/lib/autonomy/labels";
import { getSystemSettings, listAllProjects, listUsers, pageFeedback } from "@/lib/mock-db";
import { FEEDBACK_STATUSES, FEEDBACK_SUBJECT_TYPES } from "@/lib/types";
import { deploymentPathOverrides } from "@/lib/runtime-paths";
import { updateFeedbackStatusAction } from "../feedback/actions";
import { inviteUserAction, editUserRoleAction, deactivateUserAction, saveSettingsAction, drainAgentHostAction, resumeAgentHostAction } from "./actions";

export default async function AdminPage({
  searchParams
}: {
  searchParams: Promise<{
    tab?: "userManagement" | "systemSettings" | "feedback";
    status?: string;
    rating?: string;
    subjectType?: string;
    projectId?: string;
    from?: string;
    to?: string;
    q?: string;
    cursor?: string;
    modal?: "inviteUserModal" | "editUserRoleModal";
    editUserId?: string;
    toast?: string;
    error?: string;
    paused?: string;
    resumed?: string;
    failed?: string;
  }>;
}) {
  await requireRole(["admin"]);
  const actor = await requireSessionUser();
  const users = listUsers();
  const settings = getSystemSettings();
  const pinnedPaths = deploymentPathOverrides();
  const params = await searchParams;

  const errorSentence = adminErrorSentence(params.error);
  const tab = params.tab ?? "userManagement";
  const agentHost = tab === "systemSettings" ? await getAgentHostHealth() : undefined;
  const rawQuery: RawParams = params;
  // This form calls the subject type "subjectType", as its links did before.
  const feedbackRequest = parseListParams("feedback", { ...rawQuery, type: params.subjectType });
  const feedbackPage = tab === "feedback" ? pageFeedback(adminScope(actor), feedbackRequest.filters, feedbackRequest.page) : { items: [] };
  const feedbackRows = feedbackPage.items;
  const editingUser = params.editUserId ? users.find((u) => u.id === params.editUserId && u.kind === "person") : undefined;

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-3xl font-bold uppercase tracking-wider">Admin Dashboard</h1>
        <p className="text-muted">Manage users, roles, and global system settings.</p>
      </div>

      {params.toast === "user_invited" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">User Invited</p>
      ) : null}
      {params.toast === "role_updated" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Role Updated</p>
      ) : null}
      {params.toast === "user_deactivated" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">User Deactivated</p>
      ) : null}
      {params.toast === "feedback_updated" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Feedback Updated</p>
      ) : null}
      {params.toast === "settings_saved" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Settings Saved</p>
      ) : null}

      {errorSentence ? (
        <p role="alert" className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          {errorSentence}
        </p>
      ) : null}

      <div className="flex flex-wrap gap-2 border border-accent bg-panel p-2">
        <Link
          href="/admin?tab=userManagement"
          className={`px-3 py-1.5 text-xs font-bold uppercase tracking-wider ${tab === "userManagement" ? "bg-accent text-black" : "hover:bg-panelSoft"}`}
        >
          User Management
        </Link>
        <Link
          href="/admin?tab=systemSettings"
          className={`px-3 py-1.5 text-xs font-bold uppercase tracking-wider ${tab === "systemSettings" ? "bg-accent text-black" : "hover:bg-panelSoft"}`}
        >
          System Settings
        </Link>
        <Link
          href="/admin?tab=feedback"
          className={`px-3 py-1.5 text-xs font-bold uppercase tracking-wider ${tab === "feedback" ? "bg-accent text-black" : "hover:bg-panelSoft"}`}
        >
          Feedback
        </Link>
      </div>

      {tab === "feedback" ? (
        <div className="rf-panel p-6">
          <h2 className="text-xl font-semibold">Feedback</h2>
          <form method="get" className="mt-3 flex flex-wrap items-end gap-3 text-xs uppercase tracking-wider text-accent">
            <input type="hidden" name="tab" value="feedback" />
            <label>
              Status
              <select name="status" defaultValue={params.status ?? ""} className="rf-input mt-1">
                <option value="">Any</option>
                {FEEDBACK_STATUSES.map((status) => (
                  <option key={status}>{status}</option>
                ))}
              </select>
            </label>
            <label>
              Rating
              <select name="rating" defaultValue={params.rating ?? ""} className="rf-input mt-1">
                <option value="">Any</option>
                <option>good</option>
                <option>bad</option>
              </select>
            </label>
            <label>
              About
              <select name="subjectType" defaultValue={params.subjectType ?? ""} className="rf-input mt-1">
                <option value="">Anything</option>
                {FEEDBACK_SUBJECT_TYPES.map((type) => (
                  <option key={type}>{type}</option>
                ))}
              </select>
            </label>
            <label>
              Project
              <select name="projectId" defaultValue={params.projectId ?? ""} className="rf-input mt-1">
                <option value="">All</option>
                {listAllProjects().map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              From
              <input type="date" name="from" defaultValue={params.from ?? ""} className="rf-input mt-1" />
            </label>
            <label>
              To
              <input type="date" name="to" defaultValue={params.to ?? ""} className="rf-input mt-1" />
            </label>
            <label>
              Search
              <input type="search" name="q" maxLength={100} defaultValue={params.q ?? ""} className="rf-input mt-1" />
            </label>
            <button type="submit" className="rf-button-secondary">
              Filter
            </button>
          </form>
          <ul className="mt-4 space-y-2 text-sm">
            {feedbackRows.length === 0 ? <li className="text-muted">No feedback matches.</li> : null}
            {feedbackRows.map((item) => (
              <li key={item.id} className="border border-neutral-900 bg-black p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p>
                    <span className={item.rating === "good" ? "text-success" : "text-danger"}>{item.rating}</span> • {item.subjectType}{" "}
                    <span className="font-mono text-xs">{item.subjectId}</span>
                    <span className="ml-2 text-xs text-muted">
                      {item.createdAt.slice(0, 16).replace("T", " ")} • {item.userId} • {item.pagePath}
                    </span>
                  </p>
                  <form action={updateFeedbackStatusAction} className="flex items-center gap-2 text-xs">
                    <input type="hidden" name="feedbackId" value={item.id} />
                    <select name="status" defaultValue={item.status} className="rf-input">
                      {FEEDBACK_STATUSES.map((status) => (
                        <option key={status}>{status}</option>
                      ))}
                    </select>
                    <button type="submit" className="rf-button-secondary">
                      Set
                    </button>
                  </form>
                </div>
                {item.comment ? <p className="mt-2 whitespace-pre-line text-muted">{item.comment}</p> : null}
                {item.theme ? <p className="mt-1 text-xs text-accent">Theme: {item.theme}</p> : null}
              </li>
            ))}
          </ul>
          <ListPager path="/admin" params={rawQuery} page={feedbackPage} />
        </div>
      ) : null}

      {tab === "userManagement" ? (
        <div className="rf-panel p-6">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-xl font-semibold">Users</h2>
            <Link href="/admin?tab=userManagement&modal=inviteUserModal" className="rf-button-primary">
              Invite User
            </Link>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead>
                <tr className="border-b border-accent/30 text-muted">
                  <th className="px-2 py-2 font-medium">Email</th>
                  <th className="px-2 py-2 font-medium">Kind</th>
                  <th className="px-2 py-2 font-medium">Role</th>
                  <th className="px-2 py-2 font-medium">Status</th>
                  <th className="px-2 py-2 font-medium">Created At</th>
                  <th className="px-2 py-2 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user) => (
                  <tr key={user.id} className="border-b border-neutral-900">
                    <td className="px-2 py-3">{user.email}</td>
                    <td className="px-2 py-3">{ACCOUNT_KIND_LABELS[user.kind]}</td>
                    <td className="px-2 py-3">{user.role}</td>
                    <td className="px-2 py-3">{user.active ? "Active" : "Inactive"}</td>
                    <td className="px-2 py-3">{new Date(user.createdAt).toLocaleString()}</td>
                    <td className="px-2 py-3">
                      <div className="flex gap-2">
                        {user.kind === "person" ? (
                          <Link
                            href={`/admin?tab=userManagement&modal=editUserRoleModal&editUserId=${user.id}`}
                            className="border border-accent px-3 py-1.5 text-xs font-semibold uppercase tracking-wider hover:bg-accent hover:text-black"
                          >
                            Edit Role
                          </Link>
                        ) : null}
                        <form action={deactivateUserAction}>
                          <input type="hidden" name="userId" value={user.id} />
                          <button
                            type="submit"
                            className="border border-danger px-3 py-1.5 text-xs font-semibold uppercase tracking-wider text-danger hover:bg-danger hover:text-black"
                          >
                            Deactivate
                          </button>
                        </form>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {tab === "systemSettings" ? (
        <div className="rf-panel p-6">
          <h2 className="text-xl font-semibold">System Settings</h2>
          {agentHost ? (
            <section aria-label="Agent host" className="mt-4 space-y-3 border border-accentAlt bg-black p-4 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="font-semibold uppercase tracking-wider text-accentAlt">Agent host</h3>
                <p
                  className={`text-xs font-semibold uppercase tracking-wider ${agentHost.state === "ok" ? "text-accentAlt" : "text-danger"}`}
                >
                  {agentHost.state === "ok"
                    ? "Reachable"
                    : agentHost.state === "draining"
                      ? "Draining"
                      : agentHost.state === "protocol_mismatch"
                        ? "Protocol mismatch"
                        : "Unreachable"}
                </p>
              </div>
              {agentHost.reachable && agentHost.state !== "protocol_mismatch" ? (
                <dl className="grid gap-2 text-xs md:grid-cols-4">
                  <div>
                    <dt className="uppercase tracking-wider text-muted">Version</dt>
                    <dd>{agentHost.hostVersion}</dd>
                  </div>
                  <div>
                    <dt className="uppercase tracking-wider text-muted">Protocol</dt>
                    <dd>
                      {agentHost.hostProtocol} (app {agentHost.appProtocol})
                    </dd>
                  </div>
                  <div>
                    <dt className="uppercase tracking-wider text-muted">Uptime</dt>
                    <dd>{((agentHost.uptimeSec ?? 0) / 3600).toFixed(1)} h</dd>
                  </div>
                  <div>
                    <dt className="uppercase tracking-wider text-muted">Conversations</dt>
                    <dd>
                      {agentHost.running} running, {agentHost.idle} idle, {agentHost.paused} paused
                    </dd>
                  </div>
                </dl>
              ) : (
                <p className="text-xs text-danger">
                  {agentHost.error} The agents' conversations are not affected by this page; the app reconnects by itself.
                </p>
              )}
              {agentHost.warnings.map((warning) => (
                <p key={warning} className="text-xs text-accent">
                  {warning}
                </p>
              ))}
              {params.toast === "agent_host_drained" ? (
                <p className="text-xs text-accentAlt">
                  Drained: {params.paused ?? "0"} conversation(s) paused{params.failed && params.failed !== "0" ? `, ${params.failed} could not be paused` : ""}. Replace the host now
                  (scripts/deploy-agent-host.sh); the conversations resume by themselves once the new host is up.
                </p>
              ) : null}
              {params.toast === "agent_host_resumed" ? (
                <p className="text-xs text-accentAlt">
                  Resumed {params.resumed ?? "0"} conversation(s){params.failed && params.failed !== "0" ? `, ${params.failed} could not be resumed` : ""}.
                </p>
              ) : null}
              <div className="flex flex-wrap gap-3">
                <form action={drainAgentHostAction}>
                  <button type="submit" className="rf-button-secondary" disabled={!agentHost.reachable || agentHost.state === "protocol_mismatch"}>
                    Update agent host (pause conversations)
                  </button>
                </form>
                <form action={resumeAgentHostAction}>
                  <button type="submit" className="rf-button-secondary" disabled={!agentHost.reachable || agentHost.state === "protocol_mismatch"}>
                    Resume paused conversations
                  </button>
                </form>
              </div>
              <p className="text-xs text-muted">
                "Update agent host" stops new work and pauses every conversation at the end of its turn. Then run <code>scripts/deploy-agent-host.sh</code> on the server (it does
                all the steps); paused conversations resume by themselves when the new host is up.
              </p>
            </section>
          ) : null}
          <form action={saveSettingsAction} className="mt-4 space-y-4">
            <label className="block text-xs uppercase tracking-wider text-accent">
              Default AI Model
              <input
                name="defaultAiModel"
                defaultValue={settings.defaultAiModel}
                className="rf-input mt-2"
                required
              />
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              Source Code Root
              <input
                name="sourceCodeRoot"
                defaultValue={settings.sourceCodeRoot}
                className="rf-input mt-2 read-only:opacity-60"
                required
                readOnly={Boolean(pinnedPaths.sourceCodeRoot)}
              />
              {pinnedPaths.sourceCodeRoot ? (
                <span className="mt-1 block normal-case tracking-normal text-muted">Set by the deployment (RF_SOURCE_CODE_ROOT).</span>
              ) : null}
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              Runtime Data Root
              <input
                name="runtimeDataRoot"
                defaultValue={settings.runtimeDataRoot}
                className="rf-input mt-2 read-only:opacity-60"
                required
                readOnly={Boolean(pinnedPaths.runtimeDataRoot)}
              />
              {pinnedPaths.runtimeDataRoot ? (
                <span className="mt-1 block normal-case tracking-normal text-muted">Set by the deployment (RF_RUNTIME_DATA_ROOT).</span>
              ) : null}
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              User Home Root
              <input
                name="userHomeRoot"
                defaultValue={settings.userHomeRoot}
                className="rf-input mt-2 read-only:opacity-60"
                required
                readOnly={Boolean(pinnedPaths.userHomeRoot)}
              />
              {pinnedPaths.userHomeRoot ? (
                <span className="mt-1 block normal-case tracking-normal text-muted">Set by the deployment (RF_USER_HOME_ROOT).</span>
              ) : null}
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              Scheduler Display Timezone
              <input
                name="schedulerTimezone"
                defaultValue={settings.schedulerTimezone}
                className="rf-input mt-2"
                required
              />
            </label>
            <label className="flex items-center gap-3 text-xs uppercase tracking-wider text-accent">
              <input
                name="schedulerEnabled"
                type="checkbox"
                defaultChecked={settings.schedulerEnabled}
              />
              Scheduler Enabled
            </label>
            <label className="flex items-center gap-3 text-xs uppercase tracking-wider text-accent">
              <input
                name="claudeAutoUpdateEnabled"
                type="checkbox"
                defaultChecked={settings.claudeAutoUpdateEnabled}
              />
              Claude Auto Update Enabled
            </label>
            <label className="block text-xs uppercase tracking-wider text-accent">
              Session Permission Mode
              <select name="sessionPermissionMode" defaultValue={settings.sessionPermissionMode} className="rf-input mt-2">
                <option value="auto">Auto: Claude Code approves routine actions, escalates risky ones</option>
                <option value="manual">Manual: approve every edit and command in the session</option>
              </select>
            </label>
            <div className="grid gap-4 md:grid-cols-2">
              <label className="block text-xs uppercase tracking-wider text-accent">
                Feedback prompt: share of completions that ask (0-1)
                <input name="feedbackSampleRate" type="number" min="0" max="1" step="0.05" defaultValue={settings.feedbackSampleRate} className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Feedback prompt: minutes between prompts per user
                <input name="feedbackCooldownMinutes" type="number" min="0" max="1440" step="1" defaultValue={settings.feedbackCooldownMinutes} className="rf-input mt-2" />
              </label>
            </div>
            <div className="grid gap-4 md:grid-cols-3">
              <label className="block text-xs uppercase tracking-wider text-accent">
                Parallel sessions across all projects
                <input name="globalMaxParallelSessions" type="number" min="1" max="32" step="1" defaultValue={settings.globalMaxParallelSessions} className="rf-input mt-2" />
                <span className="mt-1 block normal-case tracking-normal text-muted">All agents share one Claude subscription; no project can start more than this in total.</span>
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Background Claude jobs at once
                <input name="backgroundJobCap" type="number" min="1" max="32" step="1" defaultValue={settings.backgroundJobCap} className="rf-input mt-2" />
                <span className="mt-1 block normal-case tracking-normal text-muted">Reflections, playbook runs and investigations.</span>
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Plan proposals at once (own lane)
                <input name="planLaneSize" type="number" min="1" max="32" step="1" defaultValue={settings.planLaneSize} className="rf-input mt-2" />
                <span className="mt-1 block normal-case tracking-normal text-muted">Plans for dispatched sessions never wait behind playbook runs.</span>
              </label>
            </div>
            <label className="block text-xs uppercase tracking-wider text-accent">
              GitHub App Settings
              <input
                name="githubAppSettings"
                defaultValue={settings.githubAppSettings}
                className="rf-input mt-2"
                required
              />
            </label>
            <button type="submit" className="rf-button-primary">
              Save Settings
            </button>
          </form>
        </div>
      ) : null}

      <FeedbackSlot subjectType="page" subjectId="/admin" pagePath="/admin" />

      {params.modal === "inviteUserModal" ? (
        <Dialog
          labelledBy="invite-user-title"
          closeHref="/admin?tab=userManagement"
          className="fixed inset-0 z-20 flex items-center justify-center bg-black/80 p-4"
        >
          <div className="rf-panel rf-clip w-full max-w-md p-6">
            <h3 id="invite-user-title" className="text-lg font-semibold">Invite User</h3>
            <form action={inviteUserAction} className="mt-4 space-y-4">
              <label className="block text-xs uppercase tracking-wider text-accent">
                User Email
                <input name="email" type="email" required className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Role Selection
                <select name="role" defaultValue="standard" className="rf-input mt-2">
                  <option value="standard">Standard</option>
                  <option value="power_user">Power User</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
              <div className="flex justify-end gap-2">
                <Link href="/admin?tab=userManagement" className="rf-button-secondary">
                  Cancel
                </Link>
                <button type="submit" className="rf-button-primary">
                  Send Invite
                </button>
              </div>
            </form>
          </div>
        </Dialog>
      ) : null}

      {params.modal === "editUserRoleModal" && editingUser ? (
        <Dialog
          labelledBy="edit-role-title"
          closeHref="/admin?tab=userManagement"
          className="fixed inset-0 z-20 flex items-center justify-center bg-black/80 p-4"
        >
          <div className="rf-panel rf-clip w-full max-w-md p-6">
            <h3 id="edit-role-title" className="text-lg font-semibold">Edit User Role</h3>
            <form action={editUserRoleAction} className="mt-4 space-y-4">
              <input type="hidden" name="userId" value={editingUser.id} />
              <label className="block text-xs uppercase tracking-wider text-accent">
                User Email
                <input value={editingUser.email} readOnly className="rf-input mt-2 border-neutral-800 text-muted" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Role Selection
                <select name="role" defaultValue={editingUser.role} className="rf-input mt-2">
                  <option value="standard">Standard</option>
                  <option value="power_user">Power User</option>
                  <option value="admin">Admin</option>
                </select>
              </label>
              <div className="flex justify-end gap-2">
                <Link href="/admin?tab=userManagement" className="rf-button-secondary">
                  Cancel
                </Link>
                <button type="submit" className="rf-button-primary">
                  Save
                </button>
              </div>
            </form>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}
