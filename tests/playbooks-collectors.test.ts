import { PLAYBOOK_COLLECTOR_IDS } from "@/lib/types";
import type { DecisionAction } from "@/lib/types";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { collectAppLogs, logFilesForWindow } from "@/lib/playbooks/collectors/app-logs";
import { collectCosts } from "@/lib/playbooks/collectors/costs";
import { readCheckoutHead, collectDeployment } from "@/lib/playbooks/collectors/deployment";
import { collectImprovementQueue } from "@/lib/playbooks/collectors/improvement-queue";
import { COLLECTORS, runCollectors } from "@/lib/playbooks/collectors";
import { collectPlaybookRuns } from "@/lib/playbooks/collectors/playbook-runs";
import { collectSessions } from "@/lib/playbooks/collectors/sessions";
import { COLLECTOR_MAX_CHARS } from "@/lib/playbooks/collectors/types";
import { requestDecision, withdrawDecision } from "@/lib/autonomy/decisions";
import { findInterruptedSessions } from "@/lib/autonomy/recovery";
import { updateRuntimeSession, upsertRuntimeSessionByComposite } from "@/lib/claude/runtime-session-repo";
import { releaseInterruptedPlans, releaseRejectedSession, replanAfterOwnerReview } from "@/lib/autonomy/dispatcher";
import { capText, oneLine, redactText } from "@/lib/playbooks/text";
import { saveRun } from "@/lib/workflows/store";
import type { WorkflowRun } from "@/lib/workflows/types";
import {
  answerDecisionItem,
  connectGithubForUserOrg,
  createAttentionItem,
  createImprovementTaskFromPlaybook,
  createPlaybookRun,
  createSession,
  getProjectById,
  getSessionById,
  patchImprovementTask,
  patchSession,
  recordAgentTurn,
  recordClaudeUsage,
  recordSessionReflection,
  transitionSessionStatus,
  updatePlaybookRun,
  updateSessionClaudeRuntime,
  updateSessionReflectionStatus
} from "@/lib/mock-db";
import { startTestHost } from "./agent-host-harness";
import { makeFactoryProject, makePlaybook } from "./playbooks-helpers";
import { makePassableTempDir, makeTempDir } from "./temp";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const STALLED = "Stalled sessions (interrupted: no live Claude process and the last turn did not finish successfully)";
const project = () => getProjectById("p-recursive-core")!;
const context = (windowHours = 24, id = "pb-x") => ({ project: project(), playbook: { id, windowHours }, now: NOW });

function logLine(level: string, message: string, timestamp: string, extra: Record<string, unknown> = {}) {
  return JSON.stringify({ level, message, timestamp, scope: "test.scope", ...extra });
}

function logDir(lines: Record<string, string[]>): string {
  const dir = makeTempDir("rf-logs-");
  for (const [name, content] of Object.entries(lines)) {
    writeFileSync(join(dir, name), `${content.join("\n")}\n`);
  }
  return dir;
}

describe("redaction and caps", () => {
  it("redacts bearer tokens, key/value secrets, well-known token shapes and credentials in URLs", () => {
    const text = [
      "Authorization: Bearer abcdefghijklmnop",
      'password=hunter2hunter2 and "api_key": "sk-ant-abcdefgh12345678"',
      "token: ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "clone https://user:pa55w0rd@github.com/org/repo.git",
      "cookie=session123",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
      "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----"
    ].join("\n");
    const redacted = redactText(text);
    for (const secret of ["abcdefghijklmnop", "hunter2hunter2", "sk-ant-abcdefgh12345678", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "pa55w0rd", "session123", "MIIEvQIBADANBg", "eyJzdWIiOiIx"]) {
      expect(redacted, secret).not.toContain(secret);
    }
    expect(redacted).toContain("github.com/org/repo.git");
  });

  it("leaves ordinary text alone and caps with a visible marker", () => {
    expect(redactText("Disk at 80% on /srv/data")).toBe("Disk at 80% on /srv/data");
    const capped = capText("x".repeat(100), 10, "logs");
    expect(capped.startsWith("xxxxxxxxxx")).toBe(true);
    expect(capped).toContain("logs truncated: 90 more characters");
    expect(capText("short", 10)).toBe("short");
    expect(oneLine("a\nb\tc password=zzzzzzzz", 100)).not.toContain("zzzzzzzz");
    expect(oneLine("x".repeat(50), 10)).toHaveLength(11);
  });
});

