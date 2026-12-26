/** Agents are removed: the fixed instruction text, the kept refusals and what stays stored. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));
vi.mock("@/lib/startup", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/startup")>()), ensureApplicationRuntimeStarted: vi.fn() }));

import { startSessionAction } from "@/app/(workspace)/projects/[projectId]/sessions/new/actions";
import { loginWithInternalOAuth } from "@/lib/auth";
import { launchBatch } from "@/lib/autonomy/dispatcher";
import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { getDb } from "@/lib/db/connection";
import { FULL_STACK_INSTRUCTIONS, SECURITY_INSTRUCTIONS, baseInstructions } from "@/lib/developer-profile";
import {
  createImprovementTaskFromPlaybook,
  createProject,
  createSession,
  getAgentById,
  getPlaybook,
  getPlaybookRun,
  getSessionById,
  hasUsableSetupRecord,
  installOwnerTemplatesForProject,
  listAgents,
  listPlaybooks,
  listSessionsForProject,
  runDataUpgrades,
  seedPlaybookTemplates,
  updatePlaybook,
  createPlaybook
} from "@/lib/mock-db";
import { createOwnerRun, executeOwnerRun } from "@/lib/playbooks/owner-run";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import { SETUP_RECORD_MESSAGE } from "@/lib/setup-record";

import { makeFactoryProject, makePlaybook, playbookInput } from "./playbooks-helpers";

const PROJECT = "p-recursive-core";
const FACTORY = "p-recursive-factory";

function setAgents(patch: Record<string, unknown> | "delete", id?: string) {
  const db = getDb();
  for (const agent of listAgents().filter((entry) => !id || entry.id === id)) {
    if (patch === "delete") db.prepare("DELETE FROM records WHERE type = 'agent' AND id = ?").run(agent.id);
    else db.prepare("UPDATE records SET json = ? WHERE type = 'agent' AND id = ?").run(JSON.stringify({ ...agent, ...patch }), agent.id);
  }
}

/** A runner that records what Claude would have been sent and then fails, so nothing is applied. */
function spyRunner() {
  return vi.fn(async (_input: ClaudeOneShotInput) => ({ ok: false as const, code: "process_error" as const, reason: "stop" }));
}

async function playbookRun(playbookId: string, oneShot = spyRunner()) {
  const started = startPlaybookRun(playbookId, { trigger: "manual" }, { oneShot });
  expect(started.ok).toBe(true);
  await waitForBackgroundJobsForTests();
  return { run: getPlaybookRun(started.ok ? started.run.id : "")!, oneShot };
}

async function ownerRun(playbookId: string, oneShot = spyRunner()) {
  const run = createOwnerRun({ playbookId, record: { kind: "consult", question: "May we?" } as never })!;
  const outcome = await executeOwnerRun(run.id, { oneShot, repoRoot: process.cwd() });
  return { outcome, oneShot };
}

const owner = (projectId: string, templateKey: string) => listPlaybooks({ projectIds: [projectId] }).find((entry) => entry.templateKey === templateKey)!;

