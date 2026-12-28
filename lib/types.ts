import type { MustAskEffect } from "@/lib/must-ask/effects";
import type { OutcomeComparison } from "@/lib/playbooks/proposals";
export type UserRole = "standard" | "power_user" | "admin";

/**
 * Who an account stands for: a person, the operator (an AI that runs the factory for the project owner) or an in-app
 * delegate. Only a person's account can sign in. No screen or action changes it.
 */
export type AccountKind = "person" | "operator" | "delegate";

/** What a record says about who acted: an account's kind, the app itself, or an id that no account has. */
export type ActorKind = AccountKind | "app" | "unknown";

export interface User {
  id: string;
  username: string;
  email: string;
  passwordHash: string;
  githubUsername?: string;
  role: UserRole;
  kind: AccountKind;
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
  /** How many execution sessions of this project may run at once (each in its own git worktree). Absent = default. */
  maxParallelSessions?: number;
  /** Model and effort of the project's planner and builder. A role without an entry, or an empty one, passes no flag. */
  roleModels?: Partial<Record<ModelRole, RoleModelSetting>>;
  /** The delegate's trial (lib/delegate), off unless `on` is true. It turns on proposals only; nothing turns on answering. */
  delegateTrial?: { on: boolean; updatedAt: string; updatedByUserId: string };
  createdAt: string;
  updatedAt: string;
}

/** The roles that run Claude and are not playbooks. */
export const MODEL_ROLES = ["planner", "builder"] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];

export interface ModelChoice {
  /** Alias or full id for `claude --model`. Absent: Claude Code's own default. */
  model?: string;
  /** For `claude --effort`. Absent: the model's own default. */
  effort?: PlaybookEffort;
}

export interface RoleModelSetting extends ModelChoice {
  updatedAt?: string;
  updatedByUserId?: string;
  /** Claude refused this model: the role starts nothing until a person saves the setting again. */
  refusedAt?: string;
  /** The hold is for repeated failures that point at a settings file, not at the account. */
  refusedBySettings?: true;
  /** Runs in a row that such a file kept from using the model: which ones, and when the last failed. */
  settingsFailures?: { refs: string[]; lastAt: string };
}

