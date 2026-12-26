/** The model and effort of the planner, the builder and the playbooks: who sets them, what the CLI is given, and what is shown. */
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));
vi.mock("@/lib/claude/session-reflection", async (original) => ({ ...(await original<object>()), scheduleSessionReflection: vi.fn(() => true) }));

import ModelsPage from "@/app/(workspace)/playbooks/models/page";
import { saveRoleModelAction } from "@/app/(workspace)/playbooks/models/actions";
import { createPlaybookAction, updatePlaybookAction } from "@/app/(workspace)/playbooks/actions";
import PlaybooksPage from "@/app/(workspace)/playbooks/page";
import SessionRunnerPage from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/page";
import { ModelFields } from "@/components/model-fields";
import { HOST_FEATURE_MODEL } from "@/lib/agent-host/protocol";
import type { HostInfo } from "@/lib/agent-host/protocol";
import { loginWithInternalOAuth } from "@/lib/auth";
import { createSessionPlanForTests } from "./role-models-helpers";
import { recoverInterruptedSessions } from "@/lib/autonomy/recovery";
import { startOrQueueSession, waitForPlanningForTests } from "@/lib/autonomy/dispatcher";
import { failureCount } from "@/lib/autonomy/guards";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import { describeModelUse, modelChoiceErrors, modelRefusal, reportedAnother } from "@/lib/claude/models";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { upsertRuntimeSessionByComposite } from "@/lib/claude/runtime-session-repo";
import { hasHostOwnedRuntimeForAppSession, persistRuntimeEvent } from "@/lib/claude/runtime-session-service";
import type { ClaudeEvent } from "@/lib/claude/types";
import { getDb } from "@/lib/db/connection";
import { hostBackoffSnapshot } from "@/lib/agent-host/backoff";
import { startNotBefore } from "@/lib/dispatch/start-backoff";
import { runProjectPass } from "@/lib/dispatch/pass";
import {
  createImprovementTaskFromPlaybook,
  createPlaybook,
  createProject,
  createSession,
  getImprovementTask,
  getPlaybook,
  getProjectById,
  getSessionById,
  installOwnerTemplatesForProject,
  listAttentionItems,
  listAutopilotAudit,
  listClaudeUsage,
  listPlaybooks,
  patchSession,
  recordClaudeUsage,
  resolveAttentionItem,
  runDataUpgrades,
  setRoleModel,
  setSessionPlan
} from "@/lib/mock-db";
import { restoreVersionAndSchedule, updatePlaybookAndSchedule } from "@/lib/playbooks/service";
import { getRoleModel, noteRoleModelRefused, noteRoleModelWorked, noteRoleSettingsRefused, roleModelHold } from "@/lib/role-models";
import type { ModelRole } from "@/lib/types";
import { clearBusyProject, clearQueuedTasks, executingSession, PROJECT } from "./autonomy-helpers";
import { MOCK_CLAUDE, startTestHost, waitUntil } from "./agent-host-harness";
import type { TestHost } from "./agent-host-harness";
import { makePlaybook, playbookInput } from "./playbooks-helpers";
import { makeTempDir } from "./temp";

const OPERATOR = "u-operator";
const OPUS_HIGH = { model: "claude-opus-5-6", effort: "high" } as const;
const PERSON_ONLY = "Only a person can change a model or effort.";
const authOk = async () => ({ mode: "api_key" as const, env: { ANTHROPIC_API_KEY: "sk-test" } as unknown as NodeJS.ProcessEnv, info: { mode: "api_key" as const } });
const later = new Date(Date.now() + 10 * 60_000);
const set = (role: ModelRole, model?: string, effort?: "low" | "medium" | "high") => expect(setRoleModel(PROJECT, role, { model, effort }, "u-admin").ok).toBe(true);
const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const alerts = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.title.includes("model cannot be used"));

let log: string;
const starts = (): Array<{ args: string[] }> =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.started) : [];
const received = (): string[] => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line).stdin).filter(Boolean);

async function mockHost(env: Record<string, string> = {}): Promise<TestHost> {
  log = join(makeTempDir("rf-models-"), "claude.log");
  return startTestHost({ buildEnv: (_project, given) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), MOCK_CLAUDE_LOG: log, ...env, ...(given ?? {}) }) as NodeJS.ProcessEnv });
}
const deps = (host: TestHost) => ({ resolveAuth: authOk, client: host.client, claudeBinary: MOCK_CLAUDE });
const idle = (sessionId: string, subtype = "success") => waitUntil(() => getSessionById(sessionId)?.agentTurn?.subtype === subtype, 5000, `a turn that ends ${subtype}`);

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
  clearBusyProject();
  clearQueuedTasks();
});
afterEach(waitForPlanningForTests);

