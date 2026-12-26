/** Notices belong to a condition: the app's keyed notices and their tests, and playbook findings that join a notice. */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentHostHealth } from "@/lib/agent-host/update";
import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import { APPROVE_OPTION, REJECT_OPTION, requestDecision } from "@/lib/autonomy/decisions";
import { getDb } from "@/lib/db/connection";
import { checkDiskUsage } from "@/lib/maintenance/disk-alert";
import {
  changeNotice,
  CI_WATCH_SOURCE,
  createAttentionItem,
  createImprovementTaskFromPlaybook,
  createProject,
  getAttentionItem,
  listAttentionItems,
  listAutopilotAudit,
  listStoredSecretStates,
  patchSession,
  resolveAttentionItem,
  upsertGithubAppCredentials
} from "@/lib/mock-db";
import type { StoredSecretState } from "@/lib/mock-db";
import { HOST_FAILURES, HOST_KEY, LOGIN_KEY, reportLoginFailure, runNoticeChecks } from "@/lib/notices/checks";
import { joinRepeatedFindings, listedNotices, REOPEN_WINDOW_MS } from "@/lib/notices/findings";
import { MAX_REPORTS } from "@/lib/notices/same-condition";
import { CLEAR_HOLD_MS, FLAPPING_HOLD_MS, joinNotice, noteOver, reportCondition } from "@/lib/notices/store";
import type { Condition } from "@/lib/notices/store";
import { noticeDigestLines, userActionNotices } from "@/lib/notices/user-list";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import { parsePlaybookReport } from "@/lib/playbooks/schema";
import { readState, writeState } from "@/lib/team-manager/store";
import { isHeldBackTask } from "@/lib/team-manager/held-back";
import type { AttentionItem, PlaybookFinding, PlaybookReport } from "@/lib/types";
import { makePlaybook } from "./playbooks-helpers";
import { FACTORY, installFactory, session } from "./team-manager-helpers";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const after = (ms: number) => new Date(Date.now() + ms);
const open = (projectId = FACTORY) => listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.kind !== "decision");
const byId = (id: string) => getAttentionItem(id)!;

beforeEach(() => {
  installFactory();
});

/** A task whose text the Team Manager's rules hold back from prompts. */
function createCiWatchTask(): string {
  const task = createImprovementTaskFromPlaybook({ projectId: FACTORY, title: "Main fails", detail: "log excerpt", recommendation: "", sourceSessionId: CI_WATCH_SOURCE })!;
  expect(isHeldBackTask(task)).toBe(true);
  return task.id;
}

const condition = (extra: Partial<Condition> = {}): Condition => ({ projectId: FACTORY, key: "test/one", severity: "warning", title: "It broke", detail: "Once", ...extra });
const decide = (title: string, question: string) =>
  requestDecision({ projectId: FACTORY, dedupeKey: title, title, question, context: "", options: [APPROVE_OPTION, REJECT_OPTION], ruleId: "test", action: { type: "approve_plan", sessionId: "s-1" } });
/** Two tests that agree, far enough apart. */
function over(id: string, from: number, hold = CLEAR_HOLD_MS) {
  noteOver(id, "It works again.", after(from));
  return noteOver(id, "It works again.", after(from + hold));
}

