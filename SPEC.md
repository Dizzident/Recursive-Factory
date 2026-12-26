# Recursive Factory - Mowgli Spec (v8)

## User Journeys

### 1. Administrator Setup and User Management

#### 1.1. Initial Access and Configuration

- 1.1.1. Administrator accesses Recursive Factory web application.
- 1.1.2. Administrator authenticates via OAuth (e.g., GitHub).
- 1.1.3. System verifies user role as Administrator.
- 1.1.4. Administrator is redirected to the Admin Dashboard.

#### 1.2. User Management

- 1.2.1. Administrator views the list of existing users and their roles (Standard, Power User, Admin).
- 1.2.2. Administrator invites new users by email.
- 1.2.3. Administrator assigns appropriate roles to new users.
- 1.2.4. Administrator can deactivate users or revoke access.
- 1.2.5. Administrator manages global system settings (e.g., storage paths).

#### 1.3. New User Onboarding (Automatic)

- 1.3.1. A user authenticates via OAuth who does not yet exist in the system.
- 1.3.2. System creates a new User record.
- 1.3.3. System assigns the `standard` role by default.

### 2. Project Initialization and GitHub Integration

#### 2.1. Creating a New Project

- 2.1.1. User (with project creation rights) navigates to the "Projects" view.
- 2.1.2. User clicks "Create New Project".
- 2.1.3. User enters project name and description.
- 2.1.4. User selects the target GitHub organization/account.
- 2.1.5. User grants Recursive Factory permission to access repositories via OAuth.
- 2.1.6. System initializes the project configuration.

#### 2.2. Repository Structure Setup

- 2.2.1. System creates a "Parent Repository" in GitHub to track all components.
- 2.2.2. System configures the project locally, linking it to the GitHub connection.
- 2.2.3. User is taken to the Project Dashboard where they can see the parent repository status.

### 3. Autonomous Development Session

#### 3.1. Initiating a Session

- 3.1.1. User navigates to a specific Project.
- 3.1.2. User clicks "Start New Session".
- 3.1.3. No agent is chosen. The project owner removed agents on 2026-12-23; Claude gets fixed base instructions, playbooks and workflows hold the jobs, the owner playbooks hold the rules and the developer profile holds the developer's limits (`docs/decisions/0042-agents-removed.md`).
- 3.1.4. User enters a freeform prompt describing the desired outcome (e.g., "Add a user authentication service").
- 3.1.5. System acknowledges the prompt and begins the refinement phase.

#### 3.2. Refinement and Planning

- 3.2.1. The Agent engages in a back-and-forth "Hybrid" dialogue with the user.
- 3.2.2. Agent asks clarifying questions to refine requirements.
- 3.2.3. System shifts to structured refinement (confirming tech stack, libraries, etc.).
- 3.2.4. Agent presents a comprehensive plan of action.
- 3.2.5. If the plan involves creating a new repository, Agent explicitly proposes this.
- 3.2.6. User reviews the plan and clicks "Approve" to start execution.

#### 3.3. Autonomous Execution

- 3.3.1. Session enters "Execution Mode" (Autonomous).
- 3.3.2. Agent connects to Claude Code/Codex.
- 3.3.3. Agent analyzes existing code in the parent or child repositories.
- 3.3.4. If a new repository was approved, System creates it in GitHub and links it.
- 3.3.5. Agent generates code, commits it to the relevant GitHub repository.
- 3.3.6. System updates the Session UI in real-time with logs and progress.
- 3.3.7. Default behavior is autonomous; human intervention is only triggered if a critical error occurs or if the system explicitly requests a safety check (configurable).

#### 3.4. Completion and Documentation

- 3.4.1. Agent completes the planned tasks.
- 3.4.2. System generates or updates documentation (cascading Markdown files) based on the changes.
- 3.4.3. Documentation is stored in the local filesystem/wiki and marked as Read-Only.
- 3.4.4. Session status changes to "Completed".
- 3.4.5. User receives a summary of changes, repository links, and documentation updates.

### 4. Post-Session Reflection and Improvement

#### 4.1. Triggering the Reflection Hook