describe("schema step 34", () => {
  const back = () => getDb().prepare("UPDATE metadata SET value = '33' WHERE key = 'data_schema_version'").run();
  const strip = (roleModels?: object) => {
    const project = { ...getProjectById(PROJECT)!, roleModels };
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'project' AND id = ?").run(JSON.stringify(project), PROJECT);
  };

  it("gives the planner and builder of every project Opus 5.6 at high effort, and changes no playbook", () => {
    const security = makePlaybook({ name: "Security", ...OPUS_HIGH, budget: { maxBudgetUsd: 1.5, maxTurns: 40, timeoutMinutes: 10 } });
    const architect = makePlaybook({ name: "Architect", ...OPUS_HIGH });
    const unset = makePlaybook({ name: "Other" });
    strip();
    back();
    runDataUpgrades();
    expect(getProjectById(PROJECT)!.roleModels).toEqual({ planner: OPUS_HIGH, builder: OPUS_HIGH });
    for (const playbook of [security, architect, unset]) expect(getPlaybook(playbook.id)).toEqual(playbook);
  });

  it("keeps what somebody set, an emptied role included, also when it runs twice", () => {
    strip({ planner: { model: "sonnet", updatedByUserId: "u-admin" }, builder: {} });
    back();
    runDataUpgrades();
    back();
    runDataUpgrades();
    expect(getProjectById(PROJECT)!.roleModels).toEqual({ planner: { model: "sonnet", updatedByUserId: "u-admin" }, builder: {} });
    strip({ planner: { effort: "low" } });
    back();
    runDataUpgrades();
    expect(getProjectById(PROJECT)!.roleModels).toEqual({ planner: { effort: "low" }, builder: OPUS_HIGH });
  });

  it("runs on an empty database", () => {
    getDb().prepare("DELETE FROM records").run();
    back();
    runDataUpgrades();
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM records").get()).toEqual({ n: 0 });
  });

  it("gives a new project the same, and its Architect and Security too", () => {
    const project = createProject({ name: "Fresh", description: "", githubOrg: "acme", createdByUserId: "u-admin" });
    installOwnerTemplatesForProject(project.id, { enableSchedules: false });
    expect(getRoleModel(project.id, "planner")).toEqual(OPUS_HIGH);
    expect(getRoleModel(project.id, "builder")).toEqual(OPUS_HIGH);
    const owners = listPlaybooks({ projectIds: [project.id] });
    expect(owners.find((owner) => owner.templateKey === "architect-owner")).toMatchObject({ ...OPUS_HIGH, budget: { maxBudgetUsd: 5, maxTurns: 100, timeoutMinutes: 15 } });
    expect(owners.find((owner) => owner.templateKey === "security-owner")).toMatchObject({ ...OPUS_HIGH, budget: { maxBudgetUsd: 1.5, maxTurns: 40, timeoutMinutes: 10 } });
  });
});

describe("only a person changes a model or effort", () => {
  it.each([OPERATOR, "u-nobody"])("refuses %s for the planner and the builder", (userId) => {
    const before = getProjectById(PROJECT);
    expect(setRoleModel(PROJECT, "planner", { model: "haiku" }, userId)).toEqual({ ok: false, errors: [PERSON_ONLY] });
    expect(setRoleModel(PROJECT, "builder", {}, userId)).toEqual({ ok: false, errors: [PERSON_ONLY] });
    expect(getProjectById(PROJECT)).toEqual(before);
  });

  it("refuses the operator's edit, restore and new playbook with another model or effort, and lets its other edits through", () => {
    const playbook = makePlaybook({ model: "haiku" });
    const input = playbookInput({ model: "haiku" });
    expect(updatePlaybookAndSchedule(playbook.id, { ...input, model: "opus" }, { author: OPERATOR })).toEqual({ ok: false, errors: [PERSON_ONLY] });
    expect(updatePlaybookAndSchedule(playbook.id, { ...input, model: undefined }, { author: OPERATOR })).toEqual({ ok: false, errors: [PERSON_ONLY] });
    expect(updatePlaybookAndSchedule(playbook.id, { ...input, effort: "max" }, { author: OPERATOR })).toEqual({ ok: false, errors: [PERSON_ONLY] });
    expect(getPlaybook(playbook.id)).toEqual(playbook);
    expect(updatePlaybookAndSchedule(playbook.id, { ...input, instructions: "Be briefer." }, { author: OPERATOR })).toMatchObject({ ok: true });

    expect(updatePlaybookAndSchedule(playbook.id, { ...input, model: "opus" }, { author: "u-admin" })).toMatchObject({ ok: true });
    expect(restoreVersionAndSchedule(playbook.id, 1, OPERATOR)).toEqual({ ok: false, errors: [PERSON_ONLY] });
    expect(getPlaybook(playbook.id)!.model).toBe("opus");
    expect(restoreVersionAndSchedule(playbook.id, 1, "u-admin")).toMatchObject({ ok: true });

    expect(createPlaybook(playbookInput({ model: "opus" }), { author: OPERATOR })).toEqual({ ok: false, errors: [PERSON_ONLY] });
    expect(createPlaybook(playbookInput(), { author: OPERATOR })).toMatchObject({ ok: true });
  });
});