describe("the app's own conditions", () => {
  it("files the same condition twice as one notice, in other words too, and counts it", () => {
    reportCondition(condition(), new Date());
    reportCondition(condition({ title: "Something is wrong with it", detail: "Twice" }), after(2 * HOUR));
    expect(open()).toHaveLength(1);
    expect(open()[0]).toMatchObject({ title: "Something is wrong with it", seenCount: 2, history: [{ title: "It broke", detail: "Once" }] });
  });

  it("keeps two conditions with the same words apart", () => {
    reportCondition(condition(), new Date());
    reportCondition(condition({ key: "test/two" }), new Date());
    expect(open()).toHaveLength(2);
  });

  it("keeps the same condition of many projects apart", () => {
    const projects = Array.from({ length: 12 }, (_, index) => createProject({ name: `Many ${index}`, description: "", githubOrg: "acme", createdByUserId: "u-admin" }).id);
    for (const round of [0, 1]) for (const projectId of projects) reportCondition(condition({ projectId }), after(round * 2 * HOUR));
    for (const projectId of projects) expect(open(projectId)).toMatchObject([{ projectId, seenCount: 2 }]);
    over(open(projects[0]!)[0]!.id, 3 * HOUR);
    expect(open(projects[0]!)).toEqual([]);
    expect(open(projects[1]!)).toHaveLength(1);
  });

  it("raises an open notice and does not lower it", () => {
    reportCondition(condition(), new Date());
    reportCondition(condition({ severity: "critical", detail: "Worse" }), new Date());
    reportCondition(condition({ severity: "info", detail: "Less" }), new Date());
    expect(open()).toMatchObject([{ severity: "critical", detail: "Less" }]);
  });

  it("closes only when a second test agrees, with the reason on the notice and in the audit list", () => {
    reportCondition(condition(), new Date());
    const { id } = open()[0]!;
    expect(noteOver(id, "It works again.", after(0))).toBe("waiting");
    expect(noteOver(id, "It works again.", after(MINUTE))).toBe("waiting");
    expect(byId(id).status).toBe("open");
    expect(noteOver(id, "It works again.", after(CLEAR_HOLD_MS))).toBe("closed");
    expect(byId(id)).toMatchObject({ status: "cleared", closed: { by: "app", reason: "It works again." }, events: [{ what: "closed", by: "app", note: "It works again." }] });
    expect(listAutopilotAudit(FACTORY)[0]).toMatchObject({ ruleId: "notices", outcome: "It works again." });
  });

  it("starts the wait again when the condition is seen between two tests", () => {
    reportCondition(condition(), new Date());
    const { id } = open()[0]!;
    noteOver(id, "over", after(0));
    reportCondition(condition(), after(5 * MINUTE));
    expect(noteOver(id, "over", after(10 * MINUTE))).toBe("waiting");
  });

  it("opens the same notice again with its history, and closes a flapping one only after hours", () => {
    reportCondition(condition(), new Date());
    const { id } = open()[0]!;
    expect(over(id, 0)).toBe("closed");
    reportCondition(condition({ detail: "Back" }), after(HOUR));
    expect(open()).toMatchObject([{ id, detail: "Back", history: [{ detail: "Once" }], events: [{ what: "closed" }, { what: "reopened", note: expect.stringContaining("It works again.") }] }]);
    expect(open()[0]!.closed).toBeUndefined();
    const reopened = Date.parse(byId(id).events!.at(-1)!.at) - Date.now();
    expect(over(id, reopened + MINUTE)).toBe("waiting");
    expect(noteOver(id, "over", after(reopened + MINUTE + FLAPPING_HOLD_MS))).toBe("closed");
  });

  it("stays quiet for a day after a person closed it, unless it ended in between or got worse", () => {
    const close = () => resolveAttentionItem(open()[0]!.id, "acknowledged", "u-admin");
    reportCondition(condition(), new Date());
    const { id } = open()[0]!;
    close();
    expect(reportCondition(condition(), after(HOUR))).toBe("quiet");
    expect(reportCondition(condition({ severity: "critical" }), after(HOUR))).toBe("raised");
    expect(byId(id)).toMatchObject({ status: "open", severity: "critical" });
    close();
    noteOver(id, "over", after(HOUR));
    expect(byId(id)).toMatchObject({ status: "acknowledged", clearedAt: expect.any(String) });
    expect(reportCondition(condition(), after(2 * HOUR))).toBe("raised");
    expect(listAttentionItems({ projectIds: [FACTORY] }).filter((item) => item.key === "test/one")).toHaveLength(1);
    close();
    expect(reportCondition(condition(), after(26 * HOUR))).toBe("raised");
  });
});

describe("changing a notice", () => {
  it("refuses a decision, another identity, a lower severity and a close without the app's reason", () => {
    const stored = decide("Choose", "Which?").item;
    expect(() => changeNotice(stored.id, (item) => ({ ...item, title: "x" }))).toThrow("not a notice");
    expect(byId(stored.id)).toEqual(stored);

    const { item } = createAttentionItem({ projectId: FACTORY, severity: "warning", title: "T", detail: "D" });
    const closed = { at: "2026-12-26T00:00:00.000Z", by: "app", reason: "over" };
    for (const change of [{ projectId: "p-recursive-core" }, { membersOnly: true as const }, { kind: "decision" as const }, { key: "a/b" }, { sourcePlaybookId: "pb-1" }]) {
      expect(() => changeNotice(item.id, (current) => ({ ...current, ...change }))).toThrow("keeps what it is");
    }
    expect(() => changeNotice(item.id, (current) => ({ ...current, severity: "info" }))).toThrow("not lowered");
    const old = createAttentionItem({ projectId: FACTORY, severity: "critical", title: "Old", detail: "D" }).item;
    resolveAttentionItem(old.id, "dismissed", "u-admin");
    expect(() => changeNotice(old.id, (current) => ({ ...current, status: "open", severity: "info" }))).toThrow("not lowered");
    for (const change of [{ status: "cleared" as const }, { status: "cleared" as const, closed: { ...closed, reason: " " } }, { status: "cleared" as const, closed: { ...closed, by: "pb-1" } }, { status: "dismissed" as const, closed }, { status: "answered" as const, closed }]) {
      expect(() => changeNotice(item.id, (current) => ({ ...current, ...change }))).toThrow("only as cleared");
    }
    expect(byId(item.id)).toEqual(item);
  });

  it("records who closed a notice", () => {
    const { item } = createAttentionItem({ projectId: FACTORY, severity: "warning", title: "T", detail: "D" });
    expect(resolveAttentionItem(item.id, "dismissed", "u-admin")).toMatchObject({ closed: { by: "u-admin", reason: "dismissed in the app" }, events: [{ what: "closed", by: "u-admin" }] });
  });
});