- 4.1.1. Upon session completion (or failure), the system triggers the "Session End" hook automatically.
- 4.1.2. System sends a specific prompt to the Agent: "What went well? What didn't? What would you improve?"
- 4.1.3. Agent provides a detailed reflection response.
- 4.1.4. This response is piped into the "Improvement Pipeline".

#### 4.2. Processing Improvements

- 4.2.1. A dedicated "Self-Reflection Agent" retrieves the reflection data.
- 4.2.2. Agent analyzes the feedback to determine actionable improvements.
- 4.2.3. Agent categorizes improvements into:
  * Scaffolding Improvements (changes to how the factory instructs Claude: prompt text and instruction files).
  * Application Improvements (Code changes to Recursive Factory itself).
- 4.2.4. System creates "Improvement Tasks" in a queue.
- 4.2.5. Removed: The project owner removed agents on 2026-12-23, and with them the prompt test suite. An instruction change is made like any other change and reviewed by the owners of the files it touches.
- 4.2.6. Changes are deployed or flagged for Power User approval based on confidence level/test results.

### 5. Investigation and Deep Dive

#### 5.1. Starting an Investigation

- 5.1.1. Any user with access to the project selects "Start Investigation".
- 5.1.2. System checks out the "Parent Repository" which contains the full project state.
- 5.1.3. User enters a query for the deep dive (e.g., "Analyze security patterns across all services").
- 5.1.4. Agent performs a cross-repository analysis using the parent repo context.

#### 5.2. Reviewing Investigation Results

- 5.2.1. User views the consolidated report generated by the investigation.
- 5.2.2. Report includes code snippets from various child repositories and architectural insights.
- 5.2.3. User can close the investigation or export the report.

### 6. Agent Management (removed)

The project owner removed agents on 2026-12-23. What replaced each part:

* Personas and prompts (6.1.1 to 6.1.4): two fixed sentences in `lib/developer-profile.ts` (the security one for the Security owner and for records that stored the Security Audit agent), with playbook and owner instructions appended.
* Jobs: playbooks and workflows. Rules: the owner playbooks and their builder-instruction files. Developer limits: the developer profile.
* Saving drafts and the validation suite (6.1.5, 6.1.6): nothing replaces them. An administrator can pause new work on a project's Autonomy page ("Pause new work" / "Resume").

## Data Model

### User

Represents a user of the Recursive Factory.

**Fields:**

* `id`: Unique identifier.
* `email`: Email address.
* `oauthProvider`: Enum (`github`, `google`, etc.).
* `oauthId`: Unique ID from the provider.
* `role`: Enum (`standard`, `power_user`, `admin`).
* `createdAt`: Timestamp.
* `updatedAt`: Timestamp.

**Relationships:**

* Has many `ProjectMember` entities.
* Has many `Session` entities.

### Project

Represents a software project managed by the Factory.

**Fields:**

* `id`: Unique identifier.
* `name`: Project name.
* `description`: Project description.
* `githubRepoName`: Name of the Parent Repository in GitHub.
* `githubInstallationId`: ID for GitHub App installation.
* `status`: Enum (`active`, `archived`).
* `createdAt`: Timestamp.
* `updatedAt`: Timestamp.

**Relationships:**

* Has many `ProjectMember` entities.
* Has many `ServiceRepository` entities.
* Has many `Session` entities.
* Has many `DocumentationNode` entities.

### ServiceRepository

Represents a specific repository created for an object/service within the project.

**Fields:**

* `id`: Unique identifier.
* `projectId`: FK Project.
* `name`: Repository name (e.g., "auth-service").
* `githubUrl`: URL to the GitHub repository.
* `githubRepoId`: GitHub API ID.
* `status`: Enum (`active`, `deprecated`).
* `createdAt`: Timestamp.
* `updatedAt`: Timestamp.

**Relationships:**

* Belongs to `Project`.
* Has many `Session` entities (sessions that touched this repo).

### Session

Represents a single interaction cycle (prompt -> execution -> reflection).

**Fields:**