describe("model and effort values", () => {
  it("accepts a full id that is not in the list, and refuses what the CLI could read as something else", () => {
    expect(modelChoiceErrors({ model: "claude-new-7-1[1m]", effort: "xhigh" })).toEqual([]);
    for (const model of ["--dangerously-skip-permissions", "a b", "x;y", "", "a".repeat(65), "other"]) expect(modelChoiceErrors({ model }), model).toHaveLength(1);
    expect(modelChoiceErrors({ effort: "extreme" })).toEqual(["Unknown effort level."]);
    expect(setRoleModel(PROJECT, "planner", { model: "--resume" }, "u-admin").ok).toBe(false);
    expect(setRoleModel(PROJECT, "reviewer" as ModelRole, { model: "opus" }, "u-admin").ok).toBe(false);
  });

  const OPUS = "claude-opus-5-6";
  it.each([
    [`There's an issue with the selected model (${OPUS}). It may not exist or you may not have access to it.`, OPUS],
    ["There's an issue with the selected model (claude-opus-9-1). It may not exist or you may not have access to it.", "opus"],
    ["There's an issue with the selected model (us.anthropic.claude-opus-5-6-v1:0). It may not exist or you may not have access to it.", OPUS],
    ['API Error: 404 {"type":"error","error":{"type":"not_found_error","message":"model: claude-x"}}', "claude-x"],
    [`${OPUS} is not available to this account. Ask your cloud admin to enable it, or choose another model.`, OPUS],
    [`Claude Opus is not available on your Bedrock account, run /model to switch to another, or ask your admin to enable this model.`, OPUS],
    ["API Error: 400 invalid model name Choose a different model.", OPUS],
    ["There's an issue with the selected model (claude-sonnet-5-6). It may not exist or you may not have access to it.", undefined]
  ])("recognises a refused model: %s (asked %s)", (text, asked) => {
    expect(modelRefusal(text, asked)).toBe("refused");
  });

  it.each([
    ["Claude usage limit reached|1735689600", OPUS],
    ["the run hit its turn limit (error_max_turns)", OPUS],
    ["Error: ENOENT: the data model file does not exist", OPUS],
    ["The data model does not exist yet.", undefined],
    ["This feature is not available on your plan.", OPUS]
  ])("leaves an ordinary failure alone: %s", (text, asked) => {
    expect(modelRefusal(text, asked)).toBeUndefined();
    expect(modelRefusal(text, asked, true)).toBeUndefined();
  });

  it("believes a crash's own output only when it names the asked model or the selected one", () => {
    const crash = (text: string, asked?: string) => modelRefusal(text, asked, true);
    expect(crash("invalid model name")).toBeUndefined();
    expect(crash("not_found_error in the model: lib/model.ts", OPUS)).toBeUndefined();
    expect(crash("The service is not available on your machine: no model file", OPUS)).toBeUndefined();
    expect(crash("Error: opus does not exist", "opus")).toBeUndefined();
    expect(crash(`Error: ${OPUS} is not available to this account`, `${OPUS}[1m]`)).toBe("refused");
    expect(crash("There's an issue with the selected model (claude-sonnet-9). It may not exist", "sonnet")).toBe("refused");
  });

  it("tells a model ruled out or replaced by a settings file from one the account cannot use", () => {
    expect(modelRefusal("This session's model cannot be used, and the session cannot run on another. You can check availableModels and modelOverrides in the session's settings, or ask your admin.", OPUS)).toBe("settings");
    expect(modelRefusal("There's an issue with the selected model (my-own-model). It may not exist or you may not have access to it.", OPUS)).toBe("settings");
    expect(modelRefusal("There's an issue with the selected model (my-own-model). It may not exist or you may not have access to it.", "my-own-model")).toBe("refused");
  });

  it("notices another model than the one asked for", () => {
    expect(reportedAnother("claude-opus-5-6", ["claude-opus-5-6[1m]", "claude-haiku-5-5"])).toBe(false);
    expect(reportedAnother("opus", ["claude-opus-5-6"])).toBe(false);
    expect(reportedAnother("claude-opus-5-6", ["claude-sonnet-5-6"])).toBe(true);
    expect(describeModelUse({ ...OPUS_HIGH, reported: "claude-sonnet-5-6" })).toBe("Opus 5.6 at high effort (Claude Code reported Sonnet 5.6)");
    expect(describeModelUse({})).toBe("Claude Code's own default");
  });
});

const SETTINGS_REFUSAL = "This session's model cannot be used, and the session cannot run on another. You can check availableModels and modelOverrides in the session's settings, or ask your admin.";

/** Runs the real one-shot with a process that answers `reply` (a string: it crashes with that on stderr), and returns the arguments it got. */
function cli(reply: object | string) {
  const calls: string[][] = [];
  const runner = (input: ClaudeOneShotInput) =>
    runClaudeOneShot(input, {
      resolveRuntime: async () => ({ cwd: process.cwd(), env: { CLAUDE_CODE_OAUTH_TOKEN: "test-login" } as unknown as NodeJS.ProcessEnv, auth: { mode: "cli_login" } }),
      spawnImpl: (_command, args) => {
        calls.push([...args]);
        const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
        setImmediate(() => {
          child.stderr.write(typeof reply === "string" ? reply : "");
          child.stdout.end(typeof reply === "string" ? "" : JSON.stringify({ type: "result", session_id: "c", ...reply }));
          child.stdout.resume();
          child.stdout.on("end", () => setImmediate(() => child.emit("close", typeof reply === "string" ? 1 : 0, null)));
        });
        return child as never;
      }
    });
  return { runner, calls };
}
const goodPlan = { subtype: "success", total_cost_usd: 0.4, structured_output: { summary: "s", steps: ["Edit lib/a.ts"], newRepositories: [], filesToModify: 1, testSuites: 1, assumptions: [] } };
const refusal = (model: string) => ({ subtype: "success", is_error: true, total_cost_usd: 0, result: `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.` });