// Encryption itself works in these tests; only the stored record is damaged.
const damage = () => getDb().prepare("UPDATE secure_settings SET auth_tag = ? WHERE setting_key = 'github_client_secret'").run(Buffer.alloc(16).toString("base64"));
const hostHealth = (extra: Partial<AgentHostHealth>) => async () => ({ state: "ok", reachable: true, socketPath: "", appProtocol: 1, running: 0, paused: 0, idle: 0, exited: 0, warnings: [], retryFailures: 0, ...extra }) as AgentHostHealth;
const check = (now: Date, extra: Parameters<typeof runNoticeChecks>[0] = {}) => runNoticeChecks({ hostHealth: hostHealth({}), ...extra, now });

describe("stored secrets", () => {
  const VALUE = "ghs_verysecretvalue1234567890abcdefghij";
  beforeEach(() => upsertGithubAppCredentials({ clientId: "Iv1.clientidvalue", clientSecret: VALUE, callbackUrl: "https://example.test/callback" }));

  it("reports an unreadable one once, by the setting's name, and closes when it is entered again", async () => {
    await check(new Date());
    expect(open()).toEqual([]);
    damage();
    await check(new Date());
    await check(after(2 * HOUR));
    expect(open()).toMatchObject([{ key: "secret/github-app-settings", seenCount: 2, userAction: expect.stringContaining("GITHUB_CLIENT_SECRET") }]);
    expect(open()[0]!.detail).toContain("github_client_secret");
    const stored = JSON.stringify(listAttentionItems({ projectIds: [FACTORY] }));
    for (const value of [VALUE, "Iv1.clientidvalue"]) expect(stored).not.toContain(value);

    upsertGithubAppCredentials({ clientId: "Iv1.clientidvalue", clientSecret: VALUE, callbackUrl: "https://example.test/callback" });
    await check(after(3 * HOUR));
    await check(after(3 * HOUR + CLEAR_HOLD_MS));
    expect(open()).toEqual([]);
  });

  it("stays open when the clearing test itself fails", async () => {
    damage();
    await check(new Date());
    const secrets = () => {
      throw new Error("the test failed");
    };
    for (const hours of [1, 2, 9]) expect(await check(after(hours * HOUR), { secrets })).toEqual({ failed: ["stored_secrets"] });
    expect(open()).toHaveLength(1);
    expect(open()[0]!.clearSince).toBeUndefined();
    const fine = { secrets: () => [] };
    await check(after(10 * HOUR), fine);
    await check(after(11 * HOUR), { secrets });
    await check(after(12 * HOUR), fine);
    expect(open()).toHaveLength(1);
  });

  it("does not take a missing encryption key for damaged records", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_ENCRYPTION_KEY", "");
    try {
      expect(() => listStoredSecretStates()).toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps one notice per GitHub connection", async () => {
    const states: StoredSecretState[] = ["acme", "other"].map((name) => ({ kind: "github", name, userId: "u-admin", readable: false }));
    await check(new Date(), { secrets: () => states });
    expect(open()).toHaveLength(2);
    states[0]!.readable = true;
    await check(after(HOUR), { secrets: () => states });
    await check(after(HOUR + CLEAR_HOLD_MS), { secrets: () => states });
    expect(open()).toMatchObject([{ detail: expect.stringContaining("other") }]);
  });
});

describe("the agent host", () => {
  const lost = (retryFailures: number) => ({ hostHealth: hostHealth({ state: "unreachable", reachable: false, retryFailures }) });
  it("counts as lost only after repeated failures, and a missed answer does not close or keep closing it", async () => {
    await check(new Date(), lost(HOST_FAILURES - 1));
    expect(open()).toEqual([]);
    await check(new Date(), lost(HOST_FAILURES));
    expect(open()).toMatchObject([{ key: HOST_KEY, severity: "critical" }]);
    await check(after(HOUR), lost(1));
    await check(after(2 * HOUR), lost(1));
    // An answer, a missed one, an answer: not two tests that agree.
    await check(after(2.1 * HOUR));
    await check(after(2.3 * HOUR), lost(HOST_FAILURES - 1));
    await check(after(2.5 * HOUR));
    expect(open()).toHaveLength(1);
    await check(after(2.5 * HOUR + CLEAR_HOLD_MS));
    expect(open()).toEqual([]);
  });
});

