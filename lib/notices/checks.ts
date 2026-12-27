/**
 * The tests the app makes itself, every ten minutes: they raise the app's keyed notices and close a notice whose
 * condition is over. A test that fails or cannot tell changes nothing, so the notice stays open. No Claude call is made.
 */
import { createHash } from "node:crypto";

import { getAgentHostHealth } from "@/lib/agent-host/update";
import type { AgentHostHealth } from "@/lib/agent-host/update";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getPlaybook, getPlaybookRun, getProjectById, getSessionById, getUserById, listAttentionItems, listPlaybookRuns, listPlaybookRunsForProject, listSessionsForProject, listStoredSecretStates, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import type { StoredSecretState } from "@/lib/mock-db";
import { rollUpAllNotices } from "@/lib/notices/rollup";
import { noteOver, noteUnsure, reportCondition } from "@/lib/notices/store";
import type { Condition } from "@/lib/notices/store";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import { TEAM_MANAGER_KEYS } from "@/lib/team-manager/gates";
import type { AttentionItem, PlaybookRun } from "@/lib/types";

const logger = getLogger("notices.checks");

export const SECRET_KEY_PREFIX = "secret/";
export const LOGIN_KEY = "claude/login";
export const HOST_KEY = "agent-host/unreachable";
/** The host counts as lost after two failed checks in a row at least this far apart, also when only the versions differ. */
export const HOST_FAILED_FOR_MS = 2 * 60_000;
/** Checks further apart than this are not "in a row": the app was off in between. */
const HOST_CHECKS_IN_A_ROW_MS = 30 * 60_000;
const HOST_FAILED_KEY = "notice_checks:host_failed";
export const RUN_FAILURE_PREFIX = "Playbook run did not finish: ";

const GITHUB_APP_SETTINGS = ["github_client_id", "github_client_secret", "github_oauth_callback_url"];

export interface NoticeCheckDeps {
  secrets?: () => StoredSecretState[];
  hostHealth?: () => Promise<AgentHostHealth>;
  claudeAnswered?: typeof claudeAnswered;
  now?: Date;
}

const ownNotice = (item: AttentionItem) => item.kind !== "decision" && !item.membersOnly;

function unreadableSecrets(states: readonly StoredSecretState[]): Condition[] {
  const base = { projectId: TEMPLATE_PROJECT_ID, severity: "warning" as const, link: "/projects" };
  const settings = states.filter((state) => state.kind === "setting" && !state.readable).map((state) => state.name);
  const app = settings.filter((name) => GITHUB_APP_SETTINGS.includes(name));
  // Plain words for a person who does not program; the server log has the technical line (APP_ENCRYPTION_KEY).
  const cause = "The app locks saved passwords and sign-ins with a key of its own, and this one was saved under another key than the app has now, so the app cannot read it and treats it as not set.";
  const conditions: Condition[] = [];
  if (app.length) {
    conditions.push({
      ...base,
      key: `${SECRET_KEY_PREFIX}github-app-settings`,
      title: "The app cannot read its saved GitHub app settings",
      detail: `The saved settings the app uses to let people sign in with GitHub (${app.join(", ")}) cannot be read. ${cause}`,
      recommendation: "Enter the GitHub app settings again on the Projects page."
    });
  }
  for (const name of settings.filter((setting) => !GITHUB_APP_SETTINGS.includes(setting))) {
    conditions.push({
      ...base,
      key: `${SECRET_KEY_PREFIX}setting-${shortId(name)}`,
      title: `The app cannot read a saved setting (${name})`,
      detail: `The saved setting ${name} cannot be read. ${cause}`,
      recommendation: "Enter this setting again."
    });
  }
  for (const state of states.filter((entry) => entry.kind === "github" && !entry.readable)) {
    const user = (state.userId && getUserById(state.userId)?.username) || state.userId || "unknown";
    conditions.push({
      ...base,
      key: `${SECRET_KEY_PREFIX}github-${shortId(`${state.userId}|${state.name}`)}`,
      title: `The app cannot read the GitHub connection of ${user} to ${state.name}`,
      detail: `The saved GitHub connection of the account ${user} to ${state.name} cannot be read. ${cause}`,
      recommendation: `Sign in as ${user} and connect GitHub again on the Projects page.`
    });
  }
  return conditions;
}

const shortId = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 10);

/** Notices under these keys that are open, or that a person closed: all but the conditions still there are over. */
function settle(items: readonly AttentionItem[], still: ReadonlySet<string>, reason: string, now: Date): void {
  for (const item of items) {
    if (item.key && !still.has(item.key)) noteOver(item.id, reason, now);
  }
}

