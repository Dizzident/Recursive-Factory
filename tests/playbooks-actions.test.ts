import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get(name: string) {
      const value = cookieStore.get(name);
      return value ? { name, value } : undefined;
    },
    set(name: string, value: string) {
      cookieStore.set(name, value);
    },
    delete(name: string) {
      cookieStore.delete(name);
    }
  }))
}));

vi.mock("@/lib/playbooks/runner", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/playbooks/runner")>()),
  startPlaybookRun: vi.fn(() => ({ ok: true, run: { id: "pr-fake" } }))
}));

import {
  acknowledgeAttentionAction,
  createPlaybookAction,
  deletePlaybookAction,
  dismissAttentionAction,
  runPlaybookAction,
  togglePlaybookAction,
  updatePlaybookAction
} from "@/app/(workspace)/playbooks/actions";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { createAttentionItem, createProject, getAttentionItem, getPlaybook, hasProjectAccess, listPlaybooks } from "@/lib/mock-db";
import { rollUpNotices } from "@/lib/notices/rollup";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import { listRegisteredJobKeys } from "@/lib/scheduler";
import { makeFactoryProject, makePlaybook } from "./playbooks-helpers";

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  const user = await loginWithInternalOAuth(account, account);
  expect(user).toBeTruthy();
  return user!;
}

function form(fields: Record<string, string | string[]>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    for (const entry of Array.isArray(value) ? value : [value]) {
      data.append(key, entry);
    }
  }
  return data;
}

async function redirectOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  const outcome = controlFlowOutcome(error);
  expect(outcome, `expected a redirect, got ${String(error)}`).toBeDefined();
  return outcome!.redirectTo!;
}

const validForm = (overrides: Record<string, string | string[]> = {}) =>
  form({
    name: "Nightly check",
    category: "monitoring",
    projectId: "p-recursive-core",
    agentId: "a-fullstack",
    triggerKind: "cron",
    cron: "0 3 * * *",
    enabled: "on",
    collectors: ["app_logs", "costs"],
    instructions: "Watch.",
    promptTemplate: "Logs {{app_logs}}",
    windowHours: "24",
    maxBudgetUsd: "0.5",
    maxTurns: "8",
    timeoutMinutes: "5",
    ...overrides
  });

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
  vi.mocked(startPlaybookRun).mockClear();
});