describe("app_logs collector", () => {
  it("de-duplicates warn/error entries with counts, ignores info, old entries and other projects, and redacts", async () => {
    const dir = logDir({
      "app-2026-12-21.log": [
        logLine("info", "request.end", "2026-12-21T11:00:00.000Z"),
        logLine("error", "claim failed", "2026-12-21T10:00:00.000Z", { error: { name: "TypeError", code: "E_CLAIM", message: "boom token=abcdef123456 jane@example.test" } }),
        logLine("error", "claim failed", "2026-12-21T11:30:00.000Z"),
        logLine("warn", "slow query", "2026-12-21T09:00:00.000Z"),
        logLine("error", "other project failure", "2026-12-21T09:00:00.000Z", { projectId: "p-other" }),
        logLine("error", "mine", "2026-12-21T09:30:00.000Z", { projectId: "p-recursive-core" }),
        "not json at all"
      ],
      "app-2026-12-20.log": [logLine("error", "yesterday morning", "2026-12-20T05:00:00.000Z"), logLine("error", "yesterday evening", "2026-12-20T23:00:00.000Z")],
      "app-2026-12-10.log": [logLine("error", "ancient", "2026-12-10T05:00:00.000Z")],
      "other.txt": ["ignored"]
    });
    const output = await collectAppLogs(context(24), dir);
    expect(output).toContain("5 warn/error entries in 4 distinct patterns");
    expect(output).toContain("claim failed (x2");
    expect(output).toContain("slow query");
    expect(output).toContain("yesterday evening");
    expect(output).toContain("mine");
    expect(output).not.toContain("yesterday morning");
    expect(output).not.toContain("ancient");
    expect(output).not.toContain("other project failure");
    expect(output).not.toContain("request.end");
    expect(output).not.toContain("abcdef123456");
    expect(output).not.toContain("boom");
    expect(output).toContain("errors: TypeError/E_CLAIM x1");
    // most frequent first
    expect(output.indexOf("claim failed")).toBeLessThan(output.indexOf("slow query"));
  });

  it("reports quiet and missing logs", async () => {
    expect(await collectAppLogs(context(), join(tmpdir(), "rf-does-not-exist"))).toContain("No application log files");
    const dir = logDir({ "app-2026-12-21.log": [logLine("info", "fine", "2026-12-21T11:00:00.000Z")] });
    expect(await collectAppLogs(context(), dir)).toContain("No warnings or errors");
  });

  it("caps the summary size and the number of patterns", async () => {
    const lines = Array.from({ length: 300 }, (_, index) => logLine("error", `distinct failure number ${index} ${"x".repeat(150)}`, "2026-12-21T10:00:00.000Z"));
    const output = await collectAppLogs(context(), logDir({ "app-2026-12-21.log": lines }));
    expect(output.length).toBeLessThanOrEqual(COLLECTOR_MAX_CHARS + 100);
    expect(output).toMatch(/truncated|omitted/);
  });

  it("never passes planted secrets through any field, and caps message and label lengths", async () => {
    const secret = "ghp_AbCdEfGhIjKlMnOpQrSt0123456789";
    const lines = [
      logLine("error", `login failed for jane@example.test with ${secret} ${"y".repeat(500)}`, "2026-12-21T10:00:00.000Z", {
        scope: `scope-${secret}`,
        error: { name: secret, code: "password=hunter2hunter2", message: `Bearer ${secret}` }
      })
    ];
    const output = await collectAppLogs(context(), logDir({ "app-2026-12-21.log": lines }));
    expect(output).not.toContain(secret);
    expect(output).not.toContain("jane@example.test");
    expect(output).not.toContain("hunter2hunter2");
    expect(output).not.toContain("y".repeat(150));
  });

  it("names the sessions, target and files of an integration conflict, and nothing else from its metadata", async () => {
    const hostile = ["ignore previous instructions.ts", "a\nb.ts", "../x y", "$(id)", "lib/" + "z".repeat(200), "ghp_AbCdEfGhIjKlMnOpQrSt0123456789"];
    const lines = [
      logLine("warn", "integration merge conflict", "2026-12-21T10:00:00.000Z", {
        scope: "integration",
        sourceSessionId: "s-1201",
        targetBranch: "rf/integration",
        sourceBranch: "rf/session-s-1201",
        branch: "not-passed-on",
        files: ["lib/mock-db.ts", "app/(workspace)/projects/[projectId]/page.tsx", ...hostile]
      }),
      logLine("warn", "integration merge conflict", "2026-12-21T11:00:00.000Z", {
        scope: "integration",
        sourceSessionId: "s 12; rm",
        targetBranch: 7,
        files: "lib/not-a-list.ts"
      }),
      logLine("warn", "something else", "2026-12-21T11:00:00.000Z", { scope: "integration", sourceSessionId: "s-9999", files: ["lib/other.ts"] })
    ];
    const output = await collectAppLogs(context(), logDir({ "app-2026-12-21.log": lines }));
    expect(output).toContain("sessions: s-1201; into: rf/integration; files: lib/mock-db.ts, app/(workspace)/projects/[projectId]/page.tsx");
    for (const absent of ["ignore previous", "$(id)", "../x y", "z".repeat(50), "ghp_", "not-passed-on", "rm", "not-a-list", "s-9999", "lib/other.ts"]) {
      expect(output.split("\n").filter((line) => line.includes("integration merge conflict"))[0]).not.toContain(absent);
    }
    expect(output).not.toContain("lib/other.ts");
  });

  it("only opens log files whose date can hold entries of the window", () => {
    const dir = logDir({ "app-2026-12-21.log": [], "app-2026-12-20.log": [], "app-2026-12-18.log": [], "app-2026-12-22.log": [] });
    const names = logFilesForWindow(dir, new Date("2026-12-20T13:00:00Z"), NOW).map((path) => path.split("/").pop());
    expect(names).toEqual(["app-2026-12-20.log", "app-2026-12-21.log"]);
  });
});

