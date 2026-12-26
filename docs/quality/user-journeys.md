# User journeys

Owner: Quality Manager. The journeys and numbers of `SPEC.md`, checked against the code on 2026-12-23. The release check reads this file from `rf/integration`.

How to read it:

- Each line: what the user does, the route, what they should see, then the tests. Test files are in `tests/`.
- **partial**: the app does less than the journey says, or does it differently. **not implemented**: there is no such behaviour. Unmarked steps exist as described.
- "not covered": no automated test of that step was found. A named test may cover only the part stated.
- Coverage and behaviour were judged by reading code and tests. The journeys were not run, in a browser or otherwise.
- No decision record in `docs/decisions/` was found for a difference from `SPEC.md`, except where one is named.

## 1. Administrator setup and user management

### 1.1 Initial access and configuration

- 1.1.1 Open the app. `/` → `/login` when signed out, `/dashboard` when signed in. Login shows the title and a form. Tests: not covered.
- 1.1.2 **partial**: no OAuth or GitHub sign-in. `/login` takes a username or email and a password ("Initialize Internal Session"). A wrong one shows "Invalid username/email or password." GitHub is only connected later, per user (2.1.5). Tests: `account-security.test.ts` (wrong password sets no session; no off-site redirect), `auth-session.test.ts` (cookie).
- 1.1.3 The role is read from the stored user. The Admin menu item shows to admins only; another role opening `/admin` lands on `/dashboard` with "Access denied for that route." Tests: `server-action-auth.test.ts` (admin actions refuse other roles). The page redirect itself: not covered.
- 1.1.4 **partial**: an administrator lands on `/dashboard`, not the admin page (or on the page that sent them to sign in). `/admin` is reached from the menu. Tests: `account-security.test.ts` (lands on `/dashboard`).

### 1.2 User management