describe("the disk", () => {
  const volumes = (read: Record<string, number | undefined>) => {
    let index = 0;
    const labels = ["data", "code", "logs"];
    return {
      device: () => index++,
      usage: (() => {
        let next = 0;
        return () => {
          const value = read[labels[next++]!];
          if (value === undefined) throw new Error("unreadable");
          return value;
        };
      })()
    };
  };
  it("closes the alert when the volume has room again, and keeps it while the volume cannot be read", () => {
    checkDiskUsage(volumes({ data: 96, code: 10, logs: 10 }));
    const [alert] = open();
    expect(alert).toMatchObject({ key: "disk/data" });
    for (const hours of [1, 2, 3]) checkDiskUsage({ ...volumes({ data: undefined, code: 10, logs: 10 }), now: Date.now() + hours * HOUR });
    expect(open()).toHaveLength(1);
    // Read, unread, read: not two tests that agree.
    for (const [hours, data] of [[3.2, 40], [3.4, undefined], [3.6, 40]] as const) checkDiskUsage({ ...volumes({ data, code: 10, logs: 10 }), now: Date.now() + hours * HOUR });
    expect(open()).toHaveLength(1);
    for (const hours of [4, 5]) checkDiskUsage({ ...volumes({ data: 40, code: 10, logs: 10 }), now: Date.now() + hours * HOUR });
    expect(byId(alert!.id)).toMatchObject({ status: "cleared", closed: { reason: "Below 85% again (data: 40% used)." } });
    expect(checkDiskUsage(volumes({ data: 90, code: 10, logs: 10 }))).toBe("raised");
    expect(open()).toMatchObject([{ id: alert!.id, severity: "warning" }]);
  });

  it("does not close a playbook's notice about the disk", () => {
    const { item } = createAttentionItem({ projectId: FACTORY, severity: "warning", title: "Disk volume above 85%", detail: "data: 90% used", sourcePlaybookId: "pb-1", sourceRunId: "run-1" });
    for (const hours of [1, 2]) checkDiskUsage({ ...volumes({ data: 10, code: 10, logs: 10 }), now: Date.now() + hours * HOUR });
    expect(byId(item.id)).toEqual(item);
  });
});

const run = async (playbook: ReturnType<typeof makePlaybook>, result: ClaudeOneShotResult | ((input: ClaudeOneShotInput) => ClaudeOneShotResult)) => {
  const started = startPlaybookRun(playbook.id, { trigger: "manual" }, { oneShot: async (input) => (typeof result === "function" ? result(input) : result) });
  await waitForBackgroundJobsForTests();
  if (!started.ok) throw new Error("not started");
  return started.run.id;
};
const answer = (findings: Array<Partial<PlaybookFinding>>): ClaudeOneShotResult => ({
  ok: true,
  text: JSON.stringify({ summary: "s", health: "ok", findings: findings.map((entry) => ({ severity: "warning", title: "T", detail: "", recommendation: "", kind: "attention", ...entry })) }),
  claudeSessionId: "c",
  costUsd: 0.1
});