describe("the planner", () => {
  it("passes the project's model and effort to the CLI, revisions included, and records them", async () => {
    set("planner", "claude-opus-5-6", "high");
    const { runner, calls } = cli(goodPlan);
    const first = await createSessionPlanForTests(PROJECT, runner);
    set("planner", "haiku");
    await createSessionPlanForTests(PROJECT, runner, { rejectedPlan: "Steps:\n1. Old", refinement: "smaller" });
    set("planner");
    await createSessionPlanForTests(PROJECT, runner);
    expect(calls.map((args) => [flag(args, "--model"), flag(args, "--effort")])).toEqual([["claude-opus-5-6", "high"], ["haiku", undefined], [undefined, undefined]]);
    expect(calls.flat()).not.toContain("--fallback-model");
    expect(first).toMatchObject({ ok: true, planModel: OPUS_HIGH });
    expect(listClaudeUsage(PROJECT, "2020").filter((entry) => entry.source === "plan").map(({ model, effort }) => ({ model, effort }))).toEqual(
      expect.arrayContaining([{ ...OPUS_HIGH }, { model: "haiku", effort: undefined }])
    );
  });

  it("fails once with the setting's name when the model is refused, and then plans nothing until a person saves", async () => {
    set("planner", "claude-no-such-1", "high");
    const bad = cli(refusal("claude-no-such-1"));
    const failed = await createSessionPlanForTests(PROJECT, bad.runner);
    expect(failed).toMatchObject({ ok: false, modelRefused: true });
    expect((failed as { reason: string }).reason).toContain('"claude-no-such-1"');
    expect((failed as { reason: string }).reason).toContain("the planner under Playbooks, Models and Effort");
    expect(alerts()).toHaveLength(1);

    expect(await createSessionPlanForTests(PROJECT, bad.runner)).toMatchObject({ ok: false, modelRefused: true });
    expect(bad.calls).toHaveLength(1);

    set("planner", "claude-no-such-1", "high");
    await createSessionPlanForTests(PROJECT, bad.runner);
    expect(bad.calls).toHaveLength(2);
    set("planner", "opus");
    expect(roleModelHold(PROJECT, "planner")).toBeUndefined();
    expect(await createSessionPlanForTests(PROJECT, cli(goodPlan).runner)).toMatchObject({ ok: true });
  });

  it("goes on after a crash that only sounds like a refused model", async () => {
    set("planner", "claude-opus-5-6");
    const crash = cli("Error: ENOENT: the data model file does not exist");
    const failed = await createSessionPlanForTests(PROJECT, crash.runner);
    expect(failed).toMatchObject({ ok: false, reason: expect.stringContaining("ENOENT") });
    expect(failed).not.toHaveProperty("modelRefused");
    expect(roleModelHold(PROJECT, "planner")).toBeUndefined();
    expect(alerts()).toHaveLength(0);
  });

  it("names the settings file, and holds nothing, when one keeps the model from being used", async () => {
    set("planner", "claude-opus-5-6");
    const failed = await createSessionPlanForTests(PROJECT, cli({ subtype: "success", is_error: true, result: SETTINGS_REFUSAL }).runner);
    expect(failed).toMatchObject({ ok: false, reason: expect.stringContaining('"modelOverrides"') });
    expect((failed as { reason: string }).reason).toContain("An agent can write such a file");
    expect(failed).not.toHaveProperty("modelRefused");
    expect(roleModelHold(PROJECT, "planner")).toBeUndefined();
  });

  const settingsRefusal = () => createSessionPlanForTests(PROJECT, cli({ subtype: "success", is_error: true, result: SETTINGS_REFUSAL }).runner);

  it("waits for a person after two such failures in a row, and starts the count again after a plan that worked", async () => {
    set("planner", "claude-opus-5-6");
    await settingsRefusal();
    expect(await createSessionPlanForTests(PROJECT, cli(goodPlan).runner)).toMatchObject({ ok: true });
    expect(await settingsRefusal()).not.toHaveProperty("modelRefused");
    expect(roleModelHold(PROJECT, "planner")).toBeUndefined();

    // The second in a row: nothing counts against the task, and the next plan is not paid for.
    const held = await settingsRefusal();
    expect(held).toMatchObject({ ok: false, modelRefused: true, reason: expect.stringContaining('"availableModels"') });
    expect((held as { reason: string }).reason).toContain("the planner under Playbooks, Models and Effort");
    expect(alerts()).toMatchObject([{ severity: "critical", detail: expect.stringContaining("2 runs in a row"), recommendation: expect.stringContaining("settings files") }]);
    const next = cli(goodPlan);
    expect(await createSessionPlanForTests(PROJECT, next.runner)).toMatchObject({ modelRefused: true });
    expect(next.calls).toHaveLength(0);
    // Neither the other role nor another project waits.
    expect(roleModelHold(PROJECT, "builder")).toBeUndefined();

    set("planner", "claude-opus-5-6");
    expect(roleModelHold(PROJECT, "planner")).toBeUndefined();
    expect(await settingsRefusal()).not.toHaveProperty("modelRefused");
  });

  it("records the model it really used, the main one and not a helper's, also when nothing is set", async () => {
    const modelUsage = { "claude-haiku-5-5": { costUSD: 0.001, outputTokens: 900 }, "claude-sonnet-5-6": { costUSD: 0.4, outputTokens: 800 } };
    const { runner } = cli({ ...goodPlan, modelUsage });
    set("planner");
    const plain = await createSessionPlanForTests(PROJECT, runner);
    expect(plain).toMatchObject({ ok: true, planModel: { reported: "claude-sonnet-5-6" } });
    expect(describeModelUse((plain as { planModel: object }).planModel)).toBe("Claude Code's own default (Claude Code reported Sonnet 5.6)");
    set("planner", "sonnet", "low");
    expect(await createSessionPlanForTests(PROJECT, runner)).toMatchObject({ planModel: { model: "sonnet", effort: "low", reported: "claude-sonnet-5-6" } });
    set("planner", "claude-opus-5-6");
    expect(await createSessionPlanForTests(PROJECT, runner)).toMatchObject({ planModel: { model: "claude-opus-5-6", reported: "claude-sonnet-5-6" } });
  });

  it("does not hold a setting that was changed while the refused run was under way", () => {
    set("planner", "opus");
    noteRoleModelRefused(PROJECT, "planner", "claude-no-such-1");
    expect(roleModelHold(PROJECT, "planner")).toBeUndefined();
    expect(alerts()).toHaveLength(0);
  });

  it("counts nothing against a task whose plan was refused, and the next pass does not try", async () => {
    set("planner", "claude-no-such-1");
    const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "r", title: "Change lib/a.ts", detail: "d", recommendation: "r" })!;
    const { runner, calls } = cli(refusal("claude-no-such-1"));
    const pass = async () => {
      const outcome = await runProjectPass(PROJECT, { deps: { planRunner: runner } });
      await waitForPlanningForTests();
      return outcome;
    };
    await pass();
    expect(calls).toHaveLength(1);
    expect(getImprovementTask(task.id)).toMatchObject({ status: "queued" });
    expect(getImprovementTask(task.id)!.dispatchAttempts ?? 0).toBe(0);
    expect(getImprovementTask(task.id)!.holdUntil).toBeUndefined();
    expect(failureCount("task", task.id)).toBe(0);
    expect(await pass()).toMatchObject({ code: "model_refused" });
    expect(calls).toHaveLength(1);
  });

  it("passes a playbook's setting by name, so its failure says where to change it", async () => {
    const { runner } = cli(refusal("claude-no-such-1"));
    expect(await runner({ projectId: PROJECT, prompt: "x", model: "claude-no-such-1", modelSetting: 'the playbook "Security"' })).toMatchObject({
      ok: false,
      code: "model_refused",
      reason: expect.stringContaining('It is set for the playbook "Security"')
    });
  });
});