/** What a run was started with. */
export interface ModelUse extends ModelChoice {
  /** The model Claude Code said it uses. */
  reported?: string;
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

export interface ReflectionRun {
  /** The requested alias or id; absent for a failure from before runs were recorded. */
  model?: string;
  startedAt: string;
  failed?: true;
}

export interface Session {
  id: string;
  projectId: string;
  userId: string;
  /** Stored by records from before agents were removed; new records carry none. */
  agentId?: string;
  type: "user_driven" | "self_reflective" | "improvement" | "security" | "bug_fix";
  status: "refining" | "approved" | "executing" | "completed" | "failed";
  initialPrompt: string;
  plan: string;
  planSummary?: PlanSummary;
  refinement?: string;
  reflectionData?: string;
  /** Lifecycle of the session-end reflection hook. Absent on legacy records (treat reflectionData as final). */
  reflectionStatus?: "pending" | "running" | "completed" | "failed" | "skipped";
  reflectionError?: string;
  /** A person asked for this reflection (a retry), so the backlog limit does not skip it. */
  reflectionRequestedByPerson?: boolean;
  /** Every reflection run started, oldest first. A retry adds one; none is removed. The last one made any result. */
  reflectionRuns?: ReflectionRun[];
  /** Outcome of pushing the session's branch to GitHub when it was completed. */
  branchPush?: SessionBranchPushRecord;
  /**
   * What the app found, at exactly `commit`, that is out once the branch is pushed (`takesEffectWhenPushed`): written
   * only by the app's own check (`recordPublishCheck`, lib/must-ask/publish.ts), read by every push (`pushSessionWork`).
   */
  publishCheck?: PublishCheck;
  claudeRuntimeSessionId?: string;
  claudeSessionId?: string;
  claudeAuthMode?: "cli_login" | "api_key" | "unavailable";
  /** What the current plan was written with. Absent on plans from before this was recorded. */
  planModel?: ModelUse;
  /** What the agent's latest process was started with: a running process keeps it when the setting changes. */
  agentModel?: ModelUse & { /** When that process started. */ startedAt?: string };
  /** What the agent is doing, kept across restarts so the autopilot can tell finished work from interrupted work. */
  agentTurn?: AgentTurnState;
  /** Set when the autopilot started this session from queued improvement tasks. */
  dispatchedTaskIds?: string[];
  /** Earlier work that looks like one of those tasks: a verify-first note only, never read by a gate (lib/autonomy/prior-work.ts). */
  priorWork?: PriorWorkReference[];
  /** The plan is approved and the autopilot starts the agent as soon as no other session of the project is executing. */
  autoStart?: boolean;
  /** The session's own git worktree (absolute path), set when the agent first starts. Absent on legacy sessions (shared checkout). */
  worktreePath?: string;
  /** Branch the worktree was created from (default: the project's default branch). */
  baseBranch?: string;
  /** The branch the session works on (rf/session-<id> unless the brief names one). */
  branchName?: string;
  /** Parts of the code the session is predicted to touch (parallel sessions avoid overlapping areas). */
  areas?: string[];
  /** The commit the session's branch was created from: its own work is what comes after it. */
  baseCommit?: string;
  /** A manual plan proposal waiting in or running on the plan lane, or how the last one failed (lib/plan-job.ts). */
  planJob?: PlanJob;
  /** The commit the current plan was written against (lib/plan-drift.ts). Absent on older sessions. */
  planCommit?: string;
  /** Why an approved session has not started yet (no free slot, or an area conflict with a running session). */
  waitReason?: string;
  /** When an approved session was first queued to start; cleared once it starts. */
  waitingSince?: string;
  /** When a person was told that it has cost a lot; told once a session. */
  costNoticeAt?: string;
  /**
   * The app closed this plan before it started (status "failed"): it made way for more urgent work after a person said
   * so, or it was too large and was split. Never restarted, and not counted as a failure.
   */
  closedReason?: "gave_way" | "split";
  /** Why a failed session ended, when it was not an error. The stored status stays "failed". */
  endReason?: "rejected" | "stopped";
  /** Builder-instruction versions an owner review accepted on this session, waiting for the session to be completed. */
  instructionCandidates?: InstructionCandidate[];
  /** Where the session's accepted branch is in the integration flow. */
  integrationState?: IntegrationState;
  reviewRecord?: SessionReviewRecord;
  /** The question about finished work whose "accept" completed the session; null when none did. Absent on sessions completed by older code. */
  completedByDecisionId?: string | null;
  /** The `Built:` and `Loosenings:` lists of the latest final report that had them (lib/records/loosenings.ts; redacted). */
  reportedLoosenings?: { turnEndedAt: string; built?: string[]; loosenings: string[] };
  /** Owners' questions for a person that went back to the agent with other owners' requests, until a person is asked. */
  carriedEscalations?: CarriedEscalation[];
  /** The last `npm ci` the app ran in the session's worktree. */
  dependencyInstall?: { outcome: "installed" | "failed"; durationMs: number; at: string };
  context?: SessionContext;
  logFilePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface PlanJob {
  id: string;
  state: "queued" | "running" | "failed";
  requesterId: string;
  /** What the requester typed with the request; kept so the page can show it again. */
  refinement: string;
  queuedAt: string;
  startedAt?: string;
  updatedAt: string;
  error?: string;
  /** The failure was a missing Claude login. */
  authUnavailable?: boolean;
  /** The plan reached its spending cap or turn limit: only a person proposes it again. */
  stoppedAtCap?: boolean;
}

export interface PriorWorkReference {
  /** The queued task that looks done. */
  taskId: string;
  /** "task <id>", "plan line <n>" or "commit <id>". */
  ref: string;
  /** Redacted, capped text of the earlier work. */
  excerpt: string;
}

/** One owner's verdict on a commit, as stored for the day's question (`SessionReviewRecord.ownerViews`). */
export interface OwnerView {
  ownerName: string;
  decision: "approve" | "request_changes" | "escalate" | "unavailable";
  /** The Security owner's view. */
  security?: true;
  /** Its summary of the change, redacted, at most OWNER_VIEW_CHARS characters. */
  summary: string;
  /** Why it did not approve, redacted and as short: its first request, or its recommendation. */
  reason?: string;
  /** The files it looked at. */
  files?: string[];
  /** It judged another commit than this one, or which one could not be told: it did not look at this version. */
  otherCommit?: true;
  /** It was not shown all of the files in its area. */
  notAllShown?: true;
  /** It said a protection gets weaker, or could not tell: a security document weakened, or a loosening the work did not name. */
  weakens?: true;
}

/** The commit a finished-work review judged: its tree, and the commit the diff was measured from. */
export interface JudgedChange {
  commit: string;
  tree: string;
  from: string;
}

/**
 * What was approved for a session's finished work. Written and read by the server only; the integration review is skipped
 * only when the merged tree matches it (lib/integration-review.ts). No record, or no tree, means review again.
 */
export interface SessionReviewRecord extends JudgedChange {
  /** Every owner the finished-work review asked approved exactly this commit; `ownerIds` names them. */
  ownersApproved: boolean;
  ownerIds: string[];
  /**
   * How the owners' reviews were made (`REVIEW_METHOD`, lib/playbooks/review-reuse.ts). Where it is not this version's, or
   * absent (stored by older code), no owner's approval here spares that owner at the merge.
   */
  method?: number;
  /** The owners that approved exactly this commit and saw all of it, also where another owner did not approve. */
  approvedBy?: string[];
  /**
   * What each owner that judged exactly this commit said, for the day's question (decision 0066): model output about an
   * agent's work, redacted and cut short when stored, shown only as a quotation. Absent in records of older code.
   */
  ownerViews?: OwnerView[];
  /**
   * A person answered "accept" on the finished-work decision while the branch was still at `commit`. Older records say so
   * for any account: read it through `acceptedBy` (lib/autonomy/who-accepted.ts).
   */
  personAccepted: boolean;
  /** The same, by the operator's account: it overrides only what `ownersOperatorAnswered` (same file) says, and is never a person's acceptance. */
  operatorAccepted?: boolean;
  /** This commit is being reviewed again and that review has not been concluded: until then the record spares no owner at the merge. */
  recheck?: true;
  /**
   * It was accepted while this commit was being reviewed again, and that review found nothing the accepted question did not
   * show: at the merge the acceptance spares the owners only when no protected file is changed.
   */
  acceptedDuringRecheck?: true;
}

/**
 * What an owner said that a person has not been shown yet: it asked for a person, or could not review, while another
 * owner's request sent the work back, or it said so (or asked for changes) while a person answered an earlier question
 * (lib/autonomy/carried-escalations.ts). Written by the server only.
 */
export interface CarriedEscalation {
  id: string;
  ownerId: string;
  ownerName: string;
  /**
   * `unavailable`: the review did not run or did not count. `request`: it asked for changes that nobody was shown. Both are
   * settled when that owner reviews a later round, unless `needsPerson`.
   */
  kind: "escalate" | "unavailable" | "request";
  /** Redacted: what the owner said, with its recommendation. */
  text: string;
  /** The commit that review was about, when it could be told. */
  commit?: string;
  /** Only a person's answer settles it. Only ever added. An `escalate` with neither mark, from older code, counts as this one (`pointNeedsPerson`). */
  needsPerson?: true;
  /**
   * The owner itself called its question ordinary, with no loosening and no hard stop, and was shown everything: the
   * operator may answer it. A mark under the older name `ownQuestion` was given for less, and is not read.
   */
  calledOrdinary?: true;
  at: string;
}

/** One thing an owner said that is not an approval, as a question shows it. */
export type ReviewPoint = Pick<CarriedEscalation, "ownerId" | "ownerName" | "kind" | "text" | "commit" | "needsPerson" | "calledOrdinary">;

/** What the owners said about exactly one merge: the commit combined (its second parent) and the merge's tree (decision 0066). */
export interface MergeOwners {
  commit: string;
  tree: string;
  /**
   * The commit of rf/integration it was combined with (the merge's first parent): the change the owners were shown starts
   * there. An approval stored without it, by older code, is not reused.
   */
  base?: string;
  /**
   * One of three, never two at once: every owner asked approved exactly this and saw all of it; their review ran and not
   * all of them approved; or it could not run (budget, login, an error). Only "approved" lets their review be reused.
   */
  verdict: "approved" | "not_approved" | "not_run";
  views: OwnerView[];
}

export interface IntegrationState {
  status: "queued" | "merging" | "merged" | "conflict" | "checks_failed" | "changes_requested" | "awaiting_review" | "escalated";
  /** What the owners' integration review last asked for (redacted); later reviews are shown it, until the merge. */
  reviewRequests?: string[];
  /** The work was held or sent back: it is accepted by a person, never automatically, and no earlier approval skips its merge review. */
  personMustAccept?: boolean;
  /**
   * A person kept the work out, or it could not be sent back to the agent: it is held, whatever owners answer on a retry,
   * until it is accepted again as finished work, by a person (`mayReaccept`, lib/must-ask/gate.ts).
   */
  reacceptanceRequired?: boolean;
  /** How often a merge of this session was held; absent on work held before this was counted. Never starts again. */
  holds?: number;
  /** The owners who did not approve when it was held. Kept for the record; only a person's acceptance lifts a hold. */
  objectedOwnerIds?: string[];
  /** `awaiting_review`: the merged tree the open decision is about. */
  heldTree?: string;
  /**
   * `awaiting_review`: what on the owner's must-ask list would take effect at this merge, with no person's yes, and every
   * other reason the merge is held for a person (`holdReason`, lib/must-ask/hold-reasons.ts). Asked in the day's one
   * question about work that waits (lib/must-ask/main-door.ts, decision 0062); the merge waits for that answer.
   * Counts only while `tree` is `heldTree`: a later hold of another kind leaves it behind. `commit`: the commit combined
   * (the merge's second parent, absent in holds of older code); a yes counts for exactly this commit and tree, once
   * (lib/must-ask/spent.ts), and the hold is cleared when the work is merged. `owners`: their review of exactly this.
   */
  /**
   * The work contains another session's held commit, which waits for a person (decision 0066, "Held work carried in by
   * other work"): it is not combined or reviewed meanwhile, and goes on once that work is combined or allowed, or once a
   * person said no to it or its session ended (`releaseWaiting`, lib/integration.ts).
   */
  waitsFor?: { sessionId: string; commit?: string; what: string[]; /** This session's own commit that contains it. */ in: string };
  /** A hold of older code without its commit was queued once so that the hold gets it (decision 0066). */
  requeuedForCommit?: boolean;
  /**
   * The commit of the session's latest merge try, as read once (`integrateOne`): the work that waits when that try held
   * it, kept it out or sent it back (decision 0066, `waitingWork`, lib/must-ask/main-door.ts).
   */
  triedCommit?: string;
  /**
   * A person said no to this work (kept it out, sent it back), and the app carried it out (lib/must-ask/held-noes.ts): when
   * last, and every commit they said no to. Each keeps counting at the door until the work is accepted again. Absent on
   * records of older code. `keepOut`: the last no was "Keep it out": no agent is started for the session any more
   * (`startAgentInBackground`, lib/claude/background-runtime.ts) until a person accepts the work again.
   */
  personNo?: { at: string; commits: string[]; keepOut?: true };
  /**
   * For a record of older code that stored no commit of the waiting work: the tip of the session's branch, taken once the
   * first time the app looked at it (`waitingCommits`, lib/must-ask/main-door.ts); absent `commit`: there was no branch
   * then, and the record stops nothing. The branch no longer matters after that.
   */
  recordedTip?: { at: string; commit?: string };
  /**
   * The app's undo took this session's merge out of rf/integration again, because it brought in work a person said no to
   * (decision 0066, "One rule for every no"): when, whose work, and the task that does this work again without it.
   */
  takenOut?: { at: string; refused: { sessionId: string; commit: string }; taskId?: string };
  mustAskHeld?: {
    tree: string;
    effects: MustAskEffect[];
    commit?: string;
    /** The commit of rf/integration the work was combined with for this hold (the merge's first parent). */
    base?: string;
    owners?: MergeOwners;
    /** A person allowed an earlier version of this work (`day`), and that yes did not carry into this one: why, in plain words. */
    earlier?: { day: string; different: string[] };
  };
  /**
   * When the work was first held for the person (`first`, kept until it is merged, whatever its commit), and when its
   * present commit was first held (`since`): the owners' two days count from that, whatever the merge result does.
   */
  heldSince?: { first: string; commit: string; since: string };
  /**
   * The id of the session's current try at being combined, new each time it starts merging; saved with the move of
   * rf/integration it leads to (lib/integration.ts, `MergeIntent`), so that a stop is finished only for that very try.
   */
  attemptId?: string;
  /**
   * Held because the app could not check everything about the merge: failures in a row, and whether the person was told.
   * `afterReview`: instead, the same commit and result failed after the owners approved it (`mergeOwners`), as when its
   * checkout or the look at the git settings after the checks failed; the session stays queued and waits between tries.
   */
  unchecked?: { failures: number; noticed?: true; afterReview?: true };
  /** The day's questions whose yes carried this session's commit into a merge with another result: each counts for one merge (lib/must-ask/spent.ts). */
  carriedYes?: string[];
  /** Old-format questions about this session's hold that were queued again once, ever (`requeueOldHolds`, lib/integration.ts). */
  requeuedQuestions?: string[];
  /**
   * What the owners said about exactly the merge that was made, for the day's question (decision 0066). Stored already
   * when their review approved a merge, before the checks: a later try of the same commit and result is not reviewed again.
   */
  mergeOwners?: MergeOwners;
  /** Merge attempts that were sent back to the session (conflict or failing checks). */
  attempts: number;
  /** A person retried the integration after an escalation: later hand-backs are held to the spend budget. */
  retried?: boolean;
  queuedAt: string;
  updatedAt: string;
  /** Plain-language detail: what conflicted or which check failed. */
  message?: string;
  /** Commit on rf/integration after a clean merge. Absent where the app combined nothing and no merge of this work was found. */
  mergedCommit?: string;
  /**
   * Set with `mergedCommit` when the session is recorded as merged: true where the app made that merge itself, false where
   * it found the work in rf/integration already and `mergedCommit` is the commit that brought it in (`broughtInBy`). Only a
   * merge with true counts at the door to main as made by the app (lib/must-ask/main-door.ts); records from before it have
   * none, and count as not made by the app.
   */
  mergeMadeByApp?: boolean;
  /**
   * The merges the app made for this session (`mergedCommit` of a `merged` state with `mergeMadeByApp`) before it was queued or combined again,
   * oldest first: the door to main still counts them as made by the app (lib/must-ask/main-door.ts), since they stay on
   * rf/integration after the session's state moved on.
   */
  earlierMerges?: string[];
  /** Held work the app found in rf/integration already: the commit a person accepted, which is not always the one `mergedCommit` brought in. */
  acceptedCommit?: string;
  /** A person stated that this commit was merged by hand, when the app could not tell. The statement is all there is. */
  mergedByHand?: { commit: string; integration: string; statedByUserId: string; statedAt: string; decisionId: string };
  /** The rf/integration commit named in the last hand-back message; the finished branch must contain it while it is still on rf/integration. */
  integrationCommit?: string;
  /** Files a trial merge at that commit reports as conflicting (cleaned, capped); absent when not looked for or unknown. */
  conflictFiles?: string[];
  conflictFilesOmitted?: number;
}

/** The project's integration branch (rf/integration): what has been merged into it and whether it can go to the default branch. */
export interface IntegrationBranchState {
  branch: string;
  /** "empty": nothing merged; "merging": a merge or its checks are running; "ready": merged and passing; "attention": needs a person. */
  status: "empty" | "merging" | "ready" | "attention";
  mergedSessionIds: string[];
  queuedSessionIds: string[];
  head?: string;
  note?: string;
  updatedAt: string;
}

export interface AgentTurnState {
  /** New for every turn, and again when an ended session is opened again: what was started for the turn before no longer counts. */
  id?: string;
  state: "working" | "idle";
  /** When the last turn ended (state "idle"). */
  endedAt?: string;
  /** "success" or the CLI's error subtype of the last result. */
  subtype?: string;
  /** The turn ended by itself while the session was executing, so its work is looked at. Absent on older turns. */
  finished?: true;
  /** The agent's final message of its last turn (truncated; a request for a person in the part cut off is kept before it). */
  lastText?: string;
  /** The end of the same message, redacted before it was cut. What reviewers are shown; absent on older turns. */
  replyText?: string;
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

export interface SystemSettings {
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
  /** Share of completions (0-1) that may show the "How is this going?" prompt. */
  feedbackSampleRate: number;
  /** Minimum minutes between two feedback prompts for the same user. */
  feedbackCooldownMinutes: number;
  /** Execution sessions that may run at once across all projects (they share one Claude subscription). */
  globalMaxParallelSessions: number;
  /** Claude background jobs (reflections, playbook runs, investigations) that may run at once. */
  backgroundJobCap: number;
  /** Plan proposals for dispatched sessions that may run at once, outside the background job cap. */
  planLaneSize: number;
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

export interface AskPlanApproval {
  /** Why the larger plan had to ask. */
  reasons: string[];
  /** What the owners said about that plan, for the question and for the next planner. */
  concerns?: string[];
}

export interface ImprovementTask {
  id: string;
  sourceSessionId: string;
  type: "scaffolding_update" | "application_update" | "playbook_update" | "documentation_update";
  description: string;
  /** Approved by the playbook that owns the area (owner playbooks); the dispatcher needs no further approval. */
  ownerApproved?: boolean;
  ownerPlaybookId?: string;
  /** Free labels, e.g. "security". */
  labels?: string[];
  /** For "documentation_update": the owner's proposed change to its own documents. */
  docChange?: ProposedDocChange;
  /** Agent whose prompt the change targets (scaffolding updates). */
  targetAgentId?: string;
  reflectionText: string;
  proposedChange: string;
  /** Set for tasks raised by a playbook run (sourceSessionId is then "playbook-run:<runId>"). */
  projectId?: string;
  sourcePlaybookRunId?: string;
  /** Set for "playbook_update" tasks: the structured proposal this task applies when approved. */
  proposalId?: string;
  /** Set by a workflow that needs the task ahead of others (an incident fix); otherwise the proposal grade ranks it. */
  priority?: number;
  /**
   * Autopilot dispatch state: the session working on it, failed attempts, and whether it declined or blocked.
   * "planning": a dispatcher pass or an approved decision chose it, and it is being planned outside the dispatch lock
   * (lib/autonomy/dispatcher.ts); cleared once its session exists or the planning ends.
   */
  dispatchSessionId?: string;
  dispatchAttempts?: number;
  dispatchState?: "declined" | "blocked" | "planning";
  /** The dispatcher leaves the task alone until this time (rejected plan, budget "not now", backoff after a failure). */
  holdUntil?: string;
  holdReason?: "rejected_plan" | "spend" | "failure" | "gave_way";
  /** Equals `holdUntil` while the current hold follows a planning timeout; any later hold has another time. */
  planTimeoutHoldUntil?: string;
  /** A plan for this task must ask a person, because the larger plan it was split from had to. */
  askPlanApproval?: AskPlanApproval;
  /** Never batched with other tasks: it was split out of a plan that changed too many areas or cost too much. */
  planAlone?: boolean;
  /**
   * Design first (lib/autonomy/design-first.ts): the session writes a design record with slices instead of code; when
   * that record is merged, each slice becomes its own task. Also set by the label "design-first".
   */
  designFirst?: boolean;
  /** For a slice task: the merged design record it builds part of, and the earlier slices the answer to a question let it go on without. */
  design?: { record: string; fromTaskId: string; slice: number; title: string; goOnWithout?: SkippedSlice[] };
  /** For a design-first task whose design was accepted: the slice tasks created once it was merged, and in `problem` why none, or some, were not. */
  designSlices?: { taskIds: string[]; record?: string; problem?: string; at: string };
  /** When a waiting plan for this task made way for more urgent work. */
  gaveWayAt?: string;
  /** Why the task is waiting in the queue again; cleared when it is planned. */
  requeuedAfter?: "gave_way" | "split" | "plan_cap";
  /** A person allowed going over the budget once for this task; cleared when a session is created for it. */
  spendApprovedAt?: string;
  /**
   * A question about starting this task was approved. `text` identifies what the task asked for then, `by` the kind of
   * account that answered and `policy` the project's policy at the answer; `unused` until a plan is started on it, and
   * again when that plan is split into its tasks (lib/autonomy/start-approval.ts).
   */
  startApproval?: { text: string; by?: ActorKind; policy?: string; unused?: true };
  /** What the owners still asked for when a plan for this task ran out of revisions; the next plan's brief carries it. */
  ownerNotes?: string[];
  /** How many plans for this task the owners sent back after their revisions ran out; at the limit a person is asked. */
  ownerReplans?: number;
  /** Queue triage (lib/autonomy/queue-triage.ts): rejected as a duplicate of this older task, which carries the work. */
  mergedIntoTaskId?: string;
  /** A person closed it as already fixed by this deployed task. */
  closedAsFixedByTaskId?: string;
  /** Probably already fixed by this task: not dispatched until a person answers the close_task decision. */
  suspectedFixedByTaskId?: string;
  /** A person kept or requeued it: triage leaves it alone. */
  triageKept?: boolean;
  /** The dispatcher always asks a person before starting this task, whatever its approval or priority. */
  askBeforeStart?: AskBeforeStart;
  /** "<workflow run id>:<item>" of the owners' review that created it, so a restart does not create it twice. */
  reviewKey?: string;
  status: "queued" | "testing" | "approved" | "deployed" | "rejected";
  autoVerified: boolean;
  createdAt: string;
  updatedAt: string;
}

/** An earlier slice of a design that will not be merged, and why: a person's go-ahead covers that state only. */
export interface SkippedSlice {
  slice: number;
  why: string;
}

export interface AskBeforeStart {
  reason: string;
  /** Hard-stop categories found when the task was created. */
  categories: string[];
  /** A person's chat message reached the run that wrote this task: its text is left out of later owner prompts. */
  personInfluenced?: boolean;
}

/** One message of a project's owners' chat (lib/owners-chat.ts). It persists across workflow runs. */
export interface OwnersChatMessage {
  id: string;
  projectId: string;
  /** Order within the project. */
  seq: number;
  /** The workflow run or playbook run that posted it. */
  runId?: string;
  runKind?: "workflow" | "playbook";
  authorType: "owner" | "person" | "app";
  authorName: string;
  userId?: string;
  playbookId?: string;
  /** Written by a run that read a person's message: its text is not repeated to later runs. */
  personInfluenced: boolean;
  text: string;
  /** Tasks this message created or changed, or comments on. */
  taskIds?: string[];
  createdAt: string;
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

/** Files under `.github` and CODEOWNERS that a filtered review push left out (lib/git-protected-paths.ts). */
export interface HeldFiles {
  /** Cleaned, redacted and capped names, for display. */
  names: string[];
  omitted: number;
  /** For comparing with the default branch later: a hash of each path, and its `mode id` or `absent`. */
  entries: { path: string; value: string }[];
  /** The commit the branch and the default branch shared when this was computed. */
  since: string;
  /** More files than `entries` can hold: they are never taken as applied. */
  incomplete?: boolean;
  /** The branch that holds the only full copy. */
  branch?: string;
  /** What pushes of the session's other branches held back and have not replaced. */
  earlier?: HeldFiles[];
}

/** The app's check of a session's work before its branch is pushed (lib/must-ask/publish.ts). */
export interface PublishCheck {
  /** The commit checked; a push counts it only while the branch is at exactly this commit. */
  commit: string;
  /** The commit it was measured from. */
  from: string;
  /** Everything found that a push publishes, before any yes: a push needs a person's yes to each for this commit. */
  effects: MustAskEffect[];
  at: string;
}

export interface SessionBranchPushRecord {
  status: "pushed" | "skipped" | "failed";
  /**
   * Why nothing was pushed (status "skipped"): lets the app tell "nothing to publish" from "try again later".
   * `unchecked`: the app had not checked this version yet; it checks it on its next pass. `needs_yes`: it holds something
   * a person decides before it is published, asked in a question of its own. `kept`: a person answered "Keep it
   * unpublished"; nothing pushes it until someone presses "Push branch" again.
   */
  reason?: "no_github_connection" | "nothing_to_push" | "detached_head" | "held_only" | "unchecked" | "needs_yes" | "kept";
  /** How often in a row the app's pass could not tell which commit to check (`retryRefusedPushes`). */
  tries?: number;
  /** Who asked for it to be published: the app pushes for them once the check passes. */
  actorUserId?: string;
  branch?: string;
  commits?: number;
  /** Files a person still has to apply to the default branch; the session's own checkout is kept for them. */
  held?: HeldFiles;
  /** Plain-language outcome shown on the session page. */
  message: string;
  at: string;
}

// ---------------------------------------------------------------------------
// Playbooks
// ---------------------------------------------------------------------------

export const PLAYBOOK_CATEGORIES = ["orchestrator", "monitoring", "devops", "improvement", "feature", "meta"] as const;
export type PlaybookCategory = (typeof PLAYBOOK_CATEGORIES)[number];

export const PLAYBOOK_COLLECTOR_IDS = [
  "owned_documents",
  "app_logs",
  "sessions",
  "costs",
  "improvement_queue",
  "playbook_runs",
  "deployment",
  "playbook_review",
  "feedback",
  "npm_audit",
  "secrets_scan",
  "authz_scan",
  "container_config",
  "isolation_check",
  "claude_permissions",
  "host_safety",
  "quality_signals"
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

export type PlaybookReviewTargets =
  | { mode: "all" }
  | { mode: "category"; category: PlaybookCategory }
  | { mode: "ids"; ids: string[] };

export interface Playbook {
  id: string;
  name: string;
  description: string;
  category: PlaybookCategory;
  projectId: string;
  enabled: boolean;
  trigger: PlaybookTrigger;
  /** As on Session: new records carry none. */
  agentId?: string;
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
  /** Which playbooks the playbook_review collector looks at (default: all playbooks of the project). */
  reviewTargets?: PlaybookReviewTargets;
  /** Adds the best "good" reference example to the prompt as {{reference_example}} (off by default). */
  includeReferenceExample?: boolean;
  /** Owner playbook: owns repository paths, can be consulted and reviews changes in its area. */
  owner?: boolean;
  /** Glob patterns (CODEOWNERS style) of repository paths this playbook owns. No two playbooks of a project may own the same path. */
  ownedPaths?: string[];
  /** Glob patterns of paths this playbook must review when work changes them. */
  reviewPaths?: string[];
  /** Owner playbooks: the workflow steps this owner gives instructions to. Absent on an owner means both. */
  supervises?: SupervisedStep[];
  /** The owner's accepted builder instructions (lib/playbooks/builder-instructions.ts). Set only by accepted work. */
  builderInstructions?: AcceptedInstructions;
  /** Set by the seeder so templates can be recognised (and never re-created after deletion edits). */
  templateKey?: string;
  createdAt: string;
  updatedAt: string;
}

/** Steps a supervising playbook instructs. Open to more (a later Quality Manager). */
export const SUPERVISED_STEPS = ["plan", "build"] as const;
export type SupervisedStep = (typeof SUPERVISED_STEPS)[number];

/** Which version of an owner's builder-instructions file is in force. */
export interface AcceptedInstructions {
  path: string;
  /** The git blob the owner reviewed; the only text read for rules. Absent once an accepted change deleted the file. */
  blobId?: string;
  /** The app's own copy, only to compare a new version with (so deleting the object cannot hide what is removed). */
  content?: string;
  acceptedAt: string;
  /** When the first version was accepted (the digest compares before and after this). */
  firstAcceptedAt: string;
  sessionId: string;
}

/** A version of an instructions file that an owner review accepted and that takes effect when its session is completed. */
export interface InstructionCandidate {
  ownerId: string;
  path: string;
  /** The commit the owner reviewed. */
  commit: string;
  /** Absent when the change deletes the file. */
  blobId?: string;
  /** What was in force when it was reviewed: it is not activated once that has changed. */
  previousBlobId?: string;
  needsPerson: boolean;
  /** The added (`+`) and removed (`-`) rule lines, redacted, and why a person is needed. */
  lines: string[];
  reasons: string[];
  createdAt: string;
}

export interface InstructionOccurrence {
  sessionId: string;
  kind: "plan" | "work";
  /** Redacted, capped excerpt of the change the owner asked for. */
  reason: string;
  at: string;
}

/** A standing rule an owner proposed after asking for changes. It becomes a documentation task once it recurs. */
export interface InstructionProposal {
  id: string;
  projectId: string;
  ownerPlaybookId: string;
  rule: string;
  when: string;
  why: string;
  occurrences: InstructionOccurrence[];
  status: "open" | "queued" | "applied";
  markedRecurring?: boolean;
  /** A report concerned something Security reviews, judged on its reason before any cut. Never unset. */
  concernsSecurity?: boolean;
  taskId?: string;
  createdAt: string;
  updatedAt: string;
}

/** What an owner may add to a `request_changes` verdict. */
export interface InstructionProposalInput {
  rule: string;
  when?: string;
  why?: string;
  sameAs?: string;
  recurring?: boolean;
}

export type PlaybookRunStatus = "queued" | "running" | "completed" | "failed" | "stopped_budget" | "stopped_timeout";

export const PLAYBOOK_FINDING_KINDS = ["attention", "improvement", "info"] as const;
export type PlaybookFindingKind = (typeof PLAYBOOK_FINDING_KINDS)[number];
export type AttentionSeverity = "info" | "warning" | "critical";

export interface PlaybookFinding {
  severity: AttentionSeverity;
  /** The report rated it "high", which `severity` cannot say (an owner's then says "warning"), or an owner gave no rating that can be read (`severity` then says "info"). */
  high?: true;
  title: string;
  detail: string;
  recommendation: string;
  kind: PlaybookFindingKind;
  /** The notice the report says this is the same condition as. A claim: `lib/notices/findings.ts` decides. */
  sameNotice?: string;
}

export const GRADE_CRITERIA = ["groundedness", "actionability", "signalToNoise", "completeness", "costEfficiency"] as const;
export type GradeCriterion = (typeof GRADE_CRITERIA)[number];

/** Rubric grade of one run: five 1-5 scores, an overall 1-5 score and a one-line justification. */
export interface RunGrade {
  scores: Record<GradeCriterion, number>;
  overall: number;
  justification: string;
  /** "reviewer:<reviewerRunId>" or "user:<userId>". A human grade replaces the reviewer's. */
  gradedBy: string;
  gradedAt: string;
}

export const PROPOSAL_CHANGE_FIELDS = ["promptTemplate", "instructions", "budget", "schedule", "model", "effort", "collectors"] as const;
export type ProposalChangeField = (typeof PROPOSAL_CHANGE_FIELDS)[number];

/** A reviewer's proposal for one playbook: one field and its full new value. */
export type PlaybookChange =
  | { field: "promptTemplate" | "instructions"; value: string }
  | { field: "budget"; value: PlaybookBudget }
  | { field: "schedule"; value: PlaybookTrigger }
  | { field: "model"; value: string | null }
  | { field: "effort"; value: PlaybookEffort | null }
  | { field: "collectors"; value: PlaybookCollectorId[] };

export interface ProposalGrade {
  impact: number;
  evidence: number;
  risk: number;
  effort: number;
  /** Derived: higher impact and evidence raise it, higher risk and effort lower it. */
  priority: number;
}

export interface ReportedRunGrade {
  runId: string;
  scores: Record<GradeCriterion, number>;
  overall: number;
  justification: string;
}

export interface ReportedProposal {
  playbookId: string;
  change: PlaybookChange;
  rationale: string;
  impact: number;
  evidence: number;
  risk: number;
  effort: number;
}

export interface ReportedTriageItem {
  feedbackId: string;
  theme: string;
  concerns: string;
}

export interface PlaybookReport {
  summary: string;
  health: "ok" | "degraded" | "failing";
  findings: PlaybookFinding[];
  /** Playbook Reviewer only. */
  grades?: ReportedRunGrade[];
  proposals?: ReportedProposal[];
  /** Feedback Triage only. */
  triage?: ReportedTriageItem[];
  /** Owner playbooks: a change to their own documents (applied as an owner-approved documentation task). */
  proposedDocChange?: ProposedDocChange;
  /** Team Manager only: the policy proposals on record and whether each is decided. A record; nothing acts on it. */
  policy?: Array<{ kind: string; title: string; taskId: string; state: string }>;
}

export interface ClaudeTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
}

/** A change to the owner's own documents: per file either the full new content or a unified diff. */
export interface ProposedDocChange {
  files: Array<{ path: string; content?: string; unifiedDiff?: string }>;
  reason: string;
}

export interface ConsultAsker {
  type: "user" | "dispatcher" | "planner" | "playbook" | "system";
  id?: string;
}

export interface ConsultAnswer {
  answer: string;
  sources: Array<{ kind: "document" | "code"; path: string }>;
  confidence: "low" | "medium" | "high";
  proposedDocChange?: ProposedDocChange;
}

/**
 * An owner's finding on one hard stop the keyword check found in a plan: does the plan only mention the thing (to guard,
 * test, document or keep it out) or does it do it? Only a Security owner's "mentions_only" can clear a stop (`lib/autonomy/policy.ts`).
 */
export interface HardStopFinding {
  /** A `HardStopCategory` (kept as a string here; `lib/types.ts` does not import the policy). */
  category: string;
  /**
   * `acts`: the plan does it. `tightens`: it does it, but only makes things stricter (nothing becomes allowed that was not,
   * no credential value is read, printed, stored or moved, nobody gains access). `mentions_only`: it only names it.
   */
  finding: "mentions_only" | "tightens" | "acts";
  /** Why, quoting the plan: shown in the audit list and the digest. */
  reason: string;
}

/** An owner's judgment of what a change does to one place that decides when a person is asked (lib/must-ask/settle.ts). */
export interface PlaceVerdict {
  /** `path#name`, as the app listed it. */
  place: string;
  verdict: "stricter" | "changes_no_decision" | "other";
  reason: string;
}

export type OwnerVerdict = (
  | { decision: "approve"; summary: string }
  /** `reversal`: the parser found the words that mark a request reversing an earlier one (lib/playbooks/owner-run.ts). */
  /** `moreReasons`: the reasons past the number that is sent back; a person is shown them too. */
  | { decision: "request_changes"; summary: string; reasons: string[]; moreReasons?: string[]; instructionProposal?: InstructionProposalInput; reversal?: boolean }
  | { decision: "escalate"; summary: string; recommendation: string }
) & { hardStops?: HardStopFinding[]; /** Security's verdicts on changed security documents. */ weakeningVerdicts?: Array<{ file: string; verdict: "weakens" | "does_not_weaken" | "cannot_judge"; reason: string; changeLog?: "none_or_not_built" | "accepted" | "new_loosening" | "cannot_tell"; acceptedDecision?: string }>; /** Security's comparison of the diff with the loosenings the session named: those it found unnamed (absent: not given). */ unnamedLoosenings?: Array<{ what: string; exploitable: "yes" | "no" | "unsure" }>; /** Security's answer on what changed since a person accepted an earlier commit. */ sinceAcceptance?: { verdict: "no_new_weakening" | "new_weakening" | "cannot_judge"; reason: string }; /** Verdicts on changed approval rules, when the material lists some. */ placeVerdicts?: PlaceVerdict[]; /** A cross-area concern for the owners' chat; never changes the verdict. */ ownersChat?: string; /** What it said its question to a person is, read strictly (`parseQuestion`, lib/playbooks/owner-run.ts). */ question?: OwnerQuestion };

/**
 * `ordinary`: the owner itself called its question ordinary and listed no hard stop, and no words of it name one.
 * `loosening`: what it listed as made weaker: nothing, only what it calls harmless, or more than that, which includes an
 * answer that cannot be read. An approval or a request for changes without the field at all says nothing.
 * `namesStop`: it listed a hard stop, or that list cannot be read.
 */
export interface OwnerQuestion {
  ordinary: boolean;
  loosening: "none" | "harmless" | "some";
  namesStop?: true;
}

export interface OwnerRunRecord {
  kind: "consult" | "review" | "plan_review" | "joint_review" | "joint_reply" | "joint_chair";
  /** The question (consult) or what was reviewed (session id, plan). */
  question?: string;
  asker?: ConsultAsker;
  answer?: ConsultAnswer;
  verdict?: OwnerVerdict;
  sessionId?: string;
  files?: string[];
  documentationTaskId?: string;
  /** Proposed document paths dropped because they are outside the owner's ownedPaths. */
  rejectedPaths?: string[];
}

export interface PlaybookRun {
  id: string;
  playbookId: string;
  projectId: string;
  /** Owner one-shots (consult, review) carry their question and outcome here instead of a report. */
  owner?: OwnerRunRecord;
  trigger: "schedule" | "manual" | "event";
  status: PlaybookRunStatus;
  startedByUserId?: string;
  /** Free-text input given to a manual run. */
  input?: string;
  /** Set for runs a workflow step started: "<runId>:<stepId>:<round>", and the thread it was given. */
  workflowKey?: string;
  workflowContext?: string;
  queuedAt: string;
  startedAt?: string;
  finishedAt?: string;
  costUsd?: number;
  usage?: ClaudeTokenUsage;
  report?: PlaybookReport;
  error?: string;
  claudeSessionId?: string;
  /** Playbook version the run executed with. */
  versionNumber?: number;
  /** Turns the CLI reported (objective signal). */
  turnsUsed?: number;
  grade?: RunGrade;
  createdAt: string;
  updatedAt: string;
  /** The run made no Claude call (Team Manager): it costs nothing and counts for no review. */
  noModelCall?: boolean;
}

/** The editable configuration of a playbook, as captured by each version. */
export interface PlaybookConfigSnapshot {
  instructions: string;
  promptTemplate: string;
  budget: PlaybookBudget;
  trigger: PlaybookTrigger;
  model?: string;
  effort?: PlaybookEffort;
  collectors: PlaybookCollectorId[];
  windowHours: number;
  reviewTargets?: PlaybookReviewTargets;
  includeReferenceExample?: boolean;
}

export interface PlaybookVersion {
  id: string;
  playbookId: string;
  number: number;
  config: PlaybookConfigSnapshot;
  note: string;
  /** A user id, "proposal:<id>" for an approved reviewer proposal, or "system" (seed and migration). */
  author: string;
  createdAt: string;
}

// --- Developer profile (lib/developer-profile.ts) ---

export type DeveloperRuleMode = "report" | "enforce";
/** What happens to a changed file that matches no language of the profile. */
export type UnmatchedFileMode = "note" | DeveloperRuleMode;
/** The checks the app already runs on finished work; a rule may name one. Never a command. */
export type DeveloperRuleCheck = "typecheck" | "test" | "lint";

export interface DeveloperRule {
  text: string;
  mode: DeveloperRuleMode;
  check?: DeveloperRuleCheck;
}

export interface DeveloperLanguage {
  name: string;
  /** File names only: `*.ts` (an extension) or an exact name such as `Dockerfile`. */
  patterns: string[];
  rules: DeveloperRule[];
}

export interface DeveloperProfileContent {
  languages: DeveloperLanguage[];
  unmatched: UnmatchedFileMode;
}

/** One per project; its id is the project id. */
export interface DeveloperProfile extends DeveloperProfileContent {
  id: string;
  projectId: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface DeveloperProfileVersion {
  id: string;
  projectId: string;
  number: number;
  content: DeveloperProfileContent;
  note: string;
  /** The user id of the person who saved it. */
  author: string;
  /** How this version is looser than the one before; empty when it is not. */
  loosened: string[];
  createdAt: string;
}

export type ProposalStatus = "pending" | "approved" | "rejected";

export interface PlaybookProposal {
  id: string;
  projectId: string;
  playbookId: string;
  /** Improvement Pipeline task (type playbook_update) carrying this proposal. */
  taskId: string;
  sourceRunId: string;
  baseVersion: number;
  change: PlaybookChange;
  rationale: string;
  grade: ProposalGrade;
  status: ProposalStatus;
  rejectionReason?: string;
  /** Version created when the proposal was approved. */
  appliedVersion?: number;
  appliedAt?: string;
  /** The last comparison of the runs before and after the applied version (`checkProposalOutcome`). */
  outcomeCheck?: OutcomeComparison & { checkedAt: string };
  decidedByUserId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ReferenceExample {
  id: string;
  playbookId: string;
  runId: string;
  kind: "good" | "bad";
  note: string;
  createdByUserId: string;
  createdAt: string;
}

export const FEEDBACK_SUBJECT_TYPES = ["session", "playbook_run", "investigation", "plan", "page"] as const;
export type FeedbackSubjectType = (typeof FEEDBACK_SUBJECT_TYPES)[number];
export const FEEDBACK_STATUSES = ["new", "triaged", "resolved"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

export interface Feedback {
  id: string;
  userId: string;
  projectId?: string;
  subjectType: FeedbackSubjectType;
  subjectId: string;
  rating: "good" | "bad";
  /** Stored redacted. */
  comment: string;
  pagePath: string;
  status: FeedbackStatus;
  /** Set by Feedback Triage. */
  theme?: string;
  createdAt: string;
  updatedAt: string;
}

/** One option a decision request offers. `needsText` options ask for a free-text note with the answer. */
export interface DecisionOption {
  id: string;
  label: string;
  description: string;
  needsText?: boolean;
}

/** A Security owner's review as saved with a finished-work question: facts only, never the owner's or the diff's words. */
export interface AcceptedSecurityReview {
  ownerId: string;
  runId?: string;
  /** What Security answered, before the app's own checks. */
  ownAnswer?: "approve" | "request_changes" | "escalate" | "unavailable";
  decision: "approve" | "request_changes" | "escalate" | "unavailable";
  /** Redacted file names; `weakened` and `codeRuleFiles` are redacted the same way. */
  files: string[];
  weakened: string[];
  /** Security was not shown all it judged. */
  notShown?: boolean;
  /** A review step of this work did not run; which owner it was for cannot be told. */
  reviewMissing?: boolean;
  alreadyLogged?: boolean;
  codeRuleFiles?: string[];
  sensitiveCode?: boolean;
}

/** What answering a decision continues. The payload carries ids and app facts (file names redacted), never secrets. */
export type DecisionAction =
  | { type: "approve_plan"; sessionId: string }
  /** "Let it give way?": close a plan that waits to start and requeue its tasks. */
  | { type: "release_plan"; sessionId: string }
  /** `instructionVersions`: the builder-instruction versions this decision shows; only its yes activates those. */
  /**
   * `reviewedCommit`: the commit both checked and reviewed by the owners. `base`: the rf/integration tip then, when it was
   * where the app's last merge left it. `weakenings`: the files the question showed as weakening a security policy, or
   * possibly. An acceptance of it may carry forward (lib/autonomy/acceptance-carry.ts).
   */
  /** `securityReview`: the Security owner's reviews of `reviewedCommit`, for the change-log record when a person accepts. */
  /**
   * `escalations`: the ids of the carried escalations this question shows; only an answer to it settles those. `points`:
   * everything the owners' review behind it left open, all of which its text shows.
   */
  | { type: "accept_work"; sessionId: string; instructionVersions?: string[]; reviewedCommit?: string; base?: string; weakenings?: string[]; securityReview?: AcceptedSecurityReview[]; escalations?: string[]; points?: ReviewPoint[]; /** What `escalations` said when the question was asked. */ waiting?: ReviewPoint[]; /** Why it was asked, as far as `points` and `waiting` do not say it (redacted). */ otherReason?: string; /** An answer to another question looked at these points: each was answered or is kept on the session. */ pointsKept?: true; /** The agent itself asked for a person, in `otherReason`: only a person's answer settles that. */ agentAsked?: true; /** Its request, whole and redacted: settled only when the question's text shows it. */ request?: string }
  /** The review of a merged change into rf/integration needs a person (lib/integration-review.ts). */
  | { type: "integration_review"; sessionId: string; tree: string; /** Nothing was left to combine: the branch's commit, and the rf/integration commit that has it. Only then a person can state that it was merged by hand. */ present?: { commit: string; integration: string }; /** Asked since 2026-12-27 only where no yes could let the merge in (the app cannot tell whether the work is in already); every other held merge is asked in the day's one question (decision 0066). */ noYes?: true; /** The commit it is about, stored when it is asked (since 2026-12-27): a no holds for it (lib/must-ask/held-noes.ts). */ commit?: string }
  /** `request`: the agent's own request for a person, whole and redacted; absent for a plain question. */
  | { type: "agent_question"; sessionId: string; request?: string }
  | { type: "resume_session"; sessionId: string }
  | { type: "dispatch_tasks"; taskIds: string[] }
  /** Is the task already fixed by an earlier one? A person closes or keeps it. */
  | { type: "close_task"; taskId: string; fixedByTaskId: string }
  /** A conversation waits for a tool permission with no browser attached (lib/claude/permission-requests.ts). Ids only. */
  | { type: "tool_permission"; sessionId: string; runtimeSessionId: string; toolUseId: string; attempt: number }
  | { type: "apply_proposal"; proposalId: string }
  | { type: "policy_change"; patch: Record<string, unknown>; requestedByUserId: string }
  | { type: "record_only"; topic: "merge" | "deploy"; sessionId?: string }
  /** Completed work whose branch waits for a person's yes before it is pushed, at exactly `commit` (lib/must-ask/publish.ts). */
  | { type: "record_only"; topic: "publish"; sessionId: string; commit: string }
  /**
   * Combined work that waits before `main` for the owner's yes (lib/must-ask/main-door.ts). `main` and `tip`: the two
   * commits compared when it was asked. `files`: the files of its effects. `culprits`: the merges that brought them in.
   */
  | {
      type: "record_only";
      topic: "main_door";
      main: string;
      tip: string;
      /** The commit it judged from: `main`, or the newest commit the door already lets go there; absent in questions of older code (then `main`). */
      from?: string;
      /** The UTC day it was asked for, YYYY-MM-DD; absent in questions of older code. Once one of a day is answered, the rest waits for the next day's. */
      day?: string;
      /** Of all groups together. */
      files: string[];
      culprits: string[];
      /** One entry per group of merges, numbered from 0 in the question; "undo-<n>" undoes group n and allows the rest. Absent in questions asked before the daily question held several groups. */
      groups?: Array<{
        files: string[];
        culprits: string[];
        fingerprints: string[];
        /** A merge that waits for this answer, not combined yet: "undo-<n>" keeps it out, any other answer that allows it lets it be combined. */
        /** `commit`: the commit that would be combined, as the hold stored it; absent in questions of older code, whose yes then counts for nothing. */
        /** `base`: the commit of rf/integration it was combined with, where a yes may let other allowed changes to a rule document join it (decision 0066). */
        held?: { sessionId: string; tree: string; commit?: string; base?: string };
        /** A held merge the app could not check: no answer lets it in, only "undo-<n>" or "revert" act on it (decision 0066). */
        unchecked?: true;
        /** For a group of combined work: whether the question offered to undo it. Only such a group is undone by "revert" or "undo-<n>"; absent in questions of older code (then not where an effect could not be read as a whole). */
        undoable?: boolean;
      }>;
    }
  /**
   * The person's question about a change they said no to that cannot be taken out alone, or not by the app at all
   * (decision 0066, "One rule for every no"; `askRefusedUndo`, lib/must-ask/main-door.ts): `steps`, the steps of
   * rf/integration the undo would take out, none where no undo is possible.
   */
  | { type: "record_only"; topic: "refused_undo"; sessionId: string; commit: string; steps: string[]; /** Asked where every file of the change is back as before it, at this tip of rf/integration (`askBack`). */ back?: string; /** With `back`: asked where this change had taken out another refused change, and the files are as before both (`askBack`). */ both?: true; /** Asked about a change live on main already that the app cannot take out; nothing waits for the answer (`fileUndoForNo`). */ live?: true }
  /** Later slices wait for one that will not be merged; carried out by lib/autonomy/slice-order.ts. `taskIds`: the waiting ones. */
  | { type: "record_only"; topic: "earlier_slice"; sessionId: string; fromTaskId: string; skip: SkippedSlice[]; taskIds: string[] }
  /** Items the owners disagree about that involve a hard stop (lib/workflows/owners-review). */
  | { type: "owners_review_dispute"; runId: string }
  /** A workflow step is waiting for a person (retry limit, merge, deploy, clarification). */
  | { type: "workflow_step"; runId: string; stepId: string }
  | { type: "workflow_change"; workflowId: string; version: number; patch: Record<string, unknown>; requestedByUserId: string };

/** What a stored decision rule does. There is no choice that accepts or approves. */
export type DecisionRuleChoice = "reject" | "always_ask";

/**
 * A person's standing rule about one kind of question (lib/autonomy/decision-rules.ts). Ids and codes only, never text
 * from a question. Nothing answers a question from it. A revoked rule is kept.
 */
export interface DecisionRule {
  id: string;
  projectId: string;
  choice: DecisionRuleChoice;
  actionType: DecisionAction["type"];
  /** The `DecisionRecord.ruleId` of the questions it covers, not this rule's id. */
  ruleId: string;
  /** Sorted; a question must have exactly this set. */
  reasonCodes: string[];
  requireAllOwnersApproved?: boolean;
  createdByUserId: string;
  createdAt: string;
  revokedAt?: string;
  revokedByUserId?: string;
  revokedReason?: "person" | "project_deleted";
}

export interface DecisionRecord {
  question: string;
  options: DecisionOption[];
  /** Policy rule that required the human, e.g. "plan_approval" or "hard_stop:credentials". */
  ruleId: string;
  /** One open or answered decision per key: the same question is never asked twice. */
  dedupeKey: string;
  /** Decisions of one project and delivery window share a batch so they are shown together. */
  batchId: string;
  action: DecisionAction;
  /** The question this one repeats, because the answer to that one could not be carried out. The delegate's trial reads it, to count such a question once (lib/delegate/agreement.ts). */
  reopens?: string;
  /** For a question about starting tasks: identifies what each asked for then (lib/autonomy/start-approval.ts). */
  taskTexts?: Record<string, string>;
  /** Why it stopped, where one `ruleId` covers several cases. No code writes it: missing means unknown. */
  reasonCodes?: string[];
  /** Whether every owner approved. No code writes it: missing means unknown, never yes. */
  ownersAllApproved?: boolean;
  /** What on the owner's must-ask list the work would do (lib/must-ask); only a person's yes lets it happen. */
  mustAsk?: MustAskEffect[];
  /** For whoever reads code: files, commits, sessions. Shown folded away; the question itself says what a person needs. */
  details?: string;
  answer?: { optionId: string; text?: string; /** Whether `text` was cut before it was stored; absent on older answers. */ textCut?: boolean; answeredByUserId: string; /** Set by the store from the account, never by the caller; absent on answers from before it was recorded. */ answeredByKind?: ActorKind; answeredAt: string; outcome?: string };
}

/** Characters an earlier wording's title, detail and recommendation may hold together; a longer detail is cut with `…`. */
export const MAX_ATTENTION_VERSION_CHARS = 2000;

export interface AttentionItem {
  id: string;
  /** Absent on playbook items ("info"); "decision" items are asked of the user and answered, not acknowledged. */
  kind?: "info" | "decision";
  decision?: DecisionRecord;
  projectId: string;
  severity: AttentionSeverity;
  title: string;
  detail: string;
  recommendation?: string;
  link?: string;
  sourceRunId?: string;
  sourcePlaybookId?: string;
  /** Shown only to members of the project, not to other administrators. */
  membersOnly?: boolean;
  /** Only a person's account may acknowledge or dismiss it (`resolveAttentionItem`, lib/mock-db.ts). */
  personOnly?: boolean;
  /** "cleared": the app closed it because its own test shows that the condition is over (`closed.reason`). */
  status: "open" | "acknowledged" | "dismissed" | "answered" | "cleared";
  acknowledgedByUserId?: string;
  /** Who closed it last, when and why; absent on items closed before this was recorded. */
  closed?: { at: string; /** "app", or the user's id. */ by: string; reason: string };
  /** What happened to the notice, oldest first, the last 20. Kept when it is closed. */
  events?: NoticeEvent[];
  /** The app's test found the condition over at this time; the notice closes when a later test agrees. */
  clearSince?: string;
  /** The condition ended after a person had closed the notice, so its return opens it again at once. */
  clearedAt?: string;
  /** A notice the app raises for a playbook (digest, run that did not finish); ordinary findings never fold into it. */
  appNotice?: boolean;
  /** Names the condition on one of the app's own alerts (`disk/data`, `claude/login`), so a repeat updates it. Never on a playbook's item. */
  key?: string;
  /** The shown text was redacted when it was stored, so it is not redacted again on its way into `history`. */
  textRedacted?: boolean;
  /** Runs that raised this item, counting from 1; on a keyed alert, hours in which the app saw it. Absent means once. */
  seenCount?: number;
  lastSeenAt?: string;
  /** The last runs that raised it, so one run is counted once. */
  seenRunIds?: string[];
  /** The report rated it high, which `severity` cannot say: it is never listed only in a rollup. */
  high?: boolean;
  /** The app's notice that lists this one, which stays open (`lib/notices/rollup.ts`). */
  rollupId?: string;
  /** On the disk alert: the app's own cleanup freed nothing in its last pass, so only a person can. */
  needsPerson?: boolean;
  /** When a repeat last changed the shown text, or was added to the later reports. */
  textUpdatedAt?: string;
  /** Wordings the item has had, the shown one included. */
  versionCount?: number;
  /** Earlier wordings, and later reports that never replaced the shown text (`joined`), oldest first, redacted and capped; dropped when a person closes an item without a `key`. */
  history?: AttentionVersion[];
  createdAt: string;
  updatedAt: string;
}

export interface NoticeEvent {
  at: string;
  what: "closed" | "reopened" | "raised";
  /** "app", a user's id or the id of the playbook whose report raised the severity. */
  by: string;
  note: string;
}

/** A wording an open item had before a repeat replaced it. */
export interface AttentionVersion {
  title: string;
  detail: string;
  recommendation?: string;
  severity: AttentionSeverity;
  link?: string;
  sourceRunId?: string;
  /** When this wording became the item's text, or when it was reported. */
  date: string;
  /** A later report of the same condition by the same playbook: it was never the item's text. */
  joined?: boolean;
}

/** One Claude spend event; the costs collector aggregates these by day and source. */
export type ClaudeUsageSource = "playbook" | "session" | "plan" | "investigation" | "reflection" | "review_replay" | "delegate" | "other";

export interface ClaudeUsageRecord {
  id: string;
  projectId: string;
  source: ClaudeUsageSource;
  /** The model alias or id the run was asked for, where the caller passed one. */
  model?: string;
  /** The effort the run was asked for, where the caller passed one. */
  effort?: PlaybookEffort;
  /** Session entries add up over restarts: what earlier processes of the same entry were started with, if that differs. */
  earlierModels?: ModelChoice[];
  costUsd: number;
  usage?: ClaudeTokenUsage;
  refId?: string;
  createdAt: string;
  updatedAt: string;
}

// --- Intervention policy and autopilot ---

export type PolicyPreset = "guided" | "balanced" | "autonomous";
export type TaskDispatchType = ImprovementTask["type"];

export interface TaskDispatchRule {
  mode: "auto" | "ask";
  /** Tasks below this priority (0-100) are not dispatched automatically. */
  minPriority: number;
}

/** The rules every gate reads. Presets define all of them; a project overrides single values. */
export interface PolicyRules {
  planApproval: "auto" | "ask" | "ask_when_risky";
  /** "auto" accepts finished work only when the branch has commits, the tree is clean and typecheck + tests (and lint, where the project has a lint script) pass. */
  sessionAcceptance: "auto" | "ask";
  taskDispatch: Record<TaskDispatchType, TaskDispatchRule>;
  playbookProposalApply: { mode: "auto" | "ask"; minGrade: number };
  mergeToDefaultBranch: "auto" | "ask";
  deploy: "auto" | "ask";
  spend: { dailyUsd: number; monthlyUsd: number };
  escalation: { maxFailures: number };
  risk: { maxFiles: number };
  notifications: { delivery: "immediate" | "digest"; feedbackCheckins: boolean };
}

export interface PolicyOverrides {
  planApproval?: PolicyRules["planApproval"];
  sessionAcceptance?: PolicyRules["sessionAcceptance"];
  taskDispatch?: Partial<Record<TaskDispatchType, Partial<TaskDispatchRule>>>;
  playbookProposalApply?: Partial<PolicyRules["playbookProposalApply"]>;
  mergeToDefaultBranch?: PolicyRules["mergeToDefaultBranch"];
  deploy?: PolicyRules["deploy"];
  spend?: Partial<PolicyRules["spend"]>;
  escalation?: Partial<PolicyRules["escalation"]>;
  risk?: Partial<PolicyRules["risk"]>;
  notifications?: Partial<PolicyRules["notifications"]>;
}

export interface InterventionPolicy {
  projectId: string;
  preset: PolicyPreset;
  overrides: PolicyOverrides;
  /** User the autopilot acts as when it completes work (the GitHub connection used to push the branch). */
  actingUserId?: string;
  updatedByUserId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AutopilotAuditEntry {
  id: string;
  projectId: string;
  /** "autopilot", or the user id of the account that acted. */
  actor: string;
  /** Set by the store from the account, never by the caller; absent on entries from before it was recorded. */
  actorKind?: ActorKind;
  ruleId: string;
  kind: "automatic" | "decision_requested" | "decision_answered" | "blocked" | "recorded";
  summary: string;
  outcome: string;
  refs?: Record<string, string>;
  createdAt: string;
}

export type ProjectCleanupStep = "conversations" | "logs" | "home" | "code" | "user";

/**
 * What is left to remove of a deleted project (lib/project-cleanup.ts), written in the transaction that deletes its
 * rows. While it exists no project can get the same id, so a new one cannot inherit the folders or the Linux user.
 */
export interface ProjectCleanup {
  projectId: string;
  username: string;
  uid: number;
  gid: number;
  homeRoot: string;
  homePath: string;
  codeRoot: string;
  codePath: string;
  runtimeRoot: string;
  /** "Delete repositories" was checked. Otherwise the code folder is kept and closed to root. */
  removeCode: boolean;
  /** A creation that was rolled back leaves alone what was there before it. */
  leave?: { home?: boolean; code?: boolean; user?: boolean };
  done: ProjectCleanupStep[];
  /** Removal has begun: the project's user is never created again while this record exists. */
  sealed?: boolean;
  /** Every step is done; the record stays only to keep the id of a kept code folder reserved. */
  complete?: boolean;
  createdAt: string;
}

/** What an open page compares to know whether to refetch (app/api/changes). Numbers only. */
export interface ChangeVersion {
  changes: number;
  projects: number;
}

/** The routine questions the delegate may be offered (lib/delegate/eligibility.ts). */
export type DelegateQuestionKind = "close_task" | "dispatch" | "give_way" | "plan_approval" | "send_back";

/** What only a person decides (`MUST_ASK_SUBJECTS`, lib/delegate/must-ask.ts). */
export type MustAskSubject = "money" | "credentials" | "access" | "main_branch" | "deletion" | "delegation" | "weakening" | "person_only";

/**
 * What the delegate would have answered to one question (lib/delegate, `dp-<decision id>`), kept for the trial. It is
 * not an answer: it is a record type of its own, and nothing that carries out or shows an answer reads it.
 */
export interface DelegateProposal {
  id: string;
  projectId: string;
  /** The question: an attention item of kind "decision". */
  decisionId: string;
  /** Who proposed. Written by the store, never by the caller. */
  proposedByKind: Extract<AccountKind, "delegate">;
  /**
   * "proposed": one of the question's options; "ask_person": it leaves this one to a person; "failed": no usable reply,
   * tried once more; "not_offered": it was never shown the question, `why` says which rule kept it out.
   */
  status: "proposed" | "ask_person" | "failed" | "not_offered";
  /** Absent when the question was not offered. */
  kind?: DelegateQuestionKind;
  proposal?: {
    /** Absent for "ask_person". */
    optionId?: string;
    /** Redacted, like `note`. */
    reason: string;
    /** For an option that takes text: what it would have sent with it. */
    note?: string;
  };
  why?: string;
  /** For "ask_person": the must-ask subject it named, if any. */
  subject?: MustAskSubject;
  /** When each call about the question started. Written before the call, so one that never came back counts too. */
  calls: string[];
  /** Tries that could not even start Claude, the newest ten. They are not calls. */
  unstarted?: Array<{ at: string; why: string }>;
  /** A person who reviews the trial marked the answered question as one only a person decides. It changes no answer. */
  mustAskMark?: { at: string; byUserId: string };
  /** How often a question that was not offered was read. */
  looks?: number;
  model?: string;
  effort?: PlaybookEffort;
  /** When the question was read for the proposal; it was open then. */
  askedAt: string;
  createdAt: string;
  updatedAt: string;
}