* `id`: Unique identifier.
* `projectId`: FK Project.
* `userId`: FK User (initiator).
* `agentId`: stored only by sessions from before agents were removed; new sessions carry none.
* `type`: Enum (`user_driven`, `self_reflective`, `improvement`, `security`, `bug_fix`).
* `status`: Enum (`refining`, `approved`, `executing`, `completed`, `failed`).
* `initialPrompt`: Text of the user's starting request.
* `plan`: Text/JSON of the agreed plan.
* `reflectionData`: Text output of the "What went well" analysis.
* `logFilePath`: Path to the full session log on the filesystem.
* `createdAt`: Timestamp.
* `updatedAt`: Timestamp.

**Relationships:**

* Belongs to `Project`.
* Belongs to `User`.
* Has many `SessionTouchpoint` (links to specific code modules/repos touched).

### SessionTouchpoint

Represents a link between a session and a specific repository or component that was modified or analyzed.

**Fields:**

* `id`: Unique identifier.
* `sessionId`: FK Session.
* `serviceRepositoryId`: FK ServiceRepository.
* `summary`: Text description of changes made to this repository (e.g., "Added JWT Auth").
* `createdAt`: Timestamp.

**Relationships:**

* Belongs to `Session`.
* Belongs to `ServiceRepository`.

### Agent (removed)

The project owner removed agents on 2026-12-23. Stored agent records and version notes are left unused and are not deleted. One `a-fullstack` record is still seeded on an empty database: starting work is refused when no usable record is stored, and only its id and active and draft flags are read. Playbooks carry `agentId` only if stored before the removal.

### DocumentationNode

Represents a node in the cascading wiki (Project or Service level).

**Fields:**

* `id`: Unique identifier.
* `projectId`: FK Project.
* `serviceRepositoryId`: FK ServiceRepository (nullable, if null implies Project level).
* `title`: Document title.
* `content`: Markdown content.
* `path`: File path in the wiki structure.
* `isReadOnly`: Boolean (always true for AI-generated).
* `generatedBySessionId`: FK Session.
* `createdAt`: Timestamp.
* `updatedAt`: Timestamp.

**Relationships:**

* Belongs to `Project`.
* Belongs to `ServiceRepository` (optional).
* Belongs to `Session`.

### ImprovementTask

Represents a task generated by the Self-Reflection Agent.

**Fields:**

* `id`: Unique identifier.
* `sourceSessionId`: FK Session.
* `type`: Enum (`scaffolding_update`, `application_update`).
* `description`: Text description of the suggested change.
* `targetAgentId`: stored only by tasks from before agents were removed.
* `codeDiff`: Text/JSON of proposed code changes (if type is application_update).
* `status`: Enum (`queued`, `testing`, `approved`, `deployed`, `rejected`).
* `createdAt`: Timestamp.
* `updatedAt`: Timestamp.

**Relationships:**

* Belongs to `Session`.

## Backend Logic

### Developer Profile

Each project may have one developer profile, shown and edited on the playbooks area (`/playbooks/developer-profile`) by administrators and power users with access to the project.

* **Content**: the allowed languages, each with file names (an extension such as `*.ts`, or an exact name) and rules; and a setting for files that match no language (`Note only`, `Report` or `Enforce`; a new profile starts at `Enforce`). A rule is text with a mode, `Report` or `Enforce`, and may name one check the app already runs (type check, tests or lint). Nothing from a profile is run. A rule without a check cannot be enforced and shows as "Not checked".
* **Versions**: every save is a new version with its author and note; a save made from an outdated version is refused. Only administrators may loosen a profile. A loosening is recorded in the activity list and listed in the daily digest (an inbox item where the project has no enabled orchestrator). Saved lines that name a safety topic are refused. Deleting a project deletes its profile and history.
* **Prompts**: the saved profile is part of the plan and execution prompts. It only adds limits.
* **Finished work**: only the files the session added or changed are checked (a renamed file under its new name, deleted files not at all). Report findings never block. Work that does not meet an enforced item goes back to the agent a limited number of times, then a person is asked; it is never accepted automatically. Acceptance decisions, the activity list and the daily digest tell a language and a rule by position, not by name or text. If the profile or the changed files cannot be read and something may be enforced, a person is asked.

### Routing and Access Control

* **Global Route Guard**: The application enforces role-based access control for specific routes.
  * Routes under `/admin` are restricted to users with the `admin` role.
  * Routes for `/improvement-pipeline` are restricted to users with `power_user` or `admin` roles. The same rule is kept for the removed `/agents` path.
  * If a user attempts to access a restricted route without permission, the system redirects them to the Dashboard and displays a "Access Denied" error toast.
  * Unauthenticated users are always redirected to the Login screen.