describe("the builder", () => {
  it("starts the CLI with the setting, keeps it while the process runs, and uses the new one after a restart", async () => {
    set("builder", "claude-opus-5-6", "high");
    const host = await mockHost();
    const session = executingSession({ idle: false });
    const started = await startAgentInBackground({ sessionId: session.id }, deps(host));
    expect(started).toMatchObject({ ok: true });
    await idle(session.id);
    expect(starts().map(({ args }) => [flag(args, "--model"), flag(args, "--effort")])).toEqual([["claude-opus-5-6", "high"]]);
    expect(getSessionById(session.id)!.agentModel).toEqual({ ...OPUS_HIGH, reported: "claude-opus-5-6", startedAt: expect.any(String) });
    const spent = () => listClaudeUsage(PROJECT, "2020").find((entry) => entry.refId === session.id);
    await waitUntil(() => Boolean(spent()), 3000, "the ledger entry");
    expect(spent()).toMatchObject(OPUS_HIGH);

    // A running process keeps its model: the message goes to it.
    set("builder", "sonnet", "low");
    expect(await startAgentInBackground({ sessionId: session.id, message: "more" }, deps(host))).toMatchObject({ alreadyRunning: true });
    expect(starts()).toHaveLength(1);
    expect(getSessionById(session.id)!.agentModel).toMatchObject(OPUS_HIGH);

    // Sent back after the process ended: a new process, the same conversation, the new setting.
    const runtimeSessionId = started.ok ? started.runtimeSessionId : "";
    await host.client.request({ op: "stop", runtimeSessionId });
    await waitUntil(() => !hasHostOwnedRuntimeForAppSession(session.id), 5000, "the process to end");
    expect(await startAgentInBackground({ sessionId: session.id, message: "fix this" }, deps(host))).toMatchObject({ ok: true, alreadyRunning: false });
    await waitUntil(() => starts().length === 2, 5000, "the second process");
    expect(flag(starts()[1].args, "--resume")).toBeTruthy();
    expect([flag(starts()[1].args, "--model"), flag(starts()[1].args, "--effort")]).toEqual(["sonnet", "low"]);
    await waitUntil(() => spent()?.model === "sonnet", 5000, "the ledger to name the new model");
    expect(spent()).toMatchObject({ effort: "low", earlierModels: [OPUS_HIGH] });
  });

  it("keeps the setting over a host update: the host resumes with the options it was started with", async () => {
    set("builder", "claude-opus-5-6", "high");
    const host = await mockHost();
    const session = executingSession({ idle: false });
    const started = await startAgentInBackground({ sessionId: session.id }, deps(host));
    await idle(session.id);
    const runtimeSessionId = started.ok ? started.runtimeSessionId : "";
    await host.client.request({ op: "pause", runtimeSessionId });
    const updated = await host.restart();
    await updated.client.request({ op: "resume", runtimeSessionId });
    await waitUntil(() => starts().length === 2, 5000, "the resumed process");
    expect([flag(starts()[1].args, "--model"), flag(starts()[1].args, "--effort")]).toEqual(["claude-opus-5-6", "high"]);
  });

  it("passes no flag when nothing is set", async () => {
    set("builder");
    const host = await mockHost();
    const session = executingSession({ idle: false });
    await startAgentInBackground({ sessionId: session.id }, deps(host));
    await waitUntil(() => starts().length === 1, 5000, "the process");
    expect(starts()[0].args).not.toContain("--model");
    expect(starts()[0].args).not.toContain("--effort");
  });

  it("fails only the session whose settings file keeps the model from being used", async () => {
    set("builder", "claude-settings-block", "high");
    const host = await mockHost();
    const session = executingSession({ idle: false });
    await startAgentInBackground({ sessionId: session.id }, deps(host));
    await waitUntil(() => getSessionById(session.id)!.status === "failed", 5000, "the session to fail");
    expect(JSON.stringify(getSessionById(session.id))).toContain("An agent can write such a file");
    expect(roleModelHold(PROJECT, "builder")).toBeUndefined();
    expect(alerts()).toHaveLength(0);
  });

  it("holds the builder after two different sessions in a row, keeps the second, and goes on once the setting is saved", async () => {
    set("builder", "claude-settings-block", "high");
    const host = await mockHost();
    const fail = async () => {
      const session = executingSession({ idle: false });
      await startAgentInBackground({ sessionId: session.id }, deps(host));
      return session;
    };
    const first = await fail();
    await waitUntil(() => getSessionById(first.id)!.status === "failed", 5000, "the first to fail");
    const second = await fail();
    await idle(second.id, "model_refused");
    expect(getSessionById(second.id)!.status).toBe("executing");
    expect(roleModelHold(PROJECT, "builder")).toContain("2 runs in a row");
    expect(alerts()).toHaveLength(1);
    await waitUntil(() => !hasHostOwnedRuntimeForAppSession(second.id), 5000, "the process to end");
    set("builder", "claude-opus-5-6", "high");
    const start = vi.fn((input: { sessionId: string; message?: string }) => startAgentInBackground(input, deps(host)));
    expect(await recoverInterruptedSessions({ start, now: later })).toContainEqual({ sessionId: second.id, outcome: "resumed" });
    await idle(second.id);
  });

  it("counts one session's failures once, and only a run that started after the last failure starts the count again", () => {
    set("builder", "claude-opus-5-6");
    const refused = (ref: string) => noteRoleSettingsRefused(PROJECT, "builder", "claude-opus-5-6", ref);
    const worked = (startedAt?: string) => noteRoleModelWorked(PROJECT, "builder", "claude-opus-5-6", startedAt);
    const [before, after] = [new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 60_000).toISOString()];
    expect([refused("s-a"), refused("s-a"), refused("s-a")]).toEqual([undefined, undefined, undefined]);
    worked(after);
    expect(refused("s-b")).toBeUndefined();
    // Its process read its settings before the failure, so its success says nothing about them.
    worked(before);
    worked(undefined);
    expect(refused("s-c")).toContain("2 runs in a row");
    // A hold is ended by a person only.
    worked(after);
    expect(roleModelHold(PROJECT, "builder")).toBeDefined();
    set("builder", "claude-sonnet-5-6");
    // A late failure of the model that was set before does not count against the new one.
    expect([refused("s-d"), refused("s-e")]).toEqual([undefined, undefined]);
    const newer = (ref: string) => noteRoleSettingsRefused(PROJECT, "builder", "claude-sonnet-5-6", ref);
    expect(newer("s-f")).toBeUndefined();
    // Nor does a success of the earlier model speak for it.
    worked(after);
    expect(newer("s-g")).toContain("2 runs in a row");
  });

  it("starts the builder's count again after a turn that worked", async () => {
    set("builder", "claude-opus-5-6", "high");
    noteRoleSettingsRefused(PROJECT, "builder", "claude-opus-5-6", "s-a");
    const host = await mockHost();
    const session = executingSession({ idle: false });
    await startAgentInBackground({ sessionId: session.id }, deps(host));
    await idle(session.id);
    expect(noteRoleSettingsRefused(PROJECT, "builder", "claude-opus-5-6", "s-b")).toBeUndefined();
  });

  it("does not start on an agent host that would drop the setting, and counts nothing", async () => {
    const host = await mockHost();
    const old = { ...host.host.info(), features: undefined } as HostInfo;
    expect(host.host.info().features).toContain(HOST_FEATURE_MODEL);
    vi.spyOn(host.client, "hello").mockResolvedValue(old);
    const session = executingSession({ idle: false });
    const refused = await startAgentInBackground({ sessionId: session.id }, deps(host));
    expect(refused).toMatchObject({ ok: false, hostOutdated: true, reason: expect.stringContaining("scripts/deploy-agent-host.sh") });
    expect(refused).not.toHaveProperty("hostUnreachable");
    expect(starts()).toHaveLength(0);
    // The host answers, so nothing else waits for it.
    expect(hostBackoffSnapshot().failures).toBe(0);

    // Recovery counts no failed resume and goes on to the next session.
    const second = executingSession({ idle: false });
    const start = vi.fn((input: { sessionId: string; message?: string }) => startAgentInBackground(input, deps(host)));
    const outcomes = await recoverInterruptedSessions({ start, now: later });
    expect(outcomes).toEqual(expect.arrayContaining([session, second].map(({ id }) => ({ sessionId: id, outcome: "skipped" }))));
    expect(start).toHaveBeenCalledTimes(outcomes.length);
    expect([session, second].map(({ id }) => failureCount("resume", id))).toEqual([0, 0]);

    // Without a setting nothing would be lost, so an old host may still start it.
    set("builder");
    expect(await startAgentInBackground({ sessionId: session.id }, deps(host))).toMatchObject({ ok: true });
  });

  it("starts an approved session on the first pass after the host's update, without a delay of its own", async () => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change lib/z/x.ts" });
    setSessionPlan(session.id, "Steps:\n1. Do it");
    const startAgent = vi.fn(async () => ({ ok: false as const, reason: "The agent host is too old.", hostOutdated: true }));
    expect(await startOrQueueSession(session.id, { startAgent })).toBe("failed");
    expect(getSessionById(session.id)).toMatchObject({ status: "approved", autoStart: true, waitReason: "The agent host is too old." });
    expect(startNotBefore(session.id)).toBe(0);
  });

  it("stops a session whose model is refused once, resumes nothing until the setting is saved, and then goes on", async () => {
    set("builder", "claude-no-such-1", "high");
    const host = await mockHost();
    const session = executingSession({ idle: false });
    const start = vi.fn((input: { sessionId: string; message?: string }) => startAgentInBackground(input, deps(host)));
    await start({ sessionId: session.id });
    await idle(session.id, "model_refused");
    await waitUntil(() => !hasHostOwnedRuntimeForAppSession(session.id), 5000, "the process to end");
    expect(getSessionById(session.id)!.status).toBe("executing");
    expect(alerts()).toHaveLength(1);
    expect(roleModelHold(PROJECT, "builder")).toContain("the builder under Playbooks, Models and Effort");

    start.mockClear();
    for (let round = 0; round < 3; round += 1) await recoverInterruptedSessions({ start, now: later });
    expect(start).not.toHaveBeenCalled();
    expect(failureCount("resume", session.id)).toBe(0);
    // A start asked for directly (a browser, a send-back) is refused too.
    expect(await start({ sessionId: session.id, message: "go" })).toMatchObject({ ok: false, modelRefused: true });
    expect(starts()).toHaveLength(1);

    set("builder", "claude-opus-5-6", "high");
    expect(await recoverInterruptedSessions({ start, now: later })).toContainEqual({ sessionId: session.id, outcome: "resumed" });
    await idle(session.id);
    expect(flag(starts()[1].args, "--model")).toBe("claude-opus-5-6");
    expect(received().at(-1)).toContain("Your last turn did not run, because the model that was set could not be used.");
  });

  it("keeps an approved session waiting with the reason while the model is refused", async () => {
    set("builder", "claude-no-such-1");
    noteRoleModelRefused(PROJECT, "builder", "claude-no-such-1");
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change lib/z/x.ts" });
    setSessionPlan(session.id, "Steps:\n1. Do it");
    const startAgent = vi.fn();
    expect(await startOrQueueSession(session.id, { startAgent })).toBe("waiting");
    expect(startAgent).not.toHaveBeenCalled();
    expect(getSessionById(session.id)!.waitReason).toContain('"claude-no-such-1"');
  });

  it("shows it when Claude Code reports another model", async () => {
    set("builder", "claude-opus-5-6", "high");
    const host = await mockHost({ MOCK_CLAUDE_REPORTS: "claude-sonnet-5-6" });
    const session = executingSession({ idle: false });
    await startAgentInBackground({ sessionId: session.id }, deps(host));
    await idle(session.id);
    expect(describeModelUse(getSessionById(session.id)!.agentModel!)).toContain("Claude Code reported Sonnet 5.6");
  });
});