describe("playbook management actions", () => {
  it("send signed-out callers to login and change nothing", async () => {
    const playbook = makePlaybook();
    expect(await redirectOf(createPlaybookAction(validForm()))).toBe("/login");
    expect(await redirectOf(updatePlaybookAction(form({ playbookId: playbook.id, name: "x" })))).toBe("/login");
    expect(await redirectOf(togglePlaybookAction(form({ playbookId: playbook.id, enabled: "false" })))).toBe("/login");
    expect(await redirectOf(runPlaybookAction(form({ playbookId: playbook.id })))).toBe("/login");
    expect(await redirectOf(deletePlaybookAction(form({ playbookId: playbook.id })))).toBe("/login");
    expect(startPlaybookRun).not.toHaveBeenCalled();
    expect(getPlaybook(playbook.id)).toMatchObject({ name: "Test playbook", enabled: true });
    expect(listPlaybooks()).toHaveLength(1);
  });

  it("reject standard users for every management action", async () => {
    const playbook = makePlaybook();
    await signInAs("dev");
    for (const call of [
      () => createPlaybookAction(validForm()),
      () => updatePlaybookAction(form({ playbookId: playbook.id, name: "hacked" })),
      () => togglePlaybookAction(form({ playbookId: playbook.id, enabled: "false" })),
      () => runPlaybookAction(form({ playbookId: playbook.id })),
      () => deletePlaybookAction(form({ playbookId: playbook.id }))
    ]) {
      expect(await redirectOf(call())).toBe("/dashboard");
    }
    expect(startPlaybookRun).not.toHaveBeenCalled();
    expect(getPlaybook(playbook.id)).toMatchObject({ name: "Test playbook", enabled: true });
    expect(listPlaybooks()).toHaveLength(1);
  });

  it("lets power users create, edit, toggle, run and delete playbooks of their projects and schedules them", async () => {
    await signInAs("power");
    const createdRedirect = await redirectOf(createPlaybookAction(validForm()));
    const [created] = listPlaybooks();
    expect(createdRedirect).toBe(`/playbooks/${created.id}`);
    expect(created).toMatchObject({ name: "Nightly check", collectors: ["app_logs", "costs"], trigger: { kind: "cron", cron: "0 3 * * *" }, budget: { maxBudgetUsd: 0.5, maxTurns: 8, timeoutMinutes: 5 } });
    expect(listRegisteredJobKeys()).toContain(`playbook:${created.id}`);

    await redirectOf(updatePlaybookAction(validForm({ playbookId: created.id, name: "Renamed", projectId: "p-security-audit" })));
    expect(getPlaybook(created.id)).toMatchObject({ name: "Renamed", projectId: "p-recursive-core" });

    expect(await redirectOf(togglePlaybookAction(form({ playbookId: created.id, enabled: "false", returnTo: "//evil.example" })))).toBe("/playbooks");
    expect(getPlaybook(created.id)?.enabled).toBe(false);
    expect(listRegisteredJobKeys()).not.toContain(`playbook:${created.id}`);

    expect(await redirectOf(runPlaybookAction(form({ playbookId: created.id, input: "hello" })))).toBe(`/playbooks/${created.id}`);
    expect(startPlaybookRun).toHaveBeenCalledWith(created.id, { trigger: "manual", userId: "u-power", input: "hello" });

    expect(await redirectOf(deletePlaybookAction(form({ playbookId: created.id })))).toBe("/playbooks");
    expect(getPlaybook(created.id)).toBeUndefined();
  });

  it("validates input and reports a run that cannot start", async () => {
    await signInAs("admin");
    expect(await redirectOf(createPlaybookAction(validForm({ cron: "nope", maxBudgetUsd: "9999", collectors: ["bogus"] })))).toBe("/playbooks/new");
    expect(await redirectOf(createPlaybookAction(validForm({ projectId: "p-missing" })))).toBe("/playbooks/new");
    expect(listPlaybooks()).toHaveLength(0);

    const playbook = makePlaybook();
    vi.mocked(startPlaybookRun).mockReturnValueOnce({ ok: false, reason: "already_running" });
    expect(await redirectOf(runPlaybookAction(form({ playbookId: playbook.id })))).toBe(`/playbooks/${playbook.id}`);
    expect(await redirectOf(runPlaybookAction(form({ playbookId: "pb-missing" })))).toBe("/playbooks");
  });

  it("require access to the playbook's project", async () => {
    makeFactoryProject(); // created by the admin; the power user is not a member
    const foreign = makePlaybook({ projectId: "p-recursive-factory", name: "Foreign" });
    await signInAs("power");
    expect(await redirectOf(runPlaybookAction(form({ playbookId: foreign.id })))).toBe("/playbooks");
    expect(await redirectOf(togglePlaybookAction(form({ playbookId: foreign.id, enabled: "false" })))).toBe("/playbooks");
    expect(await redirectOf(updatePlaybookAction(validForm({ playbookId: foreign.id, name: "x" })))).toBe("/playbooks");
    expect(await redirectOf(deletePlaybookAction(form({ playbookId: foreign.id })))).toBe("/playbooks");
    expect(await redirectOf(createPlaybookAction(validForm({ projectId: "p-recursive-factory" })))).toBe("/playbooks/new");
    expect(startPlaybookRun).not.toHaveBeenCalled();
    expect(getPlaybook(foreign.id)).toMatchObject({ name: "Foreign", enabled: true });

    await signInAs("admin");
    await redirectOf(togglePlaybookAction(form({ playbookId: foreign.id, enabled: "false" })));
    expect(getPlaybook(foreign.id)?.enabled).toBe(false);
  });
});