* **Project Scope Access**: When accessing a project-specific route (e.g., `/project/:id`), the system verifies that the user has membership or access rights to that specific project. If not, they are redirected to the Project List with an error message.

### Session Hooks and Pipeline

* **Session End Hook**: When a `Session` entity transitions its status to `completed` or `failed`, the backend automatically triggers the reflection hook.
  * It runs at most once per session, on a cheaper model with a per-run spend cap. Completed sessions with very little recorded work are marked `skipped`, and so are completed sessions whose records show that they finished in one developer turn and were never sent back. When the records are unclear, the reflection runs. A failed reflection can be retried by a person.
  * Before tasks are dispatched, duplicates are merged and likely already-fixed tasks are held until a person chooses to close or keep them.
  * The system sends the predefined reflection prompt to Claude in a new conversation, with a bounded, redacted summary of the session taken from the app's records. It never continues the session's own conversation.
  * The response is stored in the `reflectionData` field and piped to the Improvement Pipeline service to generate `ImprovementTask` records.

### Agent Validation (removed)

The project owner removed agents on 2026-12-23; there is no "Run Test Suite" and nothing replaces it. Starting work (a session, a plan, a playbook or owner run, a playbook save or install) is refused with a sentence when the stored setup record is missing or switched off; an operator restores it.

### Log File Access

* **Secure Log Retrieval**: Accessing the raw log file (via `logFilePath`) requires authentication and authorization.
  * The endpoint serving the file verifies the user's session and their role (`power_user` or `admin`).
  * It also verifies that the user has access to the project associated with the session.

## Frontend

#### Main Navigation

* Recursive Factory logo.
* Navigation items: Dashboard, Projects, Investigations, Improvement Pipeline (Power Users/Admin only), Admin (Admin only).
* User profile dropdown: Profile, Settings, Sign Out.

#### Project Sub-Navigation

* Visible when a specific Project is active.
* Items: Overview, Sessions, Repositories, Documentation.

#### Global Footer

* Copyright information.
* Status indicator (e.g., "Factory Operational").

### LoginScreen

Summary: The entry point for the application where users authenticate via GitHub OAuth to access their workspace.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Displays the application logo, title, a brief description, and the primary "Login with GitHub" button.

#### Contents

Authenticates the user via OAuth.

**Content Hierarchy:**

* Application Title and Logo.
* "Login with GitHub" button (primary OAuth trigger).
* Brief description of the application.

**Interactions:**

* Clicking the login button redirects to the OAuth provider.
* Upon successful callback, user is redirected to the Dashboard.

### DashboardScreen

Summary: Provides a high-level overview of system health, active projects, running sessions, and recent investigations for quick navigation.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Shows the welcome message, active project count, a list of currently running sessions, recent investigations, and a quick link to create a new project.

#### Contents

High-level overview of system status and recent activity.

**Content Hierarchy:**

* Welcome message with User's name.
* "Active Projects" summary count.
* "Running Sessions" list of executing sessions, with status (Executing, or Stalled when no agent process is running).
* "Recent Investigations" list.
* Quick link to "Create New Project".

**Interactions:**

* Clicking a project name navigates to the Project Overview.
* Clicking a session navigates to the Session Runner.

### ProjectListScreen

Summary: Displays a grid or list of all available projects with options to create new ones via a modal dialog.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Displays the list of projects with their details (name, description, status, activity) and the "Create New Project" button.
ID: createProjectModal | Create Project Modal Open | The "Create Project Modal" is overlaid on the screen, containing inputs for project name, description, GitHub organization selection, and a permissions checkbox.

#### Contents

Lists all projects the user has access to.

**Content Hierarchy:**

* "Create New Project" button.
* List/Grid of projects:
  * Project Name.
  * Description.
  * Status (Active/Archived).
  * Last Activity timestamp.
  * Link to Parent Repository.

**Interactions:**

* Clicking "Create New Project" opens the Create Project Modal.
* Clicking a project card navigates to the Project Overview.

