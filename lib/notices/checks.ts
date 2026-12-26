/**
 * The tests the app makes itself, every ten minutes: they raise the app's keyed notices and close a notice whose
 * condition is over. A test that fails or cannot tell changes nothing, so the notice stays open. No Claude call is made.
 */
import { createHash } from "node:crypto";

import { getAgentHostHealth } from "@/lib/agent-host/update";
import type { AgentHostHealth } from "@/lib/agent-host/update";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getPlaybookRun, getProjectById, getSessionById, getUserById, listAttentionItems, listPlaybookRuns, listPlaybookRunsForProject, listSessionsForProject, listStoredSecretStates } from "@/lib/mock-db";
import type { StoredSecretState } from "@/lib/mock-db";
import { noteOver, noteUnsure, reportCondition } from "@/lib/notices/store";
import type { Condition } from "@/lib/notices/store";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import type { AttentionItem } from "@/lib/types";

const logger = getLogger("notices.checks");

export const SECRET_KEY_PREFIX = "secret/";
export const LOGIN_KEY = "claude/login";
export const HOST_KEY = "agent-host/unreachable";
/** Failed attempts of the app's 15-second loop before the host counts as lost: about two minutes, longer than an update. */
export const HOST_FAILURES = 8;
export const RUN_FAILURE_PREFIX = "Playbook run did not finish: ";

const GITHUB_APP_SETTINGS = ["github_client_id", "github_client_secret", "github_oauth_callback_url"];

export interface NoticeCheckDeps {
  secrets?: () => StoredSecretState[];
  hostHealth?: () => Promise<AgentHostHealth>;
  now?: Date;
}

const ownNotice = (item: AttentionItem) => item.kind !== "decision" && !item.membersOnly;

function unreadableSecrets(states: readonly StoredSecretState[]): Condition[] {
  const base = { projectId: TEMPLATE_PROJECT_ID, severity: "warning" as const, link: "/projects" };
  const settings = states.filter((state) => state.kind === "setting" && !state.readable).map((state) => state.name);
  const app = settings.filter((name) => GITHUB_APP_SETTINGS.includes(name));
  const cause = "It was stored with another APP_ENCRYPTION_KEY, so the app treats this credential as not set. The app log says: stored secret unreadable with the current APP_ENCRYPTION_KEY.";
  const conditions: Condition[] = [];
  if (app.length) {
    conditions.push({
      ...base,
      key: `${SECRET_KEY_PREFIX}github-app-settings`,
      title: "A stored secret cannot be decrypted with the current APP_ENCRYPTION_KEY (GitHub app settings)",
      detail: `Unreadable stored secret settings (${app.join(", ")}). ${cause}`,
      recommendation: "Enter the GitHub app settings again on the Projects page.",
      userAction: "On the Projects page, enter the GitHub app settings again (GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and the callback URL). Or give the app back the APP_ENCRYPTION_KEY it had before."
    });
  }
  for (const name of settings.filter((setting) => !GITHUB_APP_SETTINGS.includes(setting))) {
    conditions.push({
      ...base,
      key: `${SECRET_KEY_PREFIX}setting-${shortId(name)}`,
      title: `A stored secret cannot be decrypted with the current APP_ENCRYPTION_KEY (setting ${name})`,
      detail: `Unreadable stored secret setting (${name}). ${cause}`,
      recommendation: "Enter this setting again.",
      userAction: `Enter the setting ${name} again. Or give the app back the APP_ENCRYPTION_KEY it had before.`
    });
  }
  for (const state of states.filter((entry) => entry.kind === "github" && !entry.readable)) {
    const user = (state.userId && getUserById(state.userId)?.username) || state.userId || "unknown";
    conditions.push({
      ...base,
      key: `${SECRET_KEY_PREFIX}github-${shortId(`${state.userId}|${state.name}`)}`,
      title: `A stored secret cannot be decrypted with the current APP_ENCRYPTION_KEY (GitHub connection of ${user} to ${state.name})`,
      detail: `Unreadable stored GitHub token (account ${user}, organisation ${state.name}). ${cause}`,
      recommendation: `Sign in as ${user} and connect GitHub again on the Projects page.`,
      userAction: `Sign in as ${user} and connect GitHub again for ${state.name} on the Projects page. Or give the app back the APP_ENCRYPTION_KEY it had before.`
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

export async function checkAgentHost(deps: NoticeCheckDeps, now: Date): Promise<void> {
  if (!getProjectById(TEMPLATE_PROJECT_ID)) return;
  const health = await (deps.hostHealth ?? getAgentHostHealth)();
  if (health.state === "ok" || health.state === "draining") {
    settle(appNotices(TEMPLATE_PROJECT_ID, HOST_KEY), new Set(), "The agent host answers again.", now);
    return;
  }
  // One missed answer is not a lost host, and it does not show that a lost one is back.
  if (health.state === "unreachable" && health.retryFailures < HOST_FAILURES) {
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
      recommendation: "On the server, check that the agent host container runs and has the app's version (docs/AGENT_HOST.md). The app keeps trying."
    },
    now
  );
}

/** Raised when a run fails because Claude is not signed in; over when a run that began after the last failure used Claude and finished. */
export function checkClaudeLogins(now: Date): void {
  for (const item of listAttentionItems()) {
    if (!ownNotice(item) || item.sourcePlaybookId || item.key !== LOGIN_KEY || item.status === "cleared") continue;
    const failedAt = [item.createdAt, item.lastSeenAt ?? "", item.closed?.at ?? ""].sort().at(-1)!;
    // Not the cost ledger: it also books failed calls.
    const worked = listPlaybookRunsForProject(item.projectId).find((run) => run.status === "completed" && (run.costUsd ?? 0) > 0 && (run.startedAt ?? "") > failedAt);
    if (worked) noteOver(item.id, `A later Claude run of this project worked (${worked.id}).`, now, true);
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
const NOTHING_COMBINED = ["The integration branch could not be prepared", "Accepted work is waiting: git settings can change how it is combined"];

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
    ["claude_login", () => checkClaudeLogins(now)],
    ["failures", () => checkFailuresSincePassed(now)]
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

const LOGIN_FAILURE = /\b(?:please run \/login|not logged in|not signed in|authentication_error|invalid (?:api key|bearer token|authentication credentials)|oauth token (?:has )?(?:expired|been revoked))\b/i;

/** Whether a failed Claude run says that the login is the reason. */
export function isLoginFailure(result: { code: string; reason: string }): boolean {
  return result.code === "auth_unavailable" || ((result.code === "claude_error" || result.code === "process_error") && LOGIN_FAILURE.test(result.reason));
}

export function reportLoginFailure(projectId: string, now: Date): AttentionItem | undefined {
  reportCondition(
    {
      projectId,
      key: LOGIN_KEY,
      severity: "critical",
      title: "Claude is not signed in for this project",
      detail: "Claude refused a run because this project's login or credential did not work. Runs of this project fail until it does.",
      recommendation: "Sign the project in to Claude on its page.",
      userAction: "Open the project's page and sign it in to Claude again. If the server gives all projects one login, renew the setting CLAUDE_CODE_OAUTH_TOKEN there.",
      link: `/projects/${projectId}`
    },
    now,
    true
  );
  return listAttentionItems({ projectIds: [projectId] }).find((item) => item.key === LOGIN_KEY && item.status === "open");
}