- 1.2.1 `/admin?tab=userManagement`: a table of email, role, Active/Inactive, creation time and actions. Tests: not covered for the table's content.
- 1.2.2 **partial**: "Invite User" → email, role, "Send Invite", toast on `/admin`. No email is sent. A new account gets a built-in default password that the admin has to pass on; admins see a warning banner while it is unchanged. Tests: `account-security.test.ts` (invited account is detected as using a default), `server-action-auth.test.ts` (non-admins refused), `dialog-popups.test.tsx` (the "Invite User" pop-up opens and closes on Escape). A successful invite through the form: not covered.
- 1.2.3 Role is chosen at invite, or changed with "Edit Role" → "Save". Tests: `server-action-auth.test.ts` (role change; unknown role rejected), `dialog-popups.test.tsx` (the "Edit User Role" pop-up opens and closes on Escape).
- 1.2.4 "Deactivate": the row reads Inactive; that user cannot sign in and an existing sign-in stops working. There is no reactivate button; inviting the same email again reactivates. Tests: `server-action-auth.test.ts` (non-admins refused), `plan-job.test.ts` (a deactivated user's queued plan is not saved). Refused sign-in after deactivation: not covered.
- 1.2.5 `/admin?tab=systemSettings`: storage roots (read-only when set by the deployment), scheduler, permission mode, feedback and parallel limits, GitHub App settings; "Save Settings" shows "Settings Saved". Tests: `parallel-settings.test.tsx`, `playbooks-loop-ui.test.tsx` (validation), `server-action-auth.test.ts` (non-admins refused), `project-import.test.ts` (pinned paths, permission mode).

### 1.3 New user onboarding (automatic)

- 1.3.1 **not implemented**: an unknown person cannot sign in. Tests: not covered.
- 1.3.2 **not implemented**: users are created by invitation (1.2.2) or seeding, never by signing in. Tests: not covered.
- 1.3.3 **not implemented**: nothing assigns a role at first sign-in. The invite form preselects Standard. Tests: not covered.

Gap across journeys: only a project's creator (and seeded members) belong to it. No screen or action adds a member, so an invited user cannot be given access to an existing project.

## 2. Project initialization and GitHub integration

### 2.1 Creating a new project

- 2.1.1 Open "Projects". `/projects`: cards for the user's projects with status, last activity and "Parent Repo". Any signed-in user may create; there is no separate creation right. Tests: `list-access.test.tsx` (membership scope).
- 2.1.2 "New Project" → `/projects?modal=createProjectModal`, the "Initialize New Project" form. Tests: `dialog-popups.test.tsx` (the form opens with its title and closes on Escape). The "New Project" click: not covered.
- 2.1.3 Enter name and description. A missing field keeps the form open with an error. Tests: not covered.
- 2.1.4 Pick "GitHub Account" (personal account or organization). An existing repository can be named instead of creating one. Tests: `project-import.test.ts` (accounts, import).
- 2.1.5 "Connect GitHub" → `/api/github/connect/start` → GitHub → `/api/github/callback`, back to the form with "Authorization saved.". Tick the write-access box. The app's GitHub OAuth settings are entered first by an admin or power user ("GitHub Settings"). Tests: `github-integration.test.ts` (stored authorization), `github-disconnect.test.tsx` (connections), `dialog-popups.test.tsx` (the "GitHub Settings" pop-up opens and closes on Escape). The start and callback routes: not covered.
- 2.1.6 "Initialize" creates the project and opens `/projects/[projectId]`. Failures reopen the form with a reason. Tests: `server-action-auth.test.ts` (created as the signed-in user), `github-integration.test.ts` and `project-creation-rollback.test.ts` (rollback).

### 2.2 Repository structure setup

- 2.2.1 A `<name>-parent` repository is created on GitHub. Tests: `github-integration.test.ts` (with fakes).
- 2.2.2 The repository is recorded on the project and checked out on the server. Tests: `github-integration.test.ts`, `project-import.test.ts` (real git checkout keeps the repository's own guide files).
- 2.2.3 **partial**: the user lands on `/projects/[projectId]`, which shows a repository count but no parent repository status. The status is on `/projects/[projectId]/repositories` and its detail page. Tests: not covered.

Beyond `SPEC.md`: a new project also has to be initialized at `/projects/[projectId]/initialize` (kickoff prompt, repository name, "Kick Off Project"), which creates a first child repository. Sessions are blocked until then. Tests: `project-initialization.test.ts`.

## 3. Autonomous development session

### 3.1 Initiating a session

- 3.1.1 Open a project: `/projects/[projectId]`. A non-member is sent to `/projects`; the message shown there is the generic "Fill out all fields…" text, not an access error. Tests: `list-access.test.tsx`, `paused-conversations-pages.test.tsx` (redirect). The message: not covered.
- 3.1.2 "Start New Session" → `/projects/[projectId]/sessions/new`. An uninitialized project goes to the initialize page. Tests: `session-creator.test.tsx` (linked sessions list), `list-access.test.tsx` (access).
- 3.1.3 No agent is chosen (removed by the project owner on 2026-12-23). With no usable setup record the page says so and "Start Session" is disabled. Tests: `agent-removal.test.ts` (the action's refusal), `session-creator.test.tsx` (the message and the disabled button).
- 3.1.4 Type the prompt; optionally set context and link sessions and repositories. Tests: `server-action-auth.test.ts` (owner is the signed-in user; other projects' links dropped).
- 3.1.5 "Start Session" → `/projects/[projectId]/sessions/[sessionId]`, in refinement: the prompt and a fixed agent message asking for constraints. Tests: `server-action-auth.test.ts` (session created). The page in this state: `plan-job.test.ts` (in part).

### 3.2 Refinement and planning

- 3.2.1 **partial**: no back-and-forth dialogue. One "Refinement Response" box, then "Propose Plan". Tests: `plan-job.test.ts`, `session-actions-plan.test.ts`.
- 3.2.2 **partial**: the agent asks no clarifying questions of its own; the message is fixed text and the plan lists assumptions. Tests: `session-plan.test.ts` (prompt carries the notes).
- 3.2.3 **partial**: no structured step for confirming stack or libraries. Tests: not covered.
- 3.2.4 "Waiting in the planning queue" / "Generating plan", then "Plan Approval": counts of new repositories, files and test suites, and the plan text. A failure shows "Plan Generation Failed", with a Claude sign-in link when that is the cause. A plan runs on the project's stored Claude login only if the app saved it on the login page; one that was changed or is gone stops it with a notice (`one-shot-login.test.ts`). Tests: `plan-job.test.ts`, `session-plan.test.ts`, `session-actions-plan.test.ts`.
- 3.2.5 The plan text and the "Create Repositories" count name any proposed repository (but see 3.3.4). Tests: `session-plan.test.ts`.
- 3.2.6 "Approve" starts execution; "Reject" returns to refinement (a session the autopilot started is closed instead). Execution cannot start without a plan. Tests: `server-action-auth.test.ts` (approve with and without a plan), `session-actions-plan.test.ts` (reject).

### 3.3 Autonomous execution

- 3.3.1 The session page shows "Live Claude Session". Tests: `agent-host-stream.test.ts`.
- 3.3.2 **partial**: Claude Code only; no Codex. The project needs a Claude login (`/projects/[projectId]/claude-login`, admin or power user); one saved before 2026-12-26 has to be made again for the app's own calls (`one-shot-login.test.ts`, `one-shot-isolation.test.ts`, `auth-terminal-store.test.ts`). Tests: `agent-host-stream.test.ts`, `claude-login-api.test.ts` (with fakes; no real login).
- 3.3.3 The agent works in its own checkout of the parent repository. The fixed base instructions are given to the planner and the reflection, not to this conversation. Tests: `session-workspace.test.ts`. What the agent actually reads: not covered.
- 3.3.4 **not implemented**: approving a plan creates no repository. Repositories are created by initialization, or by `POST /api/projects/[projectId]/repositories/modules`, which no screen calls. Tests: `github-integration.test.ts` (module creation function, not plan approval).
- 3.3.5 The agent commits on the session's branch (`rf/session-<id>`); it does not push. The app pushes on completion (3.4.4). Tests: `session-workspace.test.ts`, `session-branch-push.test.ts`.
- 3.3.6 Messages and tool calls appear live; follow-up instructions can be sent; "Load earlier" messages is offered for long sessions. Tests: `agent-host-stream.test.ts`, `claude-chat-history.test.tsx`, `claude-message-api.test.ts`, `use-claude-stream-errors.test.ts`.
- 3.3.7 Routine actions run without asking; a "Permission Required" dialog (Allow / Deny) appears for escalations, and for every edit and command in manual mode (`0007-auto-permission-mode.md`). Tests: `claude-session-manager.test.ts`, `claude-message-api.test.ts`, `dialog-popups.test.tsx`.

### 3.4 Completion and documentation

- 3.4.1 The user presses "Mark Completed" or "Mark Failed", or the autopilot accepts finished work. An owner's requests go back to the agent before a person is asked another owner's question, and where a person is needed the operator account's "Accept" is not offered and is refused with the reason (`carried-escalations.test.ts`, `dashboard-pending.test.tsx`). Tests: `autonomy-finished-work.test.ts`, `session-transitions.test.ts`.
- 3.4.2 **not implemented**: completing a session writes no documentation. Tests: not covered.
- 3.4.3 **partial**: `/projects/[projectId]/docs` shows a read-only tree of documentation pages, but only seeded demo data puts pages there; a new project says "No Documentation Nodes". Tests: not covered.
- 3.4.4 The page shows "Session Completed" (with "Resume Session") or "Session Failed" (with "Retry Session"). A rejected plan or a stopped session shows a grey "Rejected" or "Stopped" banner instead, with "Retry Session" and no "Mark Failed" (`session-end-reason.test.tsx`). A plan closed because it gave way to more urgent work or was split shows why instead, with no way to restart or mark it. A completed session then shows its "GitHub Branch" push result and its integration state. Tests: `session-transitions.test.ts`, `session-branch-push.test.ts`, `session-integration-retry.test.tsx`, `closed-plans-ui.test.tsx`, `autonomy-give-way.test.ts`.
- 3.4.5 **partial**: "Session Summary" shows the branch with "Review changes on GitHub" and the reflection. There is no summary of changes and no list of documentation updates; "View Generated Documentation" opens the docs page of 3.4.3. Tests: not covered for the summary as a whole.

Known broken on this page: "View Full Log" (admin, power user) links to a server file path that no route serves. Tests: not covered.

## 4. Post-session reflection and improvement

### 4.1 Triggering the reflection hook

- 4.1.1 Ending a session queues a reflection: "Reflection queued…" on the session page. At most once; a session with little work is skipped with a reason, as are some while the backlog is large and completed ones whose records show one developer turn and no send-back (`0013-reflect-once-on-a-cheaper-model.md`). Tests: `session-transitions.test.ts`, `session-reflection.test.ts`, `session-reflection-sent-back.test.ts`.
- 4.1.2 The reflection asks "What went well? What didn't? What would you improve?". Tests: `session-reflection.test.ts`.
- 4.1.3 The answer shows under "Reflection hook output"; a failure offers "Retry Reflection". Tests: `session-reflection.test.ts`, `server-action-auth.test.ts` (retry access).
- 4.1.4 Its improvements become tasks on `/improvement-pipeline` (power user, admin). Tests: `session-reflection.test.ts`.

### 4.2 Processing improvements

- 4.2.1 **partial**: no separate Self-Reflection Agent. The reflection is a one-shot with the same fixed base instructions as planning (a new conversation that gets a bounded summary of the session). Tests: `session-reflection.test.ts`.
- 4.2.2 The reflection returns the actionable items; duplicates are merged and likely-fixed tasks held for a person before dispatch. Tests: `session-reflection.test.ts`, `queue-triage.test.ts`.
- 4.2.3 Tasks are labelled "Scaffolding" or "Code" (also "Playbook" and "Docs" from owner playbooks). Tests: `session-reflection.test.ts`.
- 4.2.4 `/improvement-pipeline`: tabs All, Queued, Testing, Deployed; project and type filters; a detail panel with the reflection and proposed change. Tests: `session-reflection.test.ts`, `list-access.test.tsx`, `ci-watch-views.test.tsx`.
- 4.2.5 **removed** with agents: an instruction improvement runs no prompt test suite. It can be dispatched to a session like any task. Tests: not covered.
- 4.2.6 **partial**: no confidence or test-result rule deploys a change. The autonomy policy decides whether a queued task is started or asked about (`/projects/[projectId]/autonomy`); it also waits while "Hold New Tasks" is on, for an earlier slice of its design, or for the share of work on the factory itself (`new-task-hold.test.ts`, `design-first.test.ts`, `process-share.test.ts`); "Approve Manual Deployment" and "Reject" only set the task's status, and are shown and accepted only for a task that is queued and not being planned, approved with no session, or testing with no session or a deleted one; a task in a session is decided there, and "Requeue" is only for a merged or closed duplicate. Playbook updates have their own approve/reject. Tests: `autonomy-dispatcher.test.ts`, `server-action-auth.test.ts`, `playbooks-loop-ui.test.tsx`, `improvement-actions.test.tsx`.

## 5. Investigation and deep dive

### 5.1 Starting an investigation

- 5.1.1 "Start Investigation" on the project page, or "Investigations" in the menu → `/investigations`: project, query, scope (Parent Repo Only / All Services). Members only. Tests: `server-action-auth.test.ts`, `list-access.test.tsx`.
- 5.1.2 "Investigating <project>…" while the parent repository is checked out. Tests: `investigation.test.ts`.
- 5.1.3 Enter the query and submit; an empty one is refused. Tests: `server-action-auth.test.ts` (member submits). The empty-query message: not covered.
- 5.1.4 The agent analyzes the parent repository, or all services, by scope. Tests: `investigation.test.ts` (with a fake Claude).

### 5.2 Reviewing investigation results

- 5.2.1 A summary and findings, or "Investigation Failed" with the reason. Earlier ones are listed under "Recent Investigations". Tests: `investigation.test.ts` (report stored), `list-access.test.tsx` (access). The rendered report: not covered.
- 5.2.2 Each finding names service, file and line, with an insight, a code snippet and "Open in GitHub". Tests: `investigation.test.ts` (parsing and links). Display: not covered.
- 5.2.3 "Export Report" downloads Markdown; "Close" returns to an empty `/investigations`. Tests: not covered.

## 6. Agent management (removed)

The project owner removed agents on 2026-12-23 (`docs/decisions/0042-agents-removed.md`). There is no `/agents` page, so 6.1.1 to 6.1.6 are not implemented. Tests of what replaced it: `agent-removal.test.ts`.

## Screens outside the six journeys

`SPEC.md` gives these no journey, so they have no numbers here: `/account` (change password; `account-security.test.ts`), sign out (`auth-session.test.ts`), `/playbooks` (`playbooks-pages.test.tsx`), models and effort of every role (`/playbooks/models`; `role-models.test.tsx`), project autonomy (`autonomy-actions.test.tsx`), "Pause new work" and "Resume", "Hold New Tasks" and "Release New Tasks" on it, with a note on `/improvement-pipeline` (`dispatch-pause-action.test.tsx`, `new-task-hold.test.ts`), the assistant's trial there (`delegate-trial-page.test.tsx`), project workflows (`workflows-view.test.tsx`), decisions on `/dashboard` (`autonomy-actions.test.tsx`), repository and project deletion (`repository-deletion.test.ts`, `project-deletion.test.ts`), feedback (`feedback.test.ts`).