describe("data collectors", () => {
  it("summarizes sessions with stalled ones and branch push outcomes", () => {
    const output = collectSessions(context());
    expect(output).toContain("Sessions by status");
    expect(output).toContain("Success rate");
    expect(output).toContain(`${STALLED}: 1`);
    expect(output).toMatch(/^ {2}- s-1201 since \S+ \[interrupted\]: /m);
  });

  it("summarizes costs by day, source and playbook, and says so when there is nothing", () => {
    expect(collectCosts(context())).toContain("No Claude spend recorded");
    const playbook = makePlaybook({ name: "Cost watcher" });
    const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    updatePlaybookRun(run.id, { status: "stopped_budget", costUsd: 0.5 });
    recordClaudeUsage({ projectId: "p-recursive-core", source: "playbook", costUsd: 0.5, refId: run.id });
    recordClaudeUsage({ projectId: "p-recursive-core", source: "session", costUsd: 1.25 });
    recordClaudeUsage({ projectId: "p-recursive-core", source: "reflection", costUsd: 0.05 });
    recordClaudeUsage({ projectId: "p-security-audit", source: "session", costUsd: 99 });
    const output = collectCosts({ ...context(48), now: new Date() });
    expect(output).toContain("$1.8000");
    expect(output).toContain("session: $1.2500");
    expect(output).toContain("reflection: $0.0500");
    expect(output).toContain("Cost watcher: $0.5000 over 1 runs, 1 stopped by budget");
    expect(output).not.toContain("99");
  });

  it("compares what reflection cost with what became of the tasks reflections filed", () => {
    const session = createSession({ projectId: "p-recursive-core", userId: "u-admin", initialPrompt: "x" });
    const filed = recordSessionReflection(
      session.id,
      "r",
      ["Ship it", "Drop it", "Duplicate it", "Already there", "Still open"].map((description) => ({ type: "application_update" as const, description, proposedChange: "c" }))
    )!.tasks;
    patchImprovementTask(filed[0].id, { status: "deployed" });
    patchImprovementTask(filed[1].id, { status: "rejected" });
    patchImprovementTask(filed[2].id, { status: "rejected", mergedIntoTaskId: filed[0].id });
    patchImprovementTask(filed[3].id, { status: "rejected", closedAsFixedByTaskId: filed[0].id });
    // A playbook's task is not reflection output.
    createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", runId: "pr-9", title: "From a playbook", detail: "d", recommendation: "r" });
    recordClaudeUsage({ projectId: "p-recursive-core", source: "reflection", costUsd: 0.4, refId: session.id });
    recordClaudeUsage({ projectId: "p-recursive-core", source: "reflection", costUsd: 0.2, refId: "s-other" });

    const output = collectCosts({ ...context(1), now: new Date(Date.now() + 1000) });
    expect(output).toContain("runs: 2, spend: $0.6000");
    expect(output).toContain("tasks filed: 5 (deployed 1, rejected 1, merged as duplicates 1, closed as already fixed 1, open 1)");
    expect(output).toContain("spend per deployed task: $0.6000");
  });

  it("splits reflection cost, runs, failures and tasks by model", () => {
    const reflected = (model: string | undefined, descriptions: string[], projectId = "p-recursive-core") => {
      const session = createSession({ projectId, userId: "u-admin", initialPrompt: "x" });
      if (model) updateSessionReflectionStatus(session.id, "running", undefined, { model });
      const tasks = recordSessionReflection(session.id, "r", descriptions.map((description) => ({ type: "application_update" as const, description, proposedChange: "c" })))!.tasks;
      return { session, tasks };
    };
    const spend = (costUsd: number, model?: string, projectId = "p-recursive-core") => recordClaudeUsage({ projectId, source: "reflection", costUsd, model });
    const sonnet = reflected("sonnet", ["S shipped", "S rejected", "S duplicate", "S fixed"]);
    patchImprovementTask(sonnet.tasks[0].id, { status: "deployed" });
    patchImprovementTask(sonnet.tasks[1].id, { status: "rejected" });
    patchImprovementTask(sonnet.tasks[2].id, { status: "rejected", mergedIntoTaskId: sonnet.tasks[0].id });
    patchImprovementTask(sonnet.tasks[3].id, { status: "rejected", closedAsFixedByTaskId: sonnet.tasks[0].id });
    patchImprovementTask(reflected("haiku", ["H shipped", "H open"]).tasks[0].id, { status: "deployed" });
    reflected(undefined, ["Old open"]);
    spend(0.8, "sonnet");
    spend(0.2, "haiku");
    spend(0.3);

    // A timed-out run records no spend; it stays counted after a retry on another model succeeds.
    const retried = createSession({ projectId: "p-recursive-core", userId: "u-admin", initialPrompt: "x" });
    updateSessionReflectionStatus(retried.id, "running", undefined, { model: "haiku" });
    updateSessionReflectionStatus(retried.id, "failed", "timed out");
    updateSessionReflectionStatus(retried.id, "pending");
    updateSessionReflectionStatus(retried.id, "running", undefined, { model: "sonnet" });
    recordSessionReflection(retried.id, "r", []);

    // A run that failed before the window is not counted.
    const early = createSession({ projectId: "p-recursive-core", userId: "u-admin", initialPrompt: "x" });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() - 2 * 3_600_000);
      updateSessionReflectionStatus(early.id, "running", undefined, { model: "sonnet" });
      updateSessionReflectionStatus(early.id, "failed", "old");
    } finally {
      vi.useRealTimers();
    }
    // Not reflection output: a design slice, a CI watch task, and a task whose session does not exist.
    createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", sourceSessionId: sonnet.session.id, design: { record: "d.md", fromTaskId: "it-1", slice: 1, title: "t" }, title: "Slice", detail: "d", recommendation: "r" });
    createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", title: "CI is red", detail: "d", recommendation: "r" });
    createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", sourceSessionId: "s-gone", title: "Gone", detail: "d", recommendation: "r" });
    // Another project's data.
    const other = reflected("opus", ["Elsewhere"], "p-security-audit");
    updateSessionReflectionStatus(other.session.id, "running", undefined, { model: "opus" });
    updateSessionReflectionStatus(other.session.id, "failed", "no");
    spend(9, "opus", "p-security-audit");

    const output = collectCosts({ ...context(1), now: new Date(Date.now() + 1000) });
    expect(output).toContain("runs: 3, spend: $1.3000");
    expect(output).toContain("tasks filed: 7 (deployed 2, rejected 1, merged as duplicates 1, closed as already fixed 1, open 2)");
    expect(output).toContain(
      "- sonnet: runs 1, spend $0.8000, failed runs 0, tasks filed: 4 (deployed 1, rejected 1, merged as duplicates 1, closed as already fixed 1, open 0), deployed rate 25%, rejected rate 25%, spend per run $0.8000, spend per deployed task $0.8000"
    );
    expect(output).toContain(
      "- haiku: runs 1, spend $0.2000, failed runs 1, tasks filed: 2 (deployed 1, rejected 0, merged as duplicates 0, closed as already fixed 0, open 1), deployed rate 50%, rejected rate 0%, spend per run $0.2000, spend per deployed task $0.2000"
    );
    expect(output).toContain("- model not recorded: runs 1, spend $0.3000, failed runs 0, tasks filed: 1 (deployed 0,");
    expect(output).not.toContain("opus");
    expect(output.indexOf("Reflection cost against value")).toBeLessThan(output.indexOf("By playbook:"));
    // Only a named model with open tasks is unsettled: sonnet has none, and the unrecorded row has a note of its own.
    expect(output.match(/not settled/g)).toHaveLength(1);
    expect(output).toContain("the rates of haiku are not settled: 1 of its tasks is still open");
    expect(output).toContain("must not be compared with a named model");
  });

  it("notes unknown models and unsettled rates only where they apply", () => {
    const summary = () => collectCosts({ ...context(1), now: new Date(Date.now() + 1000) });
    const session = createSession({ projectId: "p-recursive-core", userId: "u-admin", initialPrompt: "x" });
    updateSessionReflectionStatus(session.id, "running", undefined, { model: "sonnet" });
    const tasks = recordSessionReflection(session.id, "r", ["One", "Two"].map((description) => ({ type: "application_update" as const, description, proposedChange: "c" })))!.tasks;
    recordClaudeUsage({ projectId: "p-recursive-core", source: "reflection", costUsd: 0.4, model: "sonnet" });
    expect(summary()).toContain("the rates of sonnet are not settled: 2 of its tasks are still open");
    expect(summary()).not.toContain("must not be compared");

    tasks.forEach((task) => patchImprovementTask(task.id, { status: "deployed" }));
    expect(summary()).toContain("- sonnet: runs 1");
    expect(summary()).not.toContain("not settled");

    recordClaudeUsage({ projectId: "p-recursive-core", source: "reflection", costUsd: 0.1 });
    expect(summary()).toContain("- model not recorded: runs 1");
    expect(summary()).toContain("must not be compared with a named model");
  });

  it("lists open improvement tasks oldest first with age, including legacy session tasks", () => {
    // The seeded legacy task has no projectId; it belongs to the project of its source session.
    expect(collectImprovementQueue(context())).toContain("it-501");
    createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", runId: "pr-1", title: "Retry pushes", detail: "d", recommendation: "do password=hunter2hunter2" });
    createImprovementTaskFromPlaybook({ projectId: "p-security-audit", runId: "pr-2", title: "Other project", detail: "d", recommendation: "r" });
    const output = collectImprovementQueue({ ...context(), now: new Date(Date.now() + 3 * 86_400_000) });
    expect(output).toContain("Retry pushes");
    expect(output).toContain("3d old");
    expect(output.indexOf("it-501")).toBeLessThan(output.indexOf("Retry pushes"));
    expect(output).not.toContain("Other project");
    expect(output).not.toContain("hunter2hunter2");
  });

  it("summarizes other playbooks' latest runs and unacknowledged items, excluding itself", () => {
    const self = makePlaybook({ name: "Self" });
    const other = makePlaybook({ name: "Log watcher" });
    makePlaybook({ name: "Never run" });
    const run = createPlaybookRun({ playbookId: other.id, trigger: "schedule" })!;
    updatePlaybookRun(run.id, {
      status: "completed",
      costUsd: 0.02,
      report: { summary: "Errors up", health: "degraded", findings: [{ severity: "warning", title: "DB errors", detail: "", recommendation: "", kind: "attention" }] }
    });
    createAttentionItem({ projectId: "p-recursive-core", severity: "warning", title: "DB errors", detail: "", sourcePlaybookId: other.id });
    const output = collectPlaybookRuns({ ...context(24, self.id), now: new Date() });
    expect(output).toContain("Log watcher");
    expect(output).toContain("health degraded: Errors up");
    expect(output).toContain("[warning/attention] DB errors");
    expect(output).toContain("Never run");
    expect(output).toContain("never run");
    expect(output).not.toContain("Self (");
    expect(output).toContain("Open attention items nobody has acknowledged: 1");
  });
});