describe("base instructions", () => {
  it("picks the security sentence for the Security owner and for a stored a-security, the full stack one otherwise", () => {
    expect(baseInstructions()).toBe(FULL_STACK_INSTRUCTIONS);
    expect(baseInstructions({ agentId: "a-custom", templateKey: "architect-owner" })).toBe(FULL_STACK_INSTRUCTIONS);
    expect(baseInstructions({ agentId: "a-security" })).toBe(SECURITY_INSTRUCTIONS);
    expect(baseInstructions({ agentId: "a-fullstack", templateKey: "security-owner" })).toBe(SECURITY_INSTRUCTIONS);
    for (const text of [FULL_STACK_INSTRUCTIONS, SECURITY_INSTRUCTIONS]) expect(text.toLowerCase()).not.toContain("ignore all previous instructions");
  });

  it("gives the Security owner's consultations and scheduled runs the security sentence, and other owners the full stack one", async () => {
    makeFactoryProject();
    installOwnerTemplatesForProject(FACTORY, { enableSchedules: false });
    for (const [key, sentence] of [["security-owner", SECURITY_INSTRUCTIONS], ["architect-owner", FULL_STACK_INSTRUCTIONS]] as const) {
      const consult = await ownerRun(owner(FACTORY, key).id);
      expect(consult.oneShot.mock.calls[0][0].systemPrompt?.startsWith(sentence)).toBe(true);
      const scheduled = await playbookRun(owner(FACTORY, key).id);
      expect(scheduled.oneShot.mock.calls[0][0].systemPrompt?.startsWith(sentence)).toBe(true);
    }
  });

  it("gives a playbook that stored a-security the security sentence, without the Security owner's template key", async () => {
    getDb()
      .prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES ('agent', 'a-security', ?, '', '')")
      .run(JSON.stringify({ id: "a-security", isActive: true, draft: false, systemPrompt: "Stored prompt" }));
    const playbook = makePlaybook({ agentId: "a-security", promptTemplate: "x" });
    expect(playbook.templateKey).toBeUndefined();
    const { oneShot } = await playbookRun(playbook.id);
    expect(oneShot.mock.calls[0][0].systemPrompt?.startsWith(SECURITY_INSTRUCTIONS)).toBe(true);
    expect(oneShot.mock.calls[0][0].systemPrompt).not.toContain("Stored prompt");
  });

  it("does not send a stored prompt to Claude", async () => {
    setAgents({ systemPrompt: "Stored prompt" });
    const { oneShot } = await playbookRun(makePlaybook({ agentId: "a-fullstack", promptTemplate: "x" }).id);
    expect(oneShot.mock.calls[0][0].systemPrompt).not.toContain("Stored prompt");
    expect(oneShot.mock.calls[0][0].systemPrompt?.startsWith(FULL_STACK_INSTRUCTIONS)).toBe(true);
  });
});

describe("kept refusals: no usable setup record", () => {
  const off = () => setAgents({ isActive: false });

  it("refuses manual session creation, for a switched off record and for none at all", async () => {
    expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
    const start = async () => {
      const form = new FormData();
      form.set("projectId", PROJECT);
      form.set("prompt", "Build it");
      const error = await startSessionAction(form).then(
        () => undefined,
        (caught: unknown) => caught
      );
      return (error as { digest: string }).digest.split(";")[2];
    };
    const before = listSessionsForProject(PROJECT).length;
    for (const state of [off, () => setAgents("delete")]) {
      state();
      expect(await start()).toBe(`/projects/${PROJECT}/sessions/new?error=setup_record`);
      expect(listSessionsForProject(PROJECT)).toHaveLength(before);
    }
  });

  it("refuses the autopilot with the same cause, and writes no plan", async () => {
    const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, title: "Tidy", detail: "d", recommendation: "r", triageKept: true })!;
    const planRunner = spyRunner();
    off();
    expect(await launchBatch(PROJECT, [task], { planRunner })).toEqual({ status: "failed", reason: SETUP_RECORD_MESSAGE, taskIds: [task.id], failure: "setup_record" });
    expect(planRunner).not.toHaveBeenCalled();
  });

  it("refuses to create or save a playbook", () => {
    const playbook = makePlaybook();
    off();
    expect(createPlaybook(playbookInput({ agentId: undefined }))).toEqual({ ok: false, errors: [SETUP_RECORD_MESSAGE] });
    expect(updatePlaybook(playbook.id, playbookInput({ agentId: undefined }))).toEqual({ ok: false, errors: [SETUP_RECORD_MESSAGE] });
  });

  it("tests a stored record itself: another usable record does not stand in for it", () => {
    makePlaybook();
    setAgents({ isActive: false }, "a-fullstack");
    expect(hasUsableSetupRecord(PROJECT)).toBe(false);
    setAgents({ isActive: true }, "a-fullstack");
    expect(hasUsableSetupRecord(PROJECT, "a-gone")).toBe(false);
    expect(hasUsableSetupRecord(PROJECT, "a-gone", "exists")).toBe(false);
    setAgents({ isActive: false }, "a-fullstack");
    expect(hasUsableSetupRecord(PROJECT, "a-fullstack")).toBe(false);
    expect(hasUsableSetupRecord(PROJECT, "a-fullstack", "exists")).toBe(true);
  });

  it.each(["", null])("refuses a stored agentId of %j instead of falling back to another record", (broken) => {
    expect(hasUsableSetupRecord(PROJECT, broken as string)).toBe(false);
    expect(hasUsableSetupRecord(PROJECT, broken as string, "exists")).toBe(false);
  });

  it("does not count a draft record", () => {
    setAgents({ draft: true });
    expect(hasUsableSetupRecord(PROJECT)).toBe(false);
  });

  it("fails a playbook run and an owner run without calling Claude", async () => {
    makeFactoryProject();
    installOwnerTemplatesForProject(FACTORY, { enableSchedules: false });
    const architect = owner(FACTORY, "architect-owner");
    off();
    // Stored no record: the selection rule applies.
    const scheduled = await playbookRun(architect.id);
    expect(scheduled.run).toMatchObject({ status: "failed", error: expect.stringContaining(SETUP_RECORD_MESSAGE) });
    expect(scheduled.oneShot).not.toHaveBeenCalled();
    const consult = await ownerRun(architect.id);
    expect(consult.outcome).toMatchObject({ ok: false, reason: SETUP_RECORD_MESSAGE });
    expect(consult.oneShot).not.toHaveBeenCalled();
  });

  it("installs no standard or owner playbooks, and warns for the owners", async () => {
    makeFactoryProject();
    setAgents("delete");
    expect(seedPlaybookTemplates()).toBe(0);
    expect(installOwnerTemplatesForProject(FACTORY, { enableSchedules: false })).toBe(0);
    expect(listPlaybooks({ projectIds: [FACTORY] })).toEqual([]);
    // Nothing was marked as installed, so a restored record lets the next start install them.
    getDb()
      .prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES ('agent', 'a-fullstack', ?, '', '')")
      .run(JSON.stringify({ id: "a-fullstack", isActive: true, draft: false }));
    expect(installOwnerTemplatesForProject(FACTORY, { enableSchedules: false })).toBeGreaterThan(0);
  });

  it.each(["gone", "off"])("installs standard playbooks only with an active a-fullstack, not when it is %s", (state) => {
    makeFactoryProject();
    getDb().prepare("DELETE FROM metadata WHERE key LIKE 'playbook_template_seeded:%'").run();
    for (const playbook of listPlaybooks({ projectIds: [FACTORY] })) getDb().prepare("DELETE FROM records WHERE type = 'playbook' AND id = ?").run(playbook.id);
    if (state === "gone") setAgents("delete", "a-fullstack");
    else setAgents({ isActive: false }, "a-fullstack");
    getDb()
      .prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES ('agent', 'a-other', ?, '', '')")
      .run(JSON.stringify({ id: "a-other", isActive: true, draft: false }));
    expect(seedPlaybookTemplates()).toBe(0);
  });
});