#### Create Project Modal

Modal form to initialize a new project.

**Content Hierarchy:**

* Input: Project Name.
* Input: Project Description.
* Dropdown: GitHub Account/Organization selection.
* Checkbox: Grant Repository Permissions (required).
* Actions: Cancel, Create Project.

**Interactions:**

* Validation ensures all fields are filled.
* On submit, system validates GitHub connection and creates the project record.
* Success message redirects to the new Project Overview.

### ProjectOverviewScreen

Summary: The main hub for a specific project, displaying key stats, recent activity, and primary actions for starting sessions or investigations.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Shows the project header, key statistics (repos, sessions, success rate), action buttons, and lists of recent sessions and documentation updates.

#### Contents

Main dashboard for a specific project.

**Content Hierarchy:**

* Breadcrumb navigation (Dashboard > Project Name).
* Project Header: Name, Description, Settings gear icon.
* Stats Row: Total Repositories, Total Sessions, Success Rate.
* "Start New Session" primary action button.
* "Start Investigation" secondary action button.
* Recent Sessions list (Top 5).
* Recent Documentation Updates list.

**Interactions:**

* Clicking "Start New Session" navigates to the Session Creator.
* Clicking "Start Investigation" navigates to the Investigation View.
* Clicking Settings opens Project Settings (API keys, etc.).

### SessionCreatorScreen

Summary: Allows users to configure a new development session by providing a prompt and setting context.

Preview size: 1920x1080

The project owner removed agents on 2026-12-23, so there is no agent selection. The mockup `screens/SessionCreatorScreen.tsx` still draws it and is kept as a design record.

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Displays the prompt input area filled with text, context options, and an enabled "Start Session" button.
ID: noAgentSelected | Setup record missing | A message says the stored setup record is missing or switched off, and "Start Session" is disabled.

#### Contents

Interface to start a new development session.

**Content Hierarchy:**

* Breadcrumb navigation.
* Prompt Input Area: Large text area for the initial prompt.
* Context Section: Option to link to previous Sessions or specific Repositories.
* Actions: Cancel, Start Session.

**Interactions:**

* The "Start Session" button is disabled while the stored setup record is missing or switched off.
* Clicking "Start Session" transitions the screen to the Session Runner.

### SessionRunnerScreen

Summary: The interactive terminal and chat interface where users monitor AI execution, refine requirements, approve plans, and view session results.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Refinement Mode | The session is in "Refining" status. The chat view shows a back-and-forth dialogue between the user and agent, and the text input area is visible for user responses.
ID: planApproval | Plan Approval | The agent has proposed a plan. The Approval Panel is visible in the chat view, summarizing actions (e.g., "Create 1 Repo"), with "Approve" and "Reject" buttons.
ID: executing | Executing Mode | The session is in "Executing" status. The main view shows terminal-style logs scrolling in real-time. The input area is hidden. No approval banner is present.
ID: completed | Session Completed | The session is in "Completed" status. A "Session Completed" banner is visible at the top. A link to "View Generated Documentation" is present in the header or banner.
ID: failed | Session Failed | The session is in "Failed" status. A "Session Failed" banner is visible at the top, displaying a summary of the error that occurred.

#### Contents

The core interface for monitoring the AI as it works. Supports the hybrid refinement and autonomous execution.

**Content Hierarchy:**

* Session Header: the word "Session", Session Status (Refining/Executing/Completed/Failed), Session ID.
  * Actions: "View Full Log" (Power User/Admin only) - Opens raw log file in new tab (access controlled).
  * **Completion/Failure Indicators**:
    * "Session Completed" Banner (appears on success).
    * Link to "View Generated Documentation" (appears on success).
    * "Session Failed" Banner with error summary (appears on failure).
* Main Chat/Log View:
  * User messages (Initial prompt, refinement answers).
  * Agent messages (Questions, Plan proposal, Status updates).
  * Terminal-style logs for code execution/file operations.
* Approval Panel (Contextual):
  * Appears when Agent proposes a Plan.
  * Displays summary of planned actions (e.g., "Create 1 Repo", "Modify 5 Files").
  * Actions: Approve, Reject.
* Input Area (Contextual):
  * Text input for user responses during refinement.
  * Send button.
  * (Hidden during autonomous execution unless user interrupts).