describe("attention actions", () => {
  it("let any project member acknowledge or dismiss, but nobody else", async () => {
    const mine = createAttentionItem({ projectId: "p-recursive-core", severity: "info", title: "Mine", detail: "" }).item;
    const dismissable = createAttentionItem({ projectId: "p-recursive-core", severity: "info", title: "Dismiss me", detail: "" }).item;
    makeFactoryProject();
    const foreign = createAttentionItem({ projectId: "p-recursive-factory", severity: "info", title: "Foreign", detail: "" }).item;

    expect(await redirectOf(acknowledgeAttentionAction(form({ itemId: mine.id })))).toBe("/login");
    expect(getAttentionItem(mine.id)?.status).toBe("open");

    await signInAs("dev");
    expect(await redirectOf(acknowledgeAttentionAction(form({ itemId: mine.id, returnTo: "/dashboard#attention" })))).toBe("/dashboard#attention");
    expect(getAttentionItem(mine.id)).toMatchObject({ status: "acknowledged", acknowledgedByUserId: "u-standard" });
    expect(await redirectOf(dismissAttentionAction(form({ itemId: dismissable.id })))).toBe("/dashboard");
    expect(getAttentionItem(dismissable.id)?.status).toBe("dismissed");

    expect(await redirectOf(acknowledgeAttentionAction(form({ itemId: foreign.id })))).toBe("/dashboard");
    expect(await redirectOf(dismissAttentionAction(form({ itemId: foreign.id })))).toBe("/dashboard");
    expect(getAttentionItem(foreign.id)?.status).toBe("open");
    expect(await redirectOf(acknowledgeAttentionAction(form({ itemId: "at-missing" })))).toBe("/dashboard");

    await signInAs("admin");
    await redirectOf(acknowledgeAttentionAction(form({ itemId: foreign.id })));
    expect(getAttentionItem(foreign.id)?.status).toBe("acknowledged");
  });

  it("gives the place of a closed notice to the next one that is listed only in the rollup", async () => {
    const playbook = makePlaybook({ projectId: "p-recursive-core" });
    const items = Array.from({ length: 11 }, (_, index) => createAttentionItem({ projectId: "p-recursive-core", severity: index ? "warning" : "info", title: `Page p${index} is slow`, detail: "", sourcePlaybookId: playbook.id }).item);
    rollUpNotices("p-recursive-core", playbook.id, new Date());
    expect(getAttentionItem(items[0]!.id)!.rollupId).toBeTruthy();
    await signInAs("admin");
    await redirectOf(acknowledgeAttentionAction(form({ itemId: items[5]!.id })));
    expect(getAttentionItem(items[0]!.id)).toMatchObject({ status: "open" });
    expect(getAttentionItem(items[0]!.id)!.rollupId).toBeUndefined();
  });

  it("let only project members acknowledge or dismiss members-only items, administrators included", async () => {
    const project = createProject({ name: "Members Only", description: "x", githubOrg: "acme", createdByUserId: "u-power" });
    expect(hasProjectAccess("u-power", project.id)).toBe(true);
    expect(hasProjectAccess("u-admin", project.id)).toBe(false);
    expect(hasProjectAccess("u-standard", project.id)).toBe(false);
    const alert = (title: string) => createAttentionItem({ projectId: project.id, severity: "warning", title, detail: "", membersOnly: true }).item;
    const first = alert("First alert");
    const second = alert("Second alert");
    const ordinary = createAttentionItem({ projectId: project.id, severity: "info", title: "Ordinary", detail: "" }).item;

    for (const account of ["admin", "dev"] as const) {
      await signInAs(account);
      for (const act of [acknowledgeAttentionAction, dismissAttentionAction]) {
        expect(await redirectOf(act(form({ itemId: first.id, returnTo: "/dashboard#attention" })))).toBe("/dashboard");
        expect(getAttentionItem(first.id)?.status).toBe("open");
        expect(getAttentionItem(first.id)?.acknowledgedByUserId).toBeUndefined();
      }
    }

    await signInAs("power");
    await redirectOf(acknowledgeAttentionAction(form({ itemId: first.id })));
    expect(getAttentionItem(first.id)).toMatchObject({ status: "acknowledged", acknowledgedByUserId: "u-power" });
    await redirectOf(dismissAttentionAction(form({ itemId: second.id })));
    expect(getAttentionItem(second.id)).toMatchObject({ status: "dismissed", acknowledgedByUserId: "u-power" });

    await signInAs("admin");
    await redirectOf(acknowledgeAttentionAction(form({ itemId: ordinary.id })));
    expect(getAttentionItem(ordinary.id)).toMatchObject({ status: "acknowledged", acknowledgedByUserId: "u-admin" });
  });
});