describe("the cost notice of a session", () => {
  const result = (totalCostUsd: number) => ({ type: "result", subtype: "success", result: "ok", totalCostUsd }) as unknown as ClaudeEvent;
  const notices = () => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.title.includes("has cost more than $40"));

  it("comes once, at $40 for the session over all processes, and stops nothing", () => {
    const session = executingSession({ idle: false });
    const runtime = (id: string) => {
      upsertRuntimeSessionByComposite({ runtimeSessionId: id, userId: "u-admin", projectId: PROJECT, appSessionId: session.id, tabId: id, cwd: "/tmp", snapshotDir: "/tmp", status: "active", started: true });
      return (cost: number) => persistRuntimeEvent(id, result(cost));
    };
    const [first, second] = [runtime("rt-cost-1"), runtime("rt-cost-2")];
    recordClaudeUsage({ projectId: PROJECT, source: "session", costUsd: 30, refId: "s-another" });
    recordClaudeUsage({ projectId: PROJECT, source: "plan", costUsd: 1, refId: session.id });
    first(38.99);
    expect(notices()).toHaveLength(0);
    second(0.02);
    expect(notices()).toMatchObject([{ severity: "info", status: "open", detail: expect.stringContaining("$40.01") }]);
    expect(notices()[0].kind).not.toBe("decision");
    expect(getSessionById(session.id)!.status).toBe("executing");
    resolveAttentionItem(notices()[0].id, "acknowledged", "u-admin");
    first(80);
    expect(notices()).toHaveLength(1);
  });
});