**Interactions:**

* During Refinement: User types in input area to answer Agent questions.
* On Plan Proposal: User must click "Approve" to proceed to Execution.
* During Execution: Log view auto-scrolls as Agent commits code. User can view real-time updates.
* On Completion: "Session Completed" banner appears. Link to generated documentation is provided.
* On Failure: "Session Failed" banner appears with a summary of the error.

### DocumentationWikiScreen

Summary: A read-only, split-view interface for browsing AI-generated documentation structured as a cascading wiki.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Displays the split view with the file tree sidebar on the left and the rendered Markdown content of a selected node on the right.

#### Contents

Read-only interface for the cascading documentation.

**Content Hierarchy:**

* Split View (Desktop):
  * Left Sidebar: Tree view of documentation (Project Root > Services > Modules).
  * Right Main Area: Rendered Markdown content.
* Header: Breadcrumbs showing current path.

**Interactions:**

* Clicking nodes in the tree updates the main view.
* No edit buttons are present (Strictly Read-Only).
* External links to specific code lines in GitHub (if referenced in markdown).

### AgentManagementScreen (removed)

The project owner removed agents on 2026-12-23. The page is gone from the app. `screens/AgentManagementScreen.tsx` stays as a design record unless the owner asks to remove it.

### InvestigationViewScreen

Summary: A tool for performing deep-dive code analysis queries across the project scope, displaying results with syntax highlighting and export capabilities.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Displays the investigation header, query input field, scope selector toggle, and an empty results area waiting for input.
ID: resultsLoaded | Results Loaded | The investigation has run. The results area is populated with a summary of findings and a list of affected files/services with syntax-highlighted code snippets.

#### Contents

Interface for deep-dive queries across the entire project.

**Content Hierarchy:**

* Header: "Investigation Mode".
* Input: Investigation Query (e.g., "Find all TODOs in the codebase").
* Scope Selector: Toggle between "Parent Repo Only" or "All Services".
* Results Area:
  * Summary of findings.
  * List of affected files/services with snippets.
* Actions: Start Investigation, Export Report, Close.

**Interactions:**

* User enters query and clicks "Start".
* System processes and streams results to the Results Area.
* Code snippets are syntax highlighted.
* File paths link to the actual file on GitHub.
* Clicking "Export Report" downloads the investigation results as a `.md` file.

### ImprovementPipelineQueueScreen

Summary: A queue view for Power Users to review, approve, or reject self-improvement tasks generated by the reflection pipeline.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Displays the filter tabs and the list of improvement tasks with their source, type, description, and status.
ID: detailViewExpanded | Detail View Expanded | A task is selected. The detail view is expanded or visible, showing the full reflection text, proposed changes, and "Approve"/"Reject" action buttons.

#### Contents

View suggestions from the self-reflection agents.

**Content Hierarchy:**

* Filter Tabs: All, Queued, Testing, Deployed.
* List of Improvement Tasks:
  * Source Session ID.
  * Type (Scaffolding vs Code).
  * Description of change.
  * Status Badge.
* Detail View (on click):
  * Full reflection text ("What went well...").
  * Proposed diff or prompt change.
  * Actions, only where the task's state allows them (the server refuses the rest with a sentence):
    * Approve Manual Deployment and Reject: a queued task that is not being planned, an approved task with no session, or a testing task with no session or one whose record is gone.
    * Requeue: a rejected task that was merged into another or closed as already fixed.
    * Otherwise one sentence says why (being planned, being worked on in a session, already deployed, rejected, state unreadable); a task in a session links to it for members of the project. Auto-verified and playbook update tasks have neither button.

**Interactions:**

* Tasks marked as "Auto-Verified" move to Deployed automatically.
* Tasks requiring manual oversight wait for Power User input.
* User clicks Approve/Reject to clear the queue.

### AdminDashboardScreen

Summary: The administrative control center for managing user accounts, roles, and global system settings.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: userManagement | User Management Tab | Displays the User Management tab content, including the user list, invite button, and per-user actions.
ID: systemSettings | System Settings Tab | Displays the System Settings tab content, including form fields for AI models, storage paths, and GitHub settings.
ID: inviteUserModal | Invite User Modal Open | The "Invite User Modal" is overlaid, containing the email input, role dropdown, and send invite action.
ID: editUserRoleModal | Edit User Role Modal Open | The "Edit User Role Modal" is overlaid, showing the user's email and a dropdown to change their role.