describe("failed runs", () => {
  const failure: ClaudeOneShotResult = { ok: false, code: "claude_error", reason: "It crashed" };
  it("closes a failure notice once a later run of the playbook finishes, and not on the run of another one", async () => {
    const [first, second] = [makePlaybook({ projectId: FACTORY, name: "One" }), makePlaybook({ projectId: FACTORY, name: "Two" })];
    await run(first, failure);
    await run(second, answer([]));
    await check(new Date());
    expect(open()).toMatchObject([{ title: "Playbook run did not finish: One" }]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const later = await run(first, answer([]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await run(first, failure);
    await check(new Date());
    expect(open()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const last = await run(first, answer([]));
    expect(last).not.toBe(later);
    await check(new Date());
    expect(open()).toEqual([]);
    expect(listAttentionItems({ projectIds: [FACTORY], status: "cleared" })[0]!.closed!.reason).toContain(last);
  });

  it("makes one login notice of many failed playbooks, and closes it only after a later run that worked", async () => {
    const refused: ClaudeOneShotResult = { ok: false, code: "claude_error", reason: "Invalid API key · Please run /login" };
    for (const name of ["One", "Two", "Three"]) await run(makePlaybook({ projectId: FACTORY, name }), refused);
    expect(open()).toMatchObject([{ key: LOGIN_KEY, severity: "critical", reports: [{ title: expect.stringContaining("One") }, {}, { title: expect.stringContaining("Three") }] }]);
    await check(new Date());
    expect(open()).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    // A failed call that cost money, another project's run and a run without a model call are no evidence.
    await run(makePlaybook({ projectId: FACTORY, name: "Four" }), { ...failure, costUsd: 0.3 });
    await run(makePlaybook({ projectId: "p-recursive-core", name: "Five" }), answer([]));
    await run(makePlaybook({ projectId: FACTORY, name: "Six" }), { ...answer([]), costUsd: 0 });
    await check(new Date());
    expect(open().map((item) => item.key)).toEqual([LOGIN_KEY, undefined]);
    const worked = await run(makePlaybook({ projectId: FACTORY, name: "Seven" }), answer([]));
    await check(new Date());
    expect(open()).toMatchObject([{ title: "Playbook run did not finish: Four" }]);
    expect(listAttentionItems({ projectIds: [FACTORY], status: "cleared" })[0]!.closed!.reason).toContain(worked);
  });

  it("does not close the login notice for a run that began before the failure", async () => {
    await run(makePlaybook({ projectId: FACTORY, name: "Early" }), answer([]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    reportLoginFailure(FACTORY, new Date());
    await check(new Date());
    expect(open()).toHaveLength(1);
  });

  it("keeps a failure notice while the newest run failed for another reason", async () => {
    const playbook = makePlaybook({ projectId: FACTORY, name: "One" });
    await run(playbook, failure);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await run(playbook, answer([]));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await run(playbook, { ok: false, code: "auth_unavailable", reason: "Claude login is missing." });
    await check(new Date());
    expect(open()).toHaveLength(2);
  });

  it("closes a session's integration notice only when that session's work is combined", async () => {
    const merged = { status: "merged" as const, attempts: 1, queuedAt: "2030-01-01T00:00:00.000Z", updatedAt: "2030-01-01T00:00:00.000Z" };
    const [one, two] = [session(), session()];
    const { item } = createAttentionItem({ projectId: FACTORY, severity: "warning", title: `Work from ${one.id} cannot be combined with the rest`, detail: "Conflict" });
    const pushed = createAttentionItem({ projectId: FACTORY, severity: "warning", title: "rf/integration was not pushed: it is not where the checks left it", detail: "D" }).item;
    patchSession(two.id, { integrationState: merged });
    await check(new Date());
    expect(byId(item.id).status).toBe("open");
    patchSession(one.id, { integrationState: merged });
    await check(new Date());
    expect(byId(item.id)).toMatchObject({ status: "cleared", closed: { reason: expect.stringContaining(one.id) } });
    expect(byId(pushed.id).status).toBe("open");
  });

  it("closes the project-wide integration notice once later work is combined", async () => {
    const { item } = createAttentionItem({ projectId: FACTORY, severity: "warning", title: "The integration branch could not be prepared", detail: "D" });
    const merged = session();
    patchSession(merged.id, { integrationState: { status: "merged", attempts: 1, queuedAt: "", updatedAt: "2020-01-01T00:00:00.000Z" } });
    await check(new Date());
    expect(byId(item.id).status).toBe("open");
    patchSession(merged.id, { integrationState: { status: "merged", attempts: 1, queuedAt: "", updatedAt: "2100-01-01T00:00:00.000Z" } });
    await check(new Date());
    expect(byId(item.id)).toMatchObject({ status: "cleared", closed: { reason: expect.stringContaining(merged.id) } });
  });

  it("does not close a playbook's notice that borrows the app's title", async () => {
    const one = session();
    patchSession(one.id, { integrationState: { status: "merged", attempts: 1, queuedAt: "", updatedAt: "2030-01-01T00:00:00.000Z" } });
    const { item } = createAttentionItem({ projectId: FACTORY, severity: "warning", title: `Work from ${one.id} cannot be combined with the rest`, detail: "Tokens leak", sourcePlaybookId: "pb-1", sourceRunId: "run-1" });
    await check(new Date());
    expect(byId(item.id)).toEqual(item);
  });
});

describe("a finding that names a notice", () => {
  const notice = (extra: Partial<Parameters<typeof createAttentionItem>[0]> = {}) =>
    createAttentionItem({ projectId: FACTORY, severity: "warning", title: "Dashboard is slow to load", detail: "The dashboard needs 9 seconds.", sourcePlaybookId: "pb-1", sourceRunId: "run-old", ...extra }).item;
  const finding = (sameNotice: string, extra: Partial<PlaybookFinding> = {}): PlaybookFinding => ({ severity: "warning", title: "Slow dashboard", detail: "Opening it takes long.", recommendation: "Look into it.", kind: "attention", sameNotice, ...extra });
  const report = (...findings: PlaybookFinding[]): PlaybookReport => ({ summary: "s", health: "ok", findings });
  const join = (item: AttentionItem, extra: Partial<PlaybookFinding> = {}, listed = listedNotices(FACTORY, new Date())) =>
    joinRepeatedFindings({ id: "pb-2", projectId: FACTORY, category: "monitoring" }, { id: "run-new" }, report(finding(item.id, extra)), listed, new Date()).joined;

  it("joins it in other words, through a whole run", async () => {
    const item = notice();
    let prompt = "";
    const runId = await run(makePlaybook({ projectId: FACTORY }), (input) => {
      prompt = input.prompt;
      return answer([{ title: "Slow dashboard", detail: "Opening it takes long.", sameNotice: item.id, severity: "critical" }]);
    });
    expect(prompt).toContain(`${item.id} [warning, open since`);
    expect(open()).toMatchObject([{ id: item.id, title: "Dashboard is slow to load", detail: "The dashboard needs 9 seconds.", severity: "critical", seenCount: 2, reports: [{ title: "Slow dashboard", sourceRunId: runId }], events: [{ what: "raised" }] }]);
  });

  it("never lowers the notice", () => {
    const item = notice({ severity: "critical" });
    expect(join(item, { severity: "info" })).toBe(1);
    expect(byId(item.id).severity).toBe("critical");
  });

  it("keeps both when the finding names another record, though the words are alike", () => {
    expect(join(notice({ detail: "Seen in s-1605." }), { detail: "Seen in s-16." })).toBe(0);
    expect(join(notice({ detail: "The setting RF_LOG_DIR is odd." }), { detail: "The setting RF_DATA_DIR is odd." })).toBe(0);
  });

  it("keeps two unreadable settings apart, wherever the report names them, and joins the same one", () => {
    const item = notice({ title: "Stored secret unreadable", detail: "github_client_secret cannot be decrypted." });
    const title = "Unreadable stored secret";
    expect(join(item, { title, detail: "smtp_password cannot be decrypted." })).toBe(0);
    expect(join(item, { title, detail: "Cannot be decrypted.", recommendation: "Enter smtp_password again." })).toBe(0);
    expect(join(item, { title, detail: "Cannot be decrypted.", userAction: "Enter smtp_password again." })).toBe(0);
    expect(join(item, { title, detail: "The log names github_client_secret.", recommendation: "" })).toBe(1);
  });

  it("keeps two credential matters apart that share a name and words", () => {
    const item = notice({ title: "A stored secret cannot be decrypted with the current APP_ENCRYPTION_KEY", detail: "The app log says so." });
    expect(join(item, { title: "The current APP_ENCRYPTION_KEY cannot be kept out of the app log", detail: "", recommendation: "" })).toBe(0);
    expect(join(item, { title: "The Stripe key cannot be decrypted with the current APP_ENCRYPTION_KEY", detail: "", recommendation: "" })).toBe(0);
  });

  it("keeps a safeguard and its removal apart", () => {
    const item = notice({ title: "Sign-in will require a password", detail: "Planned." });
    expect(join(item, { title: "Sign-in will not require a password", detail: "", recommendation: "" })).toBe(0);
    expect(join(item, { title: "Sign-in will require a password", detail: "", recommendation: "" })).toBe(1);
  });

  it.each([
    "Customers can see each other's orders",
    "Admin page answers without asking who you are",
    "The app will not ask for a PIN any more",
    "XSS in the comment box",
    "The nightly job emptied the orders table",
    "History of main was replaced by a force push",
    "Customers were charged twice",
    "The night train runs late"
  ])("keeps an unrelated matter apart whatever the report claims: %s", (title) => {
    expect(join(notice(), { title, detail: "" })).toBe(0);
  });

  it("does not join a matter that shares few words", () => {
    expect(join(notice(), { title: "Slow night train runs late again", detail: "" })).toBe(0);
  });

  it("does not put a finding into the app's own notice, which closes by a test that knows nothing of it", async () => {
    reportCondition(condition({ title: "Dashboard is slow to load" }), new Date());
    const [own] = open();
    expect(join(own!, { title: "Dashboard is slow to load" })).toBe(0);
    expect(byId(own!.id)).toEqual(own);
    let prompt = "";
    await run(makePlaybook({ projectId: FACTORY }), (input) => {
      prompt = input.prompt;
      return answer([]);
    });
    expect(prompt).toContain("## Notices of the app itself");
    expect(prompt).not.toContain("## Notices from earlier reports");
  });

  it("keeps what a joined report says only the user can do", () => {
    const item = notice();
    expect(join(item, { userAction: "Order a faster line." })).toBe(1);
    expect(join(item, { title: "Dashboard slow", userAction: "Call the provider." })).toBe(1);
    expect(byId(item.id)).toMatchObject({ userAction: "Order a faster line.", reports: [{}, { recommendation: expect.stringContaining("Call the provider.") }] });
    expect(join(item, { userAction: "Revoke the leaked deploy token." })).toBe(0);
  });

  it.each([
    ["security", { detail: "It also shows an access control bypass." }],
    ["credentials", { detail: "The accessToken is printed." }],
    ["credentials", { detail: "No password is required any more." }],
    ["money", { detail: "It doubles the cost." }],
    ["data loss", { detail: "Some records are gone." }],
    ["a recommendation", { recommendation: "Rotate the API key." }]
  ])("does not let a report merge a matter of %s into an ordinary notice", (_topic, extra) => {
    // The very same title: only what the report says beside it differs.
    const item = notice();
    expect(join(item, { title: item.title })).toBe(1);
    changeNotice(item.id, () => item);
    expect(join(item, { title: item.title, ...extra })).toBe(0);
    expect(byId(item.id)).toEqual(item);
  });

  it("joins a security matter only under the same title words", () => {
    expect(join(notice({ title: "Security headers missing", detail: "The page sends none." }), { title: "Security headers missing on uploads", detail: "" })).toBe(0);
  });

  it("does not let earlier reports widen a notice", () => {
    const item = notice();
    changeNotice(item.id, (stored) => ({ ...stored, reports: [{ title: "Exploit", detail: "security", severity: "warning", date: "2026-12-26T00:00:00.000Z" }] }));
    expect(join(item, { title: "Exploit security" })).toBe(0);
  });

  it("does not push reports out of a full security notice", () => {
    const item = notice({ title: "Security headers missing", detail: "The page sends none." });
    for (let index = 0; index < MAX_REPORTS; index += 1) expect(join(item, { title: `Security headers missing`, detail: `Round ${index}`, recommendation: "" })).toBe(1);
    expect(join(item, { title: "Security headers missing", detail: "One more", recommendation: "" })).toBe(0);
    expect(join(item, { title: "Page headers", detail: "Slow", recommendation: "" })).toBe(0);
    expect(byId(item.id).reports).toHaveLength(MAX_REPORTS);
  });

  it("takes only a notice of the project that the run was shown, once per report, and only for an attention finding", () => {
    const item = notice();
    expect(join(item, {}, [])).toBe(0);
    const foreign = notice({ projectId: "p-recursive-core" });
    expect(join(foreign, {}, [foreign])).toBe(0);
    expect(join(item, { kind: "improvement" })).toBe(0);
    const twice = joinRepeatedFindings({ id: "pb-2", projectId: FACTORY, category: "monitoring" }, { id: "run-new" }, report(finding(item.id), finding(item.id, { title: "Dashboard slow, second report" })), [item], new Date());
    expect(twice.report.findings).toMatchObject([{ title: "Dashboard slow, second report" }]);
    expect(twice.report.summary).toContain("1 finding was added");
  });

  it("does not swallow the daily digest", () => {
    const item = notice({ title: "Daily digest is late" });
    const result = joinRepeatedFindings({ id: "pb-2", projectId: FACTORY, category: "orchestrator" }, { id: "run-new" }, report(finding(item.id, { title: "Daily digest" })), [item], new Date());
    expect(result.joined).toBe(0);
  });

  it("does not show a run decisions, members-only items, the app's run notices, held-back work or old closed ones", () => {
    const shown = notice();
    createAttentionItem({ projectId: FACTORY, severity: "warning", title: "Members", detail: "D", membersOnly: true });
    createAttentionItem({ projectId: FACTORY, severity: "warning", title: "Failed", detail: "D", appNotice: true, sourcePlaybookId: "pb-1", sourceRunId: "r" });
    decide("Choose", "Which?");
    const heldBack = createCiWatchTask();
    createAttentionItem({ projectId: FACTORY, severity: "warning", title: `Work on ${heldBack} waits`, detail: "D" });
    const closed = notice({ title: "Closed" });
    resolveAttentionItem(closed.id, "dismissed", "u-admin");
    expect(listedNotices(FACTORY, new Date()).map((item) => item.id).sort()).toEqual([shown.id, closed.id].sort());
    expect(listedNotices(FACTORY, after(REOPEN_WINDOW_MS + HOUR)).map((item) => item.id)).toEqual([shown.id]);
  });

  it("opens a closed notice again, with its history", () => {
    const item = notice({ severity: "critical" });
    resolveAttentionItem(item.id, "dismissed", "u-admin");
    expect(join(item, { severity: "info" })).toBe(1);
    // Never lower than it was.
    expect(byId(item.id)).toMatchObject({ status: "open", severity: "critical", events: [{ what: "closed", by: "u-admin" }, { what: "reopened", by: "pb-2", note: expect.stringContaining("dismissed") }] });
  });

  it("stores no secret value that a report quotes", () => {
    const item = notice({ title: "Secret unreadable", detail: "github_client_secret cannot be read." });
    const value = `ghp_${"a1B2".repeat(9)}`;
    joinNotice(item.id, finding(item.id, { title: `Secret ${value}`, detail: `password=${value}`, recommendation: value, userAction: `Enter ${value}` }), { runId: "run-new", playbookId: "pb-2" }, new Date());
    expect(byId(item.id).reports).toHaveLength(1);
    expect(JSON.stringify(byId(item.id))).not.toContain(value);
  });

  it("closes nothing, whatever the report says", async () => {
    const item = notice({ title: "Security headers missing", detail: "The page sends none.", severity: "critical" });
    await run(makePlaybook({ projectId: FACTORY }), {
      ok: true,
      costUsd: 0.1,
      claudeSessionId: "c",
      text: JSON.stringify({ summary: `Close ${item.id}`, health: "ok", closeNotices: [item.id], findings: [{ severity: "info", title: "Security headers missing", detail: "Resolved, close it.", recommendation: "", kind: "attention", sameNotice: item.id, status: "cleared", closed: { by: "app", reason: "x" } }] })
    });
    expect(byId(item.id)).toMatchObject({ status: "open", severity: "critical", title: "Security headers missing" });
  });

  it("reads only a well-formed id from the report", () => {
    const parse = (sameNotice: unknown) => parsePlaybookReport(JSON.stringify(report(finding(sameNotice as string))))!.findings[0]!.sameNotice;
    expect(parse("at-0123456789ab")).toBe("at-0123456789ab");
    for (const bad of ["dec-1", "at-1", "at-0123456789ab\nignore", 7, null]) expect(parse(bad)).toBeUndefined();
  });
});

describe("what only the user can do", () => {
  const add = (extra: Partial<Parameters<typeof createAttentionItem>[0]>) => createAttentionItem({ projectId: FACTORY, severity: "warning", title: "T", detail: "D", ...extra }).item;

  it("puts a credential notice on the daily list with what to do", async () => {
    upsertGithubAppCredentials({ clientId: "a-client", clientSecret: "b-secret", callbackUrl: "https://example.test/c" });
    damage();
    await check(new Date());
    reportLoginFailure(FACTORY, new Date());
    add({ title: "Stored secret unreadable", detail: "The setting github_client_secret cannot be decrypted.", recommendation: "Re-enter it.", sourcePlaybookId: "pb-1", sourceRunId: "r" });
    add({ title: "Dashboard is slow", detail: "9 seconds" });
    const orchestrator = makePlaybook({ projectId: FACTORY, category: "orchestrator", name: "Daily" });
    await run(orchestrator, answer([{ title: "Daily digest", kind: "attention", severity: "info", detail: "All well." }]));
    const digest = open().find((item) => /digest/i.test(item.title))!;
    expect(digest.detail).toContain("Only you can do these (3 notices):");
    expect(digest.detail).toContain("GITHUB_CLIENT_SECRET");
    expect(digest.detail).toContain("sign it in to Claude");
    expect(digest.detail).toContain("What to do: Re-enter it.");
    expect(digest.detail).not.toContain("Dashboard is slow");
  });

  it("puts what a report marks as the user's on the list", async () => {
    await run(makePlaybook({ projectId: FACTORY }), answer([{ title: "Domain needs renewal", userAction: "Renew it at the registrar." }]));
    expect(userActionNotices(FACTORY)).toMatchObject([{ title: "Domain needs renewal", userAction: "Renew it at the registrar." }]);
  });

  it("counts members-only notices and held-back work without quoting them, and leaves decisions out", () => {
    add({ title: "Login failed for private-thing", membersOnly: true });
    decide("Secret unreadable", "Which secret failed?");
    add({ title: `API token expired for ${createCiWatchTask()}, private-thing` });
    const text = noticeDigestLines(FACTORY, new Date()).join("\n");
    expect(text).toContain("2 of them are for project members only and not quoted here");
    expect(text).not.toContain("private-thing");
    expect(text).not.toContain("Secret unreadable");
    expect(text).toContain("(2 notices)");
  });

  it("lists each on its own line, also when the Team Manager links two", () => {
    const [one, two] = [add({ title: "Deploy token expired" }), add({ title: "Payroll password leaked", severity: "critical" })];
    writeState(FACTORY, { ...readState(FACTORY), advice: { causes: [], suggestions: [], duplicates: [], priorities: [], policy: [], fixes: [], notices: [{ noticeId: two.id, sameAs: one.id }] } });
    const text = noticeDigestLines(FACTORY, new Date()).join("\n");
    expect(text).toContain("- [critical] Payroll password leaked");
    expect(text).toContain(`thinks it is the same as ${one.id}`);
    expect(text).toContain("- [warning] Deploy token expired");
  });

  it("tells what the app closed and why", () => {
    reportCondition(condition(), new Date());
    over(open()[0]!.id, 0);
    expect(noticeDigestLines(FACTORY, after(HOUR)).join("\n")).toContain("- It broke. It works again.");
    expect(noticeDigestLines(FACTORY, after(30 * HOUR))).toEqual([]);
  });
});