const appNotices = (projectId: string, prefix: string) =>
  listAttentionItems({ projectIds: [projectId] }).filter((item) => ownNotice(item) && !item.sourcePlaybookId && item.key?.startsWith(prefix) && item.status !== "cleared");

const startAgain = (prefix: string) => {
  for (const item of appNotices(TEMPLATE_PROJECT_ID, prefix)) noteUnsure(item.id);
};

export function checkStoredSecrets(deps: NoticeCheckDeps, now: Date): void {
  if (!getProjectById(TEMPLATE_PROJECT_ID)) return;
  const conditions = unreadableSecrets((deps.secrets ?? listStoredSecretStates)());
  for (const condition of conditions) reportCondition(condition, now);
  settle(appNotices(TEMPLATE_PROJECT_ID, SECRET_KEY_PREFIX), new Set(conditions.map((condition) => condition.key)), "Every value stored under this name can be decrypted again, or it was removed.", now);
}

/** Since when the checks fail without a break, this one included. */
function hostFailedSince(now: Date): number {
  const [first, last] = (readMetadataValue(HOST_FAILED_KEY) ?? "").split(" ").map((date) => Date.parse(date));
  const inARow = first !== undefined && last !== undefined && now.getTime() - last <= HOST_CHECKS_IN_A_ROW_MS && first <= last;
  const since = inARow ? first : now.getTime();
  writeMetadataValue(HOST_FAILED_KEY, `${new Date(since).toISOString()} ${now.toISOString()}`);
  return since;
}

export async function checkAgentHost(deps: NoticeCheckDeps, now: Date): Promise<void> {
  if (!getProjectById(TEMPLATE_PROJECT_ID)) return;
  const health = await (deps.hostHealth ?? getAgentHostHealth)();
  if (health.state === "ok" || health.state === "draining") {
    if (readMetadataValue(HOST_FAILED_KEY)) writeMetadataValue(HOST_FAILED_KEY, "");
    settle(appNotices(TEMPLATE_PROJECT_ID, HOST_KEY), new Set(), "The agent host answers again.", now);
    return;
  }
  // One failed check is not a lost host, and it does not show that a lost one is back.
  if (now.getTime() - hostFailedSince(now) < HOST_FAILED_FOR_MS) {
    startAgain(HOST_KEY);
    return;
  }
  const mismatch = health.state === "protocol_mismatch";
  reportCondition(
    {
      projectId: TEMPLATE_PROJECT_ID,
      key: HOST_KEY,
      severity: "critical",
      title: mismatch ? "The app and the agent host speak different versions" : "The agent host cannot be reached",
      detail: mismatch ? "The app cannot use the agent host until the older of the two is updated (agent host unreachable for new work)." : "The app gets no answer from the agent host (unreachable). No agent session starts, and running conversations are not followed.",
      recommendation: "Tell the person who looks after the server: they check that the agent host runs and has the same version as the app (their guide says how). The app keeps trying."
    },
    now
  );
}

/** A playbook run that began after `since` and got its answer from Claude. Left out are the Team Manager's, which finish also when their call failed, and owners' reviews, whose refusals are not reported here. */
function claudeAnswered(projectId: string, since: string): PlaybookRun | undefined {
  return listPlaybookRunsForProject(projectId).find(
    (run) => run.status === "completed" && !run.owner && (run.startedAt ?? "") > since && Boolean(run.claudeSessionId) && (run.costUsd ?? 0) > 0 && !TEAM_MANAGER_KEYS.has(getPlaybook(run.playbookId)?.templateKey ?? "")
  );
}

/**
 * A login notice is over only when a call of the kind that failed worked since the last refusal: a playbook run, which
 * calls Claude as the project's user with the same login. That a login is stored does not show that it works. One a
 * person closed is followed until then, so that a later refusal opens it again at once.
 */
export function checkClaudeLogins(deps: NoticeCheckDeps, now: Date): void {
  for (const item of listAttentionItems()) {
    if (!ownNotice(item) || item.sourcePlaybookId || item.key !== LOGIN_KEY || item.status === "cleared" || (item.status !== "open" && item.clearedAt)) continue;
    const refusedAt = [item.createdAt, item.lastSeenAt ?? ""].sort().at(-1)!;
    const run = (deps.claudeAnswered ?? claudeAnswered)(item.projectId, refusedAt);
    if (run) noteOver(item.id, `A Claude call of this project worked after the last refusal (${run.id}).`, now, true);
  }
}