it("the ledger keeps what an entry was started with before", () => {
  const entry = { id: "usage-x", projectId: PROJECT, source: "session" as const };
  recordClaudeUsage({ ...entry, costUsd: 1 });
  recordClaudeUsage({ ...entry, costUsd: 2, ...OPUS_HIGH });
  expect(recordClaudeUsage({ ...entry, costUsd: 3, ...OPUS_HIGH })).toMatchObject({ ...OPUS_HIGH, costUsd: 3, earlierModels: [{}] });
});

describe("the pages", () => {
  const signIn = async (account: "admin" | "power" | "dev") => expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
  const page = async (query: Record<string, string> = {}) => renderToStaticMarkup(await ModelsPage({ searchParams: Promise.resolve({ projectId: PROJECT, ...query }) }));
  /** Where the action redirects to, with the query that `controlFlowOutcome` leaves out. */
  const outcomeOf = async (work: Promise<unknown>) => {
    const error = await work.then(() => undefined, (thrown: unknown) => thrown);
    return String((error as { digest?: string } | undefined)?.digest ?? error).split(";")[2];
  };
  const form = (fields: Record<string, string>) => {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return data;
  };
  const save = (fields: Record<string, string>) => outcomeOf(saveRoleModelAction(form({ projectId: PROJECT, role: "planner", ...fields })));

  it("lists every role with its model and effort, and says what applies when nothing is set", async () => {
    set("planner", "claude-opus-5-6", "high");
    set("builder");
    const security = makePlaybook({ name: "Security owner", model: "haiku" });
    makePlaybook({ name: "Plain check" });
    await signIn("admin");
    const html = await page();
    expect(html).toContain("Now: Opus 5.6, effort: High");
    expect(html).toContain("Now: Claude Code&#x27;s own default, effort: Model&#x27;s own default");
    expect(html).toMatch(new RegExp(`href="/playbooks/${security.id}#edit">Security owner</a></td><td[^>]*>Newest Haiku</td>`));
    expect(html).toMatch(/Plain check<\/a><\/td><td[^>]*>Claude Code&#x27;s own default<\/td>/);
    expect(renderToStaticMarkup(await PlaybooksPage({ searchParams: Promise.resolve({}) }))).toContain('href="/playbooks/models"');
  });

  it("saves a known model, and a full id typed by hand; records who did it and answers the alert", async () => {
    await signIn("power");
    set("planner", "claude-no-such-1");
    noteRoleModelRefused(PROJECT, "planner", "claude-no-such-1");
    expect(await page()).toContain("The planner waits until you save.");
    expect(await save({ model: "claude-sonnet-5-6", effort: "medium" })).toContain("saved=planner");
    expect(getRoleModel(PROJECT, "planner")).toEqual({ model: "claude-sonnet-5-6", effort: "medium" });
    expect(alerts()).toHaveLength(0);
    const audit = listAutopilotAudit(PROJECT).find((entry) => entry.ruleId === "role_model");
    expect(audit).toMatchObject({ actorKind: "person", summary: "Changed the planner's model to Sonnet 5.6 at medium effort" });

    expect(await save({ model: "other", otherModel: "claude-new-7-1", effort: "" })).toContain("saved=planner");
    expect(getRoleModel(PROJECT, "planner")).toEqual({ model: "claude-new-7-1" });
    expect(await page()).toContain('value="claude-new-7-1"');
    expect(await page({ saved: "planner" })).toContain("Planner saved.");
  });

  it.each([
    [{ model: "other", otherModel: "" }, "model_id_missing"],
    [{ model: "opus", otherModel: "claude-new-7-1" }, "model_id_unused"],
    [{ model: "other", otherModel: "--resume" }, "model_invalid"],
    [{ model: "opus", effort: "extreme" }, "effort_unknown"],
    [{ model: "opus", role: "reviewer" }, "role_unknown"]
  ])("saves nothing for %j and says why", async (fields, code) => {
    await signIn("admin");
    const before = getProjectById(PROJECT);
    expect(await save(fields as Record<string, string>)).toContain(`error=${code}`);
    expect(getProjectById(PROJECT)).toEqual(before);
    const html = await page({ error: code });
    expect(html).toContain("Nothing was saved.");
    expect(html).not.toContain(code);
  });

  it("lets a power user save only in their own projects, and nobody else save at all", async () => {
    const other = createProject({ name: "Not mine", description: "", githubOrg: "acme", createdByUserId: "u-admin" });
    await signIn("power");
    expect(await save({ projectId: other.id, model: "haiku" })).toContain("error=project_access");
    expect(getRoleModel(other.id, "planner")).toEqual(OPUS_HIGH);
    cookieStore.clear();
    await signIn("dev");
    const before = getProjectById(PROJECT);
    expect(await save({ model: "haiku" })).toBe("/dashboard?error=access_denied");
    expect(getProjectById(PROJECT)).toEqual(before);
  });

  it("the playbook form offers the same choices and refuses contradictions instead of dropping them", async () => {
    expect(renderToStaticMarkup(<ModelFields value={{ model: "claude-new-7-1" }} />)).toMatch(/<option value="other" selected="">/);
    await signIn("admin");
    const playbook = makePlaybook({ model: "haiku" });
    const base = { playbookId: playbook.id, projectId: PROJECT, name: "N", category: "monitoring", promptTemplate: "p", windowHours: "24", maxBudgetUsd: "0.5", maxTurns: "5", timeoutMinutes: "5" };
    expect(await outcomeOf(updatePlaybookAction(form({ ...base, model: "opus", otherModel: "claude-x" })))).toContain("error=model_id_unused");
    expect(await outcomeOf(updatePlaybookAction(form({ ...base, model: "opus", effort: "extreme" })))).toContain("error=effort_unknown");
    expect(await outcomeOf(createPlaybookAction(form({ ...base, model: "other" })))).toContain("error=model_id_missing");
    expect(getPlaybook(playbook.id)).toEqual(playbook);
    expect(await outcomeOf(updatePlaybookAction(form({ ...base, model: "other", otherModel: "claude-new-7-1", effort: "high" })))).toContain("toast=saved");
    expect(getPlaybook(playbook.id)).toMatchObject({ model: "claude-new-7-1", effort: "high" });
  });

  it("a session shows what it was planned and built with, and why it waits after a refusal", async () => {
    await signIn("admin");
    const session = executingSession({ idle: false });
    setSessionPlan(session.id, "Steps:\n1. x", { planModel: OPUS_HIGH });
    patchSession(session.id, { agentModel: { model: "claude-sonnet-5-6" } });
    const render = async () => renderToStaticMarkup(await SessionRunnerPage({ params: Promise.resolve({ projectId: PROJECT, sessionId: session.id }) }));
    const html = await render();
    expect(html).toContain("Planned with Opus 5.6 at high effort.");
    expect(html).toContain("Built with Sonnet 5.6.");
    expect(html).not.toContain("Model Refused");
  });
});