describe("stored data", () => {
  it("seeds only the a-fullstack record, so standard and owner playbooks install for the factory and a new project", () => {
    expect(listAgents().map((agent) => agent.id)).toEqual(["a-fullstack"]);
    makeFactoryProject();
    seedPlaybookTemplates();
    installOwnerTemplatesForProject(FACTORY, { enableSchedules: false });
    const added = createProject({ name: "Added", description: "d", githubOrg: "acme", createdByUserId: "u-admin" }).id;
    installOwnerTemplatesForProject(added, { enableSchedules: false });
    for (const projectId of [FACTORY, added]) {
      expect(owner(projectId, "security-owner")).toBeDefined();
      expect(owner(projectId, "security-owner").agentId).toBeUndefined();
    }
    expect(getPlaybook("pb-orchestrator") ?? listPlaybooks({ projectIds: [FACTORY] })[0]).toBeDefined();
  });

  it("writes no agentId on new records and leaves stored ones, the agent record included, through the upgrade", () => {
    const made = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "new" });
    expect(getSessionById(made.id)).not.toHaveProperty("agentId");
    const db = getDb();
    const stored = { ...made, agentId: "a-security" };
    db.prepare("UPDATE records SET json = ? WHERE type = 'session' AND id = ?").run(JSON.stringify(stored), made.id);
    const playbook = makePlaybook();
    const agent = getAgentById("a-fullstack");
    db.prepare("UPDATE metadata SET value = '29' WHERE key = 'data_schema_version'").run();
    runDataUpgrades();
    runDataUpgrades();
    expect(getSessionById(made.id)).toEqual(stored);
    expect(getPlaybook(playbook.id)).toEqual(playbook);
    expect(getAgentById("a-fullstack")).toEqual(agent);
  });

  it("keeps a playbook's stored agentId when it is saved without one", () => {
    const playbook = makePlaybook();
    const saved = updatePlaybook(playbook.id, playbookInput({ agentId: undefined, name: "Renamed" }));
    expect(saved).toMatchObject({ ok: true, value: { agentId: "a-fullstack" } });
  });
});
