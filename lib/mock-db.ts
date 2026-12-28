import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { SETUP_RECORD_MESSAGE } from "@/lib/setup-record";
import { ALL_PROJECTS, emitDispatchEvent } from "@/lib/dispatch/events";
import {
  addOrSyncSubmodule,
  cloneOrUpdateParentRepository,
  commitAndPushParent,
  ensureProjectRuntimeLayout,
  migrateLegacySubmodulePaths,
  removeSubmoduleAndCommitParent,
  pushSessionBranch,
  resetParentWorkingTree
} from "@/lib/git-runtime";
import type { GitRuntimeMode, RuntimeFailure, RuntimeResult } from "@/lib/git-runtime";
import { deleteDerivedRecordsForProject, deleteDerivedRecordsForRepository } from "@/lib/git-derived-records";
import { isAppWrittenPath } from "@/lib/records/app-written";
import { describeDocChange } from "@/lib/playbooks/doc-change";
import { PUSH_BRANCH_MOVED, removeGitMirrors, type GitHubRepository } from "@/lib/git-network";
import { NOT_CHECKED_YET, publishRefusal } from "@/lib/must-ask/publish";

import { demoNow, seededIso } from "@/lib/demo-seed";
import { getDb } from "@/lib/db/connection";
import { isSafeRelativePath, makeProjectDirectory, ProjectFileError, writeProjectFile } from "@/lib/project-files";
import { applyProjectOwnership, ensureProjectUnixIdentity, setSealedProjectCheck } from "@/lib/project-user-runtime";
import { deploymentPathOverrides, resolveRuntimeDataRoot, resolveSourceCodeRoot, resolveUserHomeRoot } from "@/lib/runtime-paths";
import { decryptSecret, encryptSecret, type EncryptedSecret } from "@/lib/security/secrets";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { REDACTED } from "@/lib/logging/redaction-patterns";
import { allowedMustAsk } from "@/lib/must-ask/answers";
import upgradeLosses from "@/lib/must-ask/upgrade-losses.json";
import { lossesFingerprint } from "@/lib/must-ask/upgrade-losses";
import { backUpBeforeUpgrade, guardUpgradeStep } from "@/lib/must-ask/upgrade-guard";
import { mayBeCut, withoutNumbers } from "@/lib/notices/same-condition";
import { inQuotes, redactLines, redactText } from "@/lib/playbooks/text";
import { DEFAULT_ROLE_MODEL, modelChoiceErrors } from "@/lib/claude/models";
import { NEW_PLAYBOOK_COSTS, normalizeCollectors, validatePlaybookInput } from "@/lib/playbooks/validation";
import type { PlaybookInput } from "@/lib/playbooks/validation";
import { changedConfigFields, sameConfig, snapshotPlaybook } from "@/lib/playbooks/snapshot";
import { presetRules, proposalRaisesSpend } from "@/lib/autonomy/policy";
import { decodeCursor, encodeCursor, likePattern, nextDay, pageSize } from "@/lib/list-query";
import type { Cursor, ListFilters, Page, PageRequest } from "@/lib/list-query";
import type { ListScope } from "@/lib/list-scope";
import { MAX_STEPS } from "@/lib/workflows/limits";
import { ancestorsOf } from "@/lib/workflows/validate";
import type { StepDefinition, ThreadMessage, WorkflowDefinition, WorkflowRun, WorkflowVersion } from "@/lib/workflows/types";
import { defaultSessionBranch, removeProjectWorktrees } from "@/lib/git-worktrees";
import {
  DEFAULT_BACKGROUND_JOB_CAP,
  DEFAULT_GLOBAL_MAX_PARALLEL_SESSIONS,
  DEFAULT_MAX_PARALLEL_SESSIONS,
  DEFAULT_PLAN_LANE_SIZE,
  normalizeLimit
} from "@/lib/parallel/limits";
import { TEAM_MANAGER_KEYS, TEAM_MANAGER_TEMPLATE_KEY } from "@/lib/team-manager/gates";
import { FACTORY_ONLY_OWNER_TEMPLATE_KEYS, OWNER_TEMPLATES, QUALITY_MANAGER_TEMPLATE_KEY, UX_DESIGNER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import { detectOwnershipOverlap, matchesAny, MAX_PATTERNS, parsePatterns } from "@/lib/playbooks/ownership";
import { PLAYBOOK_TEMPLATES, TEMPLATE_AGENT_ID, TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import { MODEL_ROLES } from "@/lib/types";
import type {
  ActorKind,
  Agent,
  AttentionItem,
  AttentionVersion,
  NoticeEvent,
  ChangeVersion,
  ClaudeUsageRecord,
  ReflectionRun,
  ClaudeUsageSource,
  ClaudeTokenUsage,
  Feedback,
  FeedbackStatus,
  OwnersChatMessage,
  Playbook,
  PlaybookChange,
  PlaybookConfigSnapshot,
  PlaybookProposal,
  PlaybookVersion,
  DeveloperProfile,
  DeveloperProfileContent,
  DeveloperProfileVersion,
  AcceptedInstructions,
  InstructionProposal,
  ProposalGrade,
  ReferenceExample,
  PlaybookRun,
  PlaybookRunStatus,
  ProjectCleanup,
  DocumentationNode,
  GithubAuthorization,
  AgentTurnState,
  AutopilotAuditEntry,
  DecisionAction,
  DecisionRecord,
  DecisionRule,
  ImprovementTask,
  InterventionPolicy,
  Investigation,
  InvestigationResultItem,
  ParentRepository,
  Project,
  ProjectCheckout,
  ProjectMember,
  ProjectRepository,
  ProjectSettings,
  RepositoryGeneratedFile,
  ServiceRepository,
  Session,
  HeldFiles,
  SessionBranchPushRecord,
  SessionTouchpoint,
  SystemSettings,
  User,
  UserRole,
  ModelChoice,
  ModelRole,
  PlaybookEffort,
  RoleModelSetting
} from "@/lib/types";
import { MAX_ATTENTION_VERSION_CHARS, type DelegateProposal } from "@/lib/types";
import { allowedTaskActions } from "@/lib/improvement-actions";

import { emitWorkflowSignal } from "@/lib/workflows/signals";

const now = demoNow();
const defaultGithubScopes = ["repo", "workflow"];
const defaultGithubOrganizations = ["recursive-factory", "team-infra", "platform-labs"];

const TYPE_USER = "user";
const TYPE_PROJECT = "project";
const TYPE_PROJECT_MEMBER = "project_member";
const TYPE_AGENT = "agent";
const TYPE_SESSION = "session";
const TYPE_IMPROVEMENT_TASK = "improvement_task";
const TYPE_SERVICE_REPOSITORY = "service_repository";
const TYPE_PARENT_REPOSITORY = "parent_repository";
const TYPE_SESSION_TOUCHPOINT = "session_touchpoint";
const TYPE_DOCUMENTATION_NODE = "documentation_node";
const TYPE_PROJECT_SETTINGS = "project_settings";
const TYPE_GITHUB_AUTH = "github_authorization";
const TYPE_GITHUB_ORG = "github_org";
const TYPE_GITHUB_REMOTE_REPO = "github_remote_repo";
const TYPE_SYSTEM_SETTINGS = "system_settings";
const TYPE_REPOSITORY_GENERATED_FILE = "repository_generated_file";
const TYPE_INVESTIGATION = "investigation";
const TYPE_PLAYBOOK = "playbook";
const TYPE_PLAYBOOK_RUN = "playbook_run";
const TYPE_ATTENTION_ITEM = "attention_item";
const TYPE_CLAUDE_USAGE = "claude_usage";
const TYPE_PLAYBOOK_VERSION = "playbook_version";
const TYPE_PLAYBOOK_PROPOSAL = "playbook_proposal";
const TYPE_INSTRUCTION_PROPOSAL = "instruction_proposal";
const TYPE_REFERENCE_EXAMPLE = "reference_example";
const TYPE_DEVELOPER_PROFILE = "developer_profile";
const TYPE_DEVELOPER_PROFILE_VERSION = "developer_profile_version";
const TYPE_FEEDBACK = "feedback";
const TYPE_INTERVENTION_POLICY = "intervention_policy";
const TYPE_AUTOPILOT_AUDIT = "autopilot_audit";
const TYPE_AUTOPILOT_COUNTER = "autopilot_counter";
const TYPE_DECISION_RULE = "decision_rule";
const METADATA_DATA_SCHEMA_VERSION = "data_schema_version";

export const CURRENT_DATA_SCHEMA_VERSION = "35";
const logger = getLogger("mock-db");

/** The operator's account: an AI that runs the factory for the project owner. Nobody can sign in to it. */
export const OPERATOR_USER_ID = "u-operator";
const OPERATOR_EMAIL = "operator@account.invalid";

interface GithubRemoteRepository {
  id: string;
  githubOrg: string;
  githubRepoName: string;
  githubUrl: string;
  createdByUserId: string;
  createdAt: string;
}

interface GithubAppCredentials {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
}

type DeleteRemoteRepositoryResult = { ok: true } | { ok: false; error: "github_api_failure"; errorDescription: string };

type GithubInitError = "github_not_connected" | "repository_exists" | "storage_failure" | "github_api_failure" | "git_failure";

function defaultStoragePath(): string {
  return resolveSourceCodeRoot();
}

function defaultRuntimeDataRoot(): string {
  return resolveRuntimeDataRoot();
}

function defaultUserHomeRoot(): string {
  return resolveUserHomeRoot();
}

function envFlag(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }
  return !["0", "false", "no", "off"].includes(raw.trim().toLowerCase());
}

function defaultSchedulerTimezone(): string {
  return process.env.RF_SCHEDULER_TIMEZONE?.trim() || "UTC";
}

function normalizeSystemSettings(settings: Partial<SystemSettings> | undefined): SystemSettings {
  const pinned = deploymentPathOverrides();
  const sourceCodeRoot = pinned.sourceCodeRoot || settings?.sourceCodeRoot || settings?.storagePath || defaultStoragePath();
  return {
    storagePath: sourceCodeRoot,
    sourceCodeRoot,
    runtimeDataRoot: pinned.runtimeDataRoot || settings?.runtimeDataRoot || defaultRuntimeDataRoot(),
    userHomeRoot: pinned.userHomeRoot || settings?.userHomeRoot || defaultUserHomeRoot(),
    schedulerTimezone: settings?.schedulerTimezone || defaultSchedulerTimezone(),
    schedulerEnabled: settings?.schedulerEnabled ?? envFlag("RF_SCHEDULER_ENABLED", true),
    claudeAutoUpdateEnabled: settings?.claudeAutoUpdateEnabled ?? envFlag("RF_CLAUDE_AUTO_UPDATE_ENABLED", true),
    claudeAutoUpdateSchedule: "daily_midnight",
    sessionPermissionMode: settings?.sessionPermissionMode === "manual" ? "manual" : "auto",
    githubAppSettings: settings?.githubAppSettings || "recursive-factory-app",
    feedbackSampleRate: clampNumber(settings?.feedbackSampleRate, 0, 1, 0.25),
    feedbackCooldownMinutes: clampNumber(settings?.feedbackCooldownMinutes, 0, 24 * 60, 30),
    globalMaxParallelSessions: normalizeLimit(settings?.globalMaxParallelSessions, DEFAULT_GLOBAL_MAX_PARALLEL_SESSIONS),
    backgroundJobCap: normalizeLimit(settings?.backgroundJobCap, DEFAULT_BACKGROUND_JOB_CAP),
    planLaneSize: normalizeLimit(settings?.planLaneSize, DEFAULT_PLAN_LANE_SIZE),
    updatedAt: settings?.updatedAt || new Date().toISOString()
  };
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

function db() {
  return getDb();
}

function initializeSchema(): void {
  const database = db();
  database.exec(`
    CREATE TABLE IF NOT EXISTS records (
      type TEXT NOT NULL,
      id TEXT NOT NULL,
      json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (type, id)
    );

    CREATE INDEX IF NOT EXISTS idx_records_type ON records(type);

    CREATE TABLE IF NOT EXISTS secure_settings (
      setting_key TEXT PRIMARY KEY,
      ciphertext TEXT NOT NULL,
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      version INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS repositories (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      repository_type TEXT NOT NULL CHECK(repository_type IN ('parent', 'module')),
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      github_org TEXT NOT NULL,
      github_repo_name TEXT NOT NULL,
      github_repo_id TEXT NOT NULL,
      github_url TEXT NOT NULL,
      default_branch TEXT NOT NULL DEFAULT 'main',
      submodule_path TEXT,
      status TEXT NOT NULL,
      file_count INTEGER NOT NULL DEFAULT 0,
      lines_of_code INTEGER NOT NULL DEFAULT 0,
      last_commit TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_repositories_project_type_repo_name
      ON repositories(project_id, repository_type, github_repo_name);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_repositories_project_parent_unique
      ON repositories(project_id, repository_type)
      WHERE repository_type = 'parent';
    CREATE INDEX IF NOT EXISTS idx_repositories_project_type
      ON repositories(project_id, repository_type);

    CREATE TABLE IF NOT EXISTS claude_runtime_sessions (
      runtime_session_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      app_session_id TEXT NOT NULL,
      tab_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'detached', 'ended', 'expired')),
      started INTEGER NOT NULL DEFAULT 0,
      claude_session_id TEXT,
      auth_mode TEXT,
      cwd TEXT NOT NULL,
      snapshot_dir TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_activity_at TEXT NOT NULL,
      host_owned INTEGER NOT NULL DEFAULT 0,
      host_state TEXT,
      host_last_offset INTEGER NOT NULL DEFAULT 0,
      paused_at TEXT
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_claude_runtime_sessions_composite
      ON claude_runtime_sessions(user_id, project_id, app_session_id, tab_id);
    CREATE INDEX IF NOT EXISTS idx_claude_runtime_sessions_status_activity
      ON claude_runtime_sessions(status, last_activity_at);

    CREATE TABLE IF NOT EXISTS claude_permission_requests (
      runtime_session_id TEXT NOT NULL,
      tool_use_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      input_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (runtime_session_id, tool_use_id)
    );

    CREATE INDEX IF NOT EXISTS idx_claude_permission_requests_runtime
      ON claude_permission_requests(runtime_session_id);

    CREATE TABLE IF NOT EXISTS scheduled_jobs (
      job_key TEXT PRIMARY KEY,
      enabled INTEGER NOT NULL,
      schedule_kind TEXT NOT NULL,
      timezone TEXT NOT NULL,
      last_run_at TEXT,
      next_run_at TEXT,
      last_status TEXT,
      last_error TEXT,
      updated_at TEXT NOT NULL
    );
    -- cron_expression is added by ensureScheduledJobColumns() so existing databases get it too.

    CREATE TABLE IF NOT EXISTS job_runs (
      id TEXT PRIMARY KEY,
      job_key TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      output TEXT,
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_job_runs_job_started
      ON job_runs(job_key, started_at DESC);

    CREATE TABLE IF NOT EXISTS scheduler_locks (
      lock_key TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
}

/** Guarded migration: scheduled_jobs gained a cron expression for playbook jobs. */
function ensureScheduledJobColumns(): void {
  const columns = db().prepare("PRAGMA table_info(scheduled_jobs)").all() as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "cron_expression")) {
    db().exec("ALTER TABLE scheduled_jobs ADD COLUMN cron_expression TEXT");
  }
}

function ensureMetadataTableExists(): void {
  db().exec(`
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password: string, passwordHash: string): boolean {
  const [algorithm, salt, hash] = passwordHash.split(":");
  if (algorithm !== "scrypt" || !salt || !hash) {
    return false;
  }
  const expected = Buffer.from(hash, "hex");
  const computed = scryptSync(password, salt, 64);
  if (expected.length !== computed.length) {
    return false;
  }
  return timingSafeEqual(expected, computed);
}

function githubAuthorizationKey(userId: string, githubOrg: string): string {
  return `${userId}:${githubOrg}`;
}

function githubOrganizationKey(userId: string, githubOrg: string): string {
  return `${userId}:${githubOrg}`;
}

function githubRepositoryKey(githubOrg: string, githubRepoName: string): string {
  return `${githubOrg}/${githubRepoName}`;
}

function buildGuideContent(project: Project, repositories: ServiceRepository[]): string {
  const moduleSection =
    repositories.length === 0
      ? "- No module repositories are linked yet."
      : repositories.map((repo) => `- \`${repo.submodulePath}\` -> \`${repo.name}\`: ${repo.description}`).join("\n");

  return [
    `# ${project.name} Parent Repository`,
    "",
    "This repository is the project entrypoint used for cross-repository analysis and checkout.",
    "",
    "## Submodules",
    moduleSection,
    "",
    "## Agent Workflow",
    "- Clone the parent repository first.",
    "- Initialize and update submodules to get the full project tree.",
    "- Use module repositories for service-specific changes and keep parent metadata synchronized."
  ].join("\n");
}

function summarizePrompt(prompt: string): string {
  const normalized = prompt.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "No kickoff details were provided.";
  }
  if (normalized.length <= 220) {
    return normalized;
  }
  return `${normalized.slice(0, 217)}...`;
}

function buildInitializationGeneratedFiles(input: {
  project: Project;
  repository: ServiceRepository;
  prompt: string;
  generatedAt: string;
}): RepositoryGeneratedFile[] {
  const promptSummary = summarizePrompt(input.prompt);
  const header = `Generated by initialization mock on ${input.generatedAt}.`;

  const claudeContent = [
    `# CLAUDE.md`,
    "",
    `Project: ${input.project.name} (${input.project.id})`,
    `Repository: ${input.repository.name}`,
    "",
    "## Project Intent",
    promptSummary,
    "",
    "## Assistant Behavior",
    "- Clarify scope before implementation.",
    "- Prefer minimal safe changes and deterministic outputs.",
    "- Keep generated docs aligned with repository structure.",
    "",
    header
  ].join("\n");

  const agentsContent = [
    `# AGENTS.md`,
    "",
    `Project: ${input.project.name} (${input.project.id})`,
    `Repository: ${input.repository.name}`,
    "",
    "## Goals",
    "- Implement the project described in the kickoff conversation.",
    "- Keep module boundaries explicit and test changes incrementally.",
    "",
    "## Constraints",
    "- Maintain compatibility with existing parent repository workflows.",
    "- Record implementation decisions in markdown artifacts.",
    "",
    "## Kickoff Summary",
    promptSummary,
    "",
    header
  ].join("\n");

  const implementationPlanContent = [
    `# implementation_plan.md`,
    "",
    `Project: ${input.project.name} (${input.project.id})`,
    `Repository: ${input.repository.name}`,
    "",
    "## Phase 1 - Foundation",
    "- [ ] Define repository structure and initial modules",
    "- [ ] Add baseline tests and tooling",
    "",
    "## Phase 2 - Core Delivery",
    "- [ ] Implement primary user flows from kickoff scope",
    "- [ ] Add integration coverage for critical paths",
    "",
    "## Phase 3 - Hardening",
    "- [ ] Document operational workflows",
    "- [ ] Validate edge cases and failure recovery",
    "",
    "## Kickoff Context",
    promptSummary,
    "",
    header
  ].join("\n");

  const files: Array<{ path: string; content: string }> = [
    { path: "CLAUDE.md", content: claudeContent },
    { path: "AGENTS.md", content: agentsContent },
    { path: "implementation_plan.md", content: implementationPlanContent }
  ];

  return files.map((file, index) => ({
    id: `rgf-${input.repository.id}-${index + 1}`,
    projectId: input.project.id,
    repositoryId: input.repository.id,
    path: file.path,
    content: file.content,
    source: "initialization",
    generatedAt: input.generatedAt
  }));
}

// --- Pending cleanups of deleted projects (lib/project-cleanup.ts) ---

const cleanupKey = (projectId: string) => `project_cleanup:${projectId}`;

export function getProjectCleanup(projectId: string): ProjectCleanup | undefined {
  const stored = getMetadata(cleanupKey(projectId));
  return stored ? (JSON.parse(stored) as ProjectCleanup) : undefined;
}

export function saveProjectCleanup(cleanup: ProjectCleanup): void {
  setMetadata(cleanupKey(cleanup.projectId), JSON.stringify(cleanup));
}

export function deleteProjectCleanup(projectId: string): void {
  deleteMetadata(cleanupKey(projectId));
}

export function listProjectCleanups(): ProjectCleanup[] {
  // ':' + 1 is ';', so the range is exactly the keys that start with "project_cleanup:".
  const rows = db().prepare("SELECT value FROM metadata WHERE key >= ? AND key < ? ORDER BY key").all("project_cleanup:", "project_cleanup;") as Array<{ value: string }>;
  return rows.map((row) => JSON.parse(row.value) as ProjectCleanup);
}

/** Metadata key of a project's latest CI results (lib/ci-watch/state.ts); deleted with the project. */
export const ciStateKey = (projectId: string) => `ci_state:${projectId}`;

/** Metadata key of a project's recorded test results (lib/playbooks/test-reruns.ts); deleted with the project. */
export const testRerunsKey = (projectId: string) => `test_reruns:${projectId}`;
/** Holds the end time of the session's last turn whose finished-work check timed out. */
export const checkTimeoutKey = (sessionId: string) => `check_timeout:${sessionId}`;
/** The owners' last counted reviews of a session's finished work (lib/playbooks/review-reuse.ts); deleted with the project. */
export const ownerReviewsKey = (sessionId: string) => `owner_reviews:${sessionId}`;
/** The Team Manager's record of one project (lib/team-manager/store.ts). */
export const teamManagerStateKey = (projectId: string) => `team_manager_state:${projectId}`;

/** Metadata key of a project's "hold new tasks" switch (lib/dispatch/pause.ts); deleted with the project. */
export const newTaskHoldKey = (projectId: string) => `new_tasks_held:${projectId}`;
/** The holds its queued tasks had before that switch was written on each of them for a rollback; deleted with the project. */
export const holdsBeforeRollbackKey = (projectId: string) => `holds_before_rollback:${projectId}`;

/** Metadata key of how many tasks the owners' own reviews filed today (lib/playbooks/filing-cap.ts); deleted with the project. */
export const ownerTasksFiledKey = (projectId: string) => `owner_tasks_filed:${projectId}`;
/** The owners' findings that got no task because of a limit (lib/playbooks/filing-cap.ts); deleted with the project. */
export const ownerFindingsLeftKey = (projectId: string) => `owner_findings_left:${projectId}`;

/** Metadata key of the commit the app's last integration merge left rf/integration at (lib/autonomy/acceptance-carry.ts). */
export const integrationHeadKey = (projectId: string) => `integration_head:${projectId}`;
/**
 * Metadata key of the move of rf/integration the app is about to make (lib/integration.ts, `MergeIntent`): written before
 * the move, emptied once the session is recorded as merged or the move failed, or once its move is kept
 * (`integrationKeptIntentsKey`) or dropped at the next run; deleted with the project.
 */
export const integrationIntentKey = (projectId: string) => `integration_intent:${projectId}`;
/**
 * Metadata key of the moves the app saved and found not on rf/integration when it looked (lib/integration.ts,
 * `resumeInterruptedMerge`): a JSON list, kept so that the merge is recorded if its commit comes back on the branch;
 * an entry goes once it is recorded or its session is gone; deleted with the project.
 */
export const integrationKeptIntentsKey = (projectId: string) => `integration_intents_kept:${projectId}`;

/** The app's moves of the default branch (lib/auto-update/main-move.ts): its last attempt, its intent before the push and its last moves. */
export const mainMoveKey = (projectId: string) => `main_move:${projectId}`;
/** Written by earlier versions only (the operator's record of its own commits, no longer read): deleted with the project. */
export const mainMoveRecordedKey = (projectId: string) => `main_move_recorded:${projectId}`;

/** Metadata key of the carried acceptances a daily digest has listed (lib/autonomy/skipped-questions.ts). */
export const carriedDigestKey = (projectId: string) => `carried_acceptance_digest:${projectId}`;
/** The day the door to main last asked about waiting work, and the undos the owner asked for (lib/must-ask/main-door.ts). */
export const mainDoorDayKey = (projectId: string) => `must-ask:main-door-day:${projectId}`;
export const mainDoorRevertsKey = (projectId: string) => `must-ask:reverts:${projectId}`;
/** The day a person last asked for the question about work that waits once more (lib/must-ask/main-door.ts). */
export const mainDoorAskNowKey = (projectId: string) => `must-ask:main-door-ask-now:${projectId}`;
/** Parts of answers to that question the app could not carry out yet, tried again by itself (lib/must-ask/main-door.ts). */
export const mainDoorUnfinishedKey = (projectId: string) => `must-ask:main-door-unfinished:${projectId}`;
/** Each owner's answer about one change of a session's merge, kept for a later try (lib/integration-review.ts). */
export const integrationOwnerAnswersKey = (sessionId: string) => `integration:owner-answers:${sessionId}`;
/** A person's open "no" to a session's work at one commit, until the app has carried it out (lib/must-ask/held-noes.ts). */
export const heldNoesKey = (projectId: string) => `must-ask:held-noes:${projectId}`;
/** The project's refused commits (lib/must-ask/held-noes.ts, `RefusedCommit`): kept apart from any session's state. */
export const refusedCommitsKey = (projectId: string) => `must-ask:refused:${projectId}`;
/** Refusals a person's later yes ended, with the time of that yes, so that an older no carried out later stays ended (lib/must-ask/held-noes.ts). */
export const endedNoesKey = (projectId: string) => `must-ask:ended-noes:${projectId}`;
/** The yeses to something on the must-ask list whose change reached main, so that they count no more (lib/must-ask/spent.ts). */
export const mustAskSpentKey = (projectId: string) => `must-ask:spent:${projectId}`;

/** `sourceSessionId` of tasks the CI watch raises. Their text quotes CI logs, so fewer people see it. */
export const CI_WATCH_SOURCE = "ci-watch";

function setMetadata(key: string, value: string): void {
  db().prepare("INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

function deleteMetadata(key: string): void {
  db().prepare("DELETE FROM metadata WHERE key = ?").run(key);
}

/** The stored reviews of sessions that no longer exist: a deleted project's, and any an older version of the app left behind. */
function deleteOrphanedOwnerReviews(): void {
  const prefix = ownerReviewsKey("");
  // ':' + 1 is ';', so the range is exactly the keys with this prefix.
  db()
    .prepare("DELETE FROM metadata WHERE key >= ? AND key < ? AND substr(key, ?) NOT IN (SELECT id FROM records WHERE type = ?)")
    .run(prefix, `${prefix.slice(0, -1)};`, prefix.length + 1, TYPE_SESSION);
}

function getMetadata(key: string): string | undefined {
  const row = db().prepare("SELECT value FROM metadata WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

/**
 * The next id for a record type numbered `<prefix><n>`. Ids are never reused: a per-prefix counter in metadata only
 * grows, and it starts above the highest id that exists. Counting records (the old approach) handed out an existing
 * id again after a deletion, and the new record then overwrote that one.
 */
export function nextSequentialId(type: string, prefix: string, floor: number): string {
  const counterKey = `id_counter:${prefix}`;
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\d+)$`);
  const highestExisting = (db().prepare("SELECT id FROM records WHERE type = ?").all(type) as Array<{ id: string }>).reduce((max, row) => {
    const numeric = Number(row.id.match(pattern)?.[1] ?? 0);
    return Number.isFinite(numeric) && numeric > max ? numeric : max;
  }, floor);
  const stored = Number(getMetadata(counterKey) ?? 0);
  const next = Math.max(highestExisting, Number.isFinite(stored) ? stored : 0) + 1;
  setMetadata(counterKey, String(next));
  return `${prefix}${next}`;
}

/** Small key/value state for debouncing and bookkeeping that is not a record. */
export function readMetadataValue(key: string): string | undefined {
  return getMetadata(key);
}

export function writeMetadataValue(key: string, value: string): void {
  setMetadata(key, value);
}

function upsertRecord(type: string, id: string, value: unknown): void {
  const timestamp = new Date().toISOString();
  const asObj = value as { createdAt?: string; updatedAt?: string };
  const createdAt = asObj?.createdAt || timestamp;
  const updatedAt = asObj?.updatedAt || timestamp;

  db()
    .prepare(
      `
      INSERT INTO records (type, id, json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(type, id)
      DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at
    `
    )
    .run(type, id, JSON.stringify(value), createdAt, updatedAt);
  countChange(type, value);
}

function deleteRecord(type: string, id: string): void {
  // Read first: the counter to bump is the deleted row's project's.
  const removed = WATCHED_TYPES.has(type) ? getRecord<unknown>(type, id) : undefined;
  db().prepare("DELETE FROM records WHERE type = ? AND id = ?").run(type, id);
  if (removed) countChange(type, removed);
}

// --- Developer profile: one per project, a version per save (lib/developer-profile.ts) ---

/** Metadata key of the newest loosening already listed in a daily digest; deleted with the project. */
const developerProfileDigestKey = (projectId: string) => `developer_profile_digest:${projectId}`;

export function readDeveloperProfileDigestMark(projectId: string): string | undefined {
  return getMetadata(developerProfileDigestKey(projectId));
}

export function writeDeveloperProfileDigestMark(projectId: string, createdAt: string): void {
  setMetadata(developerProfileDigestKey(projectId), createdAt);
}

/** Throws when the stored record cannot be read: a gate must not take that for "no profile". */
export function getDeveloperProfile(projectId: string): DeveloperProfile | undefined {
  return getRecord<DeveloperProfile>(TYPE_DEVELOPER_PROFILE, projectId);
}

/**
 * Saves a person's edit as the next version. `expectedVersion` is the version the person was shown (0 for none): a save
 * made from an older one is refused. The only caller is the profile screen's action, which checks who may save what;
 * the text reaches planner and builder prompts, so nothing automatic may call this.
 */
export function saveDeveloperProfile(input: {
  projectId: string;
  content: DeveloperProfileContent;
  expectedVersion: number;
  note: string;
  author: string;
  loosened: string[];
}): { ok: true; profile: DeveloperProfile } | { ok: false; reason: "stale" } {
  const save = db().transaction(() => {
    const current = getDeveloperProfile(input.projectId);
    if ((current?.version ?? 0) !== input.expectedVersion) return { ok: false as const, reason: "stale" as const };
    const now = new Date().toISOString();
    const number = input.expectedVersion + 1;
    const profile: DeveloperProfile = {
      id: input.projectId,
      projectId: input.projectId,
      version: number,
      languages: input.content.languages,
      unmatched: input.content.unmatched,
      createdAt: current?.createdAt ?? now,
      updatedAt: now
    };
    upsertRecord(TYPE_DEVELOPER_PROFILE, profile.id, profile);
    const version: DeveloperProfileVersion = {
      id: `${input.projectId}@${number}`,
      projectId: input.projectId,
      number,
      content: input.content,
      note: input.note,
      author: input.author,
      loosened: input.loosened,
      createdAt: now
    };
    upsertRecord(TYPE_DEVELOPER_PROFILE_VERSION, version.id, version);
    return { ok: true as const, profile };
  });
  return save.immediate();
}

export function getDeveloperProfileVersion(projectId: string, number: number): DeveloperProfileVersion | undefined {
  return getRecord<DeveloperProfileVersion>(TYPE_DEVELOPER_PROFILE_VERSION, `${projectId}@${number}`);
}

/** The versions that loosened the profile after `since`, oldest first. */
export function listDeveloperProfileLoosenings(projectId: string, since: string): DeveloperProfileVersion[] {
  return listRecords<DeveloperProfileVersion>(TYPE_DEVELOPER_PROFILE_VERSION)
    .filter((version) => version.projectId === projectId && version.loosened.length > 0 && version.createdAt > since)
    .sort((a, b) => a.number - b.number);
}

// --- Change counters: open pages compare them to know when to refetch (app/api/changes) ---

/** Record types whose writes and deletes count. Decisions are attention items. */
const WATCHED_TYPES: ReadonlySet<string> = new Set([TYPE_SESSION, TYPE_ATTENTION_ITEM, TYPE_PLAYBOOK_RUN]);

const changeKey = (projectId: string) => `changes:${projectId}`;
/** `membersOnly` attention items count apart, so their changes are reported to members only. */
const membersChangeKey = (projectId: string) => `changes_members:${projectId}`;

/** Called by `upsertRecord` and `deleteRecord`, the only writers of the watched types, so no caller can miss it. */
function countChange(type: string, value: unknown): void {
  if (!WATCHED_TYPES.has(type)) return;
  const record = value as { projectId?: unknown; membersOnly?: unknown };
  if (typeof record.projectId !== "string") return;
  const key = type === TYPE_ATTENTION_ITEM && record.membersOnly ? membersChangeKey(record.projectId) : changeKey(record.projectId);
  db().prepare("INSERT INTO metadata (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1").run(key);
}

function deleteChangeCounters(projectId: string): void {
  deleteMetadata(changeKey(projectId));
  deleteMetadata(membersChangeKey(projectId));
}

function listRecords<T>(type: string): T[] {
  const rows = db().prepare("SELECT json FROM records WHERE type = ?").all(type) as Array<{ json: string }>;
  return rows.map((row) => JSON.parse(row.json) as T);
}

function getRecord<T>(type: string, id: string): T | undefined {
  const row = db().prepare("SELECT json FROM records WHERE type = ? AND id = ?").get(type, id) as { json: string } | undefined;
  return row ? (JSON.parse(row.json) as T) : undefined;
}

function toProjectRepository(row: {
  id: string;
  project_id: string;
  repository_type: "parent" | "module";
  name: string;
  description: string;
  github_org: string;
  github_repo_name: string;
  github_repo_id: string;
  github_url: string;
  default_branch: string;
  submodule_path: string | null;
  status: "active" | "deprecated";
  file_count: number;
  lines_of_code: number;
  last_commit: string;
  created_at: string;
  updated_at: string;
}): ProjectRepository {
  return {
    id: row.id,
    projectId: row.project_id,
    repositoryType: row.repository_type,
    name: row.name,
    description: row.description,
    githubOrg: row.github_org,
    githubRepoName: row.github_repo_name,
    githubRepoId: row.github_repo_id,
    githubUrl: row.github_url,
    defaultBranch: row.default_branch,
    submodulePath: row.submodule_path,
    status: row.status,
    fileCount: row.file_count,
    linesOfCode: row.lines_of_code,
    lastCommit: row.last_commit,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function upsertProjectRepository(repository: ProjectRepository): void {
  if (repository.repositoryType === "parent") {
    db().prepare("DELETE FROM repositories WHERE project_id = ? AND repository_type = 'parent' AND id <> ?").run(repository.projectId, repository.id);
  }
  db()
    .prepare(
      `
      INSERT INTO repositories (
        id, project_id, repository_type, name, description, github_org, github_repo_name, github_repo_id, github_url,
        default_branch, submodule_path, status, file_count, lines_of_code, last_commit, created_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        repository_type = excluded.repository_type,
        name = excluded.name,
        description = excluded.description,
        github_org = excluded.github_org,
        github_repo_name = excluded.github_repo_name,
        github_repo_id = excluded.github_repo_id,
        github_url = excluded.github_url,
        default_branch = excluded.default_branch,
        submodule_path = excluded.submodule_path,
        status = excluded.status,
        file_count = excluded.file_count,
        lines_of_code = excluded.lines_of_code,
        last_commit = excluded.last_commit,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at
    `
    )
    .run(
      repository.id,
      repository.projectId,
      repository.repositoryType,
      repository.name,
      repository.description,
      repository.githubOrg,
      repository.githubRepoName,
      repository.githubRepoId,
      repository.githubUrl,
      repository.defaultBranch,
      repository.submodulePath,
      repository.status,
      repository.fileCount,
      repository.linesOfCode,
      repository.lastCommit,
      repository.createdAt,
      repository.updatedAt
    );
}

function deleteRepositoriesForProject(projectId: string): void {
  db().prepare("DELETE FROM repositories WHERE project_id = ?").run(projectId);
}

function listProjectRepositoriesTable(projectId: string): ProjectRepository[] {
  const rows = db()
    .prepare(
      `
      SELECT * FROM repositories
      WHERE project_id = ?
      ORDER BY CASE repository_type WHEN 'parent' THEN 0 ELSE 1 END ASC, updated_at DESC
    `
    )
    .all(projectId) as Array<{
    id: string;
    project_id: string;
    repository_type: "parent" | "module";
    name: string;
    description: string;
    github_org: string;
    github_repo_name: string;
    github_repo_id: string;
    github_url: string;
    default_branch: string;
    submodule_path: string | null;
    status: "active" | "deprecated";
    file_count: number;
    lines_of_code: number;
    last_commit: string;
    created_at: string;
    updated_at: string;
  }>;
  return rows.map(toProjectRepository);
}

function getProjectRepositoryTable(projectId: string, repositoryId: string): ProjectRepository | undefined {
  const row = db().prepare("SELECT * FROM repositories WHERE project_id = ? AND id = ?").get(projectId, repositoryId) as
    | {
        id: string;
        project_id: string;
        repository_type: "parent" | "module";
        name: string;
        description: string;
        github_org: string;
        github_repo_name: string;
        github_repo_id: string;
        github_url: string;
        default_branch: string;
        submodule_path: string | null;
        status: "active" | "deprecated";
        file_count: number;
        lines_of_code: number;
        last_commit: string;
        created_at: string;
        updated_at: string;
      }
    | undefined;
  return row ? toProjectRepository(row) : undefined;
}

function backfillRepositoriesTableIfNeeded(): void {
  if (getMetadata("repositories_table_migrated_v1") === "1") {
    return;
  }

  const parentRepositories = listRecords<ParentRepository>(TYPE_PARENT_REPOSITORY);
  for (const parent of parentRepositories) {
    const project = getProjectById(parent.projectId);
    upsertProjectRepository({
      id: parent.id,
      projectId: parent.projectId,
      repositoryType: "parent",
      name: project?.githubRepoName || parent.githubRepoName,
      description: project?.description || "Project parent repository",
      githubOrg: parent.githubOrg,
      githubRepoName: parent.githubRepoName,
      githubRepoId: parent.githubRepoId,
      githubUrl: parent.githubUrl,
      defaultBranch: parent.defaultBranch,
      submodulePath: null,
      status: "active",
      fileCount: 0,
      linesOfCode: 0,
      lastCommit: "chore: initialize parent repository",
      createdAt: project?.createdAt || parent.updatedAt,
      updatedAt: parent.updatedAt
    });
  }

  const serviceRepositories = listRecords<ServiceRepository>(TYPE_SERVICE_REPOSITORY);
  for (const serviceRepository of serviceRepositories) {
    const project = getProjectById(serviceRepository.projectId);
    upsertProjectRepository({
      id: serviceRepository.id,
      projectId: serviceRepository.projectId,
      repositoryType: "module",
      name: serviceRepository.name,
      description: serviceRepository.description,
      githubOrg: project?.githubOrg || "unknown-org",
      githubRepoName: serviceRepository.name,
      githubRepoId: serviceRepository.githubRepoId,
      githubUrl: serviceRepository.githubUrl,
      defaultBranch: "main",
      submodulePath: serviceRepository.submodulePath,
      status: serviceRepository.status,
      fileCount: serviceRepository.fileCount,
      linesOfCode: serviceRepository.linesOfCode,
      lastCommit: serviceRepository.lastCommit,
      createdAt: project?.createdAt || serviceRepository.updatedAt,
      updatedAt: serviceRepository.updatedAt
    });
  }

  setMetadata("repositories_table_migrated_v1", "1");
}

function setSecret(settingKey: string, value: string): void {
  const encrypted = encryptSecret(value);
  db()
    .prepare(
      `
      INSERT INTO secure_settings (setting_key, ciphertext, iv, auth_tag, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(setting_key)
      DO UPDATE SET
        ciphertext = excluded.ciphertext,
        iv = excluded.iv,
        auth_tag = excluded.auth_tag,
        version = excluded.version,
        updated_at = excluded.updated_at
    `
    )
    .run(settingKey, encrypted.ciphertext, encrypted.iv, encrypted.authTag, encrypted.version, new Date().toISOString());
}

function getSecret(settingKey: string): string | undefined {
  const row = db()
    .prepare("SELECT ciphertext, iv, auth_tag, version FROM secure_settings WHERE setting_key = ?")
    .get(settingKey) as
    | {
        ciphertext: string;
        iv: string;
        auth_tag: string;
        version: number;
      }
    | undefined;

  if (!row) {
    return undefined;
  }

  try {
    return decryptSecret({
      ciphertext: row.ciphertext,
      iv: row.iv,
      authTag: row.auth_tag,
      version: row.version
    });
  } catch (error) {
    // Encrypted with another APP_ENCRYPTION_KEY (it was rotated): treat as not configured so the settings page
    // asks for it again instead of every page that reads it failing.
    logger.warn("stored secret unreadable with the current APP_ENCRYPTION_KEY; re-enter it", { settingKey, error: serializeError(error) });
    return undefined;
  }
}

/** A stored value and whether it can be decrypted. Names only: neither the value nor anything about it. */
export interface StoredSecretState {
  kind: "setting" | "github";
  /** The setting's key, or the GitHub organisation. */
  name: string;
  /** The account that holds the GitHub connection. */
  userId?: string;
  readable: boolean;
}

/**
 * Tries to decrypt every stored setting and GitHub token and says which could be read; the decrypted text is dropped at
 * once. Throws when encryption itself does not work here (for example no key), so that is not taken for a bad record.
 */
export function listStoredSecretStates(): StoredSecretState[] {
  if (decryptSecret(encryptSecret("self-test")) !== "self-test") throw new Error("Encryption does not work.");
  const readable = (secret: EncryptedSecret) => {
    try {
      decryptSecret(secret);
      return true;
    } catch {
      return false;
    }
  };
  const settings = db().prepare("SELECT setting_key, ciphertext, iv, auth_tag, version FROM secure_settings ORDER BY setting_key").all() as Array<{ setting_key: string; ciphertext: string; iv: string; auth_tag: string; version: number }>;
  return [
    ...settings.map((row): StoredSecretState => ({ kind: "setting", name: row.setting_key, readable: readable({ ciphertext: row.ciphertext, iv: row.iv, authTag: row.auth_tag, version: row.version }) })),
    ...listRecords<StoredGithubAuthorization>(TYPE_GITHUB_AUTH).flatMap((stored): StoredSecretState[] =>
      stored.accessTokenEncrypted ? [{ kind: "github", name: stored.githubOrg, userId: stored.userId, readable: readable(stored.accessTokenEncrypted) }] : []
    )
  ];
}

function syncParentRepository(project: Project): void {
  const repositories = listServiceRepositories(project.id);
  const parent = getParentRepositoryByProjectId(project.id);
  if (!parent) {
    return;
  }

  const updated: ParentRepository = {
    ...parent,
    submodules: repositories.map((repo) => ({
      serviceRepositoryId: repo.id,
      name: repo.name,
      path: repo.submodulePath,
      githubUrl: repo.githubUrl
    })),
    agentsMdContent: buildGuideContent(project, repositories),
    claudeMdContent: buildGuideContent(project, repositories),
    updatedAt: new Date().toISOString()
  };

  upsertRecord(TYPE_PARENT_REPOSITORY, updated.id, updated);
  const parentRepositoryRow = getProjectRepositoryById(project.id, updated.id);
  if (parentRepositoryRow) {
    upsertProjectRepository({
      ...parentRepositoryRow,
      updatedAt: updated.updatedAt
    });
  }
}

function buildUsernameFromEmail(email: string): string {
  const users = listUsers();
  const localPart = email.toLowerCase().split("@")[0] ?? "user";
  const base = localPart.replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "user";
  let username = base;
  let suffix = 1;
  while (users.some((user) => user.username === username)) {
    username = `${base}${suffix}`;
    suffix += 1;
  }
  return username;
}

function seedIfNeeded(): void {
  if (getMetadata("seeded") === "1") {
    return;
  }

  const users: User[] = [
    {
      id: "u-admin",
      username: "admin",
      email: "admin@recursive.factory",
      passwordHash: hashPassword("admin"),
      githubUsername: "recursive-admin",
      role: "admin",
      kind: "person",
      active: true,
      createdAt: now,
      updatedAt: now
    },
    {
      id: "u-power",
      username: "power",
      email: "power@recursive.factory",
      passwordHash: hashPassword("power"),
      githubUsername: "recursive-power",
      role: "power_user",
      kind: "person",
      active: true,
      createdAt: now,
      updatedAt: now
    },
    {
      id: "u-standard",
      username: "dev",
      email: "dev@recursive.factory",
      passwordHash: hashPassword("dev"),
      githubUsername: "recursive-dev",
      role: "standard",
      kind: "person",
      active: true,
      createdAt: now,
      updatedAt: now
    }
  ];

  const projects: Project[] = [
    {
      id: "p-recursive-core",
      name: "Recursive Core",
      description: "Parent repository orchestration for multi-service generation.",
      githubOrg: "recursive-factory",
      githubRepoName: "recursive-core-parent",
      parentRepositoryId: "pr-recursive-core",
      githubInstallationId: "gh-install-101",
      status: "active",
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now
    },
    {
      id: "p-security-audit",
      name: "Security Audit Workspace",
      description: "Focused hardening and compliance automation.",
      githubOrg: "recursive-factory",
      githubRepoName: "security-audit-parent",
      parentRepositoryId: "pr-security-audit",
      githubInstallationId: "gh-install-102",
      status: "active",
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now
    }
  ];

  const projectMembers: ProjectMember[] = [
    { id: "pm-1", projectId: "p-recursive-core", userId: "u-admin" },
    { id: "pm-2", projectId: "p-recursive-core", userId: "u-power" },
    { id: "pm-3", projectId: "p-recursive-core", userId: "u-standard" },
    { id: "pm-4", projectId: "p-security-audit", userId: "u-admin" },
    { id: "pm-5", projectId: "p-security-audit", userId: "u-power" }
  ];

  const agents: Agent[] = [
    {
      id: "a-fullstack",
      name: "Full Stack Agent",
      description: "End-to-end feature delivery",
      systemPrompt: "You are a pragmatic full stack engineer. Always produce implementation plan then execute.",
      tools: ["filesystem", "git", "tests"],
      version: "2.4.1",
      isActive: true,
      draft: false,
      updatedAt: now
    }
  ];

  const sessions: Session[] = [
    {
      id: "s-1201",
      projectId: "p-recursive-core",
      userId: "u-power",
      type: "user_driven",
      status: "executing",
      initialPrompt: "Add user authentication service",
      plan: "Create auth package, wire middleware, add tests",
      logFilePath: "/var/log/recursive/s-1201.log",
      createdAt: seededIso(10),
      updatedAt: seededIso(16)
    },
    {
      id: "s-1202",
      projectId: "p-security-audit",
      userId: "u-admin",
      type: "security",
      status: "refining",
      initialPrompt: "Audit token handling patterns",
      plan: "",
      logFilePath: "/var/log/recursive/s-1202.log",
      createdAt: seededIso(20),
      updatedAt: seededIso(20)
    }
  ];

  const improvementTasks: ImprovementTask[] = [
    {
      id: "it-501",
      sourceSessionId: "s-1201",
      type: "application_update",
      description: "Harden auth middleware token parsing.",
      reflectionText: "Token parsing assumptions were too optimistic in mixed legacy requests.",
      proposedChange: "Apply stricter header normalization and add malformed token tests.",
      status: "queued",
      autoVerified: false,
      createdAt: now,
      updatedAt: now
    },
    {
      id: "it-502",
      sourceSessionId: "s-1200",
      type: "scaffolding_update",
      description: "Refine planning prompt checklist for repository split decisions.",
      reflectionText: "Repository split criteria were not consistently requested in refinement.",
      proposedChange: "Update system prompt with mandatory repo-creation decision rubric.",
      status: "deployed",
      autoVerified: true,
      createdAt: now,
      updatedAt: now
    }
  ];

  const serviceRepositories: ServiceRepository[] = [
    {
      id: "sr-auth",
      projectId: "p-recursive-core",
      parentRepositoryId: "pr-recursive-core",
      name: "auth-service",
      description: "Authentication and token lifecycle service.",
      githubRepoId: "ghr-301",
      githubUrl: "https://github.com/recursive-factory/auth-service",
      submodulePath: "modules/auth-service",
      status: "active",
      fileCount: 128,
      linesOfCode: 6230,
      lastCommit: "feat: harden token verification",
      updatedAt: now
    },
    {
      id: "sr-api",
      projectId: "p-recursive-core",
      parentRepositoryId: "pr-recursive-core",
      name: "api-gateway",
      description: "Gateway routes and orchestration APIs.",
      githubRepoId: "ghr-302",
      githubUrl: "https://github.com/recursive-factory/api-gateway",
      submodulePath: "modules/api-gateway",
      status: "active",
      fileCount: 212,
      linesOfCode: 11420,
      lastCommit: "fix: session routing edge case",
      updatedAt: now
    },
    {
      id: "sr-audit",
      projectId: "p-security-audit",
      parentRepositoryId: "pr-security-audit",
      name: "audit-worker",
      description: "Background vulnerability and compliance scanner.",
      githubRepoId: "ghr-303",
      githubUrl: "https://github.com/recursive-factory/audit-worker",
      submodulePath: "modules/audit-worker",
      status: "deprecated",
      fileCount: 89,
      linesOfCode: 4822,
      lastCommit: "chore: archive legacy scanner implementation",
      updatedAt: now
    }
  ];

  const parentRepositories: ParentRepository[] = projects.map((project, index) => {
    const modules = serviceRepositories.filter((repo) => repo.projectId === project.id);
    const content = buildGuideContent(project, modules);
    return {
      id: project.parentRepositoryId,
      projectId: project.id,
      githubOrg: project.githubOrg,
      githubRepoName: project.githubRepoName,
      githubRepoId: `ghr-parent-${index + 101}`,
      githubUrl: `https://github.com/${project.githubOrg}/${project.githubRepoName}`,
      defaultBranch: "main",
      agentsMdContent: content,
      claudeMdContent: content,
      submodules: modules.map((repo) => ({
        serviceRepositoryId: repo.id,
        name: repo.name,
        path: repo.submodulePath,
        githubUrl: repo.githubUrl
      })),
      updatedAt: now
    };
  });

  const sessionTouchpoints: SessionTouchpoint[] = [
    {
      id: "st-1",
      sessionId: "s-1201",
      serviceRepositoryId: "sr-auth",
      summary: "Added stricter bearer token parser and expanded malformed token tests.",
      createdAt: now
    },
    {
      id: "st-2",
      sessionId: "s-1201",
      serviceRepositoryId: "sr-api",
      summary: "Updated session start route middleware ordering.",
      createdAt: now
    }
  ];

  const documentationNodes: DocumentationNode[] = [
    {
      id: "doc-1",
      projectId: "p-recursive-core",
      title: "Project Overview",
      path: "Project Root/Overview.md",
      content: "# Recursive Core Overview\n\n- Parent repository architecture\n- Session lifecycle and hooks\n- Service boundaries",
      isReadOnly: true,
      generatedBySessionId: "s-1201",
      updatedAt: now
    },
    {
      id: "doc-2",
      projectId: "p-recursive-core",
      serviceRepositoryId: "sr-auth",
      title: "Auth Service Notes",
      path: "Project Root/Services/auth-service/README.md",
      content:
        "# Auth Service\n\n## Responsibilities\n- Token issue and validation\n- OAuth callback handling\n\n## Recent Changes\n- Hardened malformed token handling",
      isReadOnly: true,
      generatedBySessionId: "s-1201",
      updatedAt: now
    },
    {
      id: "doc-3",
      projectId: "p-recursive-core",
      serviceRepositoryId: "sr-api",
      title: "API Gateway Sessions",
      path: "Project Root/Services/api-gateway/Sessions.md",
      content:
        "# API Gateway Sessions\n\n## Routes\n- `POST /sessions`\n- `GET /sessions/:id`\n\n## Notes\n- Session status transitions are enforced server-side.",
      isReadOnly: true,
      generatedBySessionId: "s-1201",
      updatedAt: now
    }
  ];

  const systemSettings: SystemSettings = normalizeSystemSettings({
    sourceCodeRoot: defaultStoragePath(),
    runtimeDataRoot: defaultRuntimeDataRoot(),
    userHomeRoot: defaultUserHomeRoot(),
    githubAppSettings: "recursive-factory-app",
    updatedAt: now
  });

  const projectSettings: ProjectSettings[] = projects.map((project) => ({
    projectId: project.id,
    apiKey: `rf-${project.id}-key`,
    docsSyncEnabled: true,
    externalApiAccessEnabled: true,
    updatedAt: now
  }));

  for (const record of users) upsertRecord(TYPE_USER, record.id, record);
  for (const record of projects) upsertRecord(TYPE_PROJECT, record.id, record);
  for (const record of projectMembers) upsertRecord(TYPE_PROJECT_MEMBER, record.id, record);
  for (const record of agents) upsertRecord(TYPE_AGENT, record.id, record);
  for (const record of sessions) upsertRecord(TYPE_SESSION, record.id, record);
  for (const record of improvementTasks) upsertRecord(TYPE_IMPROVEMENT_TASK, record.id, record);
  for (const record of serviceRepositories) upsertRecord(TYPE_SERVICE_REPOSITORY, record.id, record);
  for (const record of parentRepositories) upsertRecord(TYPE_PARENT_REPOSITORY, record.id, record);
  for (const record of sessionTouchpoints) upsertRecord(TYPE_SESSION_TOUCHPOINT, record.id, record);
  for (const record of documentationNodes) upsertRecord(TYPE_DOCUMENTATION_NODE, record.id, record);
  for (const record of projectSettings) upsertRecord(TYPE_PROJECT_SETTINGS, record.projectId, record);
  upsertRecord(TYPE_SYSTEM_SETTINGS, "default", systemSettings);

  setMetadata("seeded", "1");
}

function initializeStorage(): void {
  runDataUpgrades();
}

initializeStorage();
// A deleted project's user and folders are not made again once their removal has begun (lib/project-cleanup.ts).
setSealedProjectCheck((projectId) => Boolean(getProjectCleanup(projectId)?.sealed));

function parseSchemaVersion(raw: string | undefined): number {
  const parsed = Number(raw || "0");
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${METADATA_DATA_SCHEMA_VERSION} value: ${String(raw)}`);
  }
  return parsed;
}

function applyUpgradeToV1(): void {
  initializeSchema();
  seedIfNeeded();
  backfillRepositoriesTableIfNeeded();
}

function applyUpgradeToV2(): void {
  initializeSchema();
  backfillRepositoriesTableIfNeeded();
  const settings = getRecord<SystemSettings>(TYPE_SYSTEM_SETTINGS, "default");
  if (settings) {
    upsertRecord(TYPE_SYSTEM_SETTINGS, "default", normalizeSystemSettings(settings));
  }
}

function applyUpgradeToV3(): void {
  initializeSchema();
  const settings = getRecord<SystemSettings>(TYPE_SYSTEM_SETTINGS, "default");
  if (settings) {
    upsertRecord(TYPE_SYSTEM_SETTINGS, "default", normalizeSystemSettings(settings));
  }
}

function applyUpgradeToV4(): void {
  initializeSchema();
  ensureScheduledJobColumns();
}

/** v5: GitHub access tokens were stored in plain text; encrypt them at rest. */
function applyUpgradeToV5(): void {
  for (const stored of listRecords<StoredGithubAuthorization>(TYPE_GITHUB_AUTH)) {
    if (typeof stored.accessToken === "string" && stored.accessToken) {
      upsertRecord(TYPE_GITHUB_AUTH, githubAuthorizationKey(stored.userId, stored.githubOrg), toStoredGithubAuthorization({
        ...stored,
        accessToken: stored.accessToken
      }));
    }
  }
}

/** v6: playbook versions. Every existing playbook gets version 1 and its runs are stamped with it; settings gain feedback defaults. */
function applyUpgradeToV6(): void {
  const settings = getRecord<SystemSettings>(TYPE_SYSTEM_SETTINGS, "default");
  if (settings) {
    upsertRecord(TYPE_SYSTEM_SETTINGS, "default", normalizeSystemSettings(settings));
  }
  for (const playbook of listRecords<Playbook>(TYPE_PLAYBOOK)) {
    if (!listPlaybookVersions(playbook.id).length) {
      recordPlaybookVersion(playbook.id, snapshotPlaybook(playbook), { number: 1, note: "Initial version (migrated).", author: "system" });
    }
  }
  for (const run of listRecords<PlaybookRun>(TYPE_PLAYBOOK_RUN)) {
    if (run.versionNumber === undefined) {
      upsertRecord(TYPE_PLAYBOOK_RUN, run.id, { ...run, versionNumber: 1 });
    }
  }
}

/** v7: intervention policies. Every existing project gets the Balanced preset; sessions and tasks need no changes. */
function applyUpgradeToV7(): void {
  for (const project of listAllProjects()) {
    ensureInterventionPolicy(project.id);
  }
}

/**
 * v8: parallel sessions. Every existing project gets maxParallelSessions (2; the factory's own project 3), system
 * settings gain the global cap, the background job cap and the plan lane. Sessions need no changes (worktree fields are
 * optional: a session without a worktree keeps using the shared checkout).
 */
function applyUpgradeToV8(): void {
  const settings = getRecord<SystemSettings>(TYPE_SYSTEM_SETTINGS, "default");
  if (settings) {
    upsertRecord(TYPE_SYSTEM_SETTINGS, "default", normalizeSystemSettings(settings));
  }
  for (const project of listAllProjects()) {
    if (project.maxParallelSessions === undefined) {
      upsertRecord(TYPE_PROJECT, project.id, { ...project, maxParallelSessions: defaultMaxParallelSessionsFor(project.id) });
    }
  }
}

/**
 * v10: agent host. Conversations live in a separate long-lived process; the runtime session rows remember whether the
 * host owns the conversation, the state the host last reported, how far the app has processed the host's event log and
 * when it was paused. Additive and idempotent (fresh databases already have the columns).
 */
function applyUpgradeToV10(): void {
  const columns = [
    { name: "host_owned", definition: "INTEGER NOT NULL DEFAULT 0" },
    { name: "host_state", definition: "TEXT" },
    { name: "host_last_offset", definition: "INTEGER NOT NULL DEFAULT 0" },
    { name: "paused_at", definition: "TEXT" }
  ];
  const database = db();
  const existing = new Set((database.prepare("PRAGMA table_info(claude_runtime_sessions)").all() as Array<{ name: string }>).map((column) => column.name));
  for (const column of columns) {
    if (!existing.has(column.name)) {
      database.exec(`ALTER TABLE claude_runtime_sessions ADD COLUMN ${column.name} ${column.definition}`);
    }
  }
}

/**
 * v11: event-driven dispatch. The new task and session fields are optional. Sessions whose dispatched plan was rejected
 * earlier were left `refining` and kept holding their predicted areas: they are closed here. A rejected plan's tasks no
 * longer point back to the session, which is how they are recognised. No reflection is queued for them.
 */
function applyUpgradeToV11(): void {
  const owned = new Set(listRecords<ImprovementTask>(TYPE_IMPROVEMENT_TASK).map((task) => task.dispatchSessionId).filter(Boolean));
  for (const session of listRecords<Session>(TYPE_SESSION)) {
    if (session.status !== "refining" || !session.dispatchedTaskIds?.length || owned.has(session.id)) {
      continue;
    }
    upsertRecord(TYPE_SESSION, session.id, {
      ...session,
      status: "failed",
      plan: `${session.plan}\nFailure: Its plan was rejected and the tasks went back to the queue.`.trim(),
      autoStart: false,
      waitReason: undefined,
      updatedAt: new Date().toISOString()
    } satisfies Session);
  }
}

/**
 * v12: playbook workflows. New record types only (definitions, versions, runs, thread messages), so no stored record
 * changes. Templates are installed and sessions in progress are attached to a change-delivery run at start-up
 * (lib/workflows/resume.ts), which is idempotent and needs the templates.
 */
function applyUpgradeToV12(): void {
  // Nothing to rewrite.
}

/**
 * v13: queue triage and one reflection per session. The new improvement-task fields, the `close_task` decision action and
 * the `skipped` reflection status are all optional, so no stored record changes.
 */
function applyUpgradeToV13(): void {
  // Nothing to rewrite.
}

/**
 * The indexes of the paged lists and their counts: per record type (partial), on the fields filtered and sorted by.
 * Each expression must stay identical to the one the queries write (`field`, `ATTENTION_RANK`).
 */
function listIndexStatements(): string[] {
  const json = (name: string) => `json_extract(json, '$.${name}')`;
  const rank = `(CASE ${json("severity")} WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)`;
  const changed = `COALESCE(${json("textUpdatedAt")}, created_at)`;
  const indexes: Array<[name: string, type: string, columns: string[]]> = [
    ["task_created", "improvement_task", ["created_at", "id"]],
    ["task_status", "improvement_task", [json("status"), "created_at", "id"]],
    ["task_type_status", "improvement_task", [json("type"), json("status"), "created_at", "id"]],
    ["task_merged", "improvement_task", [json("mergedIntoTaskId")]],
    ["session_created", "session", ["created_at", "id"]],
    ["session_project", "session", [json("projectId"), "created_at", "id"]],
    ["session_status", "session", [json("status"), json("projectId"), "created_at", "id"]],
    ["audit_project", "autopilot_audit", [json("projectId"), "created_at", "id"]],
    ["run_playbook", "playbook_run", [json("playbookId"), "created_at", "id"]],
    ["run_playbook_status", "playbook_run", [json("playbookId"), json("status")]],
    ["proposal_playbook", "playbook_proposal", [json("playbookId"), "created_at", "id"]],
    ["instruction_owner", "instruction_proposal", [json("ownerPlaybookId"), "created_at", "id"]],
    ["workflow_project", "workflow_run", [json("projectId"), "created_at", "id"]],
    ["workflow_status", "workflow_run", [json("projectId"), json("templateKey"), json("status"), "created_at", "id"]],
    ["workflow_finished", "workflow_run", [json("projectId"), json("templateKey"), json("finishedAt")]],
    ["workflow_session", "workflow_run", [json("subject.sessionId")]],
    ["message_run", "workflow_message", [json("runId"), json("seq"), "id"]],
    ["owners_chat_project", "owners_chat_message", [json("projectId"), json("seq"), "id"]],
    ["attention_status_changed", "attention_item", [json("status"), rank, changed, "id"]],
    ["attention_project_changed", "attention_item", [json("projectId"), json("status"), rank, changed, "id"]],
    ["attention_run", "attention_item", [json("sourceRunId")]],
    ["attention_dedupe", "attention_item", [json("projectId"), json("decision.dedupeKey")]],
    ["investigation_created", "investigation", ["created_at", "id"]],
    ["investigation_project", "investigation", [json("projectId"), "created_at", "id"]],
    ["feedback_created", "feedback", ["created_at", "id"]],
    ["feedback_subject", "feedback", [json("subjectId")]],
    ["usage_ref", "claude_usage", [json("projectId"), json("refId")]],
    ["developer_profile_version", "developer_profile_version", [json("projectId"), "created_at", "id"]]
  ];
  // `type` leads every index, so SQLite prefers them to the plain type index, which would have to sort.
  return indexes.map(([name, type, columns]) => `CREATE INDEX IF NOT EXISTS idx_list_${name} ON records(type, ${columns.join(", ")}) WHERE type = '${type}'`);
}

/** v14: list indexes only; no stored record changes. Safe to run twice and on an empty database. */
function applyUpgradeToV14(): void {
  for (const statement of listIndexStatements()) {
    db().exec(statement);
  }
}

/**
 * v15: the Security owner reviews lib/git-network.ts, which handles GitHub keys. Installed owners get the path appended.
 * One whose review paths are full is left as it is and a person is told in the inbox. Deleted owners stay deleted.
 * Safe to run twice and on an empty database.
 */
function applyUpgradeToV15(): void {
  const path = "lib/git-network.ts";
  for (const playbook of listRecords<Playbook>(TYPE_PLAYBOOK)) {
    if (playbook.templateKey !== "security-owner" || matchesAny(playbook.ownedPaths, path) || matchesAny(playbook.reviewPaths, path)) {
      continue;
    }
    const reviewPaths = playbook.reviewPaths ?? [];
    if (reviewPaths.length < MAX_PATTERNS) {
      upsertRecord(TYPE_PLAYBOOK, playbook.id, { ...playbook, reviewPaths: [...reviewPaths, path], updatedAt: new Date().toISOString() });
      continue;
    }
    const projectName = getProjectById(playbook.projectId)?.name ?? playbook.projectId;
    logger.warn("owner review path not added: the list is full", { projectId: playbook.projectId, playbookId: playbook.id, path });
    createAttentionItem({
      projectId: playbook.projectId,
      severity: "warning",
      title: `${playbook.name} (${projectName}) does not review ${path}`,
      detail: `The owner playbook "${playbook.name}" of project "${projectName}" does not review ${path}, which handles GitHub keys: its list of review paths is full. Make room in the list and add ${path}.`,
      link: `/playbooks/${playbook.id}`
    });
  }
}

/** New and migrated projects start at 2; the factory's own project is seeded with 3. */
export function defaultMaxParallelSessionsFor(projectId: string): number {
  return projectId === TEMPLATE_PROJECT_ID ? 3 : DEFAULT_MAX_PARALLEL_SESSIONS;
}

/**
 * v9: owner playbooks. Self-contained and shape-only: ownership fields (`owner`, `ownedPaths`, `reviewPaths`), owner run
 * records and the `documentation_update` task type are all optional, so no stored record changes. Existing projects get the
 * owner templates (schedules disabled, still consultable) from `installOwnerTemplatesForAllProjects` at start-up, which is
 * idempotent and needs an agent to exist; doing it there keeps the upgrade independent of seed data.
 */
function applyUpgradeToV9(): void {
  // Nothing to rewrite.
}

/**
 * v16: owners' builder instructions. A new record type (instruction proposals) and optional playbook, session and
 * decision fields, so no stored record changes; the list index of the proposals is added. The bump stops older code from
 * running on a database that holds them. Safe to run twice and on an empty database.
 */
function applyUpgradeToV16(): void {
  for (const statement of listIndexStatements()) {
    db().exec(statement);
  }
}

/**
 * v17: saved change-delivery workflows get the UX review (the UX Designer owner), after the checks and before acceptance,
 * as a new workflow version; people's edits stay. The step is written out here, not taken from the templates, so this
 * upgrade stays what it was. A definition without a checks or acceptance step, with the id taken or with no room is left
 * as it is (routing then sends UI changes to the other owners' review step). Safe to run twice and on an empty database.
 */
function applyUpgradeToV17(): void {
  for (const definition of listRecords<WorkflowDefinition>("workflow_definition")) {
    if (definition.templateKey !== "change-delivery") continue;
    if (definition.steps.some((step) => step.uses === "delivery.owner_review" && step.params?.templateKey === UX_DESIGNER_TEMPLATE_KEY)) continue;
    const context = { projectId: definition.projectId, workflowId: definition.id };
    const checks = definition.steps.find((step) => step.uses === "delivery.checks");
    const acceptance = definition.steps.findIndex((step) => step.uses === "delivery.acceptance");
    const problem = !checks || acceptance < 0 ? "no checks or acceptance step" : definition.steps.some((step) => step.id === "ux_review") ? "the step id is taken" : definition.steps.length >= MAX_STEPS ? "the step limit is reached" : undefined;
    if (problem) {
      logger.warn("UX review not added to a saved workflow", { ...context, reason: problem });
      continue;
    }
    const review: StepDefinition = { id: "ux_review", name: "UX review", role: "UX review", kind: "owner", uses: "delivery.owner_review", params: { templateKey: UX_DESIGNER_TEMPLATE_KEY }, needs: [checks!.id], guard: true };
    const steps = definition.steps.map((step) => (step.uses === "delivery.acceptance" ? { ...step, needs: [...step.needs, review.id] } : step));
    steps.splice(acceptance, 0, review);
    const timestamp = new Date().toISOString();
    const updated: WorkflowDefinition = { ...definition, steps, version: definition.version + 1, updatedAt: timestamp };
    putWorkflowRecord("workflow_definition", updated);
    putWorkflowRecord<WorkflowVersion>("workflow_version", {
      id: `${updated.id}@${updated.version}`,
      workflowId: updated.id,
      projectId: updated.projectId,
      number: updated.version,
      definition: updated,
      author: "system",
      note: "Added the UX review.",
      createdAt: timestamp
    });
    logger.info("UX review added to a saved workflow", { ...context, version: updated.version });
  }
}

/**
 * v18: derived review commits are recorded in the database (lib/git-derived-records.ts). A new record type, so no stored
 * record changes; the bump stops older code from running on a database that holds them.
 */
function applyUpgradeToV18(): void {
  // Nothing to rewrite.
}

/**
 * v19: the owners' chat (record type `owners_chat_message`) and optional task fields (`askBeforeStart`, `reviewKey`), so no
 * stored record changes; the chat's list index is added. The bump stops older code, which would ignore `askBeforeStart`,
 * from running on the database. Safe to run twice and on an empty database.
 */
function applyUpgradeToV19(): void {
  for (const statement of listIndexStatements()) {
    db().exec(statement);
  }
}

/**
 * v20: the optional session field `reflectionRequestedByPerson`, so no stored record changes. The bump stops older code
 * from running on a database that holds it.
 */
function applyUpgradeToV20(): void {
  // Nothing to rewrite.
}

/**
 * v21: change counters (`metadata`, `changes:<project>`), the optional session field `planJob` and the
 * `project_cleanup:<project>` records of project deletion, so no stored record changes. The bump stops older code, which
 * would reuse a deleted project's id while its cleanup is pending, from running on the database.
 */
function applyUpgradeToV21(): void {
  // Nothing to rewrite.
}

/**
 * v22: saved change-delivery workflows get the Quality Manager's "Quality review" (after the checks, before acceptance)
 * and release workflows its release review (beside the Architect's and Security's; the QA journeys slot stays), and the
 * old name of the other owners' step is changed. Each change is made as a new workflow version and only to what is still
 * as shipped; people's edits stay. Where they leave no place for a step, the step is not added and the factory project
 * gets an inbox item. The steps are written out here, not taken from the templates. Safe to run twice and on an empty
 * database.
 */
function applyUpgradeToV22(): void {
  const templateKey = "quality-manager-owner";
  const oldName = "Quality Manager review";
  const newName = "Other owners' review";
  for (const definition of listRecords<WorkflowDefinition>("workflow_definition")) {
    if (definition.templateKey !== "change-delivery" && definition.templateKey !== "release") continue;
    const delivery = definition.templateKey === "change-delivery";
    const context = { projectId: definition.projectId, workflowId: definition.id };
    const has = (id: string) => definition.steps.some((step) => step.id === id);
    const notes: string[] = [];
    let steps = definition.steps;
    if (delivery) {
      steps = steps.map((step) => {
        if (step.uses !== "delivery.owner_review" || step.params?.templateKey !== "*others" || (step.name !== oldName && step.role !== oldName)) return step;
        notes.push(`Renamed the other owners' review.`);
        return { ...step, name: step.name === oldName ? newName : step.name, role: step.role === oldName ? newName : step.role };
      });
    }
    const uses = delivery ? "delivery.owner_review" : "release_review";
    if (!definition.steps.some((step) => step.uses === uses && step.params?.templateKey === templateKey)) {
      const id = delivery ? "quality_manager_review" : "quality_release";
      let added: StepDefinition | undefined;
      let problem: string | undefined;
      // The step that waits for the reviews: every acceptance step, or the release gate.
      let waits: (step: StepDefinition) => boolean = () => false;
      let before = -1;
      if (delivery) {
        const checks = steps.find((step) => step.uses === "delivery.checks");
        const acceptance = steps.findIndex((step) => step.uses === "delivery.acceptance");
        if (!checks || acceptance < 0) problem = "it has no checks or acceptance step";
        else {
          added = { id, name: "Quality review", role: "Quality review", kind: "owner", uses, params: { templateKey }, needs: [checks.id], guard: true };
          waits = (step) => step.uses === "delivery.acceptance";
          const others = steps.findIndex((step) => step.uses === "delivery.owner_review" && step.params?.templateKey === "*others");
          before = others >= 0 && others < acceptance ? others : acceptance;
        }
      } else {
        const gate = steps.find((step) => step.id === "release_gate" && step.uses === "join" && step.join);
        // An "ask" step without a topic asks for the merge.
        const merges = steps.filter((step) => step.uses === "ask" && step.params?.topic !== "deploy");
        if (!gate) problem = "it has no Release reviews step";
        else if (merges.some((merge) => !ancestorsOf(steps, merge.id).has(gate.id))) problem = "the merge no longer waits for the release reviews";
        else {
          const peer = steps.find((step) => step.id === "architect_release") ?? steps.find((step) => step.id === "security_release");
          added = {
            id,
            name: "Quality Manager release review",
            role: "Quality Manager",
            kind: "owner",
            uses,
            params: {
              templateKey,
              question:
                "Release review: check each user journey you own against the combined work on rf/integration, from the code and the tests only (you run nothing and see no rendered page). May it go to the main branch?"
            },
            needs: has("qa_journeys") ? ["qa_journeys"] : [...(peer?.needs ?? [])],
            guard: true
          };
          waits = (step) => step.id === gate.id;
          before = steps.indexOf(gate);
        }
      }
      if (added && has(id)) problem = "the step id is taken";
      else if (added && steps.length >= MAX_STEPS) problem = "the step limit is reached";
      if (added && !problem) {
        steps = steps.map((step) => {
          if (!waits(step)) return step;
          // Listed before the other owners' step, as in the shipped copy.
          const at = step.needs.indexOf("quality_review");
          return { ...step, needs: at < 0 ? [...step.needs, id] : [...step.needs.slice(0, at), id, ...step.needs.slice(at)] };
        });
        steps.splice(before, 0, added);
        notes.push(`Added "${added.name}".`);
      } else {
        logger.warn("Quality Manager step not added to a saved workflow", { ...context, reason: problem });
        const title = `${definition.name}: no Quality Manager review was added`;
        const open = listAttentionItems({ projectIds: [definition.projectId], status: "open" }).some((item) => item.title === title);
        if (definition.projectId === TEMPLATE_PROJECT_ID && !open) {
          createAttentionItem({
            projectId: definition.projectId,
            severity: "warning",
            title,
            detail: `Your changes to the "${definition.name}" workflow stay as they are, so the app could not add the Quality Manager's step: ${problem}.${delivery ? (steps.some((step) => step.params?.templateKey === "*others") ? " The other owners' review step still sends changes to the Quality Manager." : " The Quality Manager does not review these changes.") : " The Quality Manager does not check releases."}`,
            link: `/projects/${definition.projectId}/workflows`
          });
        }
      }
    }
    if (!notes.length) continue;
    const timestamp = new Date().toISOString();
    const updated: WorkflowDefinition = { ...definition, steps, version: definition.version + 1, updatedAt: timestamp };
    putWorkflowRecord("workflow_definition", updated);
    putWorkflowRecord<WorkflowVersion>("workflow_version", {
      id: `${updated.id}@${updated.version}`,
      workflowId: updated.id,
      projectId: updated.projectId,
      number: updated.version,
      definition: updated,
      author: "system",
      note: notes.join(" "),
      createdAt: timestamp
    });
    logger.info("saved workflow updated for the Quality Manager", { ...context, version: updated.version, changes: notes });
  }
}

/** v23: the `tool_permission` decision action. No stored record changes. */
function applyUpgradeToV23(): void {
  // Nothing to rewrite.
}

/**
 * v24: the integration review. New optional session fields (`reviewRecord`, `integrationState.reviewRequests`,
 * `personMustAccept` and `heldTree`), two new integration statuses and the `integration_review` decision, so no stored
 * record changes. The bump stops older code, which knows neither, from running on the database. Safe to run twice and on
 * an empty database.
 */
function applyUpgradeToV24(): void {
  // Nothing to rewrite.
}

/**
 * v25: optional attention item fields (`appNotice`, the repeat counts, `history`), so no stored record changes. The list
 * indexes now order by the last text change, and the two they replace are dropped. The bump stops older code, which would
 * overwrite text without keeping it, from running on the database. Safe to run twice and on an empty database.
 */
function applyUpgradeToV25(): void {
  for (const statement of listIndexStatements()) {
    db().exec(statement);
  }
  db().exec("DROP INDEX IF EXISTS idx_list_attention_status; DROP INDEX IF EXISTS idx_list_attention_project");
}

/**
 * v26: the developer profile and its versions, two new record types. No stored record changes; only the index of the
 * paged version history. Older code does not know the profile, so it must not run on the database. Safe to run twice and
 * on an empty database.
 */
function applyUpgradeToV26(): void {
  for (const statement of listIndexStatements()) {
    db().exec(statement);
  }
}

/**
 * v27: the daily cycle's "Team Manager pass" slot becomes a step that runs the Team Manager playbook. Only a saved step
 * that is still the shipped slot is changed, as a new workflow version; a project without the playbook skips it when the
 * cycle runs, and a run in progress keeps its own copy of the steps. The step is written out here, not taken from the
 * templates. New optional fields (`outcomeCheck`, `noModelCall`, a report's `policy`) need no rewrite. Safe to run
 * twice and on an empty database.
 */
function applyUpgradeToV27(): void {
  for (const definition of listRecords<WorkflowDefinition>("workflow_definition")) {
    if (definition.templateKey !== "daily-cycle") continue;
    let changed = false;
    const steps = definition.steps.map((step): StepDefinition => {
      const shipped =
        step.id === "team_manager" &&
        step.uses === "slot" &&
        step.kind === "owner" &&
        step.name === "Team Manager pass" &&
        step.role === "Team Manager" &&
        step.slot === "The Team Manager is added by its own work." &&
        !step.needs.length;
      if (!shipped) return step;
      changed = true;
      return { id: "team_manager", name: "Team Manager pass", role: "Team Manager", kind: "playbook", uses: "playbook", params: { templateKey: "team-manager-owner" }, needs: [] };
    });
    if (!changed) continue;
    const timestamp = new Date().toISOString();
    const updated: WorkflowDefinition = { ...definition, steps, version: definition.version + 1, updatedAt: timestamp };
    putWorkflowRecord("workflow_definition", updated);
    putWorkflowRecord<WorkflowVersion>("workflow_version", {
      id: `${updated.id}@${updated.version}`,
      workflowId: updated.id,
      projectId: updated.projectId,
      number: updated.version,
      definition: updated,
      author: "system",
      note: "The Team Manager pass now runs the Team Manager.",
      createdAt: timestamp
    });
    logger.info("saved daily cycle updated for the Team Manager", { projectId: definition.projectId, workflowId: definition.id, version: updated.version });
  }
}

/**
 * v28: the `check_timeout:<session>` metadata records, a new key, so there is nothing to rewrite. Older code would not
 * read them and could accept a turn whose check timed out, so it must not run on the database. Safe to run twice and on
 * an empty database.
 */
function applyUpgradeToV28(): void {
  // Nothing to rewrite.
}

/**
 * v29: plans the app closes before they start (`closedReason`, `waitingSince` on sessions), the task fields
 * `askPlanApproval`, `planAlone`, `gaveWayAt`, `requeuedAfter`, hold reason "gave_way" and the `release_plan` decision.
 * No stored record changes. Older code would restart or miscount a closed session and drop a carried question, so it
 * must not run on the database. Safe to run twice and on an empty database.
 */
function applyUpgradeToV29(): void {
  // Nothing to rewrite.
}

/**
 * v30: the session status `pending_input` is removed. Nothing but the seed data set it, so existing rows become
 * `refining`, keeping `updatedAt`. Safe to run twice and on an empty database.
 */
function applyUpgradeToV30(): void {
  for (const session of listRecords<Session>(TYPE_SESSION)) {
    if ((session.status as string) !== "pending_input") continue;
    upsertRecord(TYPE_SESSION, session.id, { ...session, status: "refining" });
  }
}

/**
 * v31: agents are removed. Sessions and playbooks written from now on carry no `agentId`; no record is changed or
 * deleted. Bumped so older code, which needs an agent on every record, refuses the database. Safe to run twice and on
 * an empty database.
 */
function applyUpgradeToV31(): void {
  // Nothing to rewrite.
}

/**
 * v32: the record type `decision_rule` and the optional decision fields `reasonCodes` and `ownersAllApproved`. No stored
 * record changes. Older code would not revoke a project's rules when it deletes the project, so it must not run on the
 * database. Safe to run twice and on an empty database.
 */
function applyUpgradeToV32(): void {
  // Nothing to rewrite.
}

/**
 * v33: accounts have a kind, and the operator has an account of its own. Existing accounts are people. Answers and audit
 * entries stored before this keep having no kind: who really made them is not known, so nothing fills it in. Safe to
 * run twice and on an empty database: an operator account that exists is left as it is.
 */
function applyUpgradeToV33(): void {
  for (const user of listUsers()) {
    if (!user.kind) upsertRecord(TYPE_USER, user.id, { ...user, kind: "person" });
  }
  if (getUserById(OPERATOR_USER_ID)) return;
  const timestamp = new Date().toISOString();
  const operator: User = {
    id: OPERATOR_USER_ID,
    // "operator", unless a person already has that name.
    username: buildUsernameFromEmail(OPERATOR_EMAIL),
    email: OPERATOR_EMAIL,
    // Not a hash of anything, so `verifyPassword` refuses every password.
    passwordHash: "",
    role: "standard",
    kind: "operator",
    active: true,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_USER, operator.id, operator);
  if (operator.username !== "operator") {
    logger.warn("the name operator is taken by a person's account; the operator account got another", { userId: operator.id, username: operator.username });
  }
  if (getProjectById(TEMPLATE_PROJECT_ID)) {
    const id = nextSequentialId(TYPE_PROJECT_MEMBER, "pm-", 0);
    upsertRecord(TYPE_PROJECT_MEMBER, id, { id, projectId: TEMPLATE_PROJECT_ID, userId: operator.id } satisfies ProjectMember);
  }
}

/**
 * Version 34: the planner and the builder of every project get a model and effort of their own; until now both ran on
 * Claude Code's default. A role that has an entry keeps it, an empty one included, and no playbook is touched. Safe to
 * run twice and on an empty database.
 */
function applyUpgradeToV34(): void {
  for (const project of listAllProjects()) {
    if (MODEL_ROLES.every((role) => project.roleModels?.[role])) continue;
    upsertRecord(TYPE_PROJECT, project.id, {
      ...project,
      roleModels: { planner: { ...DEFAULT_ROLE_MODEL }, builder: { ...DEFAULT_ROLE_MODEL }, ...project.roleModels }
    } satisfies Project);
  }
}

/**
 * v35: why a failed session ended (`endReason` on sessions). Backfills only `rejected`, from the audit record that
 * releasing a rejected plan wrote for a person's answer. `updatedAt` is left alone. Older rows with no such record stay
 * failed. Safe to run twice and on an empty database.
 */
function applyUpgradeToV35(): void {
  const rejected = new Set(
    listRecords<AutopilotAuditEntry>(TYPE_AUTOPILOT_AUDIT)
      .filter((entry) => entry.ruleId === "plan_approval" && entry.kind === "recorded" && entry.actor !== "autopilot")
      .filter((entry) => entry.refs?.sessionId && entry.summary === `Closed ${entry.refs.sessionId}; its tasks went back to the queue`)
      .map((entry) => entry.refs!.sessionId)
  );
  for (const session of listRecords<Session>(TYPE_SESSION)) {
    if (!rejected.has(session.id) || session.status !== "failed" || session.closedReason || session.endReason || session.reflectionStatus) continue;
    upsertRecord(TYPE_SESSION, session.id, { ...session, endReason: "rejected" });
  }
}

function applyUpgradeStep(fromVersion: number): void {
  if (process.env.RF_FORCE_DATA_UPGRADE_FAILURE === "1") {
    throw new Error("Forced data upgrade failure (RF_FORCE_DATA_UPGRADE_FAILURE=1).");
  }

  if (fromVersion === 0) {
    applyUpgradeToV1();
    return;
  }
  if (fromVersion === 1) {
    applyUpgradeToV2();
    return;
  }
  if (fromVersion === 2) {
    applyUpgradeToV3();
    return;
  }
  if (fromVersion === 3) {
    applyUpgradeToV4();
    return;
  }
  if (fromVersion === 4) {
    applyUpgradeToV5();
    return;
  }
  if (fromVersion === 5) {
    applyUpgradeToV6();
    return;
  }
  if (fromVersion === 6) {
    applyUpgradeToV7();
    return;
  }
  if (fromVersion === 7) {
    applyUpgradeToV8();
    return;
  }
  if (fromVersion === 8) {
    applyUpgradeToV9();
    return;
  }
  if (fromVersion === 9) {
    applyUpgradeToV10();
    return;
  }
  if (fromVersion === 10) {
    applyUpgradeToV11();
    return;
  }
  if (fromVersion === 11) {
    applyUpgradeToV12();
    return;
  }
  if (fromVersion === 12) {
    applyUpgradeToV13();
    return;
  }
  if (fromVersion === 13) {
    applyUpgradeToV14();
    return;
  }
  if (fromVersion === 14) {
    applyUpgradeToV15();
    return;
  }
  if (fromVersion === 15) {
    applyUpgradeToV16();
    return;
  }
  if (fromVersion === 16) {
    applyUpgradeToV17();
    return;
  }
  if (fromVersion === 17) {
    applyUpgradeToV18();
    return;
  }
  if (fromVersion === 18) {
    applyUpgradeToV19();
    return;
  }
  if (fromVersion === 19) {
    applyUpgradeToV20();
    return;
  }
  if (fromVersion === 20) {
    applyUpgradeToV21();
    return;
  }
  if (fromVersion === 21) {
    applyUpgradeToV22();
    return;
  }
  if (fromVersion === 22) {
    applyUpgradeToV23();
    return;
  }
  if (fromVersion === 23) {
    applyUpgradeToV24();
    return;
  }
  if (fromVersion === 24) {
    applyUpgradeToV25();
    return;
  }
  if (fromVersion === 25) {
    applyUpgradeToV26();
    return;
  }
  if (fromVersion === 26) {
    applyUpgradeToV27();
    return;
  }
  if (fromVersion === 27) {
    applyUpgradeToV28();
    return;
  }
  if (fromVersion === 28) {
    applyUpgradeToV29();
    return;
  }
  if (fromVersion === 29) {
    applyUpgradeToV30();
    return;
  }
  if (fromVersion === 30) {
    applyUpgradeToV31();
    return;
  }
  if (fromVersion === 31) {
    applyUpgradeToV32();
    return;
  }
  if (fromVersion === 32) {
    applyUpgradeToV33();
    return;
  }
  if (fromVersion === 33) {
    applyUpgradeToV34();
    return;
  }
  if (fromVersion === 34) {
    applyUpgradeToV35();
    return;
  }

  throw new Error(`No upgrade path defined from schema version ${fromVersion}.`);
}

/** Whether a person said yes, in this app's own project, to exactly what the list enters for this step, and nothing else is gone. */
function personAllowedUpgrade(stepName: string, losses: string[]): boolean {
  const entered = (upgradeLosses as Record<string, string[] | undefined>)[stepName] ?? [];
  if (!losses.every((loss) => entered.includes(loss))) return false;
  const asked = listRecords<AttentionItem>(TYPE_ATTENTION_ITEM).filter(({ projectId }) => projectId === TEMPLATE_PROJECT_ID);
  return allowedMustAsk(asked).some(({ fingerprint }) => fingerprint === lossesFingerprint(stepName, entered));
}

export function runDataUpgrades(): void {
  ensureMetadataTableExists();
  const targetVersion = parseSchemaVersion(CURRENT_DATA_SCHEMA_VERSION);
  const readVersion = () => {
    const version = parseSchemaVersion(getMetadata(METADATA_DATA_SCHEMA_VERSION));
    if (version > targetVersion) {
      throw new Error(`Database schema version ${version} is newer than supported version ${targetVersion}. Refusing startup.`);
    }
    return version;
  };
  if (readVersion() === targetVersion) {
    return;
  }
  const backup = backUpBeforeUpgrade(db(), targetVersion);
  if (backup) logger.info("database copied before its upgrade", { path: backup, toVersion: targetVersion });

  // Several processes can open a database that is behind: the build's page-data workers share one new file, and the
  // app and the agent host share the live one. Each step runs with the write lock held (an immediate transaction) and
  // re-reads the version under it, so a step runs once and its version is written with it. Two build workers each
  // adding the same column failed a deploy on 2026-12-23 ("duplicate column name").
  const step = db().transaction((): boolean => {
    const currentVersion = readVersion();
    if (currentVersion >= targetVersion) {
      return false;
    }
    guardUpgradeStep(db(), currentVersion + 1, () => applyUpgradeStep(currentVersion), personAllowedUpgrade);
    setMetadata(METADATA_DATA_SCHEMA_VERSION, String(currentVersion + 1));
    return true;
  });
  while (step.immediate()) {
    // One step per transaction keeps each hold of the write lock short.
  }
}

export function getDataSchemaVersionForTests(): string | undefined {
  ensureMetadataTableExists();
  return getMetadata(METADATA_DATA_SCHEMA_VERSION);
}

/** The operator's account is never a person's, whatever its record says: an update of the data could have changed it. */
function withFixedKind(user: User): User {
  return user.id === OPERATOR_USER_ID && user.kind !== "operator" ? { ...user, kind: "operator" } : user;
}

export function listUsers(): User[] {
  return listRecords<User>(TYPE_USER).map(withFixedKind);
}

export function getUserById(userId: string): User | undefined {
  const user = getRecord<User>(TYPE_USER, userId);
  return user && withFixedKind(user);
}

/** The operator's or a delegate's account: it never signs in, holds no session or token and no GitHub connection. */
export function isNonPersonAccount(userId: string): boolean {
  const user = getUserById(userId);
  return user !== undefined && user.kind !== "person";
}

/** What a record says about who acted, read from the stored account: a caller cannot choose it. */
function actorKindOf(actor: string): ActorKind {
  return actor === "autopilot" ? "app" : (getUserById(actor)?.kind ?? "unknown");
}

export function listProjectsForUser(userId: string): Project[] {
  const memberships = listRecords<ProjectMember>(TYPE_PROJECT_MEMBER)
    .filter((membership) => membership.userId === userId)
    .map((membership) => membership.projectId);
  const allowed = new Set(memberships);
  return listRecords<Project>(TYPE_PROJECT).filter((project) => allowed.has(project.id));
}

export function listAllProjects(): Project[] {
  return listRecords<Project>(TYPE_PROJECT);
}

export function getProjectById(projectId: string): Project | undefined {
  return getRecord<Project>(TYPE_PROJECT, projectId);
}

export function isProjectInitializationRequired(projectId: string): boolean {
  const project = getProjectById(projectId);
  if (!project) {
    return false;
  }
  // Initialization scaffolds a brand-new codebase; an imported repository already has one.
  if (project.repositorySource === "imported") {
    return false;
  }

  const repositories = listRepositoriesForProject(projectId);
  const moduleRepositories = repositories.filter((repository) => repository.repositoryType === "module");
  const completionRepoId = project.initializationRepositoryId?.trim() || "";
  const completionRepoExists = completionRepoId
    ? moduleRepositories.some((repository) => repository.id === completionRepoId)
    : false;

  if (completionRepoId && !completionRepoExists) {
    return true;
  }

  if (repositories.length === 1 && repositories[0]?.repositoryType === "parent") {
    return !(project.initializedAt && completionRepoExists);
  }

  return false;
}

export function suggestRepositoryNameFromPrompt(input: { prompt: string; projectName: string }): string {
  const stopWords = new Set([
    "a",
    "an",
    "and",
    "as",
    "at",
    "build",
    "by",
    "for",
    "from",
    "in",
    "into",
    "is",
    "it",
    "of",
    "on",
    "or",
    "project",
    "that",
    "the",
    "to",
    "with"
  ]);

  const tokens = input.prompt
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => !stopWords.has(token));

  const candidate = slugify(tokens.slice(0, 3).join("-"));
  if (candidate) {
    return candidate;
  }

  const projectSlug = slugify(input.projectName);
  return projectSlug ? `${projectSlug}-service` : "project-service";
}

export function submitProjectKickoff(input: { projectId: string; userId: string; prompt: string }): Project | undefined {
  const prompt = input.prompt.trim();
  if (!prompt) {
    return undefined;
  }

  const project = getProjectById(input.projectId);
  if (!project) {
    return undefined;
  }

  const timestamp = new Date().toISOString();
  const updated: Project = {
    ...project,
    initializationPrompt: prompt,
    initializationSuggestedRepoName: suggestRepositoryNameFromPrompt({ prompt, projectName: project.name }),
    initializedAt: undefined,
    initializationAcceptedRepoName: undefined,
    initializationRepositoryId: undefined,
    initializedByUserId: undefined,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_PROJECT, updated.id, updated);
  return updated;
}

export function listRepositoryGeneratedFiles(repositoryId: string): RepositoryGeneratedFile[] {
  return listRecords<RepositoryGeneratedFile>(TYPE_REPOSITORY_GENERATED_FILE).filter((file) => file.repositoryId === repositoryId);
}

export async function completeProjectInitialization(input: {
  projectId: string;
  userId: string;
  repositoryName: string;
  createRemoteRepository?: (args: {
    accessToken: string;
    githubOrg: string;
    githubRepoName: string;
    description: string;
  }) => Promise<{ ok: true; value: { id: string; githubUrl: string } } | { ok: false; error: "repository_exists" | "github_api_failure"; errorDescription: string }>;
  deleteRemoteRepository?: (args: {
    accessToken: string;
    githubOrg: string;
    githubRepoName: string;
  }) => Promise<void | DeleteRemoteRepositoryResult>;
}): Promise<
  | { ok: true; value: { project: Project; repository: ServiceRepository } }
  | {
      ok: false;
      error: "invalid_input" | "project_not_found" | "kickoff_missing" | GithubInitError;
      errorDescription: string;
    }
> {
  const requestedRepositoryName = input.repositoryName.trim();
  const baseRepositoryName = slugify(requestedRepositoryName);
  if (!baseRepositoryName) {
    return {
      ok: false,
      error: "invalid_input",
      errorDescription: "Repository name is required and must include letters or numbers."
    };
  }

  const project = getProjectById(input.projectId);
  if (!project) {
    return {
      ok: false,
      error: "project_not_found",
      errorDescription: "Project not found."
    };
  }
  if (!project.initializationPrompt) {
    return {
      ok: false,
      error: "kickoff_missing",
      errorDescription: "Kickoff prompt is required before completing initialization."
    };
  }

  if (project.initializedAt && project.initializationRepositoryId) {
    const existing = listServiceRepositories(project.id).find((repository) => repository.id === project.initializationRepositoryId);
    if (existing) {
      return { ok: true, value: { project, repository: existing } };
    }
  }

  const moduleResult = await createModuleRepositoryWithGithub({
    projectId: project.id,
    userId: input.userId,
    name: baseRepositoryName,
    description: `Initialized from kickoff: ${summarizePrompt(project.initializationPrompt)}`,
    createRemoteRepository: input.createRemoteRepository,
    deleteRemoteRepository: input.deleteRemoteRepository
  });
  if (!moduleResult.ok) {
    return {
      ok: false,
      error: moduleResult.error,
      errorDescription: moduleResult.errorDescription
    };
  }

  const timestamp = new Date().toISOString();
  const files = buildInitializationGeneratedFiles({
    project,
    repository: moduleResult.value,
    prompt: project.initializationPrompt,
    generatedAt: timestamp
  });
  for (const file of files) {
    upsertRecord(TYPE_REPOSITORY_GENERATED_FILE, file.id, file);
  }

  const updatedProject: Project = {
    ...project,
    initializationAcceptedRepoName: moduleResult.value.name,
    initializationRepositoryId: moduleResult.value.id,
    initializedAt: timestamp,
    initializedByUserId: input.userId,
    lastActivityAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_PROJECT, updatedProject.id, updatedProject);

  return { ok: true, value: { project: updatedProject, repository: moduleResult.value } };
}

export function hasProjectAccess(userId: string, projectId: string): boolean {
  return listRecords<ProjectMember>(TYPE_PROJECT_MEMBER).some((member) => member.userId === userId && member.projectId === projectId);
}

export function listSessionsForUserProjects(userId: string): Session[] {
  const ids = new Set(listProjectsForUser(userId).map((project) => project.id));
  return listRecords<Session>(TYPE_SESSION).filter((session) => ids.has(session.projectId));
}

/** Every project's sessions: for restart recovery only, never for a screen. */
export function listAllSessions(): Session[] {
  return listRecords<Session>(TYPE_SESSION);
}

export function listSessionsForProject(projectId: string): Session[] {
  return listRecords<Session>(TYPE_SESSION).filter((session) => session.projectId === projectId);
}

export function getSessionById(sessionId: string): Session | undefined {
  return getRecord<Session>(TYPE_SESSION, sessionId);
}

export function listRecentRunningSessionViews(userId: string): Array<{
  sessionId: string;
  projectId: string;
  projectName: string;
  status: "executing";
}> {
  const projectMap = new Map(listAllProjects().map((project) => [project.id, project.name]));

  const member = listProjectsForUser(userId).map((project) => project.id);
  const running = pageSessions({ projectIds: member, memberProjectIds: member }, { status: "executing" }, {}).items;
  return (running as Array<Session & { status: "executing" }>)
    .map((session) => ({
      sessionId: session.id,
      projectId: session.projectId,
      projectName: projectMap.get(session.projectId) ?? "Unknown Project",
      status: session.status
    }));
}

function toServiceRepository(repository: ProjectRepository): ServiceRepository {
  const parentRepository = listRepositoriesForProject(repository.projectId).find((row) => row.repositoryType === "parent");
  return {
    id: repository.id,
    projectId: repository.projectId,
    parentRepositoryId: parentRepository?.id || repository.id,
    name: repository.name,
    description: repository.description,
    githubRepoId: repository.githubRepoId,
    githubUrl: repository.githubUrl,
    submodulePath: repository.submodulePath || "unknown",
    status: repository.status,
    fileCount: repository.fileCount,
    linesOfCode: repository.linesOfCode,
    lastCommit: repository.lastCommit,
    updatedAt: repository.updatedAt
  };
}

export function listRepositoriesForProject(projectId: string): ProjectRepository[] {
  return listProjectRepositoriesTable(projectId);
}

export function getProjectRepositoryById(projectId: string, repositoryId: string): ProjectRepository | undefined {
  return getProjectRepositoryTable(projectId, repositoryId);
}

export function listProjectRepositories(projectId: string): { parent: ParentRepository | undefined; modules: ServiceRepository[] } {
  return {
    parent: getParentRepositoryByProjectId(projectId),
    modules: listRepositoriesForProject(projectId)
      .filter((repository) => repository.repositoryType === "module")
      .map(toServiceRepository)
  };
}

export function getParentRepositoryByProjectId(projectId: string): ParentRepository | undefined {
  const parentRepositoryRecord = listRepositoriesForProject(projectId).find((repository) => repository.repositoryType === "parent");
  if (!parentRepositoryRecord) {
    return undefined;
  }

  const existing = getRecord<ParentRepository>(TYPE_PARENT_REPOSITORY, parentRepositoryRecord.id);
  if (existing) {
    return existing;
  }

  return {
    id: parentRepositoryRecord.id,
    projectId: parentRepositoryRecord.projectId,
    githubOrg: parentRepositoryRecord.githubOrg,
    githubRepoName: parentRepositoryRecord.githubRepoName,
    githubRepoId: parentRepositoryRecord.githubRepoId,
    githubUrl: parentRepositoryRecord.githubUrl,
    defaultBranch: parentRepositoryRecord.defaultBranch,
    agentsMdContent: "",
    claudeMdContent: "",
    submodules: [],
    updatedAt: parentRepositoryRecord.updatedAt
  };
}

/** How a GitHub authorization is stored: the token encrypted with APP_ENCRYPTION_KEY, never in plain text. */
type StoredGithubAuthorization = Omit<GithubAuthorization, "accessToken"> & {
  accessTokenEncrypted?: EncryptedSecret;
  /** Plain-text tokens from before schema v5; the v5 upgrade encrypts them. */
  accessToken?: string;
  /** Set when revoking the token at GitHub failed; connecting again writes a new record without it. */
  revokeFailedAt?: string;
};

function toStoredGithubAuthorization(authorization: GithubAuthorization): StoredGithubAuthorization {
  const { accessToken, ...rest } = authorization;
  return { ...rest, accessTokenEncrypted: encryptSecret(accessToken) };
}

function fromStoredGithubAuthorization(stored: StoredGithubAuthorization | undefined): GithubAuthorization | undefined {
  if (!stored) {
    return undefined;
  }
  const { accessTokenEncrypted, accessToken: legacyToken, ...rest } = stored;
  if (!accessTokenEncrypted) {
    return legacyToken ? { ...rest, accessToken: legacyToken } : undefined;
  }
  try {
    return { ...rest, accessToken: decryptSecret(accessTokenEncrypted) };
  } catch (error) {
    // Encrypted with another APP_ENCRYPTION_KEY (it was rotated): the user has to connect GitHub again.
    logger.warn("stored GitHub token unreadable with the current APP_ENCRYPTION_KEY; reconnect GitHub", {
      userId: stored.userId,
      githubOrg: stored.githubOrg,
      error: serializeError(error)
    });
    return undefined;
  }
}

export function connectGithubForUserOrg(input: {
  userId: string;
  githubOrg: string;
  scopes?: string[];
  accessToken?: string;
}): GithubAuthorization {
  if (isNonPersonAccount(input.userId)) {
    throw new Error("Only a person's account can hold a GitHub connection.");
  }
  const authorization: GithubAuthorization = {
    userId: input.userId,
    githubOrg: input.githubOrg,
    accessToken: input.accessToken || `gho_${randomBytes(16).toString("hex")}`,
    scopes: input.scopes && input.scopes.length > 0 ? input.scopes : defaultGithubScopes,
    connectedAt: new Date().toISOString()
  };

  upsertRecord(TYPE_GITHUB_AUTH, githubAuthorizationKey(input.userId, input.githubOrg), toStoredGithubAuthorization(authorization));
  upsertRecord(TYPE_GITHUB_ORG, githubOrganizationKey(input.userId, input.githubOrg), {
    id: githubOrganizationKey(input.userId, input.githubOrg),
    userId: input.userId,
    githubOrg: input.githubOrg
  });

  return { ...authorization };
}

/** A stored GitHub connection that can read the project's repository (initializer first, then members). Read-only use only. */
export function findGithubAuthorizationForProject(projectId: string): GithubAuthorization | undefined {
  const project = getProjectById(projectId);
  if (!project) {
    return undefined;
  }
  const candidates = [
    ...(project.initializedByUserId ? [project.initializedByUserId] : []),
    ...listRecords<ProjectMember>(TYPE_PROJECT_MEMBER)
      .filter((member) => member.projectId === projectId)
      .map((member) => member.userId)
  ];
  for (const userId of candidates) {
    const authorization = getGithubAuthorization(userId, project.githubOrg);
    if (authorization?.accessToken) {
      return authorization;
    }
  }
  return undefined;
}

export function getGithubAuthorization(userId: string, githubOrg: string): GithubAuthorization | undefined {
  return fromStoredGithubAuthorization(getRecord<StoredGithubAuthorization>(TYPE_GITHUB_AUTH, githubAuthorizationKey(userId, githubOrg)));
}

export function connectGithubForUser(input: {
  userId: string;
  accessToken?: string;
  scopes?: string[];
  organizations?: string[];
}): { organizations: string[]; authorizations: GithubAuthorization[] } {
  const organizations = (input.organizations && input.organizations.length > 0 ? input.organizations : defaultGithubOrganizations)
    .map((organization) => organization.trim())
    .filter(Boolean);
  const uniqueOrganizations = Array.from(new Set(organizations));
  const authorizations = uniqueOrganizations.map((organization) =>
    connectGithubForUserOrg({
      userId: input.userId,
      githubOrg: organization,
      scopes: input.scopes,
      accessToken: input.accessToken
    })
  );

  return {
    organizations: uniqueOrganizations,
    authorizations
  };
}

export function listGithubOrganizationsForUser(userId: string): string[] {
  return listRecords<{ userId: string; githubOrg: string }>(TYPE_GITHUB_ORG)
    .filter((record) => record.userId === userId)
    .map((record) => record.githubOrg);
}

/** Any stored GitHub authorization for the user (one OAuth token covers all of the user's accounts). */
export function getAnyGithubAuthorizationForUser(userId: string): GithubAuthorization | undefined {
  return listRecords<StoredGithubAuthorization>(TYPE_GITHUB_AUTH)
    .filter((record) => record.userId === userId)
    .sort((a, b) => b.connectedAt.localeCompare(a.connectedAt))
    .map((record) => fromStoredGithubAuthorization(record))
    .find((authorization) => authorization !== undefined);
}

export interface GithubConnection {
  githubOrg: string;
  status: "connected" | "unreadable";
  revokeFailed: boolean;
}

/** The user's own stored connections, for the disconnect list. Never carries a token. */
export function listGithubConnectionsForUser(userId: string): GithubConnection[] {
  return listRecords<StoredGithubAuthorization>(TYPE_GITHUB_AUTH)
    .filter((record) => record.userId === userId)
    .map((record) => ({
      githubOrg: record.githubOrg,
      status: fromStoredGithubAuthorization(record) ? ("connected" as const) : ("unreadable" as const),
      revokeFailed: Boolean(record.revokeFailedAt)
    }))
    .sort((a, b) => a.githubOrg.localeCompare(b.githubOrg));
}

/** Whether any other stored connection, of any user, holds this same token. */
export function isGithubTokenUsedElsewhere(userId: string, githubOrg: string, accessToken: string): boolean {
  return listRecords<StoredGithubAuthorization>(TYPE_GITHUB_AUTH)
    .filter((record) => record.userId !== userId || record.githubOrg !== githubOrg)
    .some((record) => fromStoredGithubAuthorization(record)?.accessToken === accessToken);
}

export function markGithubRevokeFailed(userId: string, githubOrg: string): void {
  const key = githubAuthorizationKey(userId, githubOrg);
  const stored = getRecord<StoredGithubAuthorization>(TYPE_GITHUB_AUTH, key);
  if (stored) upsertRecord(TYPE_GITHUB_AUTH, key, { ...stored, revokeFailedAt: new Date().toISOString() });
}

export function deleteGithubConnection(userId: string, githubOrg: string): void {
  db().transaction(() => {
    deleteRecord(TYPE_GITHUB_AUTH, githubAuthorizationKey(userId, githubOrg));
    deleteRecord(TYPE_GITHUB_ORG, githubOrganizationKey(userId, githubOrg));
  })();
}

/** Parses "owner/name", "https://github.com/owner/name(.git)" or "git@github.com:owner/name.git". */
export function parseGithubRepositoryReference(value: string): { owner: string; name: string } | undefined {
  const trimmed = value.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const match = /^(?:https?:\/\/(?:www\.)?github\.com\/|git@github\.com:)?([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/.exec(trimmed);
  if (!match || match[2] === "." || match[2] === "..") {
    return undefined;
  }
  return { owner: match[1], name: match[2] };
}

export type GithubImportError =
  | "invalid_repository_reference"
  | "github_not_connected"
  | "repository_not_found"
  | "repository_archived"
  | "repository_already_imported"
  | "github_api_failure"
  | "storage_failure"
  | "git_failure";

/**
 * Creates a project whose parent repository is an existing GitHub repository (for example the factory's own repo).
 * Unlike initializeProjectWithGithub, a failure here only rolls back local state: the remote repository is never deleted.
 */
export async function importProjectFromGithub(input: {
  name: string;
  description: string;
  repository: string;
  createdByUserId: string;
  fetchRepository: (args: { accessToken: string; owner: string; name: string }) => Promise<
    | {
        ok: true;
        value: { id: string; owner: string; name: string; githubUrl: string; defaultBranch: string; canPush: boolean; archived: boolean };
      }
    | { ok: false; error: "repository_not_found" | "github_api_failure"; errorDescription: string }
  >;
}): Promise<{ ok: true; value: Project; canPush: boolean } | { ok: false; error: GithubImportError; errorDescription: string }> {
  const reference = parseGithubRepositoryReference(input.repository);
  if (!reference) {
    return { ok: false, error: "invalid_repository_reference", errorDescription: "Enter the repository as owner/name or a github.com URL." };
  }
  const authorization =
    getGithubAuthorization(input.createdByUserId, reference.owner) ?? getAnyGithubAuthorizationForUser(input.createdByUserId);
  if (!authorization) {
    return { ok: false, error: "github_not_connected", errorDescription: "Connect GitHub before importing a repository." };
  }

  const remote = await input.fetchRepository({ accessToken: authorization.accessToken, owner: reference.owner, name: reference.name });
  if (!remote.ok) {
    return remote;
  }
  // The user may have disconnected while GitHub was answering: a removed connection must not be written back.
  if (getGithubAuthorization(input.createdByUserId, authorization.githubOrg)?.accessToken !== authorization.accessToken) {
    return { ok: false, error: "github_not_connected", errorDescription: "The GitHub connection changed. Connect GitHub and import again." };
  }
  if (remote.value.archived) {
    return { ok: false, error: "repository_archived", errorDescription: "Archived repositories are read-only and cannot be imported." };
  }
  const alreadyImported = listAllProjects().find(
    (project) =>
      project.githubOrg.toLowerCase() === remote.value.owner.toLowerCase() &&
      project.githubRepoName.toLowerCase() === remote.value.name.toLowerCase()
  );
  if (alreadyImported) {
    return {
      ok: false,
      error: "repository_already_imported",
      errorDescription: `${remote.value.owner}/${remote.value.name} is already the parent repository of project ${alreadyImported.name}.`
    };
  }

  let createdProject: Project | undefined;
  let before: ProjectCleanup["leave"];
  let registeredOwner = false;
  try {
    // Later git operations look the token up by repository owner.
    if (!getGithubAuthorization(input.createdByUserId, remote.value.owner)) {
      connectGithubForUserOrg({
        userId: input.createdByUserId,
        githubOrg: remote.value.owner,
        scopes: authorization.scopes,
        accessToken: authorization.accessToken
      });
      registeredOwner = true;
    }

    createdProject = createProject({
      name: input.name,
      description: input.description,
      githubOrg: remote.value.owner,
      createdByUserId: input.createdByUserId,
      existingRepository: {
        githubRepoName: remote.value.name,
        githubRepoId: remote.value.id,
        githubUrl: remote.value.githubUrl,
        defaultBranch: remote.value.defaultBranch
      }
    });
    before = (await import("@/lib/project-cleanup")).existingProjectArtifacts(createdProject.id);
    installOwnerTemplatesForProject(createdProject.id, { enableSchedules: true });
    const settings = getSystemSettings();
    const checkoutResult = cloneOrUpdateParentRepository({
      storagePath: settings.sourceCodeRoot,
      projectId: createdProject.id,
      githubOrg: remote.value.owner,
      githubRepoName: remote.value.name,
      defaultBranch: remote.value.defaultBranch,
      accessToken: authorization.accessToken
    });
    if (!checkoutResult.ok) {
      throw Object.assign(new Error(checkoutResult.errorDescription), { importError: "git_failure" as const });
    }
    return { ok: true, value: createdProject, canPush: remote.value.canPush };
  } catch (error) {
    if (createdProject) {
      await rollbackProjectArtifacts(createdProject.id, before);
    }
    // The copy made above goes only while another record holds the token: as the last one it stays, so that the
    // user can still revoke it (they may have disconnected the other while the rollback ran).
    if (
      registeredOwner &&
      getGithubAuthorization(input.createdByUserId, remote.value.owner)?.accessToken === authorization.accessToken &&
      isGithubTokenUsedElsewhere(input.createdByUserId, remote.value.owner, authorization.accessToken)
    ) {
      deleteRecord(TYPE_GITHUB_AUTH, githubAuthorizationKey(input.createdByUserId, remote.value.owner));
      deleteRecord(TYPE_GITHUB_ORG, githubOrganizationKey(input.createdByUserId, remote.value.owner));
    }
    const importError = (error as { importError?: GithubImportError }).importError;
    return {
      ok: false,
      error: importError ?? "storage_failure",
      errorDescription: error instanceof Error ? error.message : "Project storage failed."
    };
  }
}

function createGithubRepository(input: {
  userId: string;
  githubOrg: string;
  githubRepoName: string;
}): { ok: true; value: { id: string; githubUrl: string } } | { ok: false; error: "github_not_connected" | "repository_exists" } {
  const authorization = getGithubAuthorization(input.userId, input.githubOrg);
  if (!authorization) {
    return { ok: false, error: "github_not_connected" };
  }

  const key = githubRepositoryKey(input.githubOrg, input.githubRepoName);
  const existing = getRecord<GithubRemoteRepository>(TYPE_GITHUB_REMOTE_REPO, key);
  if (existing) {
    return { ok: false, error: "repository_exists" };
  }

  const repository: GithubRemoteRepository = {
    id: nextSequentialId(TYPE_GITHUB_REMOTE_REPO, "ghr-remote-", 1000),
    githubOrg: input.githubOrg,
    githubRepoName: input.githubRepoName,
    githubUrl: `https://github.com/${input.githubOrg}/${input.githubRepoName}`,
    createdByUserId: input.userId,
    createdAt: new Date().toISOString()
  };

  upsertRecord(TYPE_GITHUB_REMOTE_REPO, key, repository);
  return { ok: true, value: { id: repository.id, githubUrl: repository.githubUrl } };
}

function deleteGithubRepository(githubOrg: string, githubRepoName: string): void {
  deleteRecord(TYPE_GITHUB_REMOTE_REPO, githubRepositoryKey(githubOrg, githubRepoName));
}

const sameGithubRepositoryKey = (owner: string, name: string) => `${owner}/${name}`.toLowerCase();

/** Whether a remaining repository of the project names this GitHub repository, ignoring case. */
function projectStillNames(projectId: string, repository: GitHubRepository): boolean {
  const wanted = sameGithubRepositoryKey(repository.owner, repository.name);
  return listRepositoriesForProject(projectId).some((other) => sameGithubRepositoryKey(other.githubOrg, other.githubRepoName) === wanted);
}

/**
 * Best effort, once the records are gone: the mirrors are a rebuildable cache, and a refused or failed removal
 * (removeGitMirrors logs it) never fails the deletion. A repository's mirror is kept while a remaining record of the
 * project names the same GitHub repository; mirror folder names are lower case, so case is ignored.
 */
function removeMirrorsAfterDeletion(projectId: string, repository?: GitHubRepository): void {
  try {
    if (repository && projectStillNames(projectId, repository)) {
      return;
    }
    removeGitMirrors({ projectId, repository, otherProjectIds: listAllProjects().map((project) => project.id) });
  } catch (error) {
    logger.warn("git mirror cleanup failed", { projectId, error: serializeError(error) });
  }
}

/** Best effort, once the records are gone: nothing else ever visits a deleted project's worktrees. */
function removeWorktreesAfterDeletion(projectId: string, mode?: GitRuntimeMode): void {
  try {
    removeProjectWorktrees({ projectId, sourceCodeRoot: getSystemSettings().sourceCodeRoot, mode });
  } catch (error) {
    logger.warn("worktree cleanup after a project deletion failed", { projectId, error: serializeError(error) });
  }
}

/**
 * Undoes a creation or import that failed: the records, then the server artifacts, by the same cleanup a deletion runs.
 * Only what this attempt made is removed (`before` says what was there already).
 */
async function rollbackProjectArtifacts(projectId: string, before: ProjectCleanup["leave"]): Promise<void> {
  const { planProjectCleanup, runProjectCleanup } = await import("@/lib/project-cleanup");
  db().transaction(() => {
    // Planned before the records go; the settings that place the folders are not the project's.
    // Without a look at what was there, nothing on the server is taken to be this attempt's.
    saveProjectCleanup({ ...planProjectCleanup(projectId, true), leave: before ?? { home: true, code: true, user: true } });
    rollbackProjectCreation(projectId);
  })();
  await runProjectCleanup(projectId);
}

function rollbackProjectCreation(projectId: string): void {
  const parent = getParentRepositoryByProjectId(projectId);
  const modules = listServiceRepositories(projectId);
  deleteRepositoriesForProject(projectId);
  deleteRecord(TYPE_PROJECT, projectId);
  if (parent) {
    deleteRecord(TYPE_PARENT_REPOSITORY, parent.id);
  }

  for (const repository of modules) {
    deleteRecord(TYPE_SERVICE_REPOSITORY, repository.id);
  }

  for (const member of listRecords<ProjectMember>(TYPE_PROJECT_MEMBER).filter((row) => row.projectId === projectId)) {
    deleteRecord(TYPE_PROJECT_MEMBER, member.id);
  }

  deleteRecord(TYPE_PROJECT_SETTINGS, projectId);
  // A retry with the same name reuses the id, so nothing keyed by it may stay, except the audit entries.
  // A project being created has no sessions.
  deleteAutonomyDataForProject(projectId, new Set(), { keepAudit: true });
  deletePlaybookDataForProject(projectId);
  deleteDerivedRecordsForProject(projectId);
  deleteMetadata(testRerunsKey(projectId));
  deleteMetadata(teamManagerStateKey(projectId));
  for (const key of OWNER_TEMPLATES.flatMap((template) => ownerTemplateKeys(template.templateKey))) {
    deleteMetadata(ownerTemplateMarker(projectId, key));
  }
  // Last: the deletes above count as changes.
  deleteChangeCounters(projectId);
  removeMirrorsAfterDeletion(projectId);
}

export async function initializeProjectWithGithub(input: {
  name: string;
  description: string;
  githubOrg: string;
  createdByUserId: string;
  simulateStorageFailure?: boolean;
  createRemoteRepository?: (args: {
    accessToken: string;
    githubOrg: string;
    githubRepoName: string;
    description: string;
  }) => Promise<{ ok: true; value: { id: string; githubUrl: string } } | { ok: false; error: "repository_exists" | "github_api_failure"; errorDescription: string }>;
  deleteRemoteRepository?: (args: {
    accessToken: string;
    githubOrg: string;
    githubRepoName: string;
  }) => Promise<void | DeleteRemoteRepositoryResult>;
}): Promise<
  | { ok: true; value: Project }
  | { ok: false; error: GithubInitError; errorDescription: string }
> {
  const repoBase = slugify(input.name) || `project-${Date.now()}`;
  const parentRepoName = `${repoBase}-parent`;
  const authorization = getGithubAuthorization(input.createdByUserId, input.githubOrg);
  if (!authorization) {
    return {
      ok: false,
      error: "github_not_connected",
      errorDescription: "Connect GitHub before creating a project."
    };
  }

  const remoteRepository = await (input.createRemoteRepository
    ? input.createRemoteRepository({
        accessToken: authorization.accessToken,
        githubOrg: input.githubOrg,
        githubRepoName: parentRepoName,
        description: `${input.name} parent repository`
      })
    : Promise.resolve(
        createGithubRepository({
          userId: input.createdByUserId,
          githubOrg: input.githubOrg,
          githubRepoName: parentRepoName
        })
      ).then((result) =>
        result.ok
          ? result
          : {
              ok: false as const,
              error: (result.error === "repository_exists" ? "repository_exists" : "github_api_failure") as "repository_exists" | "github_api_failure",
              errorDescription:
                result.error === "repository_exists" ? "A parent repository with this name already exists." : "GitHub repository creation failed."
            }
      ));

  if (!remoteRepository.ok) {
    return {
      ok: false,
      error: remoteRepository.error,
      errorDescription: remoteRepository.errorDescription
    };
  }

  let createdProject: Project | undefined;
  let before: ProjectCleanup["leave"];
  let failure: { error: "storage_failure" | "git_failure"; errorDescription: string } | undefined;
  try {
    if (input.simulateStorageFailure) {
      throw new Error("Simulated storage failure");
    }

    createdProject = createProject({
      name: input.name,
      description: input.description,
      githubOrg: input.githubOrg,
      createdByUserId: input.createdByUserId
    });
    before = (await import("@/lib/project-cleanup")).existingProjectArtifacts(createdProject.id);
    installOwnerTemplatesForProject(createdProject.id, { enableSchedules: true });

    const parentRepository = getParentRepositoryByProjectId(createdProject.id);
    if (!parentRepository) {
      throw new Error("Parent repository missing");
    }

    upsertRecord(TYPE_PARENT_REPOSITORY, parentRepository.id, {
      ...parentRepository,
      githubRepoId: remoteRepository.value.id,
      githubUrl: remoteRepository.value.githubUrl,
      updatedAt: new Date().toISOString()
    });
    const parentRepoRow = getProjectRepositoryById(createdProject.id, parentRepository.id);
    if (parentRepoRow) {
      upsertProjectRepository({
        ...parentRepoRow,
        githubRepoId: remoteRepository.value.id,
        githubUrl: remoteRepository.value.githubUrl,
        updatedAt: new Date().toISOString()
      });
    }

    const settings = getSystemSettings();
    const checkoutResult = cloneOrUpdateParentRepository({
      storagePath: settings.sourceCodeRoot,
      projectId: createdProject.id,
      githubOrg: input.githubOrg,
      githubRepoName: parentRepoName,
      defaultBranch: "main",
      accessToken: authorization.accessToken
    });
    if (!checkoutResult.ok) {
      failure = checkoutResult;
      throw new Error(checkoutResult.errorDescription);
    }

    return { ok: true, value: createdProject };
  } catch (error) {
    if (input.deleteRemoteRepository) {
      await input.deleteRemoteRepository({
        accessToken: authorization.accessToken,
        githubOrg: input.githubOrg,
        githubRepoName: parentRepoName
      });
    } else {
      deleteGithubRepository(input.githubOrg, parentRepoName);
    }

    if (createdProject) {
      await rollbackProjectArtifacts(createdProject.id, before);
    }

    return {
      ok: false as const,
      error: failure?.error || "storage_failure",
      errorDescription:
        failure?.errorDescription ||
        (error instanceof Error ? error.message : "Project storage failed. GitHub repository creation was rolled back.")
    };
  }
}

export function createProject(input: {
  name: string;
  description: string;
  githubOrg: string;
  createdByUserId: string;
  /** Set when the parent repository already exists on GitHub (import). */
  existingRepository?: { githubRepoName: string; githubRepoId: string; githubUrl: string; defaultBranch: string };
}): Project {
  const timestamp = new Date().toISOString();
  const projects = listAllProjects();

  const baseSlug = slugify(input.name) || `project-${Date.now()}`;
  let nameSlug = baseSlug;
  let suffix = 1;
  // An id whose cleanup is pending, or whose code folder was kept, is never given out again.
  while (projects.some((project) => project.id === `p-${nameSlug}`) || getProjectCleanup(`p-${nameSlug}`)) {
    nameSlug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }

  const id = `p-${nameSlug}`;
  const parentRepositoryId = `pr-${nameSlug}`;
  const project: Project = {
    id,
    name: input.name,
    description: input.description,
    githubOrg: input.githubOrg,
    githubRepoName: input.existingRepository?.githubRepoName ?? `${nameSlug}-parent`,
    parentRepositoryId,
    githubInstallationId: `${input.githubOrg}-install-${projects.length + 100}`,
    status: "active",
    lastActivityAt: timestamp,
    repositorySource: input.existingRepository ? "imported" : "created",
    maxParallelSessions: defaultMaxParallelSessionsFor(id),
    roleModels: { planner: { ...DEFAULT_ROLE_MODEL }, builder: { ...DEFAULT_ROLE_MODEL } },
    createdAt: timestamp,
    updatedAt: timestamp
  };

  upsertRecord(TYPE_PROJECT, project.id, project);
  ensureInterventionPolicy(project.id, { actingUserId: input.createdByUserId });

  upsertRecord(TYPE_PROJECT_SETTINGS, project.id, {
    projectId: project.id,
    apiKey: `rf-${project.id}-key`,
    docsSyncEnabled: true,
    externalApiAccessEnabled: true,
    updatedAt: timestamp
  } satisfies ProjectSettings);

  const memberId = nextSequentialId(TYPE_PROJECT_MEMBER, "pm-", 0);
  upsertRecord(TYPE_PROJECT_MEMBER, memberId, {
    id: memberId,
    projectId: project.id,
    userId: input.createdByUserId
  } satisfies ProjectMember);

  const parentRepository: ParentRepository = {
    id: parentRepositoryId,
    projectId: project.id,
    githubOrg: project.githubOrg,
    githubRepoName: project.githubRepoName,
    githubRepoId: input.existingRepository?.githubRepoId ?? `ghr-parent-${listRecords<ParentRepository>(TYPE_PARENT_REPOSITORY).length + 101}`,
    githubUrl: input.existingRepository?.githubUrl ?? `https://github.com/${project.githubOrg}/${project.githubRepoName}`,
    defaultBranch: input.existingRepository?.defaultBranch ?? "main",
    agentsMdContent: buildGuideContent(project, []),
    claudeMdContent: buildGuideContent(project, []),
    submodules: [],
    updatedAt: timestamp
  };

  upsertRecord(TYPE_PARENT_REPOSITORY, parentRepository.id, parentRepository);
  upsertProjectRepository({
    id: parentRepository.id,
    projectId: project.id,
    repositoryType: "parent",
    name: parentRepository.githubRepoName,
    description: `${project.name} parent repository`,
    githubOrg: project.githubOrg,
    githubRepoName: parentRepository.githubRepoName,
    githubRepoId: parentRepository.githubRepoId,
    githubUrl: parentRepository.githubUrl,
    defaultBranch: parentRepository.defaultBranch,
    submodulePath: null,
    status: "active",
    fileCount: 0,
    linesOfCode: 0,
    lastCommit: input.existingRepository ? "imported existing repository" : "chore: initialize parent repository",
    createdAt: timestamp,
    updatedAt: timestamp
  });
  return project;
}

export async function deleteProjectWithOptions(input: {
  projectId: string;
  actorUserId: string;
  projectNameConfirmation: string;
  deleteRepositories: boolean;
  deleteRemoteRepository?: (args: {
    accessToken: string;
    githubOrg: string;
    githubRepoName: string;
  }) => Promise<DeleteRemoteRepositoryResult>;
  /** Tests run the worktree cleanup with real git. */
  gitMode?: GitRuntimeMode;
}): Promise<
  | { ok: true; value: { projectId: string; deletedRepositories: "none" | "all"; cleanup: "done" | "pending" | "refused" } }
  | {
      ok: false;
      error:
        | "project_not_found"
        | "project_access_denied"
        | "forbidden_role"
        | "project_name_mismatch"
        | "github_not_connected"
        | "github_api_failure"
        | "storage_failure";
      errorDescription: string;
    }
> {
  const project = getProjectById(input.projectId);
  if (!project) {
    return {
      ok: false,
      error: "project_not_found",
      errorDescription: "Project not found."
    };
  }

  if (!hasProjectAccess(input.actorUserId, input.projectId)) {
    return {
      ok: false,
      error: "project_access_denied",
      errorDescription: "Project access denied."
    };
  }

  const actor = getUserById(input.actorUserId);
  if (!actor || (actor.role !== "admin" && actor.role !== "power_user")) {
    return {
      ok: false,
      error: "forbidden_role",
      errorDescription: "Only admin and power users can delete projects."
    };
  }

  if (input.projectNameConfirmation.trim() !== project.name) {
    return {
      ok: false,
      error: "project_name_mismatch",
      errorDescription: "Project name confirmation does not match."
    };
  }

  const repositories = listRepositoriesForProject(input.projectId);

  if (input.deleteRepositories) {
    const authorization = getGithubAuthorization(input.actorUserId, project.githubOrg);
    if (!authorization) {
      return {
        ok: false,
        error: "github_not_connected",
        errorDescription: "Connect GitHub authorization for this organization before deleting repositories."
      };
    }

    for (const repository of repositories) {
      // An imported parent repository existed before the project; deleting the project must never delete it.
      if (project.repositorySource === "imported" && repository.repositoryType === "parent") {
        continue;
      }
      const result = input.deleteRemoteRepository
        ? await input.deleteRemoteRepository({
            accessToken: authorization.accessToken,
            githubOrg: repository.githubOrg,
            githubRepoName: repository.githubRepoName
          })
        : await Promise.resolve().then(() => {
            deleteGithubRepository(repository.githubOrg, repository.githubRepoName);
            return { ok: true } as DeleteRemoteRepositoryResult;
          });
      if (!result.ok) {
        return {
          ok: false,
          error: "github_api_failure",
          errorDescription: result.errorDescription
        };
      }
    }
  }

  // Loaded when needed: lib/project-cleanup.ts imports this module.
  const { planProjectCleanup, runProjectCleanup } = await import("@/lib/project-cleanup");
  try {
    const cleanup = planProjectCleanup(input.projectId, input.deleteRepositories);
    const deleteTransaction = db().transaction(() => {
      saveProjectCleanup(cleanup);
      const sessions = listSessionsForProject(input.projectId);
      const sessionIds = new Set(sessions.map((session) => session.id));
      const moduleRepositories = listServiceRepositories(input.projectId);
      const moduleRepositoryIds = new Set(moduleRepositories.map((repository) => repository.id));
      const parentRepository = getParentRepositoryByProjectId(input.projectId);
      // Read the ids before anything is deleted: failure counters are keyed by them, not by project.
      deleteAutonomyDataForProject(input.projectId, sessionIds);
      // Rules are kept, revoked: a later project of the same name reuses the id and must not inherit them.
      for (const rule of listActiveDecisionRules(input.projectId)) {
        revokeDecisionRule(rule.id, { revokedReason: "project_deleted" });
      }

      for (const task of listRecords<ImprovementTask>(TYPE_IMPROVEMENT_TASK)) {
        if (sessionIds.has(task.sourceSessionId)) {
          deleteRecord(TYPE_IMPROVEMENT_TASK, task.id);
        }
      }

      for (const touchpoint of listRecords<SessionTouchpoint>(TYPE_SESSION_TOUCHPOINT)) {
        if (sessionIds.has(touchpoint.sessionId) || moduleRepositoryIds.has(touchpoint.serviceRepositoryId)) {
          deleteRecord(TYPE_SESSION_TOUCHPOINT, touchpoint.id);
        }
      }

      for (const node of listRecords<DocumentationNode>(TYPE_DOCUMENTATION_NODE)) {
        if (node.projectId === input.projectId) {
          deleteRecord(TYPE_DOCUMENTATION_NODE, node.id);
        }
      }
      for (const file of listRecords<RepositoryGeneratedFile>(TYPE_REPOSITORY_GENERATED_FILE)) {
        if (file.projectId === input.projectId || moduleRepositoryIds.has(file.repositoryId)) {
          deleteRecord(TYPE_REPOSITORY_GENERATED_FILE, file.id);
        }
      }

      for (const session of sessions) {
        deleteRecord(TYPE_SESSION, session.id);
        deleteMetadata(checkTimeoutKey(session.id));
      }
      deleteOrphanedOwnerReviews();

      if (parentRepository) {
        deleteRecord(TYPE_PARENT_REPOSITORY, parentRepository.id);
      }
      for (const repository of moduleRepositories) {
        deleteRecord(TYPE_SERVICE_REPOSITORY, repository.id);
      }
      for (const member of listRecords<ProjectMember>(TYPE_PROJECT_MEMBER)) {
        if (member.projectId === input.projectId) {
          deleteRecord(TYPE_PROJECT_MEMBER, member.id);
        }
      }

      deleteRecord(TYPE_PROJECT_SETTINGS, input.projectId);
      deletePlaybookDataForProject(input.projectId);
      // A project recreated with the same name reuses the id; a marker left behind would keep its owners from being installed.
      for (const key of OWNER_TEMPLATES.flatMap((template) => ownerTemplateKeys(template.templateKey))) {
        deleteMetadata(ownerTemplateMarker(input.projectId, key));
      }
      deleteMetadata(ciStateKey(input.projectId));
      deleteMetadata(testRerunsKey(input.projectId));
      deleteMetadata(teamManagerStateKey(input.projectId));
      deleteMetadata(newTaskHoldKey(input.projectId));
      deleteMetadata(holdsBeforeRollbackKey(input.projectId));
      deleteMetadata(ownerTasksFiledKey(input.projectId));
      deleteMetadata(ownerFindingsLeftKey(input.projectId));
      deleteDerivedRecordsForProject(input.projectId);
      deleteRepositoriesForProject(input.projectId);
      deleteRecord(TYPE_PROJECT, input.projectId);
      // Last: the deletes above count as changes.
      deleteChangeCounters(input.projectId);
    });

    deleteTransaction();
  } catch (error) {
    return {
      ok: false,
      error: "storage_failure",
      errorDescription: error instanceof Error ? error.message : "Project deletion failed due to storage error."
    };
  }

  // Also when the GitHub repositories are kept, an imported parent's included.
  removeMirrorsAfterDeletion(input.projectId);
  removeWorktreesAfterDeletion(input.projectId, input.gitMode);
  const cleanupState = await runProjectCleanup(input.projectId);

  return {
    ok: true,
    value: {
      projectId: input.projectId,
      deletedRepositories: input.deleteRepositories ? "all" : "none",
      cleanup: cleanupState
    }
  };
}

export async function deleteProjectRepositoryWithOptions(input: {
  projectId: string;
  repositoryId: string;
  actorUserId: string;
  repositoryNameConfirmation: string;
  deleteRemoteRepository: boolean;
  deleteRemoteRepositoryFn?: (args: {
    accessToken: string;
    githubOrg: string;
    githubRepoName: string;
  }) => Promise<DeleteRemoteRepositoryResult>;
  removeSubmoduleAndCommitParentFn?: (args: {
    parentRepositoryPath: string;
    submodulePath: string;
    repositoryName: string;
    defaultBranch: string;
    accessToken: string;
  }) => RuntimeResult<{ committed: boolean }> | RuntimeFailure;
}): Promise<
  | { ok: true; value: { projectId: string; repositoryId: string; deletedRemoteRepository: boolean } }
  | {
      ok: false;
      error:
        | "not_found"
        | "project_access_denied"
        | "forbidden_role"
        | "parent_delete_forbidden"
        | "repository_name_mismatch"
        | "github_not_connected"
        | "github_api_failure"
        | "git_failure"
        | "storage_failure";
      errorDescription: string;
    }
> {
  const project = getProjectById(input.projectId);
  const repository = getProjectRepositoryById(input.projectId, input.repositoryId);
  if (!project || !repository) {
    return {
      ok: false,
      error: "not_found",
      errorDescription: "Project or repository not found."
    };
  }

  if (!hasProjectAccess(input.actorUserId, input.projectId)) {
    return {
      ok: false,
      error: "project_access_denied",
      errorDescription: "Project access denied."
    };
  }

  const actor = getUserById(input.actorUserId);
  if (!actor || actor.role !== "admin") {
    return {
      ok: false,
      error: "forbidden_role",
      errorDescription: "Only administrators can delete repositories."
    };
  }

  if (repository.repositoryType === "parent") {
    return {
      ok: false,
      error: "parent_delete_forbidden",
      errorDescription: "Parent repository deletion is not supported in this flow."
    };
  }

  if (input.repositoryNameConfirmation.trim() !== repository.name) {
    return {
      ok: false,
      error: "repository_name_mismatch",
      errorDescription: "Repository name confirmation does not match."
    };
  }

  const authorization = getGithubAuthorization(input.actorUserId, repository.githubOrg);
  if (!authorization) {
    return {
      ok: false,
      error: "github_not_connected",
      errorDescription: "Connect GitHub authorization for this organization before deleting repositories."
    };
  }

  if (input.deleteRemoteRepository) {
    const result = input.deleteRemoteRepositoryFn
      ? await input.deleteRemoteRepositoryFn({
          accessToken: authorization.accessToken,
          githubOrg: repository.githubOrg,
          githubRepoName: repository.githubRepoName
        })
      : await Promise.resolve().then(() => {
          deleteGithubRepository(repository.githubOrg, repository.githubRepoName);
          return { ok: true } as DeleteRemoteRepositoryResult;
        });
    if (!result.ok) {
      return {
        ok: false,
        error: "github_api_failure",
        errorDescription: result.errorDescription
      };
    }
  }

  const parentRepository = getParentRepositoryByProjectId(project.id);
  if (!parentRepository) {
    return {
      ok: false,
      error: "storage_failure",
      errorDescription: "Parent repository record is missing."
    };
  }

  const settings = getSystemSettings();
  const parentCheckout = cloneOrUpdateParentRepository({
    storagePath: settings.sourceCodeRoot,
    projectId: project.id,
    githubOrg: parentRepository.githubOrg,
    githubRepoName: parentRepository.githubRepoName,
    defaultBranch: parentRepository.defaultBranch,
    accessToken: authorization.accessToken
  });
  if (!parentCheckout.ok) {
    logger.error("repository delete parent checkout sync failed", {
      projectId: project.id,
      repositoryId: repository.id,
      actorUserId: input.actorUserId,
      error: parentCheckout.error,
      errorDescription: parentCheckout.errorDescription
    });
    return {
      ok: false,
      error: parentCheckout.error,
      errorDescription: parentCheckout.errorDescription
    };
  }

  const removeResult = input.removeSubmoduleAndCommitParentFn
    ? input.removeSubmoduleAndCommitParentFn({
        parentRepositoryPath: parentCheckout.value.parentRepositoryPath,
        submodulePath: repository.submodulePath || repository.name,
        repositoryName: repository.name,
        defaultBranch: parentRepository.defaultBranch,
        accessToken: authorization.accessToken
      })
    : removeSubmoduleAndCommitParent({
        projectId: project.id,
        parentRepositoryPath: parentCheckout.value.parentRepositoryPath,
        githubOrg: parentRepository.githubOrg,
        githubRepoName: parentRepository.githubRepoName,
        submodulePath: repository.submodulePath || repository.name,
        repositoryName: repository.name,
        defaultBranch: parentRepository.defaultBranch,
        accessToken: authorization.accessToken
      });
  if (!removeResult.ok) {
    resetParentWorkingTree({
      projectId: project.id,
      parentRepositoryPath: parentCheckout.value.parentRepositoryPath,
      accessToken: authorization.accessToken
    });
    if (input.deleteRemoteRepository) {
      logger.warn("repository delete remote removed but parent submodule removal failed", {
        projectId: project.id,
        repositoryId: repository.id,
        actorUserId: input.actorUserId,
        error: removeResult.error,
        errorDescription: removeResult.errorDescription
      });
    } else {
      logger.error("repository delete parent submodule removal failed", {
        projectId: project.id,
        repositoryId: repository.id,
        actorUserId: input.actorUserId,
        error: removeResult.error,
        errorDescription: removeResult.errorDescription
      });
    }
    return {
      ok: false,
      error: removeResult.error,
      errorDescription: removeResult.errorDescription
    };
  }
  logger.info("repository delete parent repository updated", {
    projectId: project.id,
    repositoryId: repository.id,
    submodulePath: repository.submodulePath || repository.name
  });

  try {
    const deleteTransaction = db().transaction(() => {
      db().prepare("DELETE FROM repositories WHERE id = ? AND project_id = ?").run(repository.id, project.id);
      deleteRecord(TYPE_SERVICE_REPOSITORY, repository.id);
      const github = { owner: repository.githubOrg, name: repository.githubRepoName };
      if (!projectStillNames(project.id, github)) {
        deleteDerivedRecordsForRepository(project.id, github);
      }

      for (const touchpoint of listRecords<SessionTouchpoint>(TYPE_SESSION_TOUCHPOINT)) {
        if (touchpoint.serviceRepositoryId === repository.id) {
          deleteRecord(TYPE_SESSION_TOUCHPOINT, touchpoint.id);
        }
      }
      for (const node of listRecords<DocumentationNode>(TYPE_DOCUMENTATION_NODE)) {
        if (node.projectId === project.id && node.serviceRepositoryId === repository.id) {
          deleteRecord(TYPE_DOCUMENTATION_NODE, node.id);
        }
      }
      for (const file of listRecords<RepositoryGeneratedFile>(TYPE_REPOSITORY_GENERATED_FILE)) {
        if (file.repositoryId === repository.id) {
          deleteRecord(TYPE_REPOSITORY_GENERATED_FILE, file.id);
        }
      }

      const timestamp = new Date().toISOString();
      const remainingRepositories = listRepositoriesForProject(project.id);
      const resetInitialization =
        remainingRepositories.length === 1 &&
        remainingRepositories[0]?.repositoryType === "parent";
      upsertRecord(TYPE_PROJECT, project.id, {
        ...project,
        initializationPrompt: resetInitialization ? undefined : project.initializationPrompt,
        initializationSuggestedRepoName: resetInitialization ? undefined : project.initializationSuggestedRepoName,
        initializationAcceptedRepoName: resetInitialization ? undefined : project.initializationAcceptedRepoName,
        initializationRepositoryId: resetInitialization ? undefined : project.initializationRepositoryId,
        initializedAt: resetInitialization ? undefined : project.initializedAt,
        initializedByUserId: resetInitialization ? undefined : project.initializedByUserId,
        lastActivityAt: timestamp,
        updatedAt: timestamp
      });
      syncParentRepository(project);
    });

    deleteTransaction();
  } catch (error) {
    return {
      ok: false,
      error: "storage_failure",
      errorDescription: error instanceof Error ? error.message : "Repository deletion failed due to storage error."
    };
  }

  // Last: the git steps above can create the mirror again.
  removeMirrorsAfterDeletion(project.id, { owner: repository.githubOrg, name: repository.githubRepoName });

  return {
    ok: true,
    value: {
      projectId: project.id,
      repositoryId: repository.id,
      deletedRemoteRepository: input.deleteRemoteRepository
    }
  };
}

export function createModuleRepository(input: {
  projectId: string;
  name: string;
  description: string;
}): ServiceRepository | undefined {
  const project = getProjectById(input.projectId);
  const parentRepository = getParentRepositoryByProjectId(input.projectId);
  if (!project || !parentRepository) {
    return undefined;
  }

  const timestamp = new Date().toISOString();
  const projectRepos = listServiceRepositories(project.id);

  const baseModuleSlug = slugify(input.name) || `module-${projectRepos.length + 1}`;
  let moduleSlug = baseModuleSlug;
  let suffix = 1;
  while (projectRepos.some((repo) => repo.name === moduleSlug || repo.id === `sr-${moduleSlug}`)) {
    moduleSlug = `${baseModuleSlug}-${suffix}`;
    suffix += 1;
  }

  const repository: ServiceRepository = {
    id: `sr-${moduleSlug}`,
    projectId: project.id,
    parentRepositoryId: parentRepository.id,
    name: moduleSlug,
    description: input.description,
    githubRepoId: `ghr-${listRecords<ServiceRepository>(TYPE_SERVICE_REPOSITORY).length + 301}`,
    githubUrl: `https://github.com/${project.githubOrg}/${moduleSlug}`,
    submodulePath: moduleSlug,
    status: "active",
    fileCount: 0,
    linesOfCode: 0,
    lastCommit: "chore: initialize repository",
    updatedAt: timestamp
  };

  upsertRecord(TYPE_SERVICE_REPOSITORY, repository.id, repository);
  upsertProjectRepository({
    id: repository.id,
    projectId: repository.projectId,
    repositoryType: "module",
    name: repository.name,
    description: repository.description,
    githubOrg: project.githubOrg,
    githubRepoName: repository.name,
    githubRepoId: repository.githubRepoId,
    githubUrl: repository.githubUrl,
    defaultBranch: "main",
    submodulePath: repository.submodulePath,
    status: repository.status,
    fileCount: repository.fileCount,
    linesOfCode: repository.linesOfCode,
    lastCommit: repository.lastCommit,
    createdAt: timestamp,
    updatedAt: timestamp
  });
  upsertRecord(TYPE_PROJECT, project.id, {
    ...project,
    lastActivityAt: timestamp,
    updatedAt: timestamp
  });

  syncParentRepository(project);
  return repository;
}

export async function createModuleRepositoryWithGithub(input: {
  projectId: string;
  userId: string;
  name: string;
  description: string;
  createRemoteRepository?: (args: {
    accessToken: string;
    githubOrg: string;
    githubRepoName: string;
    description: string;
  }) => Promise<{ ok: true; value: { id: string; githubUrl: string } } | { ok: false; error: "repository_exists" | "github_api_failure"; errorDescription: string }>;
  deleteRemoteRepository?: (args: {
    accessToken: string;
    githubOrg: string;
    githubRepoName: string;
  }) => Promise<void | DeleteRemoteRepositoryResult>;
}): Promise<
  | { ok: true; value: ServiceRepository }
  | {
      ok: false;
      error: GithubInitError;
      errorDescription: string;
    }
> {
  const project = getProjectById(input.projectId);
  const parentRepository = getParentRepositoryByProjectId(input.projectId);
  if (!project || !parentRepository) {
    return {
      ok: false,
      error: "storage_failure",
      errorDescription: "Project storage is inconsistent."
    };
  }

  const authorization = getGithubAuthorization(input.userId, project.githubOrg);
  if (!authorization) {
    return {
      ok: false,
      error: "github_not_connected",
      errorDescription: "Connect GitHub authorization for this organization before creating a repository."
    };
  }

  const existingModuleNames = new Set(listServiceRepositories(project.id).map((repository) => repository.name));
  const requestedRepositoryName = slugify(input.name.trim());
  if (!requestedRepositoryName) {
    return {
      ok: false,
      error: "storage_failure",
      errorDescription: "Repository name is required."
    };
  }

  let repositoryName = requestedRepositoryName;
  let suffix = 1;
  while (existingModuleNames.has(repositoryName)) {
    repositoryName = `${requestedRepositoryName}-${suffix}`;
    suffix += 1;
  }

  const remoteRepository = await (input.createRemoteRepository
    ? input.createRemoteRepository({
        accessToken: authorization.accessToken,
        githubOrg: project.githubOrg,
        githubRepoName: repositoryName,
        description: input.description
      })
    : Promise.resolve(
        createGithubRepository({
          userId: input.userId,
          githubOrg: project.githubOrg,
          githubRepoName: repositoryName
        })
      ).then((result) =>
        result.ok
          ? result
          : {
              ok: false as const,
              error: (result.error === "repository_exists" ? "repository_exists" : "github_api_failure") as "repository_exists" | "github_api_failure",
              errorDescription: result.error === "repository_exists" ? "A repository with this name already exists." : "GitHub repository creation failed."
            }
      ));
  if (!remoteRepository.ok) {
    return {
      ok: false,
      error: remoteRepository.error,
      errorDescription: remoteRepository.errorDescription
    };
  }

  let createdRepository: ServiceRepository | undefined;
  let runtimeFailure: RuntimeFailure | undefined;
  let parentRepositoryPath: string | undefined;

  try {
    const settings = getSystemSettings();
    const checkout = cloneOrUpdateParentRepository({
      storagePath: settings.sourceCodeRoot,
      projectId: project.id,
      githubOrg: parentRepository.githubOrg,
      githubRepoName: parentRepository.githubRepoName,
      defaultBranch: parentRepository.defaultBranch,
      accessToken: authorization.accessToken
    });
    if (!checkout.ok) {
      runtimeFailure = checkout;
      throw new Error(checkout.errorDescription);
    }
    parentRepositoryPath = checkout.value.parentRepositoryPath;

    const existingModules = listServiceRepositories(project.id);
    const migration = migrateLegacySubmodulePaths({
      projectId: project.id,
      parentRepositoryPath,
      moduleRepositories: existingModules,
      githubOrg: parentRepository.githubOrg,
      githubRepoName: parentRepository.githubRepoName,
      accessToken: authorization.accessToken,
      defaultBranch: parentRepository.defaultBranch
    });
    if (!migration.ok) {
      runtimeFailure = migration;
      throw new Error(migration.errorDescription);
    }

    for (const mapping of migration.value) {
      const legacyRepository = getServiceRepositoryById(mapping.repositoryId);
      if (!legacyRepository) {
        continue;
      }
      const updatedAt = new Date().toISOString();
      upsertRecord(TYPE_SERVICE_REPOSITORY, legacyRepository.id, {
        ...legacyRepository,
        submodulePath: mapping.newPath,
        updatedAt
      });
      const repositoryRow = getProjectRepositoryById(project.id, legacyRepository.id);
      if (repositoryRow) {
        upsertProjectRepository({
          ...repositoryRow,
          submodulePath: mapping.newPath,
          updatedAt
        });
      }
    }
    if (migration.value.length > 0) {
      syncParentRepository(project);
    }

    const repository = createModuleRepository({
      projectId: project.id,
      name: repositoryName,
      description: input.description
    });
    if (!repository) {
      throw new Error("Failed to create module repository record.");
    }
    createdRepository = repository;

    const timestamp = new Date().toISOString();
    const repositoryWithRemote: ServiceRepository = {
      ...repository,
      githubRepoId: remoteRepository.value.id,
      githubUrl: remoteRepository.value.githubUrl,
      updatedAt: timestamp
    };
    upsertRecord(TYPE_SERVICE_REPOSITORY, repositoryWithRemote.id, repositoryWithRemote);
    const repositoryRow = getProjectRepositoryById(project.id, repositoryWithRemote.id);
    if (repositoryRow) {
      upsertProjectRepository({
        ...repositoryRow,
        githubRepoId: repositoryWithRemote.githubRepoId,
        githubUrl: repositoryWithRemote.githubUrl,
        submodulePath: repositoryWithRemote.name,
        updatedAt: timestamp
      });
    }

    const submoduleResult = addOrSyncSubmodule({
      projectId: project.id,
      parentRepositoryPath,
      submodulePath: repositoryWithRemote.name,
      githubOrg: project.githubOrg,
      githubRepoName: repositoryWithRemote.name,
      accessToken: authorization.accessToken
    });
    if (!submoduleResult.ok) {
      runtimeFailure = submoduleResult;
      throw new Error(submoduleResult.errorDescription);
    }

    const commitResult = commitAndPushParent({
      projectId: project.id,
      parentRepositoryPath,
      githubOrg: parentRepository.githubOrg,
      githubRepoName: parentRepository.githubRepoName,
      defaultBranch: parentRepository.defaultBranch,
      message: `chore: add submodule ${repositoryWithRemote.name}`,
      accessToken: authorization.accessToken
    });
    if (!commitResult.ok) {
      runtimeFailure = commitResult;
      throw new Error(commitResult.errorDescription);
    }

    return { ok: true, value: repositoryWithRemote };
  } catch (error) {
    if (parentRepositoryPath) {
      resetParentWorkingTree({
        projectId: project.id,
        parentRepositoryPath,
        accessToken: authorization.accessToken
      });
    }

    if (input.deleteRemoteRepository) {
      await input.deleteRemoteRepository({
        accessToken: authorization.accessToken,
        githubOrg: project.githubOrg,
        githubRepoName: repositoryName
      });
    } else {
      deleteGithubRepository(project.githubOrg, repositoryName);
    }

    if (createdRepository) {
      deleteRecord(TYPE_SERVICE_REPOSITORY, createdRepository.id);
      db().prepare("DELETE FROM repositories WHERE id = ? AND project_id = ?").run(createdRepository.id, project.id);
      syncParentRepository(project);
    }

    return {
      ok: false,
      error: runtimeFailure?.error || "storage_failure",
      errorDescription: runtimeFailure?.errorDescription || (error instanceof Error ? error.message : "Repository initialization failed.")
    };
  }
}

export function updateParentRepositoryGuideContent(projectId: string, content: string): ParentRepository | undefined {
  const parentRepository = getParentRepositoryByProjectId(projectId);
  if (!parentRepository) {
    return undefined;
  }

  const updated: ParentRepository = {
    ...parentRepository,
    agentsMdContent: content,
    claudeMdContent: content,
    updatedAt: new Date().toISOString()
  };
  upsertRecord(TYPE_PARENT_REPOSITORY, parentRepository.id, updated);
  const repository = getProjectRepositoryById(projectId, parentRepository.id);
  if (repository) {
    upsertProjectRepository({
      ...repository,
      updatedAt: updated.updatedAt
    });
  }
  return updated;
}

export function checkoutProjectRepositories(input: {
  projectId: string;
  destinationRoot?: string;
  userId?: string;
  /** Leave the checkout as it is (no fetch/reset), e.g. while a session's agent is working in it. */
  skipRemoteRefresh?: boolean;
}): ProjectCheckout | undefined {
  const project = getProjectById(input.projectId);
  const parentRepository = getParentRepositoryByProjectId(input.projectId);
  if (!project || !parentRepository) {
    return undefined;
  }

  // An export destination is named by the caller: the app creates and owns nothing there, everything is done as the
  // project's user.
  const destinationRoot = input.destinationRoot?.trim();
  const configuredStoragePath = destinationRoot || getSystemSettings().sourceCodeRoot;
  let projectRootPath: string;
  let parentRepositoryPath: string;
  if (destinationRoot) {
    projectRootPath = join(destinationRoot, input.projectId);
    parentRepositoryPath = join(destinationRoot, parentRepository.githubRepoName);
  } else {
    const runtimePaths = ensureProjectRuntimeLayout({
      storagePath: configuredStoragePath,
      projectId: input.projectId
    });
    if (!runtimePaths.ok) {
      return undefined;
    }
    ({ projectRootPath, parentRepositoryPath } = runtimePaths.value);
  }
  const timestamp = new Date().toISOString();
  const modules = listServiceRepositories(project.id);

  if (!input.destinationRoot && input.userId && !input.skipRemoteRefresh) {
    const authorization = getGithubAuthorization(input.userId, project.githubOrg);
    if (authorization) {
      const checkout = cloneOrUpdateParentRepository({
        projectId: project.id,
        storagePath: configuredStoragePath,
        githubOrg: parentRepository.githubOrg,
        githubRepoName: parentRepository.githubRepoName,
        defaultBranch: parentRepository.defaultBranch,
        accessToken: authorization.accessToken
      });
      if (!checkout.ok) {
        return undefined;
      }
    }
  }

  // The checkout is the project user's: it can hold links, so every folder and file is made as that user.
  const owner = ensureProjectUnixIdentity(project.id);
  if (destinationRoot) {
    makeProjectDirectory(owner, projectRootPath);
  }
  makeProjectDirectory(owner, parentRepositoryPath);
  // A real git checkout is the source of truth: writing the stored guide files, .gitmodules and module stubs
  // over it clobbered the repository's own AGENTS.md/CLAUDE.md (and reverted changes made by sessions).
  // Materialize them only for non-git trees (simulated runtime, exports to a separate destination).
  const isGitCheckout = existsSync(join(parentRepositoryPath, ".git"));
  if (!isGitCheckout) {
    writeProjectFile(owner, join(parentRepositoryPath, "AGENTS.md"), parentRepository.agentsMdContent);
    writeProjectFile(owner, join(parentRepositoryPath, "CLAUDE.md"), parentRepository.claudeMdContent);

    const gitmodulesContent = modules
      .map((repo) => [`[submodule "${repo.submodulePath}"]`, `\tpath = ${repo.submodulePath}`, `\turl = ${repo.githubUrl}`].join("\n"))
      .join("\n\n");
    writeProjectFile(owner, join(parentRepositoryPath, ".gitmodules"), gitmodulesContent);
  }

  const modulePaths = modules.map((repo) => {
    const modulePath = join(parentRepositoryPath, repo.submodulePath);
    if (isGitCheckout) {
      return modulePath;
    }
    const files = listRepositoryGeneratedFiles(repo.id);
    const unsafe = [repo.submodulePath, ...files.map((file) => file.path)].find((path) => !isSafeRelativePath(path));
    if (unsafe !== undefined) {
      throw new ProjectFileError("outside", unsafe);
    }
    makeProjectDirectory(owner, modulePath);
    writeProjectFile(owner, join(modulePath, "README.md"), `# ${repo.name}\n\n${repo.description}\n\nRemote: ${repo.githubUrl}\n`);
    for (const file of files) {
      const filePath = join(modulePath, file.path);
      makeProjectDirectory(owner, dirname(filePath));
      writeProjectFile(owner, filePath, file.content);
    }
    return modulePath;
  });
  if (!input.destinationRoot) {
    applyProjectOwnership(project.id, parentRepositoryPath);
  }

  upsertRecord(TYPE_PROJECT, project.id, {
    ...project,
    lastActivityAt: timestamp,
    updatedAt: timestamp
  });

  return {
    projectId: project.id,
    projectRootPath,
    parentRepositoryPath,
    modulePaths,
    submodulePaths: [...modulePaths],
    generatedAt: timestamp
  };
}

export function listAgents(): Agent[] {
  return listRecords<Agent>(TYPE_AGENT);
}

export function getAgentById(agentId: string): Agent | undefined {
  return getRecord<Agent>(TYPE_AGENT, agentId);
}

/**
 * Whether the stored setup record (the old agent record) that starting work needs is there. Agents are removed, but the
 * refusals that depended on them are kept. A record that stores an `agentId` gets the test its caller always applied
 * to it; otherwise the old selection rule: an active a-fullstack for the factory project, else any active, non-draft
 * record. Only the id and the active and draft flags are read.
 */
export function hasUsableSetupRecord(projectId: string, storedAgentId?: string, storedTest: "exists" | "active" = "active"): boolean {
  // Only a missing key counts as "nothing stored": an empty or null id is a broken record and is refused.
  if (storedAgentId !== undefined) {
    const stored = getAgentById(storedAgentId);
    return Boolean(stored && (storedTest === "exists" || stored.isActive));
  }
  if (projectId === TEMPLATE_PROJECT_ID && getAgentById(TEMPLATE_AGENT_ID)?.isActive) {
    return true;
  }
  return listAgents().some((agent) => agent.isActive && !agent.draft);
}

export function createSession(input: {
  projectId: string;
  userId: string;
  initialPrompt: string;
  context?: Session["context"];
}): Session {
  const timestamp = new Date().toISOString();
  const sessionId = nextSequentialId(TYPE_SESSION, "s-", 1200);

  const session: Session = {
    id: sessionId,
    projectId: input.projectId,
    userId: input.userId,
    type: "user_driven",
    status: "refining",
    initialPrompt: input.initialPrompt,
    plan: "",
    context: input.context,
    logFilePath: `/var/log/recursive/${sessionId}.log`,
    createdAt: timestamp,
    updatedAt: timestamp
  };

  upsertRecord(TYPE_SESSION, session.id, session);
  return session;
}

function nextImprovementTaskId(): string {
  const highest = listRecords<ImprovementTask>(TYPE_IMPROVEMENT_TASK).reduce((max, task) => {
    const numeric = Number(task.id.match(/^it-(\d+)$/)?.[1] ?? 0);
    return Number.isFinite(numeric) && numeric > max ? numeric : max;
  }, 500);
  return `it-${highest + 1}`;
}

export interface ReflectionImprovementInput {
  type: ImprovementTask["type"];
  description: string;
  proposedChange: string;
}

/** The session's reflection runs after a status change: entries are added or marked failed, never dropped. */
function reflectionRunsAfter(session: Session, status: NonNullable<Session["reflectionStatus"]>, model?: string): ReflectionRun[] | undefined {
  let runs = session.reflectionRuns;
  // A failure from before runs were recorded would be lost by a retry; its last update stands in for its start.
  if (!runs && session.reflectionStatus === "failed" && status !== "failed") {
    runs = [{ startedAt: session.updatedAt, failed: true }];
  }
  if (status === "running" && model) {
    return [...(runs ?? []), { model, startedAt: new Date().toISOString() }];
  }
  if (status === "failed" && session.reflectionStatus === "running" && runs?.length) {
    return [...runs.slice(0, -1), { ...runs[runs.length - 1]!, failed: true }];
  }
  return runs;
}

/** Marks the session-end reflection hook's progress (pending -> running -> completed/failed). */
export function updateSessionReflectionStatus(
  sessionId: string,
  status: NonNullable<Session["reflectionStatus"]>,
  error?: string,
  options: { requestedByPerson?: boolean; model?: string } = {}
): Session | undefined {
  const session = getSessionById(sessionId);
  if (!session) {
    return undefined;
  }
  const runs = reflectionRunsAfter(session, status, options.model);
  const updated: Session = {
    ...session,
    ...(options.requestedByPerson ? { reflectionRequestedByPerson: true } : {}),
    ...(runs ? { reflectionRuns: runs } : {}),
    reflectionStatus: status,
    // Why it failed, or why it was skipped.
    reflectionError: status === "failed" ? error || "Reflection failed." : status === "skipped" ? error : undefined,
    updatedAt: new Date().toISOString()
  };
  upsertRecord(TYPE_SESSION, sessionId, updated);
  return updated;
}

/**
 * Stores the agent's reflection and pipes its improvements into the Improvement Pipeline
 * as queued ImprovementTask records (spec 4.1.4 / 4.2.4).
 */
export function recordSessionReflection(
  sessionId: string,
  reflectionText: string,
  improvements: ReflectionImprovementInput[]
): { session: Session; tasks: ImprovementTask[] } | undefined {
  const session = getSessionById(sessionId);
  if (!session) {
    return undefined;
  }

  const timestamp = new Date().toISOString();
  const updated: Session = {
    ...session,
    reflectionData: reflectionText,
    reflectionStatus: "completed",
    reflectionError: undefined,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_SESSION, sessionId, updated);

  const tasks: ImprovementTask[] = [];
  for (const improvement of improvements) {
    const task: ImprovementTask = {
      id: nextImprovementTaskId(),
      sourceSessionId: sessionId,
      type: improvement.type,
      description: improvement.description,
      reflectionText,
      proposedChange: improvement.proposedChange,
      status: "queued",
      autoVerified: false,
      createdAt: timestamp,
      updatedAt: timestamp
    };
    upsertRecord(TYPE_IMPROVEMENT_TASK, task.id, task);
    tasks.push(task);
  }
  if (tasks.length) {
    emitDispatchEvent(session.projectId, "tasks_queued");
  }

  return { session: updated, tasks };
}

/** Sessions whose reflection hook has not finished (used to recover after a restart). */
export function listSessionsAwaitingReflection(): Session[] {
  return listRecords<Session>(TYPE_SESSION).filter(
    (session) => session.reflectionStatus === "pending" || session.reflectionStatus === "running"
  );
}

export function setSessionPlan(
  sessionId: string,
  plan: string,
  options?: { summary?: Session["planSummary"]; refinement?: string; planCommit?: string; planModel?: Session["planModel"] }
): Session | undefined {
  const session = getSessionById(sessionId);
  // A saved plan approves the session again: never one the app closed.
  if (!session || session.closedReason) {
    return undefined;
  }

  const updated: Session = {
    ...session,
    plan,
    // Belongs to this plan: a new one replaces or clears it.
    planCommit: options?.planCommit,
    planModel: options?.planModel,
    planSummary: options?.summary ?? session.planSummary,
    refinement: options?.refinement ?? session.refinement,
    // A saved plan ends the job that was writing one.
    planJob: undefined,
    status: "approved",
    // Why an earlier attempt ended no longer applies.
    endReason: undefined,
    updatedAt: new Date().toISOString()
  };

  upsertRecord(TYPE_SESSION, sessionId, updated);
  return updated;
}

export function sessionFallbackBranch(sessionId: string): string {
  return `rf/session-${sessionId}`;
}

function recordSessionBranchPush(sessionId: string, record: Omit<SessionBranchPushRecord, "at">): SessionBranchPushRecord {
  const session = getSessionById(sessionId);
  // Held files stay on record, per branch, and so keep the session's checkout, until a push of that branch replaces them.
  const previous = session?.branchPush?.held;
  const kept = (previous ? [previous, ...(previous.earlier ?? [])] : [])
    .map((one): HeldFiles => ({ ...one, earlier: undefined }))
    .filter((one) => !(one.branch === record.branch && (record.held || record.status === "pushed")));
  const [first, ...others] = record.held ? [record.held, ...kept] : kept;
  const held = first && { ...first, ...(others.length ? { earlier: others } : {}) };
  const stored: SessionBranchPushRecord = { ...record, ...(held ? { held } : {}), at: new Date().toISOString() };
  if (session) {
    upsertRecord(TYPE_SESSION, sessionId, { ...session, branchPush: stored });
  }
  return stored;
}

/**
 * Pushes a completed session's branch to the project's GitHub repository for review, with the completing
 * user's GitHub connection. The agent itself never holds GitHub credentials. The default branch is never
 * pushed: commits the agent left there go to rf/session-<id> instead.
 *
 * The operator's or a delegate's account has no connection. Work it accepts in a project it is a member of is pushed
 * with the connection of an active administrator, the first in `projectActors` with one. The token goes to the push only.
 */
export function pushSessionWork(
  sessionId: string,
  actorUserId: string,
  push: typeof pushSessionBranch = pushSessionBranch
): SessionBranchPushRecord | undefined {
  const session = getSessionById(sessionId);
  const project = session ? getProjectById(session.projectId) : undefined;
  const parentRepository = project ? getParentRepositoryByProjectId(project.id) : undefined;
  if (!session || !project || !parentRepository) {
    return undefined;
  }
  const forProject = isNonPersonAccount(actorUserId);
  const lenders = forProject && hasProjectAccess(actorUserId, project.id) ? projectActors(project.id).filter((user) => user.role === "admin") : [];
  const lender = lenders.find((user) => getGithubAuthorization(user.id, parentRepository.githubOrg));
  const connectionUserId = forProject ? lender?.id : actorUserId;
  const context = { sessionId, projectId: project.id, userId: actorUserId, ...(forProject ? { connectionUserId } : {}) };

  const authorization = connectionUserId ? getGithubAuthorization(connectionUserId, parentRepository.githubOrg) : undefined;
  if (!authorization) {
    logger.info("session branch push skipped", { ...context, reason: "no_github_connection", ...(forProject ? { triedUserIds: lenders.map((user) => user.id) } : {}) });
    const names = lenders.map((user) => user.username).join(", ");
    const missing = !forProject
      ? `your account has no GitHub connection for ${parentRepository.githubOrg}`
      : hasProjectAccess(actorUserId, project.id)
        ? `no active administrator has a GitHub connection for ${parentRepository.githubOrg}${names ? ` (looked at: ${names})` : ""}`
        : "the account that accepted this has no GitHub connection and may not use another here";
    return recordSessionBranchPush(sessionId, {
      status: "skipped",
      reason: "no_github_connection",
      message: `Not pushed: ${missing}.`
    });
  }

  // Nothing is pushed while something a push publishes has no person's yes for exactly the commit the app checked; and
  // then only that commit (lib/must-ask/publish.ts). The app checks a version it has not checked yet on its next pass
  // (`retryRefusedPushes`, lib/autonomy/publish-check.ts), so completed work never stays unpushed with nobody told.
  const allowed = publishRefusal(sessionId);
  if ("refused" in allowed) {
    logger.info("session branch push skipped", { ...context, reason: allowed.refused.reason });
    return recordSessionBranchPush(sessionId, { status: "skipped", reason: allowed.refused.reason, actorUserId, message: allowed.refused.message });
  }

  // A session with its own worktree pushes from there; if the worktree was already removed, its branch (which lives in
  // the shared checkout's object store) is pushed from the shared checkout by name. Never whatever the shared HEAD is.
  const sharedRepositoryPath = join(getSystemSettings().sourceCodeRoot, project.id, "repo");
  const worktreeLive = Boolean(session.worktreePath) && existsSync(session.worktreePath!);
  const parentRepositoryPath = worktreeLive ? session.worktreePath! : sharedRepositoryPath;
  const explicitBranch = session.worktreePath && !worktreeLive ? session.branchName ?? defaultSessionBranch(session.id) : undefined;
  const result = push({
    projectId: project.id,
    parentRepositoryPath,
    branch: explicitBranch,
    githubOrg: parentRepository.githubOrg,
    githubRepoName: parentRepository.githubRepoName,
    defaultBranch: parentRepository.defaultBranch,
    fallbackBranch: sessionFallbackBranch(sessionId),
    reviewBranches: session.branchName ? [session.branchName] : [],
    expectedCommit: allowed.commit,
    accessToken: authorization.accessToken
  });

  if (!result.ok && result.errorDescription === PUSH_BRANCH_MOVED) {
    // The branch moved on since the app checked it: the new version is checked on the next pass.
    logger.info("session branch push skipped", { ...context, reason: "unchecked", moved: true });
    return recordSessionBranchPush(sessionId, { status: "skipped", reason: "unchecked", actorUserId, message: NOT_CHECKED_YET });
  }
  if (!result.ok) {
    logger.warn("session branch push failed", { ...context, error: result.error, errorDescription: result.errorDescription });
    return recordSessionBranchPush(sessionId, { status: "failed", message: `Push failed: ${result.errorDescription}` });
  }
  const held = result.value.held;
  const heldCount = held ? held.names.length + held.omitted : 0;
  const heldList = held ? `${held.names.join(", ")}${held.omitted ? ` and ${held.omitted} more` : ""}` : "";
  const byHand = `A person must apply ${heldCount === 1 ? "that change" : "those changes"} to ${parentRepository.defaultBranch} by hand; the full copy is in the local branch ${result.value.branch}.`;
  const notUpdated = "Any earlier review branch on GitHub was not updated and may still hold work this branch no longer has.";
  if (!result.value.pushed) {
    logger.info("session branch push skipped", { ...context, reason: result.value.reason, branch: result.value.branch, heldCount });
    return recordSessionBranchPush(sessionId, {
      status: "skipped",
      reason: result.value.reason,
      branch: result.value.branch,
      ...(held ? { held } : {}),
      message:
        result.value.reason === "detached_head"
          ? "Not pushed: the checkout is not on a branch."
          : held
            ? `Not pushed: the only changes left to review are in files the app does not push (${heldList}). ${byHand} ${notUpdated}`
            : result.value.commits
              ? `Not pushed: nothing to review that ${parentRepository.defaultBranch} does not already have. ${notUpdated}`
              : `Not pushed: no commits ahead of ${parentRepository.defaultBranch}.`
    });
  }
  logger.info("session branch pushed", { ...context, branch: result.value.branch, commits: result.value.commits, heldCount });
  return recordSessionBranchPush(sessionId, {
    status: "pushed",
    branch: result.value.branch,
    commits: result.value.commits,
    ...(held ? { held } : {}),
    message: held
      ? `Pushed a review copy of ${result.value.commits} commit${result.value.commits === 1 ? "" : "s"} to ${result.value.branch} without: ${heldList}. ${byHand}`
      : `Pushed ${result.value.commits} commit${result.value.commits === 1 ? "" : "s"} to ${result.value.branch}.`
  });
}

export function transitionSessionStatus(
  sessionId: string,
  status: "refining" | "approved" | "executing" | "completed" | "failed",
  options?: { errorSummary?: string; skipReflection?: boolean; endReason?: Session["endReason"]; decisionId?: string }
): Session | undefined {
  const session = getSessionById(sessionId);
  // A plan the app closed stays closed: nothing may reopen, complete or fail it again.
  if (!session || session.closedReason) {
    return undefined;
  }

  let nextPlan = session.plan;
  if (status === "failed" && options?.errorSummary) {
    nextPlan = `${nextPlan}\nFailure: ${options.errorSummary}`.trim();
  }

  const updated: Session = {
    ...session,
    plan: nextPlan,
    status,
    // Set when the session first fails; a repeat failure keeps what is there, and any other status clears it.
    endReason: status !== "failed" ? undefined : session.status === "failed" ? session.endReason : options?.endReason,
    completedByDecisionId: status === "completed" ? (options?.decisionId ?? null) : undefined,
    // Opened again: a check of its last turn that is still running must not conclude it (lib/autonomy/finished-work.ts).
    ...(status === "executing" && (session.status === "completed" || session.status === "failed") && session.agentTurn ? { agentTurn: { ...session.agentTurn, id: randomUUID() } } : {}),
    updatedAt: new Date().toISOString()
  };

  // Session End hook: the reflection itself runs in the background (lib/session-lifecycle.ts). A session is reflected
  // on once: one that already has a status or a result (handed back, resumed) keeps it.
  // A skipped one never ran, so it is looked at again.
  const reflected = Boolean(session.reflectionData) || (Boolean(session.reflectionStatus) && session.reflectionStatus !== "skipped");
  if ((status === "completed" || status === "failed") && !options?.skipReflection && !reflected) {
    updated.reflectionStatus = "pending";
    updated.reflectionError = undefined;
  }

  upsertRecord(TYPE_SESSION, sessionId, updated);
  if ((status === "completed" || status === "failed") && session.status !== status) {
    emitDispatchEvent(session.projectId, "session_ended");
  }
  return updated;
}

/**
 * Records why a session that has just failed ended. Writes only when the session is failed, the app did not close it and
 * no reason is recorded yet. It is not one of the fields `patchSession` accepts by type.
 */
export function recordSessionEnd(sessionId: string, endReason: NonNullable<Session["endReason"]>): void {
  const session = getSessionById(sessionId);
  if (!session || session.status !== "failed" || session.closedReason || session.endReason) return;
  upsertRecord(TYPE_SESSION, sessionId, { ...session, endReason });
}

export function updateSessionClaudeRuntime(input: {
  sessionId: string;
  runtimeSessionId?: string;
  claudeSessionId?: string;
  authMode?: "cli_login" | "api_key" | "unavailable";
}): Session | undefined {
  const session = getSessionById(input.sessionId);
  if (!session) {
    return undefined;
  }

  const updated: Session = {
    ...session,
    claudeRuntimeSessionId: input.runtimeSessionId ?? session.claudeRuntimeSessionId,
    claudeSessionId: input.claudeSessionId ?? session.claudeSessionId,
    claudeAuthMode: input.authMode ?? session.claudeAuthMode,
    updatedAt: new Date().toISOString()
  };

  upsertRecord(TYPE_SESSION, input.sessionId, updated);
  return updated;
}

export function findUserByEmail(email: string): User | undefined {
  return listUsers().find((user) => user.email.toLowerCase() === email.toLowerCase());
}

export function findUserByUsername(username: string): User | undefined {
  return listUsers().find((user) => user.username.toLowerCase() === username.toLowerCase());
}

export function findUserByUsernameOrEmail(identifier: string): User | undefined {
  const normalized = identifier.trim().toLowerCase();
  return listUsers().find((user) => user.username.toLowerCase() === normalized || user.email.toLowerCase() === normalized);
}

export function authenticateInternalUser(identifier: string, password: string): User | undefined {
  const user = findUserByUsernameOrEmail(identifier);
  if (!user || !user.active || user.kind !== "person") {
    return undefined;
  }
  if (!verifyPassword(password, user.passwordHash)) {
    return undefined;
  }
  return user;
}

/** Changes a person's role. The operator's and a delegate's access is fixed, so theirs is left as it is (undefined). */
export function updateUserRole(userId: string, role: UserRole): User | undefined {
  const user = getUserById(userId);
  if (!user || user.kind !== "person") {
    return undefined;
  }
  const updated: User = {
    ...user,
    role,
    updatedAt: new Date().toISOString()
  };
  upsertRecord(TYPE_USER, userId, updated);
  return updated;
}

export function inviteUser(email: string, role: UserRole): User {
  const existing = findUserByEmail(email);
  if (existing) {
    const updated: User = {
      ...existing,
      // Inviting the operator's address only makes a deactivated account active again.
      role: existing.kind === "person" ? role : existing.role,
      active: true,
      updatedAt: new Date().toISOString()
    };
    upsertRecord(TYPE_USER, existing.id, updated);
    return updated;
  }

  const timestamp = new Date().toISOString();
  const user: User = {
    id: nextSequentialId(TYPE_USER, "u-", 0),
    username: buildUsernameFromEmail(email),
    email,
    passwordHash: hashPassword("changeme"),
    role,
    kind: "person",
    active: true,
    createdAt: timestamp,
    updatedAt: timestamp
  };

  upsertRecord(TYPE_USER, user.id, user);
  return user;
}

export const MIN_PASSWORD_LENGTH = 12;

// Passwords the app itself hands out: the seeded accounts and the invite default.
const KNOWN_DEFAULT_PASSWORDS: Record<string, string[]> = { admin: ["admin"], power: ["power"], dev: ["dev"] };
const INVITE_DEFAULT_PASSWORD = "changeme";
const defaultPasswordCache = new Map<string, boolean>();

/** Whether the user's password is still one the app handed out (cached per password hash; scrypt is slow on purpose). */
export function userHasDefaultPassword(user: User): boolean {
  const cached = defaultPasswordCache.get(user.passwordHash);
  if (cached !== undefined) {
    return cached;
  }
  const candidates = [...(KNOWN_DEFAULT_PASSWORDS[user.username] ?? []), INVITE_DEFAULT_PASSWORD];
  const result = candidates.some((candidate) => verifyPassword(candidate, user.passwordHash));
  defaultPasswordCache.set(user.passwordHash, result);
  return result;
}

export function listActiveUsersWithDefaultPasswords(): User[] {
  return listUsers().filter((user) => user.active && userHasDefaultPassword(user));
}

export function changeUserPassword(input: {
  userId: string;
  currentPassword: string;
  newPassword: string;
}): { ok: true } | { ok: false; error: "user_not_found" | "invalid_current_password" | "password_too_short" | "password_unchanged" | "password_is_default" } {
  const user = getUserById(input.userId);
  if (!user || !user.active) {
    return { ok: false, error: "user_not_found" };
  }
  if (!verifyPassword(input.currentPassword, user.passwordHash)) {
    return { ok: false, error: "invalid_current_password" };
  }
  if (input.newPassword.length < MIN_PASSWORD_LENGTH) {
    return { ok: false, error: "password_too_short" };
  }
  if (input.newPassword === input.currentPassword) {
    return { ok: false, error: "password_unchanged" };
  }
  if (input.newPassword === INVITE_DEFAULT_PASSWORD || Object.values(KNOWN_DEFAULT_PASSWORDS).flat().includes(input.newPassword)) {
    return { ok: false, error: "password_is_default" };
  }
  upsertRecord(TYPE_USER, user.id, { ...user, passwordHash: hashPassword(input.newPassword), updatedAt: new Date().toISOString() });
  return { ok: true };
}

export function deactivateUser(userId: string): User | undefined {
  const user = getUserById(userId);
  if (!user) {
    return undefined;
  }

  const updated: User = {
    ...user,
    active: false,
    updatedAt: new Date().toISOString()
  };
  upsertRecord(TYPE_USER, userId, updated);
  return updated;
}

export function getSystemSettings(): SystemSettings {
  const stored = getRecord<SystemSettings>(TYPE_SYSTEM_SETTINGS, "default");
  const normalized = normalizeSystemSettings(stored || undefined);
  if (!stored || JSON.stringify(stored) !== JSON.stringify(normalized)) {
    upsertRecord(TYPE_SYSTEM_SETTINGS, "default", normalized);
  }
  return normalized;
}

export function getProjectSettings(projectId: string): ProjectSettings | undefined {
  return getRecord<ProjectSettings>(TYPE_PROJECT_SETTINGS, projectId);
}

export function updateProjectSettings(input: {
  projectId: string;
  apiKey: string;
  docsSyncEnabled: boolean;
  externalApiAccessEnabled: boolean;
}): ProjectSettings | undefined {
  const existing = getProjectSettings(input.projectId);
  if (!existing) {
    return undefined;
  }

  const updated: ProjectSettings = {
    projectId: input.projectId,
    apiKey: input.apiKey,
    docsSyncEnabled: input.docsSyncEnabled,
    externalApiAccessEnabled: input.externalApiAccessEnabled,
    updatedAt: new Date().toISOString()
  };

  upsertRecord(TYPE_PROJECT_SETTINGS, updated.projectId, updated);
  return updated;
}

export function updateSystemSettings(input: {
  storagePath: string;
  sourceCodeRoot?: string;
  runtimeDataRoot?: string;
  userHomeRoot?: string;
  schedulerTimezone?: string;
  schedulerEnabled?: boolean;
  claudeAutoUpdateEnabled?: boolean;
  sessionPermissionMode?: SystemSettings["sessionPermissionMode"];
  githubAppSettings: string;
  feedbackSampleRate?: number;
  feedbackCooldownMinutes?: number;
  globalMaxParallelSessions?: number;
  backgroundJobCap?: number;
  planLaneSize?: number;
}): SystemSettings {
  const previousGlobalCap = getSystemSettings().globalMaxParallelSessions;
  const updated = normalizeSystemSettings({
    storagePath: input.storagePath,
    sourceCodeRoot: input.sourceCodeRoot || input.storagePath,
    runtimeDataRoot: input.runtimeDataRoot,
    userHomeRoot: input.userHomeRoot,
    schedulerTimezone: input.schedulerTimezone,
    schedulerEnabled: input.schedulerEnabled,
    claudeAutoUpdateEnabled: input.claudeAutoUpdateEnabled,
    sessionPermissionMode: input.sessionPermissionMode ?? getSystemSettings().sessionPermissionMode,
    githubAppSettings: input.githubAppSettings,
    feedbackSampleRate: input.feedbackSampleRate ?? getSystemSettings().feedbackSampleRate,
    feedbackCooldownMinutes: input.feedbackCooldownMinutes ?? getSystemSettings().feedbackCooldownMinutes,
    globalMaxParallelSessions: input.globalMaxParallelSessions ?? getSystemSettings().globalMaxParallelSessions,
    backgroundJobCap: input.backgroundJobCap ?? getSystemSettings().backgroundJobCap,
    planLaneSize: input.planLaneSize ?? getSystemSettings().planLaneSize,
    updatedAt: new Date().toISOString()
  });

  upsertRecord(TYPE_SYSTEM_SETTINGS, "default", updated);
  if (updated.globalMaxParallelSessions !== previousGlobalCap) {
    emitDispatchEvent(ALL_PROJECTS, "settings_changed");
  }
  return updated;
}

export function listImprovementTasks(filter?: "all" | "queued" | "testing" | "deployed"): ImprovementTask[] {
  const tasks = listRecords<ImprovementTask>(TYPE_IMPROVEMENT_TASK);
  if (!filter || filter === "all") {
    return tasks;
  }
  if (filter === "queued") {
    return tasks.filter((task) => task.status === "queued");
  }
  if (filter === "testing") {
    return tasks.filter((task) => task.status === "testing");
  }
  return tasks.filter((task) => task.status === "deployed");
}

export function getImprovementTask(taskId: string): ImprovementTask | undefined {
  return getRecord<ImprovementTask>(TYPE_IMPROVEMENT_TASK, taskId);
}

export function updateImprovementTaskStatus(
  taskId: string,
  status: "queued" | "testing" | "approved" | "deployed" | "rejected"
): ImprovementTask | undefined {
  const task = getImprovementTask(taskId);
  if (!task) {
    return undefined;
  }

  const updated = writeImprovementTaskStatus(task, status);
  announceRequeued(task, updated);
  return updated;
}

function writeImprovementTaskStatus(task: ImprovementTask, status: ImprovementTask["status"]): ImprovementTask {
  const updated: ImprovementTask = {
    ...task,
    status,
    // Any status a person or the app sets ends a pending "already fixed?" question.
    suspectedFixedByTaskId: undefined,
    startApproval: undefined,
    // Back to the queue means "do this after all": triage must not merge or flag it again.
    ...(status === "queued" && task.status !== "queued" ? { mergedIntoTaskId: undefined, closedAsFixedByTaskId: undefined, triageKept: true } : {}),
    updatedAt: new Date().toISOString()
  };

  upsertRecord(TYPE_IMPROVEMENT_TASK, task.id, updated);
  withdrawCloseTaskDecisions(task.id);
  return updated;
}

/**
 * A person's Approve (deployed), Reject (rejected) or Requeue (queued) from the pipeline. The task is read again and
 * written in one immediate transaction, so it cannot change in between. False, and nothing is written, for any other
 * target and for a state that does not allow the action (`allowedTaskActions`).
 */
export function applyPipelineDecision(taskId: string, status: ImprovementTask["status"]): boolean {
  const change = db().transaction(() => {
    const before = getImprovementTask(taskId);
    if (!before) return undefined;
    const allowed = allowedTaskActions(before, Boolean(before.dispatchSessionId && getSessionById(before.dispatchSessionId)));
    const ok = status === "deployed" || status === "rejected" ? allowed.decide : status === "queued" && allowed.requeue;
    return ok ? { before, after: writeImprovementTaskStatus(before, status) } : undefined;
  }).immediate();
  if (!change) return false;
  // After the commit: whoever listens reads the stored task.
  announceRequeued(change.before, change.after);
  return true;
}

function withdrawCloseTaskDecisions(taskId: string): void {
  for (const item of listRecords<AttentionItem>(TYPE_ATTENTION_ITEM)) {
    if (item.decision?.action.type === "close_task" && item.decision.action.taskId === taskId) {
      withdrawDecisionItem(item.id);
    }
  }
}

/** A task that goes back to the queue is work the dispatcher should look at. */
function announceRequeued(before: ImprovementTask, after: ImprovementTask): void {
  if (before.status !== "queued" && after.status === "queued") {
    const projectId = improvementTaskProjectId(after);
    if (projectId) {
      emitDispatchEvent(projectId, "tasks_queued");
    }
  }
}

export function listServiceRepositories(projectId: string): ServiceRepository[] {
  return listRepositoriesForProject(projectId)
    .filter((repository) => repository.repositoryType === "module")
    .map(toServiceRepository);
}

export function getServiceRepositoryById(repoId: string): ServiceRepository | undefined {
  const row = db().prepare("SELECT * FROM repositories WHERE id = ? AND repository_type = 'module'").get(repoId) as
    | {
        id: string;
        project_id: string;
        repository_type: "parent" | "module";
        name: string;
        description: string;
        github_org: string;
        github_repo_name: string;
        github_repo_id: string;
        github_url: string;
        default_branch: string;
        submodule_path: string | null;
        status: "active" | "deprecated";
        file_count: number;
        lines_of_code: number;
        last_commit: string;
        created_at: string;
        updated_at: string;
      }
    | undefined;
  if (!row) {
    return undefined;
  }
  return toServiceRepository(toProjectRepository(row));
}

export function listTouchpointsForRepository(repoId: string): SessionTouchpoint[] {
  return listRecords<SessionTouchpoint>(TYPE_SESSION_TOUCHPOINT).filter((touchpoint) => touchpoint.serviceRepositoryId === repoId);
}

export function listDocumentationNodes(projectId: string): DocumentationNode[] {
  return listRecords<DocumentationNode>(TYPE_DOCUMENTATION_NODE).filter((node) => node.projectId === projectId);
}

export function getDocumentationNode(nodeId: string): DocumentationNode | undefined {
  return getRecord<DocumentationNode>(TYPE_DOCUMENTATION_NODE, nodeId);
}

export function createInvestigation(input: {
  projectId: string;
  userId: string;
  query: string;
  scope: Investigation["scope"];
}): Investigation {
  const timestamp = new Date().toISOString();
  const investigation: Investigation = {
    id: `inv-${randomBytes(6).toString("hex")}`,
    projectId: input.projectId,
    userId: input.userId,
    query: input.query,
    scope: input.scope,
    status: "running",
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_INVESTIGATION, investigation.id, investigation);
  return investigation;
}

export function getInvestigation(investigationId: string): Investigation | undefined {
  return getRecord<Investigation>(TYPE_INVESTIGATION, investigationId);
}

export function completeInvestigation(
  investigationId: string,
  result: { summary: string; items: InvestigationResultItem[] }
): Investigation | undefined {
  const investigation = getInvestigation(investigationId);
  if (!investigation) {
    return undefined;
  }
  const updated: Investigation = {
    ...investigation,
    status: "completed",
    summary: result.summary,
    items: result.items,
    error: undefined,
    updatedAt: new Date().toISOString()
  };
  upsertRecord(TYPE_INVESTIGATION, investigationId, updated);
  return updated;
}

export function failInvestigation(investigationId: string, error: string, errorCode?: string): Investigation | undefined {
  const investigation = getInvestigation(investigationId);
  if (!investigation) {
    return undefined;
  }
  const updated: Investigation = { ...investigation, status: "failed", error, errorCode, updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_INVESTIGATION, investigationId, updated);
  return updated;
}

export function listInvestigations(filter?: { status?: Investigation["status"]; projectIds?: string[] }): Investigation[] {
  const projectIds = filter?.projectIds ? new Set(filter.projectIds) : undefined;
  return listRecords<Investigation>(TYPE_INVESTIGATION)
    .filter((investigation) => (!filter?.status || investigation.status === filter.status))
    .filter((investigation) => (!projectIds || projectIds.has(investigation.projectId)))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function getGithubAppCredentials(): GithubAppCredentials | undefined {
  const clientId = getSecret("github_client_id");
  const clientSecret = getSecret("github_client_secret");
  const callbackUrl = getSecret("github_oauth_callback_url");

  if (!clientId || !clientSecret || !callbackUrl) {
    return undefined;
  }

  return { clientId, clientSecret, callbackUrl };
}

export function upsertGithubAppCredentials(input: GithubAppCredentials): void {
  setSecret("github_client_id", input.clientId.trim());
  setSecret("github_client_secret", input.clientSecret.trim());
  setSecret("github_oauth_callback_url", input.callbackUrl.trim());
}

export function getGithubAppSettingsSummary(): {
  configured: boolean;
  clientIdMasked: string;
  callbackUrl: string;
  hasClientSecret: boolean;
} {
  const creds = getGithubAppCredentials();
  if (!creds) {
    return {
      configured: false,
      clientIdMasked: "",
      callbackUrl: "",
      hasClientSecret: false
    };
  }

  const trimmedClient = creds.clientId.trim();
  const clientIdMasked =
    trimmedClient.length <= 4 ? "*".repeat(trimmedClient.length) : `${trimmedClient.slice(0, 2)}${"*".repeat(trimmedClient.length - 4)}${trimmedClient.slice(-2)}`;

  return {
    configured: true,
    clientIdMasked,
    callbackUrl: creds.callbackUrl,
    hasClientSecret: creds.clientSecret.length > 0
  };
}

// ---------------------------------------------------------------------------
// Playbooks, runs, attention inbox and the Claude cost ledger (all stored as generic records)
// ---------------------------------------------------------------------------

export type PlaybookValidation = { ok: true; value: Playbook } | { ok: false; errors: string[] };

function validatePlaybookReferences(input: PlaybookInput, selfId?: string): string[] {
  const errors: string[] = [];
  if (!getProjectById(input.projectId)) {
    errors.push("Project does not exist.");
  }
  if (!hasUsableSetupRecord(input.projectId, input.agentId)) {
    errors.push(SETUP_RECORD_MESSAGE);
  }
  if (input.ownedPaths?.length) {
    const others = listPlaybooks({ projectIds: [input.projectId] });
    const probe = { id: selfId ?? "(new)", name: input.name, projectId: input.projectId, ownedPaths: input.ownedPaths };
    for (const clash of detectOwnershipOverlap(probe, others)) {
      errors.push(`"${clash.pattern}" overlaps ${clash.otherPattern}, which "${clash.playbookName}" already owns. Only one playbook may own a path.`);
    }
  }
  return errors;
}

function normalizePlaybookInput(input: PlaybookInput): PlaybookInput {
  return {
    ...input,
    name: input.name.trim(),
    description: (input.description ?? "").trim(),
    instructions: (input.instructions ?? "").trim(),
    promptTemplate: input.promptTemplate.trim(),
    collectors: normalizeCollectors(input.collectors ?? []),
    trigger: input.trigger.kind === "cron" ? { kind: "cron", cron: (input.trigger.cron ?? "").trim().replace(/\s+/g, " ") } : { kind: "manual" },
    model: input.model?.trim() || undefined,
    effort: input.effort || undefined,
    requiresInput: input.requiresInput ? true : undefined,
    reviewTargets: normalizeReviewTargets(input.reviewTargets),
    includeReferenceExample: input.includeReferenceExample ? true : undefined,
    owner: input.owner ? true : undefined,
    ownedPaths: input.ownedPaths?.length ? parsePatterns("Owned paths", input.ownedPaths).patterns : undefined,
    reviewPaths: input.reviewPaths?.length ? parsePatterns("Review paths", input.reviewPaths).patterns : undefined
  };
}

function normalizeReviewTargets(targets: Playbook["reviewTargets"]): Playbook["reviewTargets"] {
  if (!targets) {
    return undefined;
  }
  if (targets.mode === "ids") {
    return { mode: "ids", ids: [...new Set(targets.ids.map((id) => id.trim()).filter(Boolean))].slice(0, 50) };
  }
  return targets.mode === "category" ? { mode: "category", category: targets.category } : { mode: "all" };
}

export function listPlaybooks(filter?: { projectIds?: string[] }): Playbook[] {
  const projectIds = filter?.projectIds ? new Set(filter.projectIds) : undefined;
  return listRecords<Playbook>(TYPE_PLAYBOOK)
    .filter((playbook) => !projectIds || projectIds.has(playbook.projectId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function getPlaybook(playbookId: string): Playbook | undefined {
  return getRecord<Playbook>(TYPE_PLAYBOOK, playbookId);
}

type PlaybookCosts = Pick<Playbook, "budget" | "trigger" | "enabled">;

/** What the playbook costs when nobody chose anything: its template's settings, or those a new playbook starts with. */
function defaultPlaybookCosts(templateKey: string | undefined): PlaybookCosts {
  return [...PLAYBOOK_TEMPLATES, ...OWNER_TEMPLATES].find((template) => template.templateKey === templateKey) ?? NEW_PLAYBOOK_COSTS;
}

const currentCosts = ({ budget, trigger }: PlaybookCosts) => ({ budgetMaxUsd: budget.maxBudgetUsd, maxTurns: budget.maxTurns, timeoutMinutes: budget.timeoutMinutes, trigger });

/** A larger budget, or more turns or time. */
const raisesLimits = (after: PlaybookCosts, before: PlaybookCosts) => proposalRaisesSpend({ field: "budget", value: after.budget }, currentCosts(before));

/** Larger limits, a schedule that runs more often, or a schedule that is switched on. */
function raisesPlaybookCost(after: PlaybookCosts, before: PlaybookCosts): boolean {
  return raisesLimits(after, before) || proposalRaisesSpend({ field: "schedule", value: after.trigger }, currentCosts(before)) || (after.enabled && !before.enabled && after.trigger.kind === "cron");
}

export function createPlaybook(input: PlaybookInput, options?: { id?: string; templateKey?: string; author?: string }): PlaybookValidation {
  const normalized = normalizePlaybookInput(input);
  const id = options?.id ?? `pb-${randomBytes(6).toString("hex")}`;
  const errors = [...validatePlaybookInput(normalized), ...validatePlaybookReferences(normalized, id)];
  if ((normalized.model || normalized.effort) && options?.author && isNonPersonAccount(options.author)) errors.push(ONLY_PERSON_SETS_MODEL);
  // An owner's limits are what the owners' review may spend on it, so this holds for an owner as for any playbook.
  if (!errors.length && options?.author && isNonPersonAccount(options.author) && raisesPlaybookCost(normalized, defaultPlaybookCosts(options.templateKey))) errors.push(ONLY_PERSON_RAISES_COST);
  if (errors.length) {
    return { ok: false, errors };
  }
  const timestamp = new Date().toISOString();
  const playbook: Playbook = {
    ...normalized,
    // Only accepted work puts instructions in force (setPlaybookBuilderInstructions).
    builderInstructions: undefined,
    id,
    templateKey: options?.templateKey,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_PLAYBOOK, playbook.id, playbook);
  recordPlaybookVersion(playbook.id, snapshotPlaybook(playbook), { number: 1, note: "Initial version.", author: options?.author ?? "system" });
  return { ok: true, value: playbook };
}

/** Updates editable fields. The owning project cannot change. */
export function updatePlaybook(
  playbookId: string,
  input: Omit<PlaybookInput, "projectId">,
  options?: { author?: string; note?: string }
): PlaybookValidation | undefined {
  const existing = getPlaybook(playbookId);
  if (!existing) {
    return undefined;
  }
  // A playbook from before agents were removed keeps what it stored.
  const normalized = normalizePlaybookInput({ ...input, agentId: input.agentId ?? existing.agentId, projectId: existing.projectId });
  const errors = [...validatePlaybookInput(normalized), ...validatePlaybookReferences(normalized, playbookId)];
  const modelChanged = (normalized.model || undefined) !== (existing.model || undefined) || (normalized.effort || undefined) !== (existing.effort || undefined);
  if (modelChanged && options?.author && isNonPersonAccount(options.author)) errors.push(ONLY_PERSON_SETS_MODEL);
  if (!errors.length && options?.author && isNonPersonAccount(options.author)) {
    // An owner reviews changes, and with documents of its own it takes part in the owners' review: its limits are spent
    // there too, so limits a person raised for something else do not count.
    const joins = (normalized.owner === true && !existing.owner) || (Boolean(normalized.ownedPaths?.length) && !existing.ownedPaths?.length);
    if (raisesPlaybookCost(normalized, existing) || (joins && raisesLimits(normalized, defaultPlaybookCosts(existing.templateKey)))) errors.push(ONLY_PERSON_RAISES_COST);
  }
  if (errors.length) {
    return { ok: false, errors };
  }
  // Which steps an owner supervises is policy and which instructions are in force is decided by review: an edit keeps both.
  const updated: Playbook = { ...existing, ...normalized, supervises: existing.supervises, builderInstructions: existing.builderInstructions, updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_PLAYBOOK, playbookId, updated);
  // Every edit of the versioned configuration is recorded; renames and other metadata edits are not.
  const before = snapshotPlaybook(existing);
  const after = snapshotPlaybook(updated);
  if (!sameConfig(before, after)) {
    const changed = changedConfigFields(before, after).join(", ");
    recordPlaybookVersion(playbookId, after, { note: options?.note?.trim() || `Changed ${changed}.`, author: options?.author ?? "system" });
  }
  return { ok: true, value: updated };
}

export function setPlaybookEnabled(playbookId: string, enabled: boolean): Playbook | undefined {
  const existing = getPlaybook(playbookId);
  if (!existing) {
    return undefined;
  }
  const updated: Playbook = { ...existing, enabled, updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_PLAYBOOK, playbookId, updated);
  return updated;
}

/** Deletes a playbook with its run history; attention items stay (they may still need a human). */
export function deletePlaybook(playbookId: string): boolean {
  if (!getPlaybook(playbookId)) {
    return false;
  }
  for (const run of listPlaybookRuns(playbookId)) {
    deleteRecord(TYPE_PLAYBOOK_RUN, run.id);
  }
  for (const version of listPlaybookVersions(playbookId)) {
    deleteRecord(TYPE_PLAYBOOK_VERSION, version.id);
  }
  for (const example of listReferenceExamples(playbookId)) {
    deleteRecord(TYPE_REFERENCE_EXAMPLE, example.id);
  }
  for (const proposal of listPlaybookProposals({ playbookId })) {
    deleteRecord(TYPE_PLAYBOOK_PROPOSAL, proposal.id);
  }
  for (const proposal of listInstructionProposals({ ownerPlaybookId: playbookId })) {
    deleteRecord(TYPE_INSTRUCTION_PROPOSAL, proposal.id);
  }
  deleteRecord(TYPE_PLAYBOOK, playbookId);
  return true;
}

/** Stores which builder instructions are in force. Callers: activation of accepted work only (lib/playbooks/builder-instructions.ts). */
export function setPlaybookBuilderInstructions(playbookId: string, instructions: AcceptedInstructions): Playbook | undefined {
  const existing = getPlaybook(playbookId);
  if (!existing) {
    return undefined;
  }
  const updated: Playbook = { ...existing, builderInstructions: instructions, updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_PLAYBOOK, playbookId, updated);
  return updated;
}

export function listInstructionProposals(filter?: { ownerPlaybookId?: string; projectId?: string }): InstructionProposal[] {
  return listRecords<InstructionProposal>(TYPE_INSTRUCTION_PROPOSAL)
    .filter((proposal) => (!filter?.ownerPlaybookId || proposal.ownerPlaybookId === filter.ownerPlaybookId) && (!filter?.projectId || proposal.projectId === filter.projectId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id, undefined, { numeric: true }));
}

export function saveInstructionProposal(proposal: Omit<InstructionProposal, "id"> & { id?: string }): InstructionProposal {
  const saved: InstructionProposal = { ...proposal, id: proposal.id ?? nextSequentialId(TYPE_INSTRUCTION_PROPOSAL, "ip-", 0) };
  upsertRecord(TYPE_INSTRUCTION_PROPOSAL, saved.id, saved);
  return saved;
}

function deletePlaybookDataForProject(projectId: string): void {
  // The developer profile and its whole history go with the project (accepted by the project's owner, dec-7f74eaba5dec).
  for (const version of listRecords<DeveloperProfileVersion>(TYPE_DEVELOPER_PROFILE_VERSION).filter((row) => row.projectId === projectId)) {
    deleteRecord(TYPE_DEVELOPER_PROFILE_VERSION, version.id);
  }
  deleteRecord(TYPE_DEVELOPER_PROFILE, projectId);
  deleteMetadata(developerProfileDigestKey(projectId));
  deleteMetadata(carriedDigestKey(projectId));
  deleteMetadata(integrationHeadKey(projectId));
  deleteMetadata(mainMoveKey(projectId));
  deleteMetadata(mainMoveRecordedKey(projectId));
  deleteMetadata(integrationIntentKey(projectId));
  deleteMetadata(integrationKeptIntentsKey(projectId));
  deleteMetadata(mainDoorDayKey(projectId));
  deleteMetadata(mainDoorRevertsKey(projectId));
  deleteMetadata(mainDoorAskNowKey(projectId));
  deleteMetadata(mainDoorUnfinishedKey(projectId));
  deleteMetadata(heldNoesKey(projectId));
  deleteMetadata(refusedCommitsKey(projectId));
  deleteMetadata(endedNoesKey(projectId));
  deleteMetadata(mustAskSpentKey(projectId));
  for (const playbook of listPlaybooks({ projectIds: [projectId] })) {
    deletePlaybook(playbook.id);
  }
  for (const item of listRecords<AttentionItem>(TYPE_ATTENTION_ITEM).filter((row) => row.projectId === projectId)) {
    deleteRecord(TYPE_ATTENTION_ITEM, item.id);
  }
  for (const proposal of listDelegateProposals(projectId)) {
    deleteDelegateProposal(proposal.id);
  }
  for (const usage of listRecords<ClaudeUsageRecord>(TYPE_CLAUDE_USAGE).filter((row) => row.projectId === projectId)) {
    deleteRecord(TYPE_CLAUDE_USAGE, usage.id);
  }
  for (const type of WORKFLOW_RECORD_TYPES) {
    for (const row of listRecords<{ id: string; projectId: string }>(type).filter((entry) => entry.projectId === projectId)) {
      deleteRecord(type, row.id);
    }
  }
}

/** Must run while the project's sessions, playbooks and improvement tasks still exist. */
function deleteAutonomyDataForProject(projectId: string, sessionIds: Set<string>, options?: { keepAudit?: boolean }): void {
  const refIds = new Set([
    ...sessionIds,
    ...listPlaybooks({ projectIds: [projectId] }).map((playbook) => playbook.id),
    ...listRecords<ImprovementTask>(TYPE_IMPROVEMENT_TASK)
      .filter((task) => sessionIds.has(task.sourceSessionId) || task.projectId === projectId)
      .map((task) => task.id)
  ]);
  for (const counter of listRecords<AutopilotCounter>(TYPE_AUTOPILOT_COUNTER)) {
    // Keys are "failures:<kind>:<refId>" (lib/autonomy/guards.ts), "release-asked:<sessionId>" and "requeued:<taskId>"
    // (lib/autonomy/dispatcher.ts).
    const [prefix, second, third] = counter.key.split(":");
    const refId = prefix === "failures" ? third : prefix === "release-asked" || prefix === "requeued" ? second : undefined;
    if (refId && refIds.has(refId)) {
      deleteRecord(TYPE_AUTOPILOT_COUNTER, counter.key);
    }
  }
  if (!options?.keepAudit) {
    for (const entry of listRecords<AutopilotAuditEntry>(TYPE_AUTOPILOT_AUDIT).filter((row) => row.projectId === projectId)) {
      deleteRecord(TYPE_AUTOPILOT_AUDIT, entry.id);
    }
    // The app's change log goes with the audit list, and is kept with it.
    for (const type of ["app_log_entry", "app_log_note"]) {
      for (const row of listRecords<{ id: string; projectId: string }>(type).filter((entry) => entry.projectId === projectId)) deleteRecord(type, row.id);
    }
  }
  deleteRecord(TYPE_INTERVENTION_POLICY, projectId);
}

// --- Workflows (see lib/workflows/store.ts) ---

export const WORKFLOW_RECORD_TYPES = ["workflow_definition", "workflow_version", "workflow_run", "workflow_message", "owners_chat_message"] as const;
export type WorkflowRecordType = (typeof WORKFLOW_RECORD_TYPES)[number];

export function getWorkflowRecord<T>(type: WorkflowRecordType, id: string): T | undefined {
  return getRecord<T>(type, id);
}

export function listWorkflowRecords<T>(type: WorkflowRecordType): T[] {
  return listRecords<T>(type);
}

/** Every write bumps the project's change counter, which the live workflow view follows. */
export function putWorkflowRecord<T extends { id: string; projectId: string }>(type: WorkflowRecordType, value: T): T {
  upsertRecord(type, value.id, value);
  setMetadata(`workflow_changes:${value.projectId}`, String(getWorkflowChangeCounter(value.projectId) + 1));
  return value;
}

export function getWorkflowChangeCounter(projectId: string): number {
  return Number(getMetadata(`workflow_changes:${projectId}`) ?? 0) || 0;
}

const ACTIVE_RUN_STATUSES: PlaybookRunStatus[] = ["queued", "running"];
let playbookRunSequence = 0;

/** Run ids sort by creation order (time, then a per-process counter), so history order is stable within a millisecond. */
function nextPlaybookRunId(): string {
  playbookRunSequence = (playbookRunSequence + 1) % 46_656;
  return `pr-${Date.now().toString(36).padStart(9, "0")}${playbookRunSequence.toString(36).padStart(3, "0")}${randomBytes(2).toString("hex")}`;
}

export function getPlaybookRun(runId: string): PlaybookRun | undefined {
  return getRecord<PlaybookRun>(TYPE_PLAYBOOK_RUN, runId);
}

/** Newest first. */
export function listPlaybookRuns(playbookId: string, limit?: number): PlaybookRun[] {
  const segment = records(TYPE_PLAYBOOK_RUN);
  add(segment.where, `${field("playbookId")} = ?`, playbookId);
  return selectRows(segment, undefined, false, limit || -1).map(parseJson<PlaybookRun>);
}

export function listPlaybookRunsForProject(projectId: string, sinceIso?: string): PlaybookRun[] {
  return listRecords<PlaybookRun>(TYPE_PLAYBOOK_RUN)
    .filter((run) => run.projectId === projectId && (!sinceIso || run.createdAt >= sinceIso))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

export function getLatestPlaybookRun(playbookId: string): PlaybookRun | undefined {
  return listPlaybookRuns(playbookId, 1)[0];
}

export function hasActivePlaybookRun(playbookId: string): boolean {
  // Owner one-shots (consult, review) run beside the scheduled run and never block it.
  return Boolean(
    db()
      .prepare(`SELECT 1 FROM records r WHERE r.type = 'playbook_run' AND ${field("playbookId")} = ? AND ${field("status")} IN ('queued', 'running') AND ${field("owner")} IS NULL LIMIT 1`)
      .get(playbookId)
  );
}

/** Creates a queued run; returns undefined when the playbook already has a queued or running run. */
export function createPlaybookRun(input: {
  playbookId: string;
  trigger: PlaybookRun["trigger"];
  startedByUserId?: string;
  input?: string;
  /** Owner one-shot (consult / review): allowed while another run of the playbook is active. */
  owner?: PlaybookRun["owner"];
  /** The workflow step this run belongs to and the run's thread so far. */
  workflowKey?: string;
  workflowContext?: string;
}): PlaybookRun | undefined {
  const playbook = getPlaybook(input.playbookId);
  if (!playbook || (!input.owner && hasActivePlaybookRun(input.playbookId))) {
    return undefined;
  }
  const timestamp = new Date().toISOString();
  const run: PlaybookRun = {
    id: nextPlaybookRunId(),
    playbookId: playbook.id,
    projectId: playbook.projectId,
    trigger: input.trigger,
    status: "queued",
    versionNumber: getCurrentPlaybookVersionNumber(playbook.id),
    startedByUserId: input.startedByUserId,
    input: input.input?.trim() ? input.input.trim().slice(0, 8000) : undefined,
    owner: input.owner,
    workflowKey: input.workflowKey,
    workflowContext: input.workflowContext,
    queuedAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_PLAYBOOK_RUN, run.id, run);
  return run;
}

export function updatePlaybookRun(runId: string, patch: Partial<Omit<PlaybookRun, "id" | "playbookId" | "projectId" | "createdAt">>): PlaybookRun | undefined {
  const run = getPlaybookRun(runId);
  if (!run) {
    return undefined;
  }
  const updated: PlaybookRun = { ...run, ...patch, updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_PLAYBOOK_RUN, runId, updated);
  return updated;
}

/** Marks runs that were queued or running when the process stopped as failed. Returns how many were recovered. */
export function failOrphanedPlaybookRuns(bootTimeIso: string): number {
  let count = 0;
  for (const run of listRecords<PlaybookRun>(TYPE_PLAYBOOK_RUN)) {
    if (ACTIVE_RUN_STATUSES.includes(run.status) && run.updatedAt < bootTimeIso) {
      updatePlaybookRun(run.id, {
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: "The application restarted while this run was in progress."
      });
      count += 1;
    }
  }
  return count;
}

export interface PlaybookSummary {
  playbook: Playbook;
  lastRun?: PlaybookRun;
  costLast30DaysUsd: number;
  runningRun?: PlaybookRun;
}

export function listPlaybookSummaries(filter?: { projectIds?: string[] }): PlaybookSummary[] {
  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const cost = db().prepare(
    `SELECT COALESCE(SUM(COALESCE(${field("costUsd")}, 0)), 0) AS total FROM records r WHERE r.type = 'playbook_run' AND ${field("playbookId")} = ? AND r.created_at >= ?`
  );
  return listPlaybooks(filter).map((playbook) => {
    const running = records(TYPE_PLAYBOOK_RUN);
    add(running.where, `${field("playbookId")} = ?`, playbook.id);
    add(running.where, `${field("status")} IN ('queued', 'running')`);
    return {
      playbook,
      lastRun: listPlaybookRuns(playbook.id, 1)[0],
      runningRun: selectRows(running, undefined, false, 1).map(parseJson<PlaybookRun>)[0],
      costLast30DaysUsd: (cost.get(playbook.id, since) as { total: number }).total
    };
  });
}

/** Creates the six standard playbooks for the Recursive Factory project, once per template. Never overwrites edits or resurrects deleted ones. */
export function seedPlaybookTemplates(): number {
  if (!getProjectById(TEMPLATE_PROJECT_ID)) {
    return 0;
  }
  if (!hasUsableSetupRecord(TEMPLATE_PROJECT_ID, TEMPLATE_AGENT_ID)) {
    logger.warn("playbook templates not installed: the stored setup record is missing or switched off", { projectId: TEMPLATE_PROJECT_ID });
    return 0;
  }
  let created = 0;
  for (const template of PLAYBOOK_TEMPLATES) {
    const marker = `playbook_template_seeded:${TEMPLATE_PROJECT_ID}:${template.templateKey}`;
    if (getMetadata(marker)) {
      continue;
    }
    const { templateKey, ...fields } = template;
    const result = createPlaybook(
      { ...fields, projectId: TEMPLATE_PROJECT_ID },
      { id: `pb-${templateKey}`, templateKey }
    );
    if (result.ok) {
      setMetadata(marker, new Date().toISOString());
      created += 1;
    } else {
      logger.warn("playbook template invalid", { templateKey, errors: result.errors });
    }
  }
  return created;
}

function ownerTemplateMarker(projectId: string, templateKey: string): string {
  return `owner_template_installed:${projectId}:${templateKey}`;
}

/** Every key one template has been installed under. */
function ownerTemplateKeys(templateKey: string): string[] {
  return TEAM_MANAGER_KEYS.has(templateKey) ? [...TEAM_MANAGER_KEYS] : [templateKey];
}

/**
 * Installs the owner playbooks (Architect, Security, UX Designer and, in the factory's own project only, Quality
 * Manager) and, there too, the Team Manager (not an owner) for a project, once per template: new projects get them enabled, existing projects with schedules disabled
 * (still consultable), except that the UX Designer's, the Quality Manager's and the Team Manager's schedules are on in the factory's own
 * project. Never overwrites an edited playbook, resurrects a
 * deleted one, or creates one whose owned paths overlap another playbook's (that template is skipped and logged).
 */
export function installOwnerTemplatesForProject(projectId: string, options: { enableSchedules: boolean }): number {
  const project = getProjectById(projectId);
  if (!project) {
    return 0;
  }
  if (!hasUsableSetupRecord(projectId)) {
    logger.warn("owner templates not installed: the stored setup record is missing or switched off", { projectId });
    return 0; // retried at the next start
  }
  let created = 0;
  for (const template of OWNER_TEMPLATES) {
    if (projectId !== TEMPLATE_PROJECT_ID && FACTORY_ONLY_OWNER_TEMPLATE_KEYS.has(template.templateKey)) {
      continue;
    }
    const marker = ownerTemplateMarker(projectId, template.templateKey);
    const keys = ownerTemplateKeys(template.templateKey);
    if (keys.some((key) => getMetadata(ownerTemplateMarker(projectId, key)))) {
      continue;
    }
    const { templateKey, ...fields } = template;
    const playbookId = (key: string) => (projectId === TEMPLATE_PROJECT_ID ? `pb-${key}` : `pb-${key}-${projectId.replace(/^p-/, "")}`);
    const id = playbookId(templateKey);
    if (keys.some((key) => getPlaybook(playbookId(key)))) {
      setMetadata(marker, new Date().toISOString());
      continue;
    }
    // Asked for by the project's owner; only at first install, so switching it off later stays.
    const enabled = options.enableSchedules || (projectId === TEMPLATE_PROJECT_ID && (templateKey === UX_DESIGNER_TEMPLATE_KEY || templateKey === QUALITY_MANAGER_TEMPLATE_KEY || templateKey === TEAM_MANAGER_TEMPLATE_KEY));
    const result = createPlaybook({ ...fields, enabled, projectId }, { id, templateKey });
    setMetadata(marker, new Date().toISOString());
    if (result.ok) {
      created += 1;
      logger.info("owner template installed", { projectId, templateKey, enabled });
    } else {
      logger.warn("owner template not installed", { projectId, templateKey, errors: result.errors });
    }
  }
  return created;
}

/** Start-up retry for projects created before an agent existed, and for projects added by other paths. */
export function installOwnerTemplatesForAllProjects(): number {
  return listAllProjects().reduce((sum, project) => sum + installOwnerTemplatesForProject(project.id, { enableSchedules: false }), 0);
}

// --- Attention inbox ---

export function getAttentionItem(itemId: string): AttentionItem | undefined {
  return getRecord<AttentionItem>(TYPE_ATTENTION_ITEM, itemId);
}

export function listAttentionItems(filter?: { projectIds?: string[]; status?: AttentionItem["status"] }): AttentionItem[] {
  const projectIds = filter?.projectIds ? new Set(filter.projectIds) : undefined;
  const severityRank = { critical: 0, warning: 1, info: 2 } as const;
  return listRecords<AttentionItem>(TYPE_ATTENTION_ITEM)
    .filter((item) => (!filter?.status || item.status === filter.status) && (!projectIds || projectIds.has(item.projectId)))
    .sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || (b.textUpdatedAt ?? b.createdAt).localeCompare(a.textUpdatedAt ?? a.createdAt));
}

/** The project's open notices, most severe first, without decisions; closed ones are not even read. */
export function listOpenNotices(projectId: string): AttentionItem[] {
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'attention_item' AND ${field("status")} = 'open' AND ${field("projectId")} = ? AND COALESCE(${field("kind")}, 'info') <> 'decision' ORDER BY ${ATTENTION_RANK} DESC, r.created_at DESC`)
    .all(projectId) as Row[];
  return rows.map(parseJson<AttentionItem>);
}

/**
 * Attention items visible to a user: admins see every project, others the projects they are a member of. Items flagged
 * `membersOnly` are shown to project members only, administrators included.
 */
export function listAttentionItemsForUser(userId: string, status?: AttentionItem["status"]): AttentionItem[] {
  const user = getUserById(userId);
  if (!user) {
    return [];
  }
  const memberOf = new Set(listProjectsForUser(userId).map((project) => project.id));
  const projectIds = user.role === "admin" ? undefined : Array.from(memberOf);
  return listAttentionItems({ projectIds, status }).filter((item) => (!item.membersOnly || memberOf.has(item.projectId)) && !item.rollupId);
}

export function countOpenAttentionForUser(userId: string): number {
  return countAttentionItems(attentionScopeForUser(userId), { status: "open" });
}

/** How run failures stored before `appNotice` existed are known: the advice `raiseRunFailure` wrote then. */
export const RUN_FAILURE_RECOMMENDATION = "Open the run to see what happened; raise the budget or timeout if it was cut off.";
/** The same for the digest the app composes when the orchestrator's report has none. */
export const APP_DIGEST_RECOMMENDATION = "Open the run report for the details.";

/** Keys of the notices that list what is over a playbook's number of open notices (lib/notices/rollup.ts). */
export const ROLLUP_KEY_PREFIX = "agent-notices/";

/** All of the changes, or none when one throws. */
export function inTransaction<T>(work: () => T): T {
  return db().transaction(work)();
}

/**
 * All of the changes, or none, with the write lock taken at the start (an immediate transaction): for work that reads
 * and then writes, so that another process waits for it (the connection's busy timeout) instead of one of them failing
 * when its read turns into a write. Inside another transaction it is a savepoint of that one.
 */
export function inWriteTransaction<T>(work: () => T): T {
  return db().transaction(work).immediate();
}

const MAX_EARLIER_VERSIONS = 10;
const MAX_VERSION_RECOMMENDATION_CHARS = 500;
const MAX_SEEN_RUN_IDS = 20;

const cutTo = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

/** The report parser cuts titles to this (`lib/playbooks/schema.ts`), so a title this long may not be the whole one. */
const MAX_ATTENTION_TITLE_CHARS = 200;

/**
 * An item's shown wording as a history entry: redacted, title, detail and recommendation together at most 2,000
 * characters. Text already redacted when stored stays as shown; a second pass can remove further words.
 */
function earlierVersion(item: AttentionItem): AttentionVersion {
  const redact = item.textRedacted ? (text: string) => text : redactText;
  const title = redact(item.title);
  const recommendation = item.recommendation ? cutTo(redact(item.recommendation), MAX_VERSION_RECOMMENDATION_CHARS) : undefined;
  return {
    title,
    detail: cutTo(redact(item.detail), MAX_ATTENTION_VERSION_CHARS - title.length - (recommendation?.length ?? 0)),
    ...(recommendation ? { recommendation } : {}),
    severity: item.severity,
    ...(item.link ? { link: item.link } : {}),
    ...(item.sourceRunId ? { sourceRunId: item.sourceRunId } : {}),
    date: item.textUpdatedAt ?? item.createdAt
  };
}

/** A closed item keeps its counts and shown wording, not the earlier ones; a keyed one keeps them for its return, and later reports stay. */
function withoutHistory(item: AttentionItem): AttentionItem {
  if (item.key) return item;
  const { history, seenRunIds: _seenRunIds, ...rest } = item;
  // A later report was never the shown text, so the closed item would not hold its words anywhere else.
  const reports = history?.filter((version) => version.joined) ?? [];
  return reports.length ? { ...rest, history: reports } : rest;
}

const MAX_NOTICE_EVENTS = 20;

/** Adds to what happened to a notice. */
export function withNoticeEvent(item: AttentionItem, event: NoticeEvent): AttentionItem {
  return { ...item, events: [...(item.events ?? []), event].slice(-MAX_NOTICE_EVENTS) };
}

/** A closed notice whose condition came back: open again, with the record of how it was closed. */
export function reopenedNotice(item: AttentionItem, severity: AttentionItem["severity"], by: string, at: string): AttentionItem {
  const { closed, acknowledgedByUserId: _closedBy, clearSince: _clearSince, clearedAt: _clearedAt, ...rest } = item;
  const was = closed ? `It was closed on ${closed.at.slice(0, 16).replace("T", " ")} UTC (${closed.reason})` : `It was ${item.status} on ${item.updatedAt.slice(0, 16).replace("T", " ")} UTC`;
  return withNoticeEvent(
    { ...rest, status: "open", severity, textUpdatedAt: at, updatedAt: at },
    { at, what: "reopened", by, note: `${was} and was ${item.severity} then.` }
  );
}

/**
 * When a notice holds too many texts: first the older of two that differ only in numbers goes, then the oldest of the
 * least severe, and never the last one. `versionCount` still counts it, so the page can say how many are left out.
 */
function keptTexts(history: AttentionVersion[]): AttentionVersion[] {
  const kept = [...history];
  const rank = { info: 0, warning: 1, critical: 2 } as const;
  const words = (version: AttentionVersion) => withoutNumbers(`${version.title}\n${version.detail}\n${version.recommendation ?? ""}`);
  while (kept.length > MAX_EARLIER_VERSIONS) {
    const older = kept.findIndex((version, index) => kept.slice(index + 1).some((later) => words(later) === words(version)));
    const least = Math.min(...kept.slice(0, -1).map((version) => rank[version.severity]));
    kept.splice(older >= 0 ? older : kept.findIndex((version) => rank[version.severity] === least), 1);
  }
  return kept;
}

/**
 * One more report of an open notice by the playbook that filed it. The title, description and advice shown stay, and a more
 * severe report raises the severity. A report that says word for word the same is only counted; any other goes into the
 * history with its source, and the page shows it. Where redaction or a length limit changed one of the texts, the words
 * that differ may be gone, so it is not taken for the same.
 */
export function addReport(
  item: AttentionItem,
  report: Pick<AttentionVersion, "title" | "detail" | "recommendation" | "severity" | "link" | "sourceRunId"> & { high?: boolean },
  at: string
): AttentionItem {
  const given = { title: report.title.trim(), detail: report.detail, recommendation: report.recommendation ?? "" };
  const title = redactText(given.title).slice(0, MAX_ATTENTION_TITLE_CHARS);
  const detail = redactText(given.detail);
  const recommendation = redactText(given.recommendation);
  const changed = title !== given.title || detail !== given.detail || recommendation !== given.recommendation || mayBeCut(given);
  const says = (version: Pick<AttentionVersion, "title" | "detail" | "recommendation">) =>
    !changed &&
    !`${version.title}${version.detail}${version.recommendation ?? ""}`.includes(REDACTED) &&
    version.title.toLowerCase() === title.toLowerCase() &&
    version.detail === detail &&
    (version.recommendation ?? "") === recommendation;
  const rank = { info: 0, warning: 1, critical: 2 } as const;
  const seen = item.seenRunIds ?? (item.sourceRunId ? [item.sourceRunId] : []);
  let next: AttentionItem = { ...item, ...(report.high ? { high: true } : {}), updatedAt: at };
  if (report.sourceRunId === undefined || !seen.includes(report.sourceRunId)) {
    next = { ...next, seenCount: (item.seenCount ?? 1) + 1, lastSeenAt: at, ...(report.sourceRunId ? { seenRunIds: [...seen, report.sourceRunId].slice(-MAX_SEEN_RUN_IDS) } : {}) };
  }
  if (rank[report.severity] > rank[item.severity]) {
    next = withNoticeEvent({ ...next, severity: report.severity }, { at, what: "raised", by: item.sourcePlaybookId ?? "app", note: `From ${item.severity} to ${report.severity}, by the report ${inQuotes(title, MAX_ATTENTION_TITLE_CHARS)}${report.sourceRunId ? ` of ${report.sourceRunId}` : ""}.` });
  }
  if (says(item) || item.history?.some((version) => version.joined && says(version))) return next;
  const version = earlierVersion({ ...item, title, detail, recommendation, severity: report.severity, link: report.link, sourceRunId: report.sourceRunId, textRedacted: true, textUpdatedAt: at });
  return { ...next, textUpdatedAt: at, versionCount: (item.versionCount ?? 1) + 1, history: keptTexts([...(item.history ?? []), { ...version, joined: true }]) };
}

/** A condition key: lowercase words separated by `/`, at most 64 characters, that redaction leaves as it is. */
const ATTENTION_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)+$/;
const MAX_ATTENTION_KEY_CHARS = 64;

/**
 * Creates an item, or refreshes an open one instead of piling up duplicates. It folds only into an open item of the same
 * project and members-only and person-only flags, with an identical title (ignoring case), not a decision, of the same origin:
 * a playbook's call (`sourcePlaybookId`) only into a playbook's item, the app's own only into the app's own. An ordinary
 * finding also never folds into an app notice (`appNotice`).
 *
 * A playbook's title that redaction or a length limit may have changed does not show what it was. An ordinary finding
 * with such a title folds only into the same playbook's item with equal detail and recommendation; a notice with one
 * only into the same playbook's item.
 *
 * A playbook's refresh shows the newest text and keeps the replaced one in `history`; the app's own keyless alerts (no
 * `sourcePlaybookId`) are overwritten as before. `createdAt` stays and severity never drops.
 *
 * `key` is for the disk alert (`lib/maintenance/disk-alert.ts`) and the notice about a stored Claude login
 * (`lib/claude/one-shot-login.ts`), `adoptItemId` for the disk alert. Both are ignored on a playbook's call
 * or an app notice. A keyed call never folds by title alone: it folds into the open app alert with the same key, or
 * into the keyless `adoptItemId` item with the same title, and keeps the replaced wording in `history`. A keyless call
 * never folds into a keyed item.
 *
 * A call that would have folded into an item the app itself closed (`cleared`) opens that item again, with what happened
 * to it; so does a keyed call for the closed `reopenItemId` item with its key. Any other closed item stays closed.
 */
export function createAttentionItem(input: {
  projectId: string;
  severity: AttentionItem["severity"];
  title: string;
  detail: string;
  recommendation?: string;
  link?: string;
  sourceRunId?: string;
  sourcePlaybookId?: string;
  membersOnly?: boolean;
  /** Only a person's account may acknowledge or dismiss it (`resolveAttentionItem`). */
  personOnly?: boolean;
  /** A notice the app raises for a playbook: the digest and a run that did not finish. */
  appNotice?: boolean;
  /** The report rated it high. */
  high?: boolean;
  /** The condition this alert reports; an invalid key is ignored. */
  key?: string;
  /** A keyless item from before keys existed that a keyed call takes over. */
  adoptItemId?: string;
  /** The closed item with this call's key that opens again when none is open. */
  reopenItemId?: string;
}): { item: AttentionItem; created: boolean } {
  const timestamp = new Date().toISOString();
  const rawTitle = input.title.trim();
  const title = redactText(rawTitle).slice(0, MAX_ATTENTION_TITLE_CHARS);
  const detail = input.appNotice ? redactLines(input.detail) : redactText(input.detail);
  const recommendation = input.recommendation === undefined ? undefined : redactText(input.recommendation);
  const fromPlaybook = Boolean(input.sourcePlaybookId);
  // Items stored before `appNotice` existed are known by the app's own title and advice together.
  const isNotice = (item: AttentionItem) =>
    Boolean(item.appNotice) ||
    ((item.recommendation === RUN_FAILURE_RECOMMENDATION || item.recommendation === APP_DIGEST_RECOMMENDATION) && /^(Playbook run did not finish: |Daily digest)/.test(item.title));
  const ordinary = fromPlaybook && !input.appNotice;
  const wholeTitle = title === rawTitle && rawTitle.length < MAX_ATTENTION_TITLE_CHARS && !rawTitle.includes(REDACTED);
  const sameText = (item: AttentionItem) =>
    wholeTitle ||
    (item.sourcePlaybookId === input.sourcePlaybookId && (Boolean(input.appNotice) || (item.detail === detail && item.recommendation === recommendation)));
  const key =
    !fromPlaybook && !input.appNotice && input.key && input.key.length <= MAX_ATTENTION_KEY_CHARS && ATTENTION_KEY.test(input.key) && redactText(input.key) === input.key
      ? input.key
      : undefined;
  const inScope = listRecords<AttentionItem>(TYPE_ATTENTION_ITEM).filter(
    (item) =>
      item.kind !== "decision" &&
      item.projectId === input.projectId &&
      Boolean(item.membersOnly) === Boolean(input.membersOnly) &&
      Boolean(item.personOnly) === Boolean(input.personOnly)
  );
  const sameTitle = (item: AttentionItem) => item.title.toLowerCase() === title.toLowerCase();
  const takes = (item: AttentionItem) => !item.key && item.sourcePlaybookId === input.sourcePlaybookId && (!fromPlaybook || (isNotice(item) === Boolean(input.appNotice) && sameText(item)));
  const ownAlert = (item: AttentionItem) => !item.sourcePlaybookId && !isNotice(item);
  const matching = (candidates: AttentionItem[]) =>
    key
      ? (candidates.find((item) => ownAlert(item) && item.key === key) ??
        candidates.find((item) => item.id === input.adoptItemId && ownAlert(item) && !item.key && sameTitle(item)))
      : (candidates.find((item) => sameTitle(item) && takes(item)) ?? (ordinary ? candidates.find((item) => withoutNumbers(item.title) === withoutNumbers(title) && takes(item)) : undefined));
  const duplicate = matching(inScope.filter((item) => item.status === "open"));
  const returning = duplicate
    ? undefined
    : ((key ? inScope.find((item) => item.id === input.reopenItemId && ownAlert(item) && item.key === key) : undefined) ??
      matching(inScope.filter((item) => item.status === "cleared").sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))));
  const earlier = duplicate ?? returning;
  if (duplicate && ordinary) {
    const joined = addReport(duplicate, { title: input.title, detail: input.detail, recommendation: input.recommendation, severity: input.severity, high: input.high, link: input.link, sourceRunId: input.sourceRunId }, timestamp);
    upsertRecord(TYPE_ATTENTION_ITEM, joined.id, joined);
    return { item: joined, created: false };
  }
  if (earlier) {
    const severityRank: Record<AttentionItem["severity"], number> = { info: 0, warning: 1, critical: 2 };
    const severity = returning || severityRank[input.severity] > severityRank[earlier.severity] ? input.severity : earlier.severity;
    const { clearSince: _clearSince, ...current } = returning ? reopenedNotice(returning, severity, input.sourcePlaybookId ?? "app", timestamp) : earlier;
    const refreshed: AttentionItem = {
      ...current,
      severity,
      detail,
      recommendation,
      link: input.link ?? earlier.link,
      sourceRunId: input.sourceRunId ?? earlier.sourceRunId,
      textRedacted: true,
      updatedAt: timestamp
    };
    if (fromPlaybook || key || returning) {
      if (key) refreshed.key = key;
      if (input.appNotice) refreshed.appNotice = true;
      if (title !== earlier.title || detail !== earlier.detail || recommendation !== earlier.recommendation || severity !== earlier.severity) {
        refreshed.title = title;
        refreshed.history = [...(earlier.history ?? []), earlierVersion(earlier)].slice(-MAX_EARLIER_VERSIONS);
        refreshed.versionCount = (earlier.versionCount ?? 1) + 1;
        refreshed.textUpdatedAt = timestamp;
      }
    }
    if (fromPlaybook || returning) {
      const seen = earlier.seenRunIds ?? (earlier.sourceRunId ? [earlier.sourceRunId] : []);
      if (!input.sourceRunId || !seen.includes(input.sourceRunId)) {
        refreshed.seenCount = (earlier.seenCount ?? 1) + 1;
        refreshed.lastSeenAt = timestamp;
        if (input.sourceRunId) refreshed.seenRunIds = [...seen, input.sourceRunId].slice(-MAX_SEEN_RUN_IDS);
      }
    }
    upsertRecord(TYPE_ATTENTION_ITEM, refreshed.id, refreshed);
    return { item: refreshed, created: false };
  }
  const item: AttentionItem = {
    id: `at-${randomBytes(6).toString("hex")}`,
    projectId: input.projectId,
    severity: input.severity,
    title,
    detail,
    recommendation,
    link: input.link,
    sourceRunId: input.sourceRunId,
    sourcePlaybookId: input.sourcePlaybookId,
    ...(input.membersOnly ? { membersOnly: true } : {}),
    ...(input.personOnly ? { personOnly: true } : {}),
    ...(input.appNotice ? { appNotice: true } : {}),
    ...(input.high ? { high: true } : {}),
    ...(key ? { key } : {}),
    textRedacted: true,
    ...(fromPlaybook && input.sourceRunId ? { seenRunIds: [input.sourceRunId] } : {}),
    status: "open",
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_ATTENTION_ITEM, item.id, item);
  return { item, created: true };
}

export function resolveAttentionItem(itemId: string, status: "acknowledged" | "dismissed", userId: string): AttentionItem | undefined {
  const item = getAttentionItem(itemId);
  // Decision requests are answered (lib/autonomy/decisions.ts), never acknowledged or dismissed away.
  // A rollup lists open notices that the inbox shows nowhere else: it closes only when they are gone.
  if (!userId || !item || item.kind === "decision" || (item.key?.startsWith(ROLLUP_KEY_PREFIX) && listOpenNotices(item.projectId).some((listed) => listed.rollupId === item.id))) {
    return undefined;
  }
  if (item.personOnly && getUserById(userId)?.kind !== "person") {
    return undefined;
  }
  const at = new Date().toISOString();
  const reason = `${status} in the app`;
  const updated: AttentionItem = withNoticeEvent(
    { ...withoutHistory(item), rollupId: undefined, status, acknowledgedByUserId: userId, closed: { at, by: userId, reason }, updatedAt: at },
    { at, what: "closed", by: userId, note: reason }
  );
  upsertRecord(TYPE_ATTENTION_ITEM, itemId, updated);
  return updated;
}

/**
 * The only way app code changes a stored notice outside `createAttentionItem` and a person's `resolveAttentionItem`
 * (lib/notices/). It refuses, by throwing, a change to a decision, to what a notice is (project, origin, key, members-only
 * flag, first date) or says (title, description, advice), a lower severity, opening a closed notice, any closed status
 * but "cleared", and a closing with no reason.
 */
export function changeNotice(itemId: string, change: (item: AttentionItem) => AttentionItem | undefined): AttentionItem | undefined {
  const item = getAttentionItem(itemId);
  if (!item) return undefined;
  if (item.kind === "decision") throw new Error("A decision is not a notice.");
  const next = change(item);
  if (!next) return undefined;
  const fixed = ["id", "projectId", "kind", "decision", "key", "membersOnly", "personOnly", "sourcePlaybookId", "appNotice", "createdAt", "title", "detail", "recommendation"] as const;
  if (fixed.some((field) => next[field] !== item[field])) throw new Error("A notice keeps what it is.");
  const rank = { info: 0, warning: 1, critical: 2 } as const;
  if (rank[next.severity] < rank[item.severity]) throw new Error("A notice's severity is not lowered.");
  if (next.status !== item.status && !(next.status === "cleared" && item.status === "open" && next.closed?.by === "app" && next.closed.reason.trim())) {
    throw new Error("The app closes an open notice only as cleared, with a reason.");
  }
  upsertRecord(TYPE_ATTENTION_ITEM, itemId, next);
  return next;
}

/**
 * System only (lib/agent-host/reconcile.ts): closes a `membersOnly` alert whose cause is gone, recording no user. Never
 * call this for a person's request; that is resolveAttentionItem.
 */
export function closeSystemAlert(itemId: string): void {
  const item = getAttentionItem(itemId);
  if (item?.membersOnly && item.kind !== "decision" && item.status === "open") {
    const at = new Date().toISOString();
    const reason = "The conversation it names is no longer paused.";
    upsertRecord(
      TYPE_ATTENTION_ITEM,
      itemId,
      withNoticeEvent({ ...withoutHistory(item), status: "acknowledged", closed: { at, by: "app", reason }, updatedAt: at }, { at, what: "closed", by: "app", note: reason })
    );
  }
}

/** System only: closes the project's open alert with this key, whose cause is gone, recording no user. Only the app's own alerts have a key. */
export function closeKeyedAlert(projectId: string, key: string): void {
  for (const item of listRecords<AttentionItem>(TYPE_ATTENTION_ITEM)) {
    if (item.projectId !== projectId || item.key !== key || item.kind === "decision" || item.status !== "open") continue;
    upsertRecord(TYPE_ATTENTION_ITEM, item.id, { ...withoutHistory(item), status: "acknowledged", updatedAt: new Date().toISOString() });
  }
}

// --- Improvement tasks raised by playbooks ---

/** Project an improvement task belongs to (legacy tasks only know their source session). */
export function improvementTaskProjectId(task: ImprovementTask): string | undefined {
  return task.projectId ?? getSessionById(task.sourceSessionId)?.projectId;
}

const OPEN_TASK_STATUSES: ImprovementTask["status"][] = ["queued", "testing", "approved"];

/** Improvement tasks that are not finished (queued, testing or approved) for one project, oldest first. */
export function listOpenImprovementTasksForProject(projectId: string): ImprovementTask[] {
  return listRecords<ImprovementTask>(TYPE_IMPROVEMENT_TASK)
    .filter((task) => OPEN_TASK_STATUSES.includes(task.status) && improvementTaskProjectId(task) === projectId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * Queues an improvement task from a playbook finding, or from the CI watch (no run). Returns undefined when an open task
 * with the same title exists.
 */
export function createImprovementTaskFromPlaybook(input: {
  projectId: string;
  /** The playbook run that raised it. */
  runId?: string;
  title: string;
  detail: string;
  recommendation: string;
  /** Raised by an owner playbook: approved for dispatch by the owner, with labels such as "security". */
  ownerPlaybookId?: string;
  labels?: string[];
  priority?: number;
  /** Queue triage never merges the task or holds it as already fixed. */
  triageKept?: boolean;
  /** Stored in the same write as the task, so the dispatcher never sees it without. */
  askBeforeStart?: ImprovementTask["askBeforeStart"];
  /** A task with this key already exists: it is returned, whatever its status, and nothing is created. */
  reviewKey?: string;
  /** Where it came from when no playbook run raised it: a design session, or `CI_WATCH_SOURCE` (the CI watch only). */
  sourceSessionId?: string;
  /** For a slice of a merged design (lib/autonomy/design-first.ts), stored in the same write as the task. */
  design?: ImprovementTask["design"];
  planAlone?: boolean;
  /** Like `askBeforeStart`: stored in the same write as the task. */
  askPlanApproval?: ImprovementTask["askPlanApproval"];
}): ImprovementTask | undefined {
  if (input.reviewKey) {
    const made = listRecords<ImprovementTask>(TYPE_IMPROVEMENT_TASK).find((task) => task.reviewKey === input.reviewKey);
    if (made) return made;
  }
  const title = input.title.trim();
  const duplicate = listOpenImprovementTasksForProject(input.projectId).some((task) => task.description.trim().toLowerCase() === title.toLowerCase());
  if (duplicate) {
    return undefined;
  }
  const timestamp = new Date().toISOString();
  const task: ImprovementTask = {
    id: nextImprovementTaskId(),
    sourceSessionId: input.runId ? `playbook-run:${input.runId}` : input.sourceSessionId ?? "app",
    ...(input.runId ? { sourcePlaybookRunId: input.runId } : {}),
    projectId: input.projectId,
    type: "application_update",
    description: title,
    reflectionText: input.detail,
    proposedChange: input.recommendation || title,
    ...(input.ownerPlaybookId ? { ownerApproved: true, ownerPlaybookId: input.ownerPlaybookId } : {}),
    ...(input.labels?.length ? { labels: input.labels } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.triageKept ? { triageKept: true } : {}),
    ...(input.askBeforeStart ? { askBeforeStart: input.askBeforeStart } : {}),
    ...(input.reviewKey ? { reviewKey: input.reviewKey } : {}),
    ...(input.design ? { design: input.design } : {}),
    ...(input.planAlone ? { planAlone: true } : {}),
    ...(input.askPlanApproval ? { askPlanApproval: input.askPlanApproval } : {}),
    status: "queued",
    autoVerified: false,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_IMPROVEMENT_TASK, task.id, task);
  emitDispatchEvent(input.projectId, "tasks_queued");
  return task;
}

/**
 * Queues a documentation task in an owner's area. When the owner proposed it, it is owner-approved and the dispatcher
 * runs it like any other task; a task the app asks for itself passes `ownerApproved: false` and follows the project's
 * approval rules. Either way the resulting diff goes back through the owner's review before it is accepted.
 */
export function createDocumentationTask(input: {
  projectId: string;
  ownerPlaybookId: string;
  runId: string;
  title: string;
  proposedChange: string;
  docChange: NonNullable<ImprovementTask["docChange"]>;
  labels?: string[];
  ownerApproved?: boolean;
  /** Stored in the same write as the task, so the dispatcher never sees it without. */
  askBeforeStart?: ImprovementTask["askBeforeStart"];
}): ImprovementTask | undefined {
  const title = input.title.trim().slice(0, 200);
  if (listOpenImprovementTasksForProject(input.projectId).some((task) => task.type === "documentation_update" && task.description.trim().toLowerCase() === title.toLowerCase())) {
    return undefined;
  }
  // Files only the app writes (decision 0060): a change to them would be refused at every merge, so it becomes a note for
  // the app's change log instead, its text kept whole; the task keeps only the other files, and is not filed without any.
  // A malformed change (no list of files) files as before; one that names a single file names it in `path`.
  const listed: NonNullable<ImprovementTask["docChange"]>["files"] = Array.isArray(input.docChange.files)
    ? input.docChange.files
    : typeof (input.docChange as { path?: unknown }).path === "string"
      ? [{ path: (input.docChange as unknown as { path: string }).path }]
      : [];
  const appWritten = listed.filter((file) => typeof file?.path === "string" && isAppWrittenPath(file.path));
  if (appWritten.length) {
    addAppLogNote({
      projectId: input.projectId,
      text: [
        `An owner's documentation task (${input.ownerPlaybookId}, run ${input.runId}) proposed a change to ${appWritten.length === 1 ? "a file" : "files"} only the app writes, so that part was not filed as a task.`,
        `Title: ${title}`,
        `Reason: ${input.docChange.reason}`,
        `Proposed change: ${input.proposedChange}`,
        ...appWritten.map((file) => `${file.path}: ${file.unifiedDiff ?? file.content ?? "(no text given)"}`)
      ].join("\n")
    });
    const rest = listed.filter((file) => !(typeof file?.path === "string" && isAppWrittenPath(file.path)));
    if (!rest.length) return undefined;
    const docChange = { ...input.docChange, files: rest };
    // A brief made from the files is made again without them, so it does not still ask for them.
    const brief = input.proposedChange === describeDocChange(input.docChange) ? describeDocChange(docChange) : input.proposedChange;
    input = {
      ...input,
      docChange,
      proposedChange: `${brief}\n\nThe app left out ${appWritten.map((file) => file.path).join(", ")}: only the app writes ${appWritten.length === 1 ? "it" : "them"}, so do not change ${appWritten.length === 1 ? "it" : "them"}; the proposed text is kept in a note for its change log.`
    };
  }
  const timestamp = new Date().toISOString();
  const task: ImprovementTask = {
    id: nextImprovementTaskId(),
    sourceSessionId: `playbook-run:${input.runId}`,
    sourcePlaybookRunId: input.runId,
    projectId: input.projectId,
    type: "documentation_update",
    description: title,
    reflectionText: input.docChange.reason,
    proposedChange: input.proposedChange,
    ownerApproved: input.ownerApproved !== false,
    ownerPlaybookId: input.ownerPlaybookId,
    docChange: input.docChange,
    labels: input.labels,
    ...(input.askBeforeStart ? { askBeforeStart: input.askBeforeStart } : {}),
    status: "queued",
    autoVerified: false,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_IMPROVEMENT_TASK, task.id, task);
  emitDispatchEvent(input.projectId, "tasks_queued");
  return task;
}

// --- Claude cost ledger ---

export function recordClaudeUsage(input: {
  id?: string;
  projectId: string;
  source: ClaudeUsageSource;
  costUsd: number;
  usage?: ClaudeTokenUsage;
  refId?: string;
  model?: string;
  effort?: PlaybookEffort;
}): ClaudeUsageRecord {
  const timestamp = new Date().toISOString();
  const existing = input.id ? getRecord<ClaudeUsageRecord>(TYPE_CLAUDE_USAGE, input.id) : undefined;
  const changed = existing && (existing.model !== input.model || existing.effort !== input.effort);
  const earlierModels = changed ? [...(existing.earlierModels ?? []), { model: existing.model, effort: existing.effort }] : existing?.earlierModels;
  const record: ClaudeUsageRecord = {
    id: input.id ?? `usage-${randomBytes(6).toString("hex")}`,
    projectId: input.projectId,
    source: input.source,
    costUsd: input.costUsd,
    usage: input.usage,
    refId: input.refId,
    model: input.model,
    effort: input.effort,
    ...(earlierModels ? { earlierModels } : {}),
    // Updated entries (cumulative session spend) stay on the day they began.
    createdAt: existing?.createdAt ?? timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_CLAUDE_USAGE, record.id, record);
  return record;
}

export function listClaudeUsage(projectId: string, sinceIso: string): ClaudeUsageRecord[] {
  return listRecords<ClaudeUsageRecord>(TYPE_CLAUDE_USAGE)
    .filter((record) => record.projectId === projectId && record.createdAt >= sinceIso)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** What the given sessions and playbook runs of a project spent since `sinceIso`. */
export function sumClaudeUsage(projectId: string, sinceIso: string, refIds: string[]): number {
  const row = db()
    .prepare(
      `SELECT COALESCE(SUM(${field("costUsd")}), 0) AS total FROM records r WHERE r.type = 'claude_usage' AND ${field("projectId")} = ? AND ${field("refId")} IN (SELECT value FROM json_each(?)) AND r.created_at >= ?`
    )
    .get(projectId, JSON.stringify(refIds), sinceIso) as { total: number };
  return row.total;
}

// --- Playbook versions ---

export function listPlaybookVersions(playbookId: string): PlaybookVersion[] {
  return listRecords<PlaybookVersion>(TYPE_PLAYBOOK_VERSION)
    .filter((version) => version.playbookId === playbookId)
    .sort((a, b) => b.number - a.number);
}

export function getPlaybookVersion(playbookId: string, number: number): PlaybookVersion | undefined {
  return getRecord<PlaybookVersion>(TYPE_PLAYBOOK_VERSION, playbookVersionId(playbookId, number));
}

function playbookVersionId(playbookId: string, number: number): string {
  return `pv-${playbookId}-${number}`;
}

/** Highest recorded version number (1 for playbooks that predate versions). */
export function getCurrentPlaybookVersionNumber(playbookId: string): number {
  return listPlaybookVersions(playbookId)[0]?.number ?? 1;
}

/** Appends a version (the next number unless one is given). Versions are immutable once written. */
export function recordPlaybookVersion(
  playbookId: string,
  config: PlaybookConfigSnapshot,
  input: { number?: number; note: string; author: string }
): PlaybookVersion {
  const number = input.number ?? (listPlaybookVersions(playbookId)[0]?.number ?? 0) + 1;
  const version: PlaybookVersion = {
    id: playbookVersionId(playbookId, number),
    playbookId,
    number,
    config: snapshotPlaybook(config),
    note: input.note.slice(0, 500),
    author: input.author,
    createdAt: new Date().toISOString()
  };
  upsertRecord(TYPE_PLAYBOOK_VERSION, version.id, version);
  return version;
}

// --- Playbook proposals (reviewer output; each is carried by an Improvement Pipeline task of type playbook_update) ---

export function getPlaybookProposal(proposalId: string): PlaybookProposal | undefined {
  return getRecord<PlaybookProposal>(TYPE_PLAYBOOK_PROPOSAL, proposalId);
}

export function listPlaybookProposals(filter?: { playbookId?: string; projectId?: string; status?: PlaybookProposal["status"] }): PlaybookProposal[] {
  return listRecords<PlaybookProposal>(TYPE_PLAYBOOK_PROPOSAL)
    .filter(
      (proposal) =>
        (!filter?.playbookId || proposal.playbookId === filter.playbookId) &&
        (!filter?.projectId || proposal.projectId === filter.projectId) &&
        (!filter?.status || proposal.status === filter.status)
    )
    .sort((a, b) => b.grade.priority - a.grade.priority || a.createdAt.localeCompare(b.createdAt));
}

/** Stores a proposal and the playbook_update task that carries it. The caller has validated the change and grade. */
export function createPlaybookProposal(input: {
  playbookId: string;
  sourceRunId: string;
  change: PlaybookChange;
  rationale: string;
  grade: ProposalGrade;
  description: string;
  proposedChange: string;
}): { proposal: PlaybookProposal; task: ImprovementTask } | undefined {
  const playbook = getPlaybook(input.playbookId);
  if (!playbook) {
    return undefined;
  }
  const timestamp = new Date().toISOString();
  const proposalId = `pp-${randomBytes(6).toString("hex")}`;
  const task: ImprovementTask = {
    id: nextImprovementTaskId(),
    sourceSessionId: `playbook-run:${input.sourceRunId}`,
    sourcePlaybookRunId: input.sourceRunId,
    projectId: playbook.projectId,
    proposalId,
    type: "playbook_update",
    description: input.description,
    reflectionText: input.rationale,
    proposedChange: input.proposedChange,
    status: "queued",
    autoVerified: false,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  const proposal: PlaybookProposal = {
    id: proposalId,
    projectId: playbook.projectId,
    playbookId: playbook.id,
    taskId: task.id,
    sourceRunId: input.sourceRunId,
    baseVersion: getCurrentPlaybookVersionNumber(playbook.id),
    change: input.change,
    rationale: input.rationale,
    grade: input.grade,
    status: "pending",
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_IMPROVEMENT_TASK, task.id, task);
  upsertRecord(TYPE_PLAYBOOK_PROPOSAL, proposal.id, proposal);
  emitDispatchEvent(playbook.projectId, "tasks_queued");
  return { proposal, task };
}

export function updatePlaybookProposal(proposalId: string, patch: Partial<Omit<PlaybookProposal, "id" | "createdAt">>): PlaybookProposal | undefined {
  const existing = getPlaybookProposal(proposalId);
  if (!existing) {
    return undefined;
  }
  const updated: PlaybookProposal = { ...existing, ...patch, updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_PLAYBOOK_PROPOSAL, proposalId, updated);
  return updated;
}

// --- Reference examples ---

export const MAX_REFERENCE_EXAMPLES_PER_PLAYBOOK = 5;

/** Newest first. */
export function listReferenceExamples(playbookId: string): ReferenceExample[] {
  return listRecords<ReferenceExample>(TYPE_REFERENCE_EXAMPLE)
    .filter((example) => example.playbookId === playbookId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

/** Marks a run as a good or bad example (one mark per run; marking again replaces it). Keeps the newest few per playbook. */
export function markReferenceExample(input: { runId: string; kind: "good" | "bad"; note: string; userId: string }): ReferenceExample | undefined {
  const run = getPlaybookRun(input.runId);
  if (!run) {
    return undefined;
  }
  const existing = listReferenceExamples(run.playbookId).find((example) => example.runId === run.id);
  if (existing) {
    deleteRecord(TYPE_REFERENCE_EXAMPLE, existing.id);
  }
  const example: ReferenceExample = {
    id: `rx-${randomBytes(6).toString("hex")}`,
    playbookId: run.playbookId,
    runId: run.id,
    kind: input.kind,
    note: input.note.trim().slice(0, 1000),
    createdByUserId: input.userId,
    createdAt: new Date().toISOString()
  };
  upsertRecord(TYPE_REFERENCE_EXAMPLE, example.id, example);
  for (const surplus of listReferenceExamples(run.playbookId).slice(MAX_REFERENCE_EXAMPLES_PER_PLAYBOOK)) {
    deleteRecord(TYPE_REFERENCE_EXAMPLE, surplus.id);
  }
  return example;
}

export function removeReferenceExample(exampleId: string): boolean {
  const existing = getRecord<ReferenceExample>(TYPE_REFERENCE_EXAMPLE, exampleId);
  if (!existing) {
    return false;
  }
  deleteRecord(TYPE_REFERENCE_EXAMPLE, exampleId);
  return true;
}

// --- Feedback ---

export function createFeedbackRecord(input: Omit<Feedback, "id" | "status" | "createdAt" | "updatedAt">): Feedback {
  const timestamp = new Date().toISOString();
  const feedback: Feedback = {
    ...input,
    id: `fb-${Date.now().toString(36)}${randomBytes(3).toString("hex")}`,
    status: "new",
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_FEEDBACK, feedback.id, feedback);
  if (feedback.projectId) emitWorkflowSignal({ kind: "feedback", projectId: feedback.projectId, feedbackId: feedback.id });
  return feedback;
}

export function getFeedback(feedbackId: string): Feedback | undefined {
  return getRecord<Feedback>(TYPE_FEEDBACK, feedbackId);
}

export function listFeedback(filter?: {
  projectId?: string;
  projectIds?: string[];
  status?: FeedbackStatus;
  rating?: Feedback["rating"];
  subjectType?: Feedback["subjectType"];
  subjectId?: string;
  userId?: string;
  sinceIso?: string;
}): Feedback[] {
  return listRecords<Feedback>(TYPE_FEEDBACK)
    .filter(
      (row) =>
        (!filter?.projectId || row.projectId === filter.projectId) &&
        (!filter?.projectIds || (row.projectId !== undefined && filter.projectIds.includes(row.projectId))) &&
        (!filter?.status || row.status === filter.status) &&
        (!filter?.rating || row.rating === filter.rating) &&
        (!filter?.subjectType || row.subjectType === filter.subjectType) &&
        (!filter?.subjectId || row.subjectId === filter.subjectId) &&
        (!filter?.userId || row.userId === filter.userId) &&
        (!filter?.sinceIso || row.createdAt >= filter.sinceIso)
    )
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

export function updateFeedbackStatus(feedbackId: string, status: FeedbackStatus, theme?: string): Feedback | undefined {
  const existing = getFeedback(feedbackId);
  if (!existing) {
    return undefined;
  }
  const updated: Feedback = { ...existing, status, theme: theme ?? existing.theme, updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_FEEDBACK, feedbackId, updated);
  return updated;
}

/** Per-user bookkeeping for the check-in prompt: when one was last shown and for which items. */
export interface FeedbackPromptState {
  lastShownAt?: string;
  shownItems: string[];
}

export function getFeedbackPromptState(userId: string): FeedbackPromptState {
  return getRecord<FeedbackPromptState & { createdAt?: string }>("feedback_prompt_state", userId) ?? { shownItems: [] };
}

export function saveFeedbackPromptState(userId: string, state: FeedbackPromptState): void {
  upsertRecord("feedback_prompt_state", userId, { ...state, shownItems: state.shownItems.slice(-500) });
}

// --- Intervention policies, autopilot audit and counters (see lib/autonomy) ---

export function getInterventionPolicy(projectId: string): InterventionPolicy | undefined {
  return getRecord<InterventionPolicy>(TYPE_INTERVENTION_POLICY, projectId);
}

export function saveInterventionPolicy(policy: InterventionPolicy): InterventionPolicy {
  const saved: InterventionPolicy = { ...policy, updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_INTERVENTION_POLICY, saved.projectId, saved);
  emitDispatchEvent(saved.projectId, "settings_changed");
  return saved;
}

/** Creates the Balanced policy for a project that has none. Idempotent: an existing policy is returned untouched. */
export function ensureInterventionPolicy(projectId: string, options?: { actingUserId?: string }): InterventionPolicy {
  const existing = getInterventionPolicy(projectId);
  if (existing) {
    return existing;
  }
  const timestamp = new Date().toISOString();
  // p-recursive-factory is still being validated: merge and deploy stay "ask". Balanced already asks for both, so
  // this needs no override; the explicit check keeps it true if the Balanced defaults ever change.
  const policy: InterventionPolicy = {
    projectId,
    preset: "balanced",
    overrides: presetRules("balanced").mergeToDefaultBranch === "ask" && presetRules("balanced").deploy === "ask"
      ? {}
      : { mergeToDefaultBranch: "ask", deploy: "ask" },
    actingUserId: options?.actingUserId,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_INTERVENTION_POLICY, projectId, policy);
  return policy;
}

/**
 * The accounts the app may act as in a project, best first: the one its policy names, the one that last saved the
 * policy, then administrators. Only active people who are a member of the project or an administrator.
 */
function projectActors(projectId: string): User[] {
  const stored = ensureInterventionPolicy(projectId);
  const people = listUsers().filter((user) => user.active && user.kind === "person" && (user.role === "admin" || hasProjectAccess(user.id, projectId)));
  const named = [stored.actingUserId, stored.updatedByUserId].flatMap((id) => people.filter((user) => user.id === id));
  return [...new Set([...named, ...people.filter((user) => user.role === "admin")])];
}

/** The user the autopilot acts as when it completes work, so the branch is pushed with a real GitHub connection. */
export function autopilotActorUserId(projectId: string): string | undefined {
  return projectActors(projectId)[0]?.id;
}

export function appendAutopilotAudit(input: Omit<AutopilotAuditEntry, "id" | "createdAt" | "actorKind">): AutopilotAuditEntry {
  const entry: AutopilotAuditEntry = {
    ...input,
    actorKind: actorKindOf(input.actor),
    id: `au-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
    createdAt: new Date().toISOString()
  };
  upsertRecord(TYPE_AUTOPILOT_AUDIT, entry.id, entry);
  return entry;
}

export function listAutopilotAudit(projectId: string, limit = 50): AutopilotAuditEntry[] {
  const segment = records(TYPE_AUTOPILOT_AUDIT);
  add(segment.where, `${field("projectId")} = ?`, projectId);
  return selectRows(segment, undefined, false, limit).map(parseJson<AutopilotAuditEntry>);
}

interface AutopilotCounter {
  key: string;
  count: number;
  updatedAt: string;
}

export function getAutopilotCounter(key: string): number {
  return getRecord<AutopilotCounter>(TYPE_AUTOPILOT_COUNTER, key)?.count ?? 0;
}

export function incrementAutopilotCounter(key: string): number {
  const count = getAutopilotCounter(key) + 1;
  upsertRecord(TYPE_AUTOPILOT_COUNTER, key, { key, count, updatedAt: new Date().toISOString() } satisfies AutopilotCounter);
  return count;
}

export function resetAutopilotCounter(key: string): void {
  if (getRecord(TYPE_AUTOPILOT_COUNTER, key)) {
    deleteRecord(TYPE_AUTOPILOT_COUNTER, key);
  }
}

// --- Decision rules: storage only; who may create or revoke one is lib/autonomy/decision-rules.ts ---

export function createDecisionRule(input: Omit<DecisionRule, "id" | "createdAt" | "revokedAt" | "revokedByUserId" | "revokedReason">): DecisionRule {
  const rule: DecisionRule = { ...input, id: nextSequentialId(TYPE_DECISION_RULE, "dr-", 0), createdAt: new Date().toISOString() };
  upsertRecord(TYPE_DECISION_RULE, rule.id, rule);
  return rule;
}

export function getDecisionRule(id: string): DecisionRule | undefined {
  return getRecord<DecisionRule>(TYPE_DECISION_RULE, id);
}

export function listActiveDecisionRules(projectId: string): DecisionRule[] {
  return listRecords<DecisionRule>(TYPE_DECISION_RULE).filter((rule) => rule.projectId === projectId && !rule.revokedAt);
}

/** A rule already revoked keeps who revoked it and when. */
export function revokeDecisionRule(id: string, revocation: { revokedReason: NonNullable<DecisionRule["revokedReason"]>; revokedByUserId?: string }): DecisionRule | undefined {
  const rule = getDecisionRule(id);
  if (!rule || rule.revokedAt) {
    return rule;
  }
  const revoked: DecisionRule = { ...rule, ...revocation, revokedAt: new Date().toISOString() };
  upsertRecord(TYPE_DECISION_RULE, id, revoked);
  return revoked;
}

/** Open or answered decision with this key (a question is never asked twice). */
export function findDecisionByKey(projectId: string, dedupeKey: string): AttentionItem | undefined {
  const row = db()
    .prepare(
      `SELECT r.json AS json FROM records r WHERE r.type = 'attention_item' AND ${field("projectId")} = ? AND ${field("decision.dedupeKey")} = ? AND ${field("kind")} = 'decision' ORDER BY r.rowid LIMIT 1`
    )
    .get(projectId, dedupeKey) as Row | undefined;
  return row ? parseJson<AttentionItem>(row) : undefined;
}

export function createDecisionItem(input: {
  projectId: string;
  title: string;
  detail: string;
  recommendation?: string;
  severity: AttentionItem["severity"];
  link?: string;
  decision: DecisionRecord;
  membersOnly?: boolean;
}): AttentionItem {
  const timestamp = new Date().toISOString();
  const item: AttentionItem = {
    id: `dec-${randomBytes(6).toString("hex")}`,
    kind: "decision",
    projectId: input.projectId,
    severity: input.severity,
    title: input.title.slice(0, 200),
    detail: input.detail,
    recommendation: input.recommendation,
    link: input.link,
    decision: input.decision,
    ...(input.membersOnly ? { membersOnly: true } : {}),
    status: "open",
    createdAt: timestamp,
    updatedAt: timestamp
  };
  upsertRecord(TYPE_ATTENTION_ITEM, item.id, item);
  return item;
}

/**
 * Compare-and-set for answering: only an open decision can be answered, and the first caller wins. better-sqlite3
 * is synchronous, so the read and the write cannot interleave with another request in this process.
 */
export function answerDecisionItem(itemId: string, answer: Omit<NonNullable<DecisionRecord["answer"]>, "answeredByKind">): AttentionItem | undefined {
  const item = getAttentionItem(itemId);
  if (!item || item.kind !== "decision" || !item.decision || item.status !== "open") {
    return undefined;
  }
  const updated: AttentionItem = {
    ...withoutHistory(item),
    status: "answered",
    acknowledgedByUserId: answer.answeredByUserId,
    decision: { ...item.decision, answer: { ...answer, answeredByKind: actorKindOf(answer.answeredByUserId) } },
    updatedAt: new Date().toISOString()
  };
  upsertRecord(TYPE_ATTENTION_ITEM, itemId, updated);
  return updated;
}

export function setDecisionOutcome(itemId: string, outcome: string): void {
  const item = getAttentionItem(itemId);
  if (item?.decision?.answer) {
    upsertRecord(TYPE_ATTENTION_ITEM, itemId, { ...item, decision: { ...item.decision, answer: { ...item.decision.answer, outcome } } });
  }
}

/** Adds the app's own notes to a question about finished work. */
export function patchAcceptQuestion(itemId: string, patch: Pick<Extract<DecisionAction, { type: "accept_work" }>, "pointsKept">): void {
  const item = getAttentionItem(itemId);
  if (item?.decision?.action.type === "accept_work") {
    upsertRecord(TYPE_ATTENTION_ITEM, itemId, { ...item, decision: { ...item.decision, action: { ...item.decision.action, ...patch } } });
  }
}

/** Withdraws an open decision whose question no longer applies (the work was handled another way). */
export function withdrawDecisionItem(itemId: string): void {
  const item = getAttentionItem(itemId);
  if (item?.kind === "decision" && item.status === "open") {
    upsertRecord(TYPE_ATTENTION_ITEM, itemId, { ...withoutHistory(item), status: "dismissed", updatedAt: new Date().toISOString() });
  }
}

export function recordAgentTurn(sessionId: string, turn: Omit<AgentTurnState, "updatedAt" | "id">): Session | undefined {
  const session = getSessionById(sessionId);
  if (!session) {
    return undefined;
  }
  const updated: Session = { ...session, agentTurn: { ...turn, id: randomUUID(), updatedAt: new Date().toISOString() } };
  upsertRecord(TYPE_SESSION, sessionId, updated);
  return updated;
}

/** The project's own limit on parallel execution sessions (before the global cap is applied). */
export function getProjectMaxParallelSessions(projectId: string): number {
  return normalizeLimit(getProjectById(projectId)?.maxParallelSessions, defaultMaxParallelSessionsFor(projectId));
}

export function setProjectMaxParallelSessions(projectId: string, value: number): Project | undefined {
  const project = getProjectById(projectId);
  if (!project) {
    return undefined;
  }
  const updated: Project = { ...project, maxParallelSessions: normalizeLimit(value, defaultMaxParallelSessionsFor(projectId)), updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_PROJECT, projectId, updated);
  if (updated.maxParallelSessions !== project.maxParallelSessions) {
    emitDispatchEvent(projectId, "settings_changed");
  }
  return updated;
}

export const ONLY_PERSON_RAISES_COST = "Only a person can make a playbook cost more.";
export const ONLY_PERSON_SETS_MODEL = "Only a person can change a model or effort.";

/** A person's account that can still act. An unknown id is refused, like the operator's and a delegate's account. */
function isActivePerson(userId: string): boolean {
  const user = getUserById(userId);
  return user?.kind === "person" && user.active;
}

/**
 * Sets what a project's planner or builder runs on. A stronger model costs more, so the check that a person asks is
 * here, where every caller passes. Saving also ends the wait after a refused model.
 */
export function setRoleModel(projectId: string, role: ModelRole, choice: ModelChoice, userId: string): { ok: true; project: Project } | { ok: false; errors: string[] } {
  if (!isActivePerson(userId)) return { ok: false, errors: [ONLY_PERSON_SETS_MODEL] };
  const model = choice.model?.trim() || undefined;
  const errors = [...((MODEL_ROLES as readonly string[]).includes(role) ? [] : ["Unknown role."]), ...modelChoiceErrors({ model, effort: choice.effort })];
  if (errors.length) return { ok: false, errors };
  const project = getProjectById(projectId);
  if (!project) return { ok: false, errors: ["Project does not exist."] };
  const timestamp = new Date().toISOString();
  const setting: RoleModelSetting = { ...(model ? { model } : {}), ...(choice.effort ? { effort: choice.effort } : {}), updatedAt: timestamp, updatedByUserId: userId };
  const updated: Project = { ...project, roleModels: { ...project.roleModels, [role]: setting }, updatedAt: timestamp };
  upsertRecord(TYPE_PROJECT, projectId, updated);
  emitDispatchEvent(projectId, "settings_changed");
  return { ok: true, project: updated };
}

/** The app's own note that Claude refused the role's model. False when the setting is another model by now, or is already marked. */
export function setRoleModelRefused(projectId: string, role: ModelRole, model: string | undefined, bySettings = false): boolean {
  const project = getProjectById(projectId);
  const setting = project?.roleModels?.[role];
  if (!project || setting?.model !== model || setting?.refusedAt) return false;
  const timestamp = new Date().toISOString();
  upsertRecord(TYPE_PROJECT, projectId, { ...project, roleModels: { ...project.roleModels, [role]: { ...setting, refusedAt: timestamp, ...(bySettings ? { refusedBySettings: true } : {}) } }, updatedAt: timestamp } satisfies Project);
  return true;
}

/**
 * Counts a run of the role that a settings file kept from using its model, `ref` once however often it is told, and
 * returns how many failed so in a row. 0 when the setting is another model by now, or the role is held already.
 */
export function countRoleSettingsFailure(projectId: string, role: ModelRole, model: string | undefined, ref: string): number {
  const project = getProjectById(projectId);
  const setting = project?.roleModels?.[role];
  if (!project || setting?.model !== model || setting?.refusedAt) return 0;
  const refs = [...new Set([...(setting?.settingsFailures?.refs ?? []), ref])];
  const timestamp = new Date().toISOString();
  upsertRecord(TYPE_PROJECT, projectId, { ...project, roleModels: { ...project.roleModels, [role]: { ...setting, settingsFailures: { refs, lastAt: timestamp } } }, updatedAt: timestamp } satisfies Project);
  return refs.length;
}

/** A run that started after the last such failure used the model: the count starts again. A hold stays until a person saves. */
export function clearRoleSettingsFailures(projectId: string, role: ModelRole, model: string | undefined, startedAt: string | undefined): void {
  const project = getProjectById(projectId);
  const setting = project?.roleModels?.[role];
  if (!project || !setting?.settingsFailures || setting.model !== model || !startedAt || startedAt < setting.settingsFailures.lastAt) return;
  const { settingsFailures: _cleared, ...rest } = setting;
  void _cleared;
  upsertRecord(TYPE_PROJECT, projectId, { ...project, roleModels: { ...project.roleModels, [role]: rest }, updatedAt: new Date().toISOString() } satisfies Project);
}

export function patchSession(
  sessionId: string,
  patch: Partial<Pick<Session, "dispatchedTaskIds" | "autoStart" | "type" | "worktreePath" | "baseCommit" | "baseBranch" | "branchName" | "integrationState" | "branchPush" | "areas" | "waitReason" | "priorWork" | "instructionCandidates" | "dependencyInstall" | "planJob" | "reviewRecord" | "carriedEscalations" | "waitingSince" | "closedReason" | "agentModel" | "costNoticeAt" | "reportedLoosenings" | "publishCheck">>
): Session | undefined {
  const session = getSessionById(sessionId);
  if (!session) {
    return undefined;
  }
  const updated: Session = { ...session, ...patch };
  upsertRecord(TYPE_SESSION, sessionId, updated);
  return updated;
}

/** Entries kept of a task's carried reasons and concerns. */
const MAX_CARRIED_ENTRIES = 36;

function addAskPlanApproval(current: ImprovementTask["askPlanApproval"], added: ImprovementTask["askPlanApproval"]): ImprovementTask["askPlanApproval"] {
  if (!current || !added) return current ?? added;
  const union = (a: string[] = [], b: string[] = []) => [...new Set([...a, ...b])].slice(-MAX_CARRIED_ENTRIES);
  const concerns = union(current.concerns, added.concerns);
  return { reasons: union(current.reasons, added.reasons), ...(concerns.length ? { concerns } : {}) };
}

/** Both marks in one: every reason and category is kept, and whether a person's words reached the text. */
export function mergeAskBeforeStart(current: ImprovementTask["askBeforeStart"], added: ImprovementTask["askBeforeStart"]): ImprovementTask["askBeforeStart"] {
  if (!current || !added) return current ?? added;
  const reason = current.reason.includes(added.reason) ? current.reason : added.reason.includes(current.reason) ? added.reason : `${current.reason} ${added.reason}`;
  return {
    reason,
    categories: [...new Set([...current.categories, ...added.categories])],
    ...(current.personInfluenced || added.personInfluenced ? { personInfluenced: true } : {})
  };
}

export function patchImprovementTask(
  taskId: string,
  patch: Partial<Pick<ImprovementTask, "status" | "dispatchSessionId" | "dispatchAttempts" | "dispatchState" | "holdUntil" | "holdReason" | "planTimeoutHoldUntil" | "spendApprovedAt" | "startApproval" | "priority" | "ownerNotes" | "ownerReplans" | "mergedIntoTaskId" | "closedAsFixedByTaskId" | "suspectedFixedByTaskId" | "triageKept" | "reflectionText" | "askBeforeStart" | "askPlanApproval" | "planAlone" | "gaveWayAt" | "requeuedAfter" | "designFirst" | "designSlices" | "design">>
): ImprovementTask | undefined {
  const task = getImprovementTask(taskId);
  if (!task) {
    return undefined;
  }
  // `askBeforeStart` can only be set or added to here: no patch clears it or forgets what it was set for.
  const askBeforeStart = mergeAskBeforeStart(task.askBeforeStart, patch.askBeforeStart);
  // Likewise a carried question: a patch can add reasons and concerns, never remove the question.
  const askPlanApproval = addAskPlanApproval(task.askPlanApproval, patch.askPlanApproval);
  const updated: ImprovementTask = { ...task, ...patch, ...(askBeforeStart ? { askBeforeStart } : {}), ...(askPlanApproval ? { askPlanApproval } : {}), updatedAt: new Date().toISOString() };
  upsertRecord(TYPE_IMPROVEMENT_TASK, taskId, updated);
  announceRequeued(task, updated);
  return updated;
}

// --- Paged lists: filtered, sorted, counted and limited in SQLite (docs/architecture/data-model.md) ---
//
// These serve screens and list APIs. The full-list functions above stay for dispatch, budgets, triage, reflection,
// collectors, owner review and duplicate checks, which need every row. A query's `type` is written into the SQL (never
// bound) so SQLite can use the partial indexes, and each expression matches its index in LIST_INDEXES letter for letter.

/** `json_extract` of a record field; `field` is always a literal of this file. */
const field = (name: string, alias = "r") => `json_extract(${alias}.json, '$.${name}')`;

const ATTENTION_RANK = `(CASE ${field("severity")} WHEN 'critical' THEN 2 WHEN 'warning' THEN 1 ELSE 0 END)`;

const ATTENTION_CHANGED = `COALESCE(${field("textUpdatedAt")}, r.created_at)`;

interface SortKey {
  sql: string;
  desc: boolean;
  shape: "s" | "n";
}

const CREATED_DESC: SortKey[] = [
  { sql: "r.created_at", desc: true, shape: "s" },
  { sql: "r.id", desc: true, shape: "s" }
];

interface Where {
  clauses: string[];
  params: Array<string | number>;
}

interface Segment {
  from: string;
  select: string;
  where: Where;
  keys: SortKey[];
}

const records = (type: string): Segment => ({ from: "records r", select: "r.json AS json", where: { clauses: [`r.type = '${type}'`], params: [] }, keys: CREATED_DESC });

function add(where: Where, clause: string, ...params: Array<string | number>): void {
  where.clauses.push(clause);
  where.params.push(...params);
}

/** Rows after `values` in the reading order (`desc` per key). */
function seek(where: Where, keys: SortKey[], values: Array<string | number>, reverse: boolean): void {
  const desc = keys.map((key) => key.desc !== reverse);
  // The leading bound lets SQLite start inside the index.
  add(where, `${keys[0]!.sql} ${desc[0] ? "<=" : ">="} ?`, values[0]!);
  if (desc.every((value) => value === desc[0])) {
    add(where, `(${keys.map((key) => key.sql).join(", ")}) ${desc[0] ? "<" : ">"} (${keys.map(() => "?").join(", ")})`, ...values);
    return;
  }
  const alternatives = keys.map((key, index) => [...keys.slice(0, index).map((earlier) => `${earlier.sql} = ?`), `${key.sql} ${desc[index] ? "<" : ">"} ?`].join(" AND "));
  add(where, `(${alternatives.map((text) => `(${text})`).join(" OR ")})`, ...keys.flatMap((_key, index) => values.slice(0, index + 1)));
}

type Row = Record<string, unknown>;

function selectRows(segment: Segment, cursor: Cursor | undefined, reverse: boolean, limit: number): Row[] {
  const where: Where = { clauses: [...segment.where.clauses], params: [...segment.where.params] };
  if (cursor) seek(where, segment.keys, cursor.keys, reverse);
  const keyColumns = segment.keys.map((key, index) => `${key.sql} AS k${index}`).join(", ");
  const order = segment.keys.map((key) => `${key.sql} ${key.desc !== reverse ? "DESC" : "ASC"}`).join(", ");
  const sql = `SELECT ${segment.select}, ${keyColumns} FROM ${segment.from} WHERE ${where.clauses.join(" AND ")} ORDER BY ${order} LIMIT ?`;
  return db().prepare(sql).all(...where.params, limit) as Row[];
}

/** One page over one or more segments, read one after the other (keyset pagination, no OFFSET). */
function pageSegments<T>(segments: Segment[], page: PageRequest, parse: (row: Row) => T): Page<T> {
  const limit = pageSize(page.limit);
  const cursor = decodeCursor(page.cursor, segments.map((segment) => segment.keys.map((key) => key.shape)));
  const back = cursor?.back ?? false;
  const found: Array<{ row: Row; segment: number }> = [];
  const step = back ? -1 : 1;
  for (let index = cursor?.segment ?? (back ? segments.length - 1 : 0); index >= 0 && index < segments.length && found.length <= limit; index += step) {
    const rows = selectRows(segments[index]!, index === cursor?.segment ? cursor : undefined, back, limit + 1 - found.length);
    found.push(...rows.map((row) => ({ row, segment: index })));
  }
  const more = found.length > limit;
  const shown = found.slice(0, limit);
  if (back) shown.reverse();
  const at = (entry: (typeof shown)[number], towards: boolean) =>
    encodeCursor({ back: towards, segment: entry.segment, keys: segments[entry.segment]!.keys.map((_key, index) => entry.row[`k${index}`] as string | number) });
  const hasNext = back ? Boolean(cursor) : more;
  const hasPrev = back ? more : Boolean(cursor);
  return {
    items: shown.map((entry) => parse(entry.row)),
    ...(hasNext && shown.length ? { nextCursor: at(shown[shown.length - 1]!, false) } : {}),
    ...(hasPrev && shown.length ? { prevCursor: at(shown[0]!, true) } : {})
  };
}

const parseJson = <T>(row: Row): T => JSON.parse(row.json as string) as T;

function countRows(segment: Segment): number {
  const row = db().prepare(`SELECT COUNT(*) AS n FROM ${segment.from} WHERE ${segment.where.clauses.join(" AND ")}`).get(...segment.where.params) as { n: number };
  return row.n;
}

/**
 * Keeps a list to the scope's projects and the project filter, which only narrows. `ordered` marks a query that is
 * sorted and limited: with several projects it then walks the sort order instead of collecting and sorting them all.
 */
function whereProjects(where: Where, expression: string, scope: ListScope, projectId: string | undefined, ordered = true): void {
  const ids = scope.projectIds;
  if (ids !== null && (ids.length === 0 || (projectId !== undefined && !ids.includes(projectId)))) {
    add(where, "0");
  } else if (projectId !== undefined) {
    add(where, `${expression} = ?`, projectId);
  } else if (ids !== null && ids.length === 1) {
    add(where, `${expression} = ?`, ids[0]!);
  } else if (ids !== null) {
    add(where, `${ordered ? "+" : ""}${expression} IN (SELECT value FROM json_each(?))`, JSON.stringify(ids));
  }
}

function whereCreated(where: Where, filters: ListFilters, column = "r.created_at"): void {
  if (filters.from) add(where, `${column} >= ?`, filters.from);
  if (filters.to) add(where, `${column} < ?`, nextDay(filters.to));
}

function whereSearch(where: Where, filters: ListFilters, expressions: string[]): void {
  if (!filters.q) return;
  const pattern = likePattern(filters.q);
  add(where, `(${expressions.map((expression) => `${expression} LIKE ? ESCAPE '\\'`).join(" OR ")})`, ...expressions.map(() => pattern));
}

function whereEquals(where: Where, expression: string, value: string | undefined): void {
  if (value !== undefined) add(where, `${expression} = ?`, value);
}

// Improvement tasks. Legacy tasks carry no projectId: theirs is their source session's (improvementTaskProjectId).

const TASK_PROJECT = `COALESCE(${field("projectId")}, (SELECT ${field("projectId", "s")} FROM records s WHERE s.type = 'session' AND s.id = ${field("sourceSessionId")}))`;

function taskSegment(scope: ListScope, filters: ListFilters): Segment {
  const segment = records(TYPE_IMPROVEMENT_TASK);
  const where = segment.where;
  // A project filter shows only a project the user belongs to, whatever their role.
  if (filters.projectId !== undefined) {
    whereProjects(where, TASK_PROJECT, { projectIds: scope.memberProjectIds, memberProjectIds: scope.memberProjectIds }, filters.projectId);
  }
  whereProjects(where, TASK_PROJECT, scope, undefined);
  whereEquals(where, field("status"), filters.status);
  whereEquals(where, field("type"), filters.type);
  whereCreated(where, filters);
  // CI watch tasks quote logs that only the project's members may read, so a search must not probe them either.
  const unlessCi = (expression: string) => `CASE WHEN ${field("sourceSessionId")} = '${CI_WATCH_SOURCE}' THEN '' ELSE ${expression} END`;
  whereSearch(where, filters, ["r.id", field("description"), unlessCi(field("proposedChange")), unlessCi(field("reflectionText"))]);
  return segment;
}

/** Queued playbook updates first, highest proposal grade first; then every other task, newest first. */
export function pageImprovementTasks(scope: ListScope, filters: ListFilters, page: PageRequest): Page<ImprovementTask> {
  const update = `${field("type")} = 'playbook_update' AND ${field("status")} = 'queued'`;
  const graded = taskSegment(scope, filters);
  add(graded.where, update);
  graded.keys = [
    {
      sql: `COALESCE((SELECT ${field("grade.priority", "p")} FROM records p WHERE p.type = 'playbook_proposal' AND p.id = ${field("proposalId")}), 0)`,
      desc: true,
      shape: "n"
    },
    ...CREATED_DESC
  ];
  const rest = taskSegment(scope, filters);
  add(rest.where, `NOT (COALESCE(${field("type")}, '') = 'playbook_update' AND COALESCE(${field("status")}, '') = 'queued')`);
  return pageSegments([graded, rest], page, parseJson<ImprovementTask>);
}

export function countImprovementTasks(scope: ListScope, filters: ListFilters): number {
  return countRows(taskSegment(scope, filters));
}

/** All of them: the page then keeps those of its own project, so a cap here could drop some without saying so. */
export function listTasksMergedInto(taskId: string): ImprovementTask[] {
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'improvement_task' AND ${field("mergedIntoTaskId")} = ? ORDER BY r.created_at, r.id`)
    .all(taskId) as Row[];
  return rows.map(parseJson<ImprovementTask>);
}

// Sessions

export type SessionListFilters = ListFilters & { statuses?: Session["status"][] };

function sessionSegment(scope: ListScope, filters: SessionListFilters, ordered: boolean): Segment {
  const segment = records(TYPE_SESSION);
  const where = segment.where;
  whereProjects(where, field("projectId"), scope, filters.projectId, ordered);
  // "closed": plans the app closed before they started. They are stored as failed, but are not failures.
  // "rejected" and "stopped": failed sessions that ended on purpose (`endReason`).
  const ended = filters.status === "rejected" || filters.status === "stopped" ? filters.status : undefined;
  whereEquals(where, field("status"), filters.status === "closed" || ended ? "failed" : filters.status);
  if (filters.status === "closed") add(where, `${field("closedReason")} IS NOT NULL`);
  if (filters.status === "failed" || ended) add(where, `${field("closedReason")} IS NULL`);
  // An unknown value stays listed as Failed.
  if (filters.status === "failed") add(where, `COALESCE(${field("endReason")}, '') NOT IN ('rejected', 'stopped')`);
  if (ended) add(where, `${field("endReason")} = ?`, ended);
  if (filters.statuses) add(where, `${field("status")} IN (${filters.statuses.map(() => "?").join(", ")})`, ...filters.statuses);
  whereEquals(where, field("type"), filters.type);
  whereCreated(where, filters);
  whereSearch(where, filters, ["r.id", field("initialPrompt")]);
  return segment;
}

export function pageSessions(scope: ListScope, filters: SessionListFilters, page: PageRequest): Page<Session> {
  return pageSegments([sessionSegment(scope, filters, true)], page, parseJson<Session>);
}

export function countSessions(scope: ListScope, filters: SessionListFilters): number {
  return countRows(sessionSegment(scope, filters, false));
}

// Autopilot audit

export function pageAuditEntries(scope: ListScope, projectId: string, filters: ListFilters, page: PageRequest): Page<AutopilotAuditEntry> {
  const segment = records(TYPE_AUTOPILOT_AUDIT);
  add(segment.where, `${field("projectId")} = ?`, projectId);
  whereProjects(segment.where, field("projectId"), scope, undefined);
  whereEquals(segment.where, field("kind"), filters.type);
  whereCreated(segment.where, filters);
  whereSearch(segment.where, filters, [field("ruleId"), field("summary"), field("outcome")]);
  return pageSegments([segment], page, parseJson<AutopilotAuditEntry>);
}

// Developer profile versions

function profileVersionSegment(scope: ListScope, projectId: string): Segment {
  const segment = records(TYPE_DEVELOPER_PROFILE_VERSION);
  add(segment.where, `${field("projectId")} = ?`, projectId);
  whereProjects(segment.where, field("projectId"), scope, undefined);
  return segment;
}

export function pageDeveloperProfileVersions(scope: ListScope, projectId: string, page: PageRequest): Page<DeveloperProfileVersion> {
  return pageSegments([profileVersionSegment(scope, projectId)], page, parseJson<DeveloperProfileVersion>);
}

export function countDeveloperProfileVersions(scope: ListScope, projectId: string): number {
  return countRows(profileVersionSegment(scope, projectId));
}

// Playbook runs and proposals

export function pagePlaybookRuns(scope: ListScope, playbookId: string, filters: ListFilters, page: PageRequest): Page<PlaybookRun> {
  const segment = records(TYPE_PLAYBOOK_RUN);
  add(segment.where, `${field("playbookId")} = ?`, playbookId);
  whereProjects(segment.where, field("projectId"), scope, undefined);
  whereEquals(segment.where, field("status"), filters.status);
  whereEquals(segment.where, field("trigger"), filters.type);
  whereCreated(segment.where, filters);
  whereSearch(segment.where, filters, ["r.id", field("report.summary"), field("error")]);
  return pageSegments([segment], page, parseJson<PlaybookRun>);
}

/** A run by id, only when it belongs to this playbook and the scope. */
export function getScopedPlaybookRun(scope: ListScope, playbookId: string, runId: string): PlaybookRun | undefined {
  const segment = records(TYPE_PLAYBOOK_RUN);
  add(segment.where, "r.id = ?", runId);
  add(segment.where, `${field("playbookId")} = ?`, playbookId);
  whereProjects(segment.where, field("projectId"), scope, undefined);
  return selectRows(segment, undefined, false, 1).map(parseJson<PlaybookRun>)[0];
}

export function pagePlaybookProposals(scope: ListScope, playbookId: string, page: PageRequest): Page<PlaybookProposal> {
  const segment = records(TYPE_PLAYBOOK_PROPOSAL);
  add(segment.where, `${field("playbookId")} = ?`, playbookId);
  whereProjects(segment.where, field("projectId"), scope, undefined);
  segment.keys = [
    { sql: `COALESCE(${field("grade.priority")}, 0)`, desc: true, shape: "n" },
    { sql: "r.created_at", desc: false, shape: "s" },
    { sql: "r.id", desc: false, shape: "s" }
  ];
  return pageSegments([segment], page, parseJson<PlaybookProposal>);
}

/** One owner's proposed rules, newest first. Jobs that need every one use `listInstructionProposals`. */
export function pageInstructionProposals(scope: ListScope, ownerPlaybookId: string, page: PageRequest): Page<InstructionProposal> {
  const segment = records(TYPE_INSTRUCTION_PROPOSAL);
  add(segment.where, `${field("ownerPlaybookId")} = ?`, ownerPlaybookId);
  whereProjects(segment.where, field("projectId"), scope, undefined);
  return pageSegments([segment], page, parseJson<InstructionProposal>);
}

/** Runs of a playbook older than `before`, newest first. */
export function listEarlierPlaybookRuns(playbookId: string, before: string, limit: number): PlaybookRun[] {
  const segment = records(TYPE_PLAYBOOK_RUN);
  add(segment.where, `${field("playbookId")} = ?`, playbookId);
  add(segment.where, "r.created_at < ?", before);
  return selectRows(segment, undefined, false, limit).map(parseJson<PlaybookRun>);
}

/** Finished runs of a playbook made with the given version (`applied`) or with an earlier one, newest first. */
export function listFinishedPlaybookRunsByVersion(playbookId: string, version: number, applied: boolean, limit: number): PlaybookRun[] {
  const segment = records(TYPE_PLAYBOOK_RUN);
  add(segment.where, `${field("playbookId")} = ?`, playbookId);
  add(segment.where, `${field("status")} NOT IN ('queued', 'running')`);
  add(segment.where, `COALESCE(${field("versionNumber")}, 1) ${applied ? "=" : "<"} ?`, version);
  return selectRows(segment, undefined, false, limit).map(parseJson<PlaybookRun>);
}

export function listAttentionItemsForRun(projectId: string, runId: string): AttentionItem[] {
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'attention_item' AND ${field("sourceRunId")} = ? AND ${field("projectId")} = ?`)
    .all(runId, projectId) as Row[];
  return rows.map(parseJson<AttentionItem>);
}

export function listFeedbackForSubject(subjectType: Feedback["subjectType"], subjectId: string): Feedback[] {
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'feedback' AND ${field("subjectId")} = ? AND ${field("subjectType")} = ?`)
    .all(subjectId, subjectType) as Row[];
  return rows.map(parseJson<Feedback>);
}

// Workflow runs and threads

function workflowRunSegment(scope: ListScope, projectId: string, filters: ListFilters): Segment {
  const segment = records("workflow_run");
  add(segment.where, `${field("projectId")} = ?`, projectId);
  whereProjects(segment.where, field("projectId"), scope, undefined);
  whereEquals(segment.where, field("status"), filters.status);
  whereEquals(segment.where, field("templateKey"), filters.type);
  whereCreated(segment.where, filters);
  whereSearch(segment.where, filters, ["r.id", field("title")]);
  return segment;
}

export function pageWorkflowRuns(scope: ListScope, projectId: string, filters: ListFilters, page: PageRequest): Page<WorkflowRun> {
  return pageSegments([workflowRunSegment(scope, projectId, filters)], page, parseJson<WorkflowRun>);
}

/** What the live view draws of one workflow: its runs in progress and those finished on `day`, newest first. */
export function listSnapshotRuns(scope: ListScope, projectId: string, templateKey: string, day: string, filters: ListFilters, limit: number): WorkflowRun[] {
  const select = (clause: string, ...params: string[]) => {
    const segment = workflowRunSegment(scope, projectId, { ...filters, type: undefined });
    add(segment.where, `${field("templateKey")} = ?`, templateKey);
    add(segment.where, clause, ...params);
    return selectRows(segment, undefined, false, limit).map(parseJson<WorkflowRun>);
  };
  if (filters.type !== undefined && filters.type !== templateKey) return [];
  const found = [
    ...select(`${field("status")} IN ('running', 'waiting')`),
    ...select(`${field("finishedAt")} >= ? AND ${field("finishedAt")} < ? AND ${field("status")} NOT IN ('running', 'waiting')`, day, nextDay(day))
  ];
  return found.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).slice(0, limit);
}

/** The delivery runs of one session, newest first. */
export function listWorkflowRunsForSession(templateKey: string, sessionId: string): WorkflowRun[] {
  const segment = records("workflow_run");
  add(segment.where, `${field("subject.sessionId")} = ?`, sessionId);
  add(segment.where, `${field("templateKey")} = ?`, templateKey);
  return selectRows(segment, undefined, false, -1).map(parseJson<WorkflowRun>);
}

function threadSegment(scope: ListScope, runId: string, filters: ListFilters): Segment {
  const segment = records("workflow_message");
  add(segment.where, `${field("runId")} = ?`, runId);
  whereProjects(segment.where, field("projectId"), scope, undefined);
  whereEquals(segment.where, field("kind"), filters.type);
  whereCreated(segment.where, filters);
  whereSearch(segment.where, filters, [field("role"), field("summary")]);
  segment.keys = [
    { sql: field("seq"), desc: false, shape: "n" },
    { sql: "r.id", desc: false, shape: "s" }
  ];
  return segment;
}

/** Oldest first, as the thread reads. */
export function pageThreadMessages(scope: ListScope, runId: string, filters: ListFilters, page: PageRequest): Page<ThreadMessage> {
  return pageSegments([threadSegment(scope, runId, filters)], page, parseJson<ThreadMessage>);
}

/** The first `limit` messages of a run (the replay graph) and whether there are more. */
export function listThreadStart(scope: ListScope, runId: string, limit: number): { messages: ThreadMessage[]; cut: boolean } {
  const rows = selectRows(threadSegment(scope, runId, {}), undefined, false, limit + 1);
  return { messages: rows.slice(0, limit).map(parseJson<ThreadMessage>), cut: rows.length > limit };
}

/** A whole thread, for the engine. */
export function listWorkflowMessages(runId: string): ThreadMessage[] {
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'workflow_message' AND ${field("runId")} = ? ORDER BY ${field("seq")}, r.id`)
    .all(runId) as Row[];
  return rows.map(parseJson<ThreadMessage>);
}

// Owners' chat (lib/owners-chat.ts). Kept with the workflow records, so deleting a project removes it.

export function listOwnersChatMessages(projectId: string): OwnersChatMessage[] {
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'owners_chat_message' AND ${field("projectId")} = ? ORDER BY ${field("seq")}, r.id`)
    .all(projectId) as Row[];
  return rows.map(parseJson<OwnersChatMessage>);
}

export function nextOwnersChatSeq(projectId: string): number {
  const row = db().prepare(`SELECT COALESCE(MAX(${field("seq")}), 0) AS n FROM records r WHERE r.type = 'owners_chat_message' AND ${field("projectId")} = ?`).get(projectId) as { n: number };
  return row.n + 1;
}

/** Newest first. */
export function pageOwnersChat(scope: ListScope, projectId: string, page: PageRequest): Page<OwnersChatMessage> {
  const segment = records("owners_chat_message");
  whereProjects(segment.where, field("projectId"), scope, projectId);
  segment.keys = [
    { sql: field("seq"), desc: true, shape: "n" },
    { sql: "r.id", desc: true, shape: "s" }
  ];
  return pageSegments([segment], page, parseJson<OwnersChatMessage>);
}

// Attention inbox. This query is the rule for screens and counts; listAttentionItemsForUser is its parity reference.

export type AttentionListFilters = ListFilters & { kind?: "decision" | "info" };

/** Administrators see every project, others their own; `membersOnly` items need membership for every role. */
/**
 * The numbers an open page compares: the sum of the change counters the user may see and the number of projects in that
 * scope, with the scope of the attention list (administrators every project, members-only changes to members only).
 */
export function readChangeVersion(userId: string): ChangeVersion {
  const scope = attentionScopeForUser(userId);
  const sum = (sql: string, ...params: string[]) => (db().prepare(`SELECT COALESCE(SUM(CAST(value AS INTEGER)), 0) AS total FROM metadata WHERE ${sql}`).get(...params) as { total: number }).total;
  const listed = (keys: string[]) => sum("key IN (SELECT value FROM json_each(?))", JSON.stringify(keys));
  // ':' + 1 is ';', so the range is exactly the keys that start with "changes:".
  const open = scope.projectIds === null ? sum("key >= ? AND key < ?", "changes:", "changes;") : listed(scope.projectIds.map(changeKey));
  return {
    changes: open + listed(scope.memberProjectIds.map(membersChangeKey)),
    projects: scope.projectIds === null ? listAllProjects().length : scope.projectIds.length
  };
}

export function attentionScopeForUser(userId: string): ListScope {
  const user = getUserById(userId);
  if (!user) return { projectIds: [], memberProjectIds: [] };
  const member = listProjectsForUser(userId).map((project) => project.id);
  return { projectIds: user.role === "admin" ? null : member, memberProjectIds: member };
}

function attentionSegment(scope: ListScope, filters: AttentionListFilters, ordered: boolean): Segment {
  const segment = records(TYPE_ATTENTION_ITEM);
  const where = segment.where;
  whereProjects(where, field("projectId"), scope, filters.projectId, ordered);
  // `membersOnly` items need membership for every role, administrators included.
  add(where, `(COALESCE(${field("membersOnly")}, 0) = 0 OR ${field("projectId")} IN (SELECT value FROM json_each(?)))`, JSON.stringify(scope.memberProjectIds));
  whereEquals(where, field("status"), filters.status);
  whereEquals(where, field("severity"), filters.type);
  if (filters.kind) add(where, `COALESCE(${field("kind")}, 'info') ${filters.kind === "decision" ? "=" : "<>"} 'decision'`);
  whereCreated(where, filters);
  whereSearch(where, filters, [field("title"), field("detail"), field("recommendation"), "r.id", field("rollupId")]);
  // What a rollup lists is counted and shown as that one notice, and found by a search or by its own severity.
  if (!filters.q && !filters.type) add(where, `${field("rollupId")} IS NULL`);
  segment.keys = [{ sql: ATTENTION_RANK, desc: true, shape: "n" }, { sql: ATTENTION_CHANGED, desc: true, shape: "s" }, CREATED_DESC[1]!];
  return segment;
}

/** Most severe first, then newest; an item whose text a repeat changed counts from that change. */
export function pageAttentionItems(scope: ListScope, filters: AttentionListFilters, page: PageRequest): Page<AttentionItem> {
  return pageSegments([attentionSegment(scope, filters, true)], page, parseJson<AttentionItem>);
}

/** Every open notice with a key, which only the app's own have, in the viewer's scope; there are few, so they are not paged. */
export function listOpenAppNotices(scope: ListScope): AttentionItem[] {
  const segment = attentionSegment(scope, { status: "open", kind: "info" }, true);
  add(segment.where, `${field("key")} IS NOT NULL`);
  const items: AttentionItem[] = [];
  let cursor: string | undefined;
  do {
    const page = pageSegments([segment], { limit: 100, cursor }, parseJson<AttentionItem>);
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

export function countAttentionItems(scope: ListScope, filters: AttentionListFilters): number {
  return countRows(attentionSegment(scope, filters, false));
}

// Investigations and feedback

function investigationSegment(scope: ListScope, filters: ListFilters, ordered: boolean): Segment {
  const segment = records(TYPE_INVESTIGATION);
  whereProjects(segment.where, field("projectId"), scope, filters.projectId, ordered);
  whereEquals(segment.where, field("status"), filters.status);
  whereEquals(segment.where, field("scope"), filters.type);
  whereCreated(segment.where, filters);
  whereSearch(segment.where, filters, [field("query"), field("summary")]);
  return segment;
}

export function pageInvestigations(scope: ListScope, filters: ListFilters, page: PageRequest): Page<Investigation> {
  return pageSegments([investigationSegment(scope, filters, true)], page, parseJson<Investigation>);
}

export function pageFeedback(scope: ListScope, filters: ListFilters, page: PageRequest): Page<Feedback> {
  const segment = records(TYPE_FEEDBACK);
  whereProjects(segment.where, field("projectId"), scope, filters.projectId);
  whereEquals(segment.where, field("status"), filters.status);
  whereEquals(segment.where, field("rating"), filters.rating);
  whereEquals(segment.where, field("subjectType"), filters.type);
  whereCreated(segment.where, filters);
  whereSearch(segment.where, filters, [field("comment"), field("theme")]);
  return pageSegments([segment], page, parseJson<Feedback>);
}

// The list APIs

/** Projects in the order they were created. */
export function pageProjects(scope: ListScope, filters: ListFilters, page: PageRequest): Page<Project> {
  const segment = records(TYPE_PROJECT);
  whereProjects(segment.where, "r.id", scope, undefined);
  whereSearch(segment.where, filters, ["r.id", field("name"), field("description")]);
  segment.keys = [
    { sql: "r.created_at", desc: false, shape: "s" },
    { sql: "r.id", desc: false, shape: "s" }
  ];
  return pageSegments([segment], page, parseJson<Project>);
}

/** The parent repository first, then the most recently updated. */
export function pageRepositories(scope: ListScope, projectId: string, filters: ListFilters, page: PageRequest): Page<ProjectRepository> {
  const where: Where = { clauses: ["r.project_id = ?"], params: [projectId] };
  whereProjects(where, "r.project_id", scope, undefined);
  whereSearch(where, filters, ["r.name", "r.description", "r.github_repo_name"]);
  const segment: Segment = {
    from: "repositories r",
    select: "r.*",
    where,
    keys: [
      { sql: "(CASE r.repository_type WHEN 'parent' THEN 1 ELSE 0 END)", desc: true, shape: "n" },
      { sql: "r.updated_at", desc: true, shape: "s" },
      { sql: "r.id", desc: true, shape: "s" }
    ]
  };
  return pageSegments([segment], page, (row) => toProjectRepository(row as Parameters<typeof toProjectRepository>[0]));
}

// --- The delegate's trial (lib/delegate): its switch and its proposals. A proposal is never an answer. ---

const TYPE_DELEGATE_PROPOSAL = "delegate_proposal";
export const ONLY_PERSON_STARTS_DELEGATE = "Only a person can switch the assistant's trial on.";
export const WHO_STOPS_DELEGATE = "Only a person or the operator can switch the assistant's trial off.";
export const DELEGATE_NOT_ISOLATED = "The assistant's trial cannot start: its call would not be cut off from the project's files.";

let delegateCallLacks: (() => readonly string[]) | undefined;
/** Set by lib/delegate/isolation.ts, which this file cannot import. While nothing has set it, the trial cannot start. Not on globalThis on purpose: a second copy of this module without it refuses. */
export function setDelegateIsolationCheck(missing: () => readonly string[]): void {
  delegateCallLacks = missing;
}

/**
 * Switches the trial on or off. It spends money, so only a person may switch it on, and only while its call would be cut
 * off from what the project's agents can write; the operator may stop it too. The checks are here, where every caller
 * passes. Whether the account may change this project's policy is the caller's check.
 */
export function setDelegateTrial(projectId: string, on: boolean, userId: string): { ok: true; project: Project } | { ok: false; error: string } {
  const user = getUserById(userId);
  if (on && !isActivePerson(userId)) return { ok: false, error: ONLY_PERSON_STARTS_DELEGATE };
  if (!user?.active || (user.kind !== "person" && user.kind !== "operator")) return { ok: false, error: WHO_STOPS_DELEGATE };
  if (on && delegateCallLacks?.().length !== 0) return { ok: false, error: DELEGATE_NOT_ISOLATED };
  const project = getProjectById(projectId);
  if (!project) return { ok: false, error: "Project does not exist." };
  const timestamp = new Date().toISOString();
  const updated: Project = { ...project, delegateTrial: { on: on === true, updatedAt: timestamp, updatedByUserId: userId }, updatedAt: timestamp };
  // The audit entry is written here and not in the page's action, so that a switch by a script is listed too.
  db().transaction(() => {
    upsertRecord(TYPE_PROJECT, projectId, updated);
    appendAutopilotAudit({
      projectId,
      actor: userId,
      ruleId: "delegate_trial",
      kind: "recorded",
      summary: `Switched the assistant's trial ${on === true ? "on" : "off"}`,
      outcome: on === true ? "It proposes answers to routine questions and answers none." : "It makes no more proposals."
    });
  })();
  return { ok: true, project: updated };
}

/**
 * Every stored proposal, those for open questions included. Only lib/delegate reads this: a page shows
 * `settledProposals` (lib/delegate/agreement.ts), so that nobody sees a proposal before answering.
 */
export function listDelegateProposals(projectId: string): DelegateProposal[] {
  return listRecords<DelegateProposal>(TYPE_DELEGATE_PROPOSAL).filter((row) => row.projectId === projectId);
}

/** One record per question. The kind of account that proposed is written here, whatever the caller passes. */
export function saveDelegateProposal(input: Omit<DelegateProposal, "id" | "proposedByKind" | "mustAskMark" | "createdAt" | "updatedAt">): DelegateProposal {
  const id = `dp-${input.decisionId}`;
  const timestamp = new Date().toISOString();
  const existing = getRecord<DelegateProposal>(TYPE_DELEGATE_PROPOSAL, id);
  // Only `markDelegateQuestion` sets or removes a person's mark.
  const saved: DelegateProposal = { ...input, id, proposedByKind: "delegate", mustAskMark: existing?.mustAskMark, createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp };
  upsertRecord(TYPE_DELEGATE_PROPOSAL, id, saved);
  return saved;
}

/**
 * A person says afterwards that an answered question was one only a person decides, or takes that back. It is written on
 * the proposal, so the question and its answer stay as they are. Whether the account may change this project's policy is
 * the caller's check.
 */
export function markDelegateQuestion(projectId: string, decisionId: string, mustAsk: boolean, userId: string): boolean {
  const proposal = getRecord<DelegateProposal>(TYPE_DELEGATE_PROPOSAL, `dp-${decisionId}`);
  if (!isActivePerson(userId) || proposal?.projectId !== projectId || getAttentionItem(decisionId)?.status !== "answered") return false;
  const timestamp = new Date().toISOString();
  db().transaction(() => {
    upsertRecord(TYPE_DELEGATE_PROPOSAL, proposal.id, { ...proposal, mustAskMark: mustAsk ? { at: timestamp, byUserId: userId } : undefined, updatedAt: timestamp });
    appendAutopilotAudit({
      projectId,
      actor: userId,
      ruleId: "delegate_trial",
      kind: "recorded",
      summary: mustAsk ? "Marked an answered question of the assistant's trial as one only a person decides" : "Removed the mark that only a person decides an answered question of the assistant's trial",
      outcome: "The question's answer is not changed.",
      refs: { decisionId }
    });
  })();
  return true;
}

export function deleteDelegateProposal(id: string): void {
  deleteRecord(TYPE_DELEGATE_PROPOSAL, id);
}

export function resetDatabaseForTests(): void {
  db().prepare("DELETE FROM records").run();
  db().prepare("DELETE FROM repositories").run();
  db().prepare("DELETE FROM secure_settings").run();
  db().prepare("DELETE FROM metadata").run();
  db().prepare("DELETE FROM claude_permission_requests").run();
  db().prepare("DELETE FROM claude_runtime_sessions").run();
  initializeStorage();
}

// --- The app's own change log (lib/records, decision 0060): entries and notes, written by the app only ---

const TYPE_APP_LOG_ENTRY = "app_log_entry";
const TYPE_APP_LOG_NOTE = "app_log_note";

/**
 * One entry of the app's change log as the app rendered it. `pending`: rendered, not yet in a commit that rf/integration
 * holds; `written`: in `recordCommit`, which the app moved rf/integration to; `not_landed`: the branch did not move to
 * the commit that held it, so another entry describes that merge when it happens. `head` is where rf/integration was
 * left (the record commit, or the merge when no record commit could be made).
 */
export interface AppLogEntryRecord {
  id: string;
  projectId: string;
  sessionId?: string;
  status: "pending" | "written" | "not_landed" | "database_only";
  rendered: string;
  mergeCommit?: string;
  recordCommit?: string;
  /**
   * The records commit the app itself built for this merge (lib/records/write.ts, `commitFiles`), saved when it was built,
   * whether or not it holds the log: where a project keeps no log file it holds only generated files. Never another
   * commit; the door to main (lib/must-ask/main-door.ts) counts this and `recordCommit` only, never `head`.
   */
  appCommit?: string;
  head?: string;
  /** The notes this merge's commit writes (all its entries), saved on its own entry: once that landed, they never wait again. */
  noteIds?: string[];
  createdAt: string;
  updatedAt: string;
}

/**
 * Facts for the next entry, in the app's own sentences; a note may quote text someone else wrote (a closed record task's
 * change), which the entry then writes as an escaped value like any other.
 */
export interface AppLogNoteRecord {
  id: string;
  projectId: string;
  sessionId?: string;
  text: string;
  /** The entry that wrote it; absent while it waits. */
  entryId?: string;
  createdAt: string;
  updatedAt: string;
}

export function saveAppLogEntry(entry: Omit<AppLogEntryRecord, "createdAt" | "updatedAt">): AppLogEntryRecord {
  const timestamp = new Date().toISOString();
  const existing = getRecord<AppLogEntryRecord>(TYPE_APP_LOG_ENTRY, entry.id);
  const saved: AppLogEntryRecord = { ...entry, createdAt: existing?.createdAt ?? timestamp, updatedAt: timestamp };
  upsertRecord(TYPE_APP_LOG_ENTRY, saved.id, saved);
  return saved;
}

/** Oldest first. */
export function listAppLogEntries(projectId: string): AppLogEntryRecord[] {
  return listRecords<AppLogEntryRecord>(TYPE_APP_LOG_ENTRY)
    .filter((row) => row.projectId === projectId)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function addAppLogNote(input: { projectId: string; sessionId?: string; text: string }): AppLogNoteRecord {
  const timestamp = new Date().toISOString();
  const note: AppLogNoteRecord = { id: `aln-${randomUUID()}`, projectId: input.projectId, ...(input.sessionId ? { sessionId: input.sessionId } : {}), text: input.text, createdAt: timestamp, updatedAt: timestamp };
  upsertRecord(TYPE_APP_LOG_NOTE, note.id, note);
  return note;
}

/** Oldest first; with `waiting`, only the notes no entry has written yet. */
export function listAppLogNotes(projectId: string, options: { waiting?: boolean } = {}): AppLogNoteRecord[] {
  return listRecords<AppLogNoteRecord>(TYPE_APP_LOG_NOTE)
    .filter((row) => row.projectId === projectId && (!options.waiting || !row.entryId))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** With `from`, only notes still marked for that entry change: another merge may have taken a note since. */
export function markAppLogNotes(noteIds: readonly string[], entryId: string | undefined, from?: string): void {
  for (const id of noteIds) {
    const note = getRecord<AppLogNoteRecord>(TYPE_APP_LOG_NOTE, id);
    if (note && (from === undefined || note.entryId === from)) upsertRecord(TYPE_APP_LOG_NOTE, id, { ...note, entryId, updatedAt: new Date().toISOString() });
  }
}

/** Notes marked for entries that never landed wait again, for the next entry. */
export function releaseAppLogNotes(projectId: string, entryIds: readonly string[]): void {
  if (!entryIds.length) return;
  const ids = new Set(entryIds);
  for (const note of listRecords<AppLogNoteRecord>(TYPE_APP_LOG_NOTE).filter((entry) => entry.projectId === projectId && entry.entryId && ids.has(entry.entryId))) {
    upsertRecord(TYPE_APP_LOG_NOTE, note.id, { ...note, entryId: undefined, updatedAt: new Date().toISOString() });
  }
}

// --- The Dashboard's "What the app is doing now" panel (lib/dashboard/now-facts.ts) ---
/** Sessions of one project whose accepted work is in one of these integration states, oldest first. */
export function listSessionsInIntegration(projectId: string, statuses: readonly NonNullable<Session["integrationState"]>["status"][]): Session[] {
  if (!statuses.length) return [];
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'session' AND ${field("projectId")} = ? AND ${field("integrationState.status")} IN (SELECT value FROM json_each(?)) ORDER BY r.created_at, r.id`)
    .all(projectId, JSON.stringify(statuses)) as Row[];
  return rows.map(parseJson<Session>);
}

/** Runs of these projects that are queued or running, and any changed at or after `sinceIso` (the Dashboard's "now" panel). */
export function listPlaybookRunsActiveOrSince(projectIds: readonly string[], sinceIso?: string): PlaybookRun[] {
  if (!projectIds.length) return [];
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'playbook_run' AND ${field("projectId")} IN (SELECT value FROM json_each(?)) AND (${field("status")} IN ('queued', 'running') OR (? IS NOT NULL AND r.updated_at >= ?)) ORDER BY r.created_at, r.id`)
    .all(JSON.stringify(projectIds), sinceIso ?? null, sinceIso ?? null) as Row[];
  return rows.map(parseJson<PlaybookRun>);
}

/** Sessions of these projects whose look back is pending or running, filtered in SQL (`listSessionsAwaitingReflection` reads every session). */
export function listSessionsAwaitingReflectionIn(projectIds: readonly string[]): Session[] {
  if (!projectIds.length) return [];
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'session' AND ${field("projectId")} IN (SELECT value FROM json_each(?)) AND ${field("reflectionStatus")} IN ('pending', 'running') ORDER BY r.created_at, r.id`)
    .all(JSON.stringify(projectIds)) as Row[];
  return rows.map(parseJson<Session>);
}

/**
 * Completed sessions of these projects whose push waits for the app's check or a person's yes, filtered in SQL: those
 * the autopilot's pass looks at again (`retryRefusedPushes`, lib/autonomy/publish-check.ts).
 */
export function listSessionsWithHeldPushIn(projectIds: readonly string[]): Session[] {
  if (!projectIds.length) return [];
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'session' AND ${field("projectId")} IN (SELECT value FROM json_each(?)) AND ${field("status")} = 'completed' AND ${field("branchPush.status")} = 'skipped' AND ${field("branchPush.reason")} IN ('unchecked', 'needs_yes') ORDER BY r.created_at, r.id`)
    .all(JSON.stringify(projectIds)) as Row[];
  return rows.map(parseJson<Session>);
}

/** Every question before a push of this session's work (lib/autonomy/publish-check.ts), open or not, oldest first. */
export function listPublishQuestionsOf(projectId: string, sessionId: string): AttentionItem[] {
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'attention_item' AND ${field("projectId")} = ? AND ${field("decision.action.type")} = 'record_only' AND ${field("decision.action.topic")} = 'publish' AND ${field("decision.action.sessionId")} = ? ORDER BY r.created_at, r.rowid`)
    .all(projectId, sessionId) as Row[];
  return rows.map(parseJson<AttentionItem>);
}

/** Open questions before a push of completed work (lib/autonomy/publish-check.ts) in these projects, oldest first. */
export function listOpenPublishQuestionsIn(projectIds: readonly string[]): AttentionItem[] {
  if (!projectIds.length) return [];
  const rows = db()
    .prepare(`SELECT r.json AS json FROM records r WHERE r.type = 'attention_item' AND ${field("projectId")} IN (SELECT value FROM json_each(?)) AND ${field("status")} = 'open' AND ${field("decision.action.type")} = 'record_only' AND ${field("decision.action.topic")} = 'publish' ORDER BY r.created_at, r.id`)
    .all(JSON.stringify(projectIds)) as Row[];
  return rows.map(parseJson<AttentionItem>);
}