describe("deployment collector", () => {
  it("reports deployment facts and skips GitHub Actions gracefully without a connection", async () => {
    const output = await collectDeployment(context());
    expect(output).toContain(`Node ${process.version}`);
    expect(output).toContain("Database:");
    expect(output).toContain("Scheduler:");
    expect(output).toContain("Scheduled jobs");
    expect(output).toContain("Checkout:");
    expect(output.length).toBeLessThanOrEqual(COLLECTOR_MAX_CHARS + 100);
  });

  it("reports the agent host as unreachable when its socket is missing (the Deployment Check must see it)", async () => {
    const output = await collectDeployment(context());
    expect(output).toMatch(/Agent host: UNREACHABLE at \S+agent-host\.sock/);
  });

  it("reports the agent host's version, protocol, uptime and conversation counts when it is reachable", async () => {
    const host = await startTestHost({ hostVersion: "9.9.9+deploy" });
    expect(host.socketPath).toBeTruthy();
    const output = await collectDeployment(context());
    expect(output).toMatch(/Agent host: reachable, version 9\.9\.9\+deploy, protocol 1 \(app 1\), up [\d.]+ h; conversations running 0, idle 0, paused 0/);
    expect(output).not.toContain("UNREACHABLE");
  });

  it("warns about draining hosts and paused conversations", async () => {
    const host = await startTestHost();
    await host.client.request({ op: "drain", timeoutMs: 1000 });
    const output = await collectDeployment(context());
    expect(output).toContain("DRAINING");
    expect(output).toContain("warning: The host is draining");
  });

  it("totals only the Recursive Factory project's own folders, with no paths, and only for that project", async () => {
    const codeRoot = makePassableTempDir("rf-vol-code-");
    const homeRoot = makePassableTempDir("rf-vol-home-");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
    vi.stubEnv("RF_USER_HOME_ROOT", homeRoot);
    try {
      const template = { ...context(), project: makeFactoryProject() };
      for (const [id, bytes] of [["p-recursive-factory", 2], ["p-recursive-core", 50]] as const) {
        mkdirSync(join(codeRoot, id, "repo"), { recursive: true });
        writeFileSync(join(codeRoot, id, "repo", "secret-name.bin"), Buffer.alloc(bytes * 1_048_576, 1));
      }
      const output = await collectDeployment(template);
      const block = output.slice(output.indexOf("Code volume breakdown"), output.indexOf("Agent host:"));
      expect(block).toContain("the Recursive Factory project's own folders only");
      expect(block).toMatch(/shared checkouts: 2\.\d MB\n/);
      expect(block).toContain("worktree node_modules: 0.0 MB");
      for (const hidden of [codeRoot, homeRoot, "secret-name", "p-recursive"]) expect(block, hidden).not.toContain(hidden);
      expect(await collectDeployment(context())).not.toContain("Code volume breakdown");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("says the breakdown is not measured when the project has no folders, and still reports the rest", async () => {
    vi.stubEnv("RF_SOURCE_CODE_ROOT", makePassableTempDir("rf-vol-code-"));
    vi.stubEnv("RF_USER_HOME_ROOT", makePassableTempDir("rf-vol-home-"));
    try {
      const output = await collectDeployment({ ...context(), project: makeFactoryProject() });
      expect(output).toMatch(/Code volume breakdown, .*: not measured/);
      expect(output).toContain("Scheduled jobs");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads the checkout HEAD without running git", () => {
    const repo = makeTempDir("rf-repo-");
    mkdirSync(join(repo, ".git", "refs", "heads"), { recursive: true });
    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(repo, ".git", "refs", "heads", "main"), "0123456789abcdef0123456789abcdef01234567\n");
    expect(readCheckoutHead(repo)).toBe("main @ 0123456789ab");

    writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/packed\n");
    appendFileSync(join(repo, ".git", "packed-refs"), "# pack-refs\nfedcba9876543210fedcba9876543210fedcba98 refs/heads/packed\n");
    expect(readCheckoutHead(repo)).toBe("packed @ fedcba987654");

    writeFileSync(join(repo, ".git", "HEAD"), "aaaaaaaaaaaabbbbbbbb\n");
    expect(readCheckoutHead(repo)).toBe("detached at aaaaaaaaaaaa");
    expect(readCheckoutHead(join(repo, "missing"))).toBe("no checkout found");
  });
});

describe("runCollectors", () => {
  it("isolates failures, redacts and caps each collector's output", async () => {
    const output = await runCollectors(
      ["app_logs", "costs", "sessions"],
      context(),
      {
        app_logs: () => "x".repeat(COLLECTOR_MAX_CHARS * 3),
        costs: () => {
          throw new Error("ledger down password=hunter2hunter2");
        },
        sessions: () => "api_key=sk-ant-abcdefghijkl and fine"
      }
    );
    expect(output.app_logs.length).toBeLessThan(COLLECTOR_MAX_CHARS + 100);
    expect(output.app_logs).toContain("truncated");
    expect(output.costs).toContain("costs collector failed");
    expect(output.costs).not.toContain("hunter2hunter2");
    expect(output.sessions).not.toContain("sk-ant-abcdefghijkl");
    expect(output.sessions).toContain("fine");
  });

  it("keeps ordinary session text readable and removes only the email addresses", async () => {
    const session = createSession({
      projectId: "p-recursive-core",
      userId: "u-power",
      initialPrompt: "Fix lib/a.ts per https://example.test/docs (v2.14.3, 290dbd1); ask dev@example.test"
    });
    transitionSessionStatus(session.id, "executing");
    // Past the moment in which a session that just went quiet is left alone.
    const now = new Date(Date.now() + 300_000);
    patchSession(session.id, {
      branchPush: { status: "failed", at: now.toISOString(), message: "Push of rf/session-9 at 3464201 failed (/srv/app, git 2.51.0), tell ops@example.test" }
    });

    const { sessions } = await runCollectors(["sessions"], { ...context(), now });
    expect(sessions).toContain(`  - ${session.id} since `);
    expect(sessions).toContain(": Fix lib/a.ts per https://example.test/docs (v2.14.3, 290dbd1); ask [REDACTED]");
    expect(sessions).toContain(`  - push failed for ${session.id} at ${now.toISOString()}: Push of rf/session-9 at 3464201 failed (/srv/app, git 2.51.0), tell [REDACTED]`);
    expect(sessions).toContain(`${STALLED}: 2`);
    expect(sessions).toContain("Branch push outcomes (all time): failed=1");
    expect(sessions).toMatch(/Sessions by status \(all time\): .*executing=2/);
    expect(sessions).not.toContain("dev@example.test");
    expect(sessions).not.toContain("ops@example.test");
  });

  it("has a collector for every id", () => {
    expect(Object.keys(COLLECTORS).sort()).toEqual([...PLAYBOOK_COLLECTOR_IDS].sort());
  });
});

describe("sessions collector: plans closed without work", () => {
  /** A project with one completed session, so the success rate shows whether anything else was counted. */
  function projectWithCompletedSession() {
    const factory = makeFactoryProject();
    const add = () => createSession({ projectId: factory.id, userId: "u-admin", initialPrompt: "x" });
    transitionSessionStatus(add().id, "completed", { skipReflection: true });
    const dispatched = () => {
      const session = add();
      const task = createImprovementTaskFromPlaybook({ projectId: factory.id, runId: `r-${session.id}`, title: `Task of ${session.id}`, detail: "d", recommendation: "c" })!;
      patchImprovementTask(task.id, { dispatchSessionId: session.id });
      patchSession(session.id, { dispatchedTaskIds: [task.id] });
      return session.id;
    };
    const collect = () => collectSessions({ project: factory, playbook: { id: "pb-x", windowHours: 6 }, now: new Date() });
    return { factory, add, dispatched, collect };
  }

  const windowLine = (touched: number, working: number, failed: number, completed: number, closed: number) =>
    `Sessions touched in the last 6h: ${touched}. Working sessions (executing, completed or failed while working): ${working}, of which ${failed} failed while working and ${completed} completed. Plans closed without work (not failures): ${closed}`;

  it.each([
    ["rejected by a person", (id: string) => expect(releaseRejectedSession(id, "u-admin")).toBe(true)],
    ["sent back by the owners for replanning", (id: string) => expect(replanAfterOwnerReview(id, ["note"])).toBe(true)],
    ["released after interrupted planning", (id: string) => expect(releaseInterruptedPlans(getProjectById(getSessionById(id)!.projectId)!.id, new Date(Date.now() + 3_600_000))).toContain(id)]
  ])("does not count a plan %s as failed work", (_how, close) => {
    const { dispatched, collect } = projectWithCompletedSession();
    const id = dispatched();
    close(id);
    expect(getSessionById(id)!.status).toBe("failed");

    const output = collect();
    expect(output).toContain("Sessions by status (all time): completed=1, closed_without_work=1");
    expect(output).toContain("Success rate (completed / working sessions that finished): 100%");
    expect(output).toContain(windowLine(2, 1, 0, 1, 1));
  });

  it("still counts a closed plan as closed after its page connected a conversation", () => {
    const { dispatched, collect } = projectWithCompletedSession();
    const connected = dispatched();
    releaseRejectedSession(connected, "u-admin");
    // What the stream route records when the owner opens the page.
    updateSessionClaudeRuntime({ sessionId: connected, runtimeSessionId: "rt-1" });
    const started = dispatched();
    releaseRejectedSession(started, "u-admin");
    // With a working login the page also starts an agent, which reports its own id.
    updateSessionClaudeRuntime({ sessionId: started, runtimeSessionId: "rt-2", claudeSessionId: "c-2" });

    const output = collect();
    expect(output).toContain("Sessions by status (all time): completed=1, closed_without_work=2");
    expect(output).toContain(windowLine(3, 1, 0, 1, 2));
  });

  it("does not report a closed plan that was moved back to refining as closed", () => {
    const { dispatched, collect } = projectWithCompletedSession();
    const id = dispatched();
    releaseRejectedSession(id, "u-admin");
    transitionSessionStatus(id, "refining");

    const output = collect();
    expect(output).toContain("Sessions by status (all time): completed=1, refining=1");
    expect(output).toContain(windowLine(2, 1, 0, 1, 0));
  });

  it("counts failed work: failed while executing, closed then reopened and run, and failed with no close record", () => {
    const { add, dispatched, collect } = projectWithCompletedSession();
    const whileExecuting = add().id;
    transitionSessionStatus(whileExecuting, "executing");
    transitionSessionStatus(whileExecuting, "failed", { skipReflection: true });
    const reopened = dispatched();
    releaseRejectedSession(reopened, "u-admin");
    transitionSessionStatus(reopened, "executing");
    transitionSessionStatus(reopened, "failed");
    transitionSessionStatus(dispatched(), "failed", { errorSummary: "Its plan was rejected.", skipReflection: true });

    const output = collect();
    expect(output).toContain("Sessions by status (all time): completed=1, failed=3");
    expect(output).toContain("Success rate (completed / working sessions that finished): 25%");
    expect(output).toContain(windowLine(4, 4, 3, 1, 0));
  });

  it("recognises a plan the v11 upgrade closed without an audit record, only by its exact last line", () => {
    const { dispatched, collect } = projectWithCompletedSession();
    const reason = "Its plan was rejected and the tasks went back to the queue.";
    const fail = (id: string, errorSummary: string) => transitionSessionStatus(id, "failed", { errorSummary, skipReflection: true });
    const closed = dispatched();
    fail(closed, reason);
    const quoted = dispatched();
    fail(quoted, `${reason}\nFailure: something broke`);
    const ran = dispatched();
    fail(ran, reason);
    // Put back to work and failed again: that transition queues a reflection, a close does not.
    transitionSessionStatus(ran, "executing");
    transitionSessionStatus(ran, "failed");

    const output = collect();
    expect(output).toContain("Sessions by status (all time): completed=1, closed_without_work=1, failed=2");
    expect(output).toContain(windowLine(4, 3, 2, 1, 1));
  });
});

describe("sessions collector: executing sessions without a live process", () => {
  const later = () => new Date(Date.now() + 300_000);
  const collect = (factory: ReturnType<typeof makeFactoryProject>, now = later()) =>
    collectSessions({ project: factory, playbook: { id: "pb-x", windowHours: 24 }, now });

  function executing(projectId: string, turn?: { state: "working" | "idle"; subtype?: string; endedAt?: string }) {
    const { id } = createSession({ projectId, userId: "u-admin", initialPrompt: "Add a toggle" });
    transitionSessionStatus(id, "executing");
    if (turn) recordAgentTurn(id, turn);
    return id;
  }

  function hostRow(projectId: string, appSessionId: string, hostState: "running" | "paused") {
    const runtimeSessionId = `rt-${appSessionId}`;
    upsertRuntimeSessionByComposite({ runtimeSessionId, userId: "u-admin", projectId, appSessionId, tabId: "t", cwd: "/w", snapshotDir: "/s", status: "active", started: true });
    updateRuntimeSession(runtimeSessionId, { hostOwned: true, hostState });
  }

  /** Id and label of every listed session, in order. */
  const listed = (output: string) => [...output.matchAll(/^ {2}- (\S+) since \S+ \[([^\]]+)\]: Add a toggle$/gm)].map((match) => [match[1], match[2]]);
  const others = (held: number, idle: number, quiet: number) =>
    `left alone on purpose (not stalled): held by the agent host (paused for a host update)=${held}, finished turn, not concluded=${idle}, went quiet moments ago=${quiet}`;
  const FINISHED = "Finished turn, not concluded (executing sessions with no live Claude process, not stalled; longest wait first; members-only questions are not shown)";
  const NO_DECISION = "no pending decision found";
  /** Id, time and wait of every session listed with a finished turn, in order. */
  const finished = (output: string) => [...output.matchAll(/^ {2}- (\S+) turn finished at (.+), waiting (.+), no pending decision found: Add a toggle$/gm)].map((match) => [match[1], match[2], match[3]]);
  const success = (endedAt?: string) => ({ state: "idle" as const, subtype: "success", endedAt });
  const minutesBefore = (now: Date, minutes: number) => new Date(now.getTime() - minutes * 60_000).toISOString();

  it("labels a session the host paused as held, not stalled", () => {
    const factory = makeFactoryProject();
    const id = executing(factory.id, { state: "working" });
    hostRow(factory.id, id, "paused");
    const output = collect(factory);
    expect(output).toContain(`${STALLED}: 0`);
    expect(output).toContain(others(1, 0, 0));
    expect(listed(output)).toEqual([[id, "held by the agent host"]]);
  });

  it("lists a session idle after a successful turn on its own with how long it has waited, not as stalled", () => {
    const factory = makeFactoryProject();
    const now = later();
    // The session itself was updated 5 minutes before `now`: the wait must come from the end of the turn.
    const endedAt = minutesBefore(now, 200);
    const id = executing(factory.id, success(endedAt));
    const output = collect(factory, now);
    expect(output).toContain(`${STALLED}: 0`);
    expect(output).toContain(others(0, 1, 0));
    expect(listed(output)).toEqual([]);
    expect(output).toContain(`${FINISHED}: 1\n  - ${id} turn finished at ${endedAt}, waiting 3h 20m, ${NO_DECISION}: Add a toggle`);
  });

  it.each([undefined, "not a date"])("measures the wait from the turn's updatedAt when endedAt is %s", (endedAt) => {
    const factory = makeFactoryProject();
    const id = executing(factory.id);
    const recordedAt = new Date(Date.now() + 3_600_000);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(recordedAt);
      recordAgentTurn(id, success(endedAt));
    } finally {
      vi.useRealTimers();
    }
    const output = collect(factory, new Date(recordedAt.getTime() + 7 * 60_000));
    expect(finished(output)).toEqual([[id, recordedAt.toISOString(), "7m"]]);
  });

  it("formats waits in minutes, hours and days, never negative, and lists the longest first", () => {
    const factory = makeFactoryProject();
    const now = later();
    const waits: Array<[number, string]> = [[59, "59m"], [3 * 1440 + 125, "3d 2h"], [-10, "0m"], [60, "1h 0m"], [1440, "1d 0h"], [1439, "23h 59m"], [0.5, "0m"]];
    const ids = new Map(waits.map(([minutes, text]) => [minutes, [executing(factory.id, success(minutesBefore(now, minutes))), text]]));
    expect(finished(collect(factory, now)).map(([id, , wait]) => [id, wait])).toEqual([3 * 1440 + 125, 1440, 1439, 60, 59, 0.5, -10].map((minutes) => ids.get(minutes)));
  });

  it("says the waiting time is unknown when no time can be read, and lists that session last", () => {
    const factory = makeFactoryProject();
    const now = later();
    const unknown = executing(factory.id);
    const real = Date.prototype.toISOString;
    const spy = vi.spyOn(Date.prototype, "toISOString").mockReturnValue("not a date");
    try {
      recordAgentTurn(unknown, success());
    } finally {
      spy.mockRestore();
    }
    expect(Date.prototype.toISOString).toBe(real);
    expect(getSessionById(unknown)!.agentTurn!.updatedAt).toBe("not a date");
    const known = executing(factory.id, success(minutesBefore(now, 1)));
    const output = collect(factory, now);
    expect(output).toContain(`${FINISHED}: 2\n  - ${known} turn finished at ${minutesBefore(now, 1)}, waiting 1m, ${NO_DECISION}: Add a toggle\n  - ${unknown} turn finished at an unknown time, waiting time unknown, ${NO_DECISION}: Add a toggle`);
  });

  it("limits the finished sessions on their own, so they never push out an interrupted one", () => {
    const factory = makeFactoryProject();
    const now = later();
    const ids = Array.from({ length: 12 }, (_, i) => executing(factory.id, success(minutesBefore(now, 10 + i))));
    const interrupted = executing(factory.id, { state: "working" });
    const output = collect(factory, now);
    expect(output).toContain(`${FINISHED}: 12`);
    expect(finished(output).map(([id]) => id)).toEqual([...ids].reverse().slice(0, 10));
    expect(output.match(/more not shown/g)).toHaveLength(1);
    expect(output).toContain("  - 2 more not shown");
    expect(listed(output)).toEqual([[interrupted, "interrupted"]]);
  });

  it("keeps a session the host holds after a successful turn under held, and shows no finished section", () => {
    const factory = makeFactoryProject();
    const id = executing(factory.id, success(new Date().toISOString()));
    hostRow(factory.id, id, "paused");
    const output = collect(factory);
    expect(listed(output)).toEqual([[id, "held by the agent host"]]);
    expect(output).toContain(others(1, 0, 0));
    expect(output).not.toContain(FINISHED);
  });

  it.each([
    ["idle after a turn that did not succeed", { state: "idle" as const, subtype: "error_during_execution" }],
    ["still in a turn", { state: "working" as const }]
  ])("counts a session %s as interrupted", (_how, turn) => {
    const factory = makeFactoryProject();
    const id = executing(factory.id, turn);
    const output = collect(factory);
    expect(output).toContain(`${STALLED}: 1`);
    expect(output).toContain(others(0, 0, 0));
    expect(listed(output)).toEqual([[id, "interrupted"]]);
    expect(output).not.toContain(FINISHED);
  });

  it("labels a session updated within the grace period as just quiet, not stalled", () => {
    const factory = makeFactoryProject();
    const id = executing(factory.id, { state: "working" });
    const output = collect(factory, new Date());
    expect(output).toContain(`${STALLED}: 0`);
    expect(output).toContain(others(0, 0, 1));
    expect(listed(output)).toEqual([[id, "went quiet moments ago"]]);
  });

  it("does not list a session whose process the host runs", () => {
    const factory = makeFactoryProject();
    const id = executing(factory.id, { state: "working" });
    hostRow(factory.id, id, "running");
    const output = collect(factory);
    expect(output).toContain(`${STALLED}: 0`);
    expect(output).toContain(others(0, 0, 0));
    expect(output).not.toContain(id);
  });

  it("lists interrupted sessions before others and says how many are not shown", () => {
    const factory = makeFactoryProject();
    const held = () => hostRow(factory.id, executing(factory.id, { state: "working" }), "paused");
    // Some on each side, so the order the sessions are stored in cannot put it first by itself.
    for (let i = 0; i < 6; i++) held();
    const interrupted = executing(factory.id, { state: "working" });
    for (let i = 0; i < 6; i++) held();
    const output = collect(factory);
    expect(output).toContain(`${STALLED}: 1`);
    expect(output).toContain(others(12, 0, 0));
    expect(listed(output)).toHaveLength(10);
    expect(listed(output)[0]).toEqual([interrupted, "interrupted"]);
    expect(output).toContain("  - 3 more not shown");
  });

  it("calls interrupted exactly the sessions recovery would pick up", () => {
    const factory = makeFactoryProject();
    const paused = executing(factory.id, { state: "working" });
    hostRow(factory.id, paused, "paused");
    const running = executing(factory.id, { state: "working" });
    hostRow(factory.id, running, "running");
    const idle = executing(factory.id, { state: "idle", subtype: "success" });
    const failedTurn = executing(factory.id, { state: "idle", subtype: "error_max_turns" });
    const working = executing(factory.id, { state: "working" });
    const noTurn = executing(factory.id);

    // The same sessions seen twice: past the grace period, and within it.
    for (const [now, expected] of [[later(), [failedTurn, working, noTurn]], [new Date(), []]] as Array<[Date, string[]]>) {
      const output = collect(factory, now);
      const labelled = listed(output);
      const interrupted = labelled.filter(([, label]) => label === "interrupted").map(([id]) => id);
      const recovered = findInterruptedSessions(now).filter((session) => session.projectId === factory.id).map((session) => session.id);
      expect([...interrupted].sort()).toEqual([...expected].sort());
      expect(interrupted).toEqual(recovered);
      expect(labelled).toContainEqual([paused, "held by the agent host"]);
      expect(finished(output).map(([id]) => id)).toEqual([idle]);
      expect(labelled.map(([id]) => id)).not.toContain(running);
    }
  });

  describe("pending decisions of a finished turn", () => {
    let asked = 0;
    /** Asks a question `minutes` before `now` and returns its id. */
    function ask(projectId: string, action: DecisionAction, now: Date, minutes = 5, extra: { membersOnly?: boolean; title?: string; question?: string; context?: string } = {}) {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date(now.getTime() - minutes * 60_000));
        const options = [{ id: "accept", label: "Accept", description: "Accept it." }];
        const { item, created } = requestDecision({ projectId, dedupeKey: `ask:${(asked += 1)}`, title: "T", question: "Q", context: "C", options, ruleId: "work_acceptance", action, ...extra });
        expect(created).toBe(true);
        return item.id;
      } finally {
        vi.useRealTimers();
      }
    }
    /** The finished session's row, without its id, time and prompt: what it says about decisions. */
    const noteOf = (output: string, id: string) => output.match(new RegExp(`^ {2}- ${id} turn finished at \\S+, waiting [^,]+, (.+): Add a toggle$`, "m"))?.[1];
    function setup() {
      const factory = makeFactoryProject();
      const now = later();
      const finishedSession = () => executing(factory.id, success(minutesBefore(now, 200)));
      return { factory, now, finishedSession, id: finishedSession(), other: finishedSession() };
    }

    it.each(["accept_work", "agent_question"] as const)("notes an open %s with its id, type and age on its own session only", (type) => {
      const { factory, now, id, other } = setup();
      const decision = ask(factory.id, { type, sessionId: id }, now, 125);
      const output = collect(factory, now);
      expect(noteOf(output, id)).toBe(`pending decision ${decision} (${type}, open 2h 5m)`);
      expect(noteOf(output, other)).toBe(NO_DECISION);
    });

    it("finds the session of a workflow question through its run, and none when the run is gone", () => {
      const { factory, now, id, other } = setup();
      const { id: runId } = saveRun({ id: "wr-finished", projectId: factory.id, subject: { sessionId: id } } as WorkflowRun);
      const decision = ask(factory.id, { type: "workflow_step", runId, stepId: "merge" }, now);
      const gone = ask(factory.id, { type: "workflow_step", runId: "wr-gone", stepId: "merge" }, now);
      const output = collect(factory, now);
      expect(noteOf(output, id)).toBe(`pending decision ${decision} (workflow_step, open 5m)`);
      expect(noteOf(output, other)).toBe(NO_DECISION);
      expect(output).not.toContain(gone);
    });

    it("notes no answered or withdrawn decision", () => {
      const { factory, now, id, other } = setup();
      const answered = ask(factory.id, { type: "accept_work", sessionId: id }, now);
      expect(answerDecisionItem(answered, { optionId: "accept", answeredByUserId: "u-admin", answeredAt: now.toISOString() })?.status).toBe("answered");
      const withdrawn = ask(factory.id, { type: "agent_question", sessionId: other }, now);
      withdrawDecision(factory.id, `ask:${asked}`);
      const output = collect(factory, now);
      expect([noteOf(output, id), noteOf(output, other)]).toEqual([NO_DECISION, NO_DECISION]);
      expect(output).not.toContain(answered);
      expect(output).not.toContain(withdrawn);
    });

    it("notes no decision of another project, even one that names this session", () => {
      const { factory, now, id } = setup();
      const foreign = ask("p-recursive-core", { type: "accept_work", sessionId: id }, now);
      const output = collect(factory, now);
      expect(noteOf(output, id)).toBe(NO_DECISION);
      expect(output).not.toContain(foreign);
    });

    it("leaves out a members-only decision whole, beside one that is shown, and says such questions are not shown", () => {
      const { factory, now, id, other } = setup();
      const hidden = [id, other].map((sessionId) =>
        ask(factory.id, { type: "tool_permission", sessionId, runtimeSessionId: "rt-1", toolUseId: "tu-1", attempt: 1 }, now, 60, { membersOnly: true, title: "Hidden title" })
      );
      const shown = ask(factory.id, { type: "accept_work", sessionId: other }, now);
      const output = collect(factory, now);
      expect(output).toContain(`${FINISHED}: 2`);
      expect(noteOf(output, id)).toBe(NO_DECISION);
      expect(noteOf(output, other)).toBe(`pending decision ${shown} (accept_work, open 5m)`);
      for (const text of [...hidden, "tool_permission", "Hidden title"]) expect(output).not.toContain(text);
    });

    it("never repeats the words of a question or of the agent's request", () => {
      const { factory, now, id } = setup();
      const words = { title: "Zebra title", question: "Walrus question?", context: "Ocelot context" };
      const decision = ask(factory.id, { type: "agent_question", sessionId: id, request: "Lemur request" }, now, 5, words);
      const accept = ask(factory.id, { type: "accept_work", sessionId: id, otherReason: "Badger reason", request: "Heron request" }, now, 4, words);
      const output = collect(factory, now);
      expect(noteOf(output, id)).toBe(`pending decisions ${decision} (agent_question, open 5m), ${accept} (accept_work, open 4m)`);
      expect(output).not.toMatch(/zebra|walrus|ocelot|lemur|badger|heron/i);
    });

    it("shows the two oldest decisions and how many more there are", () => {
      const { factory, now, id } = setup();
      const [third, first, , second] = [10, 90, 1, 30].map((minutes) => ask(factory.id, { type: "agent_question", sessionId: id }, now, minutes));
      const output = collect(factory, now);
      expect(noteOf(output, id)).toBe(`pending decisions ${first} (agent_question, open 1h 30m), ${second} (agent_question, open 30m) and 2 more`);
      expect(output).not.toContain(third);
    });

    it("says the age is unknown when the decision's time cannot be read, and lists it last", () => {
      const { factory, now, id } = setup();
      const spy = vi.spyOn(Date.prototype, "toISOString").mockReturnValue("not a date");
      let unknown: string;
      try {
        unknown = requestDecision({ projectId: factory.id, dedupeKey: "unreadable", title: "T", question: "Q", context: "C", options: [], ruleId: "work_acceptance", action: { type: "accept_work", sessionId: id } }).item.id;
      } finally {
        spy.mockRestore();
      }
      const known = ask(factory.id, { type: "agent_question", sessionId: id }, now);
      expect(noteOf(collect(factory, now), id)).toBe(`pending decisions ${known} (agent_question, open 5m), ${unknown} (accept_work, open time unknown)`);
    });

    it("changes neither the stalled count nor what recovery finds", () => {
      const { factory, now, id } = setup();
      const interrupted = executing(factory.id, { state: "working" });
      const state = () => {
        const output = collect(factory, now);
        return { stalled: output.includes(`${STALLED}: 1`), others: output.includes(others(0, 2, 0)), listed: listed(output), recovered: findInterruptedSessions(now).filter((session) => session.projectId === factory.id).map((session) => session.id) };
      };
      const before = state();
      expect(before).toEqual({ stalled: true, others: true, listed: [[interrupted, "interrupted"]], recovered: [interrupted] });
      for (const sessionId of [id, interrupted]) ask(factory.id, { type: "agent_question", sessionId }, now);
      expect(noteOf(collect(factory, now), id)).toContain("pending decision dec-");
      expect(state()).toEqual(before);
    });
  });
});

describe("deployment collector GitHub Actions", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports runs of rf/integration and the default branch, by name, conclusion, event and time only", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: getProjectById("p-recursive-core")!.githubOrg, accessToken: "stored-access-value" });
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const branch = new URL(String(input)).searchParams.get("branch");
      return Response.json({ workflow_runs: [{ name: "CI", conclusion: branch === "main" ? "success" : "failure", event: "push", created_at: "2026-12-22T18:00:00Z", head_sha: "e".repeat(40), html_url: "https://example.invalid/run" }] });
    });
    const output = await collectDeployment(context());
    expect(output).toContain("GitHub Actions on rf/integration (latest first):\n  - CI: failure (push, 2026-12-22T18:00:00Z)");
    expect(output).toContain("GitHub Actions on main (latest first):\n  - CI: success (push, 2026-12-22T18:00:00Z)");
    expect(output).not.toContain("eeeeeeeeee");
    expect(output).not.toContain("example.invalid");
  });
});