/** Notices that a check or run failed, where the app's records now show that it passed. */
export function checkFailuresSincePassed(now: Date): void {
  for (const item of listAttentionItems({ status: "open" })) {
    if (!ownNotice(item)) continue;
    const reason = item.sourcePlaybookId ? laterRunFinished(item) : combinedSince(item);
    if (reason) noteOver(item.id, reason, now, true);
  }
}

function laterRunFinished(item: AttentionItem): string | undefined {
  if (!item.appNotice || !item.title.startsWith(RUN_FAILURE_PREFIX)) return undefined;
  const failed = item.sourceRunId ? getPlaybookRun(item.sourceRunId) : undefined;
  if (!failed) return undefined;
  // The newest run that has ended decides: an older success says nothing about a later failure.
  const last = listPlaybookRuns(item.sourcePlaybookId!)
    .filter((run) => run.finishedAt && !run.owner)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return last?.status === "completed" && last.createdAt > failed.createdAt ? `A later run of this playbook finished (${last.id}).` : undefined;
}

/** The app's own titles in lib/integration.ts. "was not pushed: it is not where the checks left it" is not testable here. */
const SESSION_NOT_COMBINED = /^(?:Work from (s-\d+) (?:cannot be combined with the rest|needs an update but .+)|Cannot combine (s-\d+): its branch is missing)$/;
// The second is the title of older notices of a refused merge, the third today's (`OVERRIDES_TITLE`, lib/integration.ts).
const NOTHING_COMBINED = ["The integration branch could not be prepared", "Accepted work is waiting: git settings can change how it is combined", "Accepted work is waiting: a setting could change how work is put together"];

function combinedSince(item: AttentionItem): string | undefined {
  const match = item.title.match(SESSION_NOT_COMBINED);
  const sessionId = match?.[1] ?? match?.[2];
  if (sessionId) {
    const session = getSessionById(sessionId);
    return session?.projectId === item.projectId && session.integrationState?.status === "merged" ? `The work of ${sessionId} has been combined, and its checks passed.` : undefined;
  }
  if (!NOTHING_COMBINED.includes(item.title)) return undefined;
  const merged = listSessionsForProject(item.projectId).find((session) => session.integrationState?.status === "merged" && session.integrationState.updatedAt > item.updatedAt);
  return merged ? `Work has been combined since (${merged.id}).` : undefined;
}

/** The `notice_checks` job. Each check on its own: one that fails is logged and its notices stay as they are. */
export async function runNoticeChecks(deps: NoticeCheckDeps = {}): Promise<{ failed: string[] }> {
  const now = deps.now ?? new Date();
  const failed: string[] = [];
  const checks: Array<[string, () => unknown, string?]> = [
    ["stored_secrets", () => checkStoredSecrets(deps, now), SECRET_KEY_PREFIX],
    ["agent_host", () => checkAgentHost(deps, now), HOST_KEY],
    ["claude_login", () => checkClaudeLogins(deps, now)],
    ["failures", () => checkFailuresSincePassed(now)],
    ["rollups", () => rollUpAllNotices(now)]
  ];
  for (const [name, check, prefix] of checks) {
    try {
      await check();
    } catch (error) {
      failed.push(name);
      logger.warn("a notice check failed; its notices stay open", { check: name, error: serializeError(error) });
      if (prefix) startAgain(prefix);
    }
  }
  return { failed };
}

/**
 * Whether a failed Claude run was refused for its login: only by the code, never by a text. The code says so when no login
 * is stored. A stored login that Claude itself refuses comes as `claude_error`, like any other failed call:
 * `parseOneShotOutput` (lib/claude/one-shot.ts) passes no status of the refusal on.
 */
export const isLoginFailure = (failure: { code: string }): boolean => failure.code === "auth_unavailable";

export function reportLoginFailure(projectId: string, now: Date): AttentionItem | undefined {
  reportCondition(
    {
      projectId,
      key: LOGIN_KEY,
      severity: "critical",
      title: "Claude is not signed in for this project",
      detail: "Claude refused a run because this project's login or credential did not work. Runs of this project fail until it does.",
      recommendation: "Sign the project in to Claude on its page.",
      link: `/projects/${projectId}`
    },
    now,
    true
  );
  return listAttentionItems({ projectIds: [projectId] }).find((item) => item.key === LOGIN_KEY && item.status === "open");
}