#### Contents

Interface for Administrators to manage users and system settings.

**Content Hierarchy:**

* Tabs: User Management, System Settings.
* **User Management Tab:**
  * "Invite User" button.
  * List of Users: Email, Role, Status (Active/Inactive), Created At.
  * Actions per user: Edit Role, Deactivate.
* **System Settings Tab:**
  * Form fields: Storage Path Configuration, GitHub App Settings. (Models are set per role under Playbooks, "Models and Effort".)
  * "Save Settings" button.

**Interactions:**

* Clicking "Invite User" opens a modal to enter email and select role.
* Saving settings displays a Success or Error toast message.
* Clicking "Edit Role" opens the Edit User Role Modal.

#### Invite User Modal

Modal to invite a new user to the system.

**Content Hierarchy:**

* Input: User Email.
* Dropdown: Role Selection (Standard, Power User, Admin).
* Actions: Cancel, Send Invite.

**Interactions:**

* System validates email format.
* On success, displays a "User Invited" success toast and closes modal.
* On failure, displays error message.

#### Edit User Role Modal

Modal to change an existing user's role.

**Content Hierarchy:**

* Display: User Email (read-only).
* Dropdown: Role Selection.
* Actions: Cancel, Save.

**Interactions:**

* On save, updates the user's role.
* Displays a "Role Updated" success toast.

### ProjectSessionsListScreen

Summary: A filtered list view of all sessions within a project, allowing users to track history and drill down into specific session details.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Displays the full list of sessions for the project with default filters applied (likely showing all statuses).

#### Contents

Lists all sessions associated with a specific project.

**Content Hierarchy:**

* Breadcrumb navigation (Dashboard > Project Name > Sessions).
* Filters: Status (All, Executing, Completed, Failed), Type.
* List of Sessions:
  * Session ID.
  * Type (Feature, Bug Fix, etc.).
  * Status Badge.
  * Start Time / End Time.
  * Initial Prompt snippet.

**Interactions:**

* Clicking a row navigates to the Session Runner for that session.
* Filters update the list in real-time.

### RepositoryListScreen

Summary: Displays a grid or list of all service repositories linked to the project, providing quick access to details and external GitHub links.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: default | Default | Displays the list of repositories with their names, statuses, external links, and last updated timestamps.

#### Contents

Lists all service repositories associated with a specific project.

**Content Hierarchy:**

* Breadcrumb navigation (Dashboard > Project Name > Repositories).
* Header: "Repositories".
* List/Grid of Repositories:
  * Repository Name.
  * Status (Active, Deprecated).
  * GitHub URL (external link icon).
  * Last Updated timestamp.

**Interactions:**

* Clicking a Repository Name navigates to the Service Repository Detail.
* Clicking the GitHub URL opens the repository in a new tab.

### ServiceRepositoryDetailScreen

Summary: Detailed view of a specific service repository showing stats, description, and a history of sessions that modified it.

Preview size: 1920x1080

#### Preview states

State | Name | Description
------|------|--------------------------------
ID: overview | Overview Tab | Displays the Overview tab content, including the repository description and file/code statistics.
ID: sessions | Sessions Tab | Displays the Sessions tab content, listing all session touchpoints with their IDs, dates, and change summaries.

#### Contents

Detailed view of a specific service repository, including its history.

**Content Hierarchy:**

* Breadcrumb navigation (Dashboard > Project Name > Repositories > Repo Name).
* Header: Repo Name, GitHub URL (external link), Status.
* Tabs: Overview, Sessions.
* **Overview Tab:**
  * Description (if any).
  * Stats: File count, Lines of code, Last Commit.
* **Sessions Tab:**
  * List of sessions that touched this repository (linked via `SessionTouchpoint`).
  * Columns: Session ID, Date, Summary of changes.

**Interactions:**

* Clicking the GitHub URL opens the repository in a new tab.
* Clicking a Session ID in the Sessions tab navigates to the Session Runner.