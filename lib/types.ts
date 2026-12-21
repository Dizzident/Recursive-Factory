export type UserRole = "standard" | "power_user" | "admin";

export interface User {
  id: string;
  username: string;
  email: string;
  passwordHash: string;
  githubUsername?: string;
  role: UserRole;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  githubOrg: string;
  githubRepoName: string;
  parentRepositoryId: string;
  githubInstallationId: string;
  status: "active" | "archived";
  lastActivityAt: string;
  /** "imported" parent repositories already existed on GitHub; the factory must never delete them. */
  repositorySource?: "created" | "imported";
  initializationPrompt?: string;
  initializationSuggestedRepoName?: string;
  initializationAcceptedRepoName?: string;
  initializationRepositoryId?: string;
  initializedAt?: string;
  initializedByUserId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ParentRepositorySubmodule {
  serviceRepositoryId: string;
  name: string;
  path: string;
  githubUrl: string;
}

export interface ParentRepository {
  id: string;
  projectId: string;
  githubOrg: string;
  githubRepoName: string;
  githubRepoId: string;
  githubUrl: string;
  defaultBranch: string;
  agentsMdContent: string;
  claudeMdContent: string;
  submodules: ParentRepositorySubmodule[];
  updatedAt: string;
}

export interface ProjectSettings {
  projectId: string;
  apiKey: string;
  docsSyncEnabled: boolean;
  externalApiAccessEnabled: boolean;
  updatedAt: string;
}

export interface ProjectMember {
  id: string;
  projectId: string;
  userId: string;
}

export interface Session {
  id: string;
  projectId: string;
  userId: string;
  agentId: string;
  type: "user_driven" | "self_reflective" | "improvement" | "security" | "bug_fix";
  status: "pending_input" | "refining" | "approved" | "executing" | "completed" | "failed";
  initialPrompt: string;
  plan: string;
  planSummary?: PlanSummary;
  refinement?: string;
  reflectionData?: string;
  /** Lifecycle of the session-end reflection hook. Absent on legacy records (treat reflectionData as final). */
  reflectionStatus?: "pending" | "running" | "completed" | "failed";
  reflectionError?: string;
  /** Outcome of pushing the session's branch to GitHub when it was completed. */
  branchPush?: SessionBranchPushRecord;
  claudeRuntimeSessionId?: string;
  claudeSessionId?: string;
  claudeAuthMode?: "cli_login" | "api_key" | "unavailable";
  context?: SessionContext;
  logFilePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface PlanSummary {
  createRepos: number;
  modifyFiles: number;
  runTests: number;
}

export interface SessionContext {
  includeParentRepositoryHistory: boolean;
  analyzeDependentServices: boolean;
  fetchLatestDocumentation: boolean;
  enableExternalApiAccess: boolean;
  linkedSessionIds: string[];
  linkedRepositoryIds: string[];
}

export interface Agent {
  id: string;
  name: string;
  description: string;
  systemPrompt: string;
  tools: string[];
  version: string;
  isActive: boolean;
  draft: boolean;
  updatedAt: string;
}

export interface AgentVersionNote {
  id: string;
  agentId: string;
  version: string;
  note: string;
  createdAt: string;
}

export interface ServiceRepository {
  id: string;
  projectId: string;
  parentRepositoryId: string;
  name: string;
  description: string;
  githubRepoId: string;
  githubUrl: string;
  submodulePath: string;
  status: "active" | "deprecated";
  fileCount: number;
  linesOfCode: number;
  lastCommit: string;
  updatedAt: string;
}

export interface ProjectRepository {
  id: string;
  projectId: string;
  repositoryType: "parent" | "module";
  name: string;
  description: string;
  githubOrg: string;
  githubRepoName: string;
  githubRepoId: string;
  githubUrl: string;
  defaultBranch: string;
  submodulePath: string | null;
  status: "active" | "deprecated";
  fileCount: number;
  linesOfCode: number;
  lastCommit: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectCheckout {
  projectId: string;
  projectRootPath: string;
  parentRepositoryPath: string;
  modulePaths: string[];
  submodulePaths: string[];
  generatedAt: string;
}

export interface GithubAuthorization {
  userId: string;
  githubOrg: string;
  accessToken: string;
  scopes: string[];
  connectedAt: string;
}

export interface SessionTouchpoint {
  id: string;
  sessionId: string;
  serviceRepositoryId: string;
  summary: string;
  createdAt: string;
}

export interface DocumentationNode {
  id: string;
  projectId: string;
  serviceRepositoryId?: string;
  title: string;
  path: string;
  content: string;
  isReadOnly: boolean;
  generatedBySessionId: string;
  updatedAt: string;
}

export interface RunningSessionView {
  sessionId: string;
  projectId: string;
  projectName: string;
  agentName: string;
  status: "executing" | "pending";
}

export interface SystemSettings {
  defaultAiModel: string;
  // Backward-compatible alias for sourceCodeRoot.
  storagePath: string;
  sourceCodeRoot: string;
  runtimeDataRoot: string;
  userHomeRoot: string;
  schedulerTimezone: string;
  schedulerEnabled: boolean;
  claudeAutoUpdateEnabled: boolean;
  claudeAutoUpdateSchedule: "daily_midnight";
  /**
   * Claude Code permission mode for execution sessions. "auto" lets Claude Code's classifier approve routine
   * actions and only escalates risky ones to the session UI; "manual" asks the UI for every non-read action.
   */
  sessionPermissionMode: SessionPermissionMode;
  githubAppSettings: string;
  updatedAt: string;
}

export const SESSION_PERMISSION_MODES = ["auto", "manual"] as const;
export type SessionPermissionMode = (typeof SESSION_PERMISSION_MODES)[number];

export interface InvestigationResultItem {
  filePath: string;
  service: string;
  snippet: string;
  githubUrl: string;
  insight?: string;
  line?: number;
}

export interface InvestigationResult {
  query: string;
  scope: "parent_repo" | "all_services";
  summary: string;
  items: InvestigationResultItem[];
  generatedAt: string;
}

export interface Investigation {
  id: string;
  projectId: string;
  userId: string;
  query: string;
  scope: InvestigationResult["scope"];
  status: "running" | "completed" | "failed";
  summary?: string;
  items?: InvestigationResultItem[];
  error?: string;
  /** Machine-readable failure reason, e.g. "auth_unavailable" (drives the sign-in link). */
  errorCode?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ImprovementTask {
  id: string;
  sourceSessionId: string;
  type: "scaffolding_update" | "application_update";
  description: string;
  /** Agent whose prompt the change targets (scaffolding updates). */
  targetAgentId?: string;
  reflectionText: string;
  proposedChange: string;
  /** Set for tasks raised by a playbook run (sourceSessionId is then "playbook-run:<runId>"). */
  projectId?: string;
  sourcePlaybookRunId?: string;
  status: "queued" | "testing" | "approved" | "deployed" | "rejected";
  autoVerified: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RepositoryGeneratedFile {
  id: string;
  projectId: string;
  repositoryId: string;
  path: string;
  content: string;
  source: "initialization";
  generatedAt: string;
}

export interface SessionBranchPushRecord {
  status: "pushed" | "skipped" | "failed";
  branch?: string;
  commits?: number;
  /** Plain-language outcome shown on the session page. */
  message: string;
  at: string;
}

// ---------------------------------------------------------------------------
// Playbooks
// ---------------------------------------------------------------------------

export const PLAYBOOK_CATEGORIES = ["orchestrator", "monitoring", "devops", "improvement", "feature"] as const;
export type PlaybookCategory = (typeof PLAYBOOK_CATEGORIES)[number];

export const PLAYBOOK_COLLECTOR_IDS = [
  "app_logs",
  "sessions",
  "costs",
  "improvement_queue",
  "playbook_runs",
  "deployment"
] as const;
export type PlaybookCollectorId = (typeof PLAYBOOK_COLLECTOR_IDS)[number];

export interface PlaybookTrigger {
  kind: "cron" | "manual";
  /** 5-field cron expression, evaluated in UTC. Required when kind is "cron". */
  cron?: string;
}

export interface PlaybookBudget {
  maxBudgetUsd: number;
  maxTurns: number;
  timeoutMinutes: number;
}

export const PLAYBOOK_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type PlaybookEffort = (typeof PLAYBOOK_EFFORTS)[number];

export interface Playbook {
  id: string;
  name: string;
  description: string;
  category: PlaybookCategory;
  projectId: string;
  enabled: boolean;
  trigger: PlaybookTrigger;
  agentId: string;
  /** Playbook-specific instructions appended after the agent's system prompt. */
  instructions: string;
  /** Prompt with {{variables}}; collector output is available as {{collector_id}} plus {{now}}, {{project_name}}, {{window_hours}}, {{input}}. */
  promptTemplate: string;
  collectors: PlaybookCollectorId[];
  /** Look-back window used by time-based collectors. */
  windowHours: number;
  budget: PlaybookBudget;
  model?: string;
  effort?: PlaybookEffort;
  /** When true the run form asks for a free-text input exposed as {{input}} (e.g. a feature request). */
  requiresInput?: boolean;
  /** Set by the seeder so templates can be recognised (and never re-created after deletion edits). */
  templateKey?: string;
  createdAt: string;
  updatedAt: string;
}

export type PlaybookRunStatus = "queued" | "running" | "completed" | "failed" | "stopped_budget" | "stopped_timeout";

export const PLAYBOOK_FINDING_KINDS = ["attention", "improvement", "info"] as const;
export type PlaybookFindingKind = (typeof PLAYBOOK_FINDING_KINDS)[number];
export type AttentionSeverity = "info" | "warning" | "critical";

export interface PlaybookFinding {
  severity: AttentionSeverity;
  title: string;
  detail: string;
  recommendation: string;
  kind: PlaybookFindingKind;
}

export interface PlaybookReport {
  summary: string;
  health: "ok" | "degraded" | "failing";
  findings: PlaybookFinding[];
}

export interface ClaudeTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

export interface PlaybookRun {
  id: string;
  playbookId: string;
  projectId: string;
  trigger: "schedule" | "manual";
  status: PlaybookRunStatus;
  startedByUserId?: string;
  /** Free-text input given to a manual run. */
  input?: string;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  costUsd?: number;
  usage?: ClaudeTokenUsage;
  report?: PlaybookReport;
  error?: string;
  claudeSessionId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AttentionItem {
  id: string;
  projectId: string;
  severity: AttentionSeverity;
  title: string;
  detail: string;
  recommendation?: string;
  link?: string;
  sourceRunId?: string;
  sourcePlaybookId?: string;
  status: "open" | "acknowledged" | "dismissed";
  acknowledgedByUserId?: string;
  createdAt: string;
  updatedAt: string;
}

/** One Claude spend event; the costs collector aggregates these by day and source. */
export type ClaudeUsageSource = "playbook" | "session" | "plan" | "investigation" | "reflection" | "other";

export interface ClaudeUsageRecord {
  id: string;
  projectId: string;
  source: ClaudeUsageSource;
  costUsd: number;
  usage?: ClaudeTokenUsage;
  refId?: string;
  createdAt: string;
  updatedAt: string;
}
