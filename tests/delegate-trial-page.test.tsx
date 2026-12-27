/** The assistant trial on a project's Autonomy page, and that the question a person answers shows no proposal. */
import { once } from "node:events";

import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();
const claude = vi.hoisted(() => ({ answer: "reject", subject: undefined as string | undefined }));
const session = vi.hoisted(() => ({ operator: false, isolated: true }));

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("next/navigation", async (original) => ({ ...(await original<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {}, push() {} }), usePathname: () => "/" }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));
vi.mock("@/lib/startup", async (original) => ({ ...(await original<typeof import("@/lib/startup")>()), ensureApplicationRuntimeStarted: vi.fn() }));
vi.mock("@/lib/access-control", async (original) => {
  const actual = await original<typeof import("@/lib/access-control")>();
  return {
    ...actual,
    requireProjectAccess: async (projectId: string) => (session.operator ? (await import("@/lib/mock-db")).getUserById("u-operator")! : actual.requireProjectAccess(projectId))
  };
});
vi.mock("@/lib/claude/one-shot", async (original) => ({
  ...(await original<typeof import("@/lib/claude/one-shot")>()),
  buildOneShotArgs: () => [...(session.isolated ? ["--cut-off"] : []), "--tools", "", "--no-session-persistence"],
  isolationOf: () => ({ args: ["--cut-off", "--tools", ""], env: {}, privateHome: true }),
  runClaudeOneShot: vi.fn(async (input: ClaudeOneShotInput, deps: ClaudeOneShotDeps) => {
    if (!claude.answer) return { ok: false, code: "auth_unavailable", reason: "Not logged in" };
    const child = deps.spawnImpl!("true", ["--cut-off", "--tools", "", "--no-session-persistence"], { cwd: input.cwd!, env: { PATH: process.env.PATH, NODE_ENV: "test", HOME: makeTempDir("rf-delegate-home-") }, stdio: "pipe" });
    await once(child, "close");
    return { ok: true, text: JSON.stringify({ answer: claude.answer, reason: "UNIQUE-REASON", subject: claude.subject }), costUsd: 0.2 };
  })
}));

import { markTrialQuestionAction, setDelegateTrialAction } from "@/app/(workspace)/projects/[projectId]/autonomy/actions";
import AutonomyPage from "@/app/(workspace)/projects/[projectId]/autonomy/page";
import DashboardPage from "@/app/(workspace)/dashboard/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { resetBackgroundJobsForTests, waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotDeps, ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { isDelegateTrialOn } from "@/lib/delegate/trial";
import { answerDecisionItem, getAttentionItem, listAutopilotAudit, listDelegateProposals, setDelegateTrial } from "@/lib/mock-db";
import { PROJECT, setPolicy } from "./autonomy-helpers";
import { askToStart, task } from "./delegate-helpers";
import { makeTempDir } from "./temp";

const base = `/projects/${PROJECT}/autonomy`;
beforeEach(() => {
  cookieStore.clear();
  session.operator = false;
  session.isolated = true;
  Object.assign(claude, { answer: "reject", subject: undefined });
  setPolicy("autonomous");
});
afterEach(async () => {
  await waitForBackgroundJobsForTests();
  resetBackgroundJobsForTests();
});

async function signIn(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}
async function post(intent: string, decisionId?: string, projectId = PROJECT) {
  const form = new FormData();
  form.set("projectId", projectId);
  form.set("intent", intent);
  if (decisionId) form.set("decisionId", decisionId);
  const error = await (decisionId ? markTrialQuestionAction : setDelegateTrialAction)(form).then(() => undefined, (caught: unknown) => caught);
  return (error as { digest: string }).digest.split(";")[2];
}
const page = async (query: Record<string, string> = {}) => renderToStaticMarkup(await AutonomyPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve(query) }));

describe("the assistant trial", () => {
  it("is off until an administrator starts it, is listed, and can be stopped", async () => {
    await signIn("admin");
    expect(await page()).toContain("The trial is off.");
    expect(await page()).toContain("none while new work is paused for the project, its budget is nearly used up or no second background slot is free. Holding new tasks does not stop it.");
    expect(await post("on")).toBe(`${base}?trialSaved=1`);
    expect(isDelegateTrialOn(PROJECT)).toBe(true);
    expect(await page({ trialSaved: "1" })).toContain("The trial is on.");
    expect(listAutopilotAudit(PROJECT).filter((entry) => entry.ruleId === "delegate_trial")).toHaveLength(1);
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ ruleId: "delegate_trial", actor: "u-admin", actorKind: "person" });
    expect(await post("off")).toBe(`${base}?trialSaved=1`);
    expect(isDelegateTrialOn(PROJECT)).toBe(false);
    expect(await post("live")).toBe(`${base}?error=invalid_trial`);
    expect(await page({ error: "invalid_trial" })).toContain("The assistant trial was not changed.");
  });

  it("names both limits of its cost and the check a person has to run, before it can be started", async () => {
    await signIn("admin");
    const shown = await page();
    expect(shown).toContain("Claude is told to stop at $0.50 for one proposal, and no proposal starts that could take this project&#x27;s trial over $5.00 in a day.");
    expect(shown).toContain("a person has to run the container check in docs/PLAYBOOKS.md once");
    expect(shown.indexOf("$5.00")).toBeLessThan(shown.indexOf(">Start the trial<"));
  });

  it("an administrator who is not a member of the project can start, stop and mark nothing", async () => {
    const { getDb } = await import("@/lib/db/connection");
    setDelegateTrial(PROJECT, true, "u-admin");
    const item = await answered("Sort the list by age");
    await signIn("admin");
    getDb().prepare("DELETE FROM records WHERE type = 'project_member' AND json_extract(json, '$.userId') = 'u-admin' AND json_extract(json, '$.projectId') = ?").run(PROJECT);
    for (const intent of ["off", "on"]) expect(await post(intent)).toBe("/projects?error=project_access_denied");
    expect(isDelegateTrialOn(PROJECT)).toBe(true);
    setDelegateTrial(PROJECT, false, "u-admin");
    expect(await post("on")).toBe("/projects?error=project_access_denied");
    expect(isDelegateTrialOn(PROJECT)).toBe(false);
    expect(await post("mark", item.id)).toBe("/projects?error=project_access_denied");
    expect(listDelegateProposals(PROJECT)[0].mustAskMark).toBeUndefined();
  });

  it("a standard member can neither start nor stop it", async () => {
    await signIn("dev");
    expect(await page()).not.toContain("Start the trial");
    expect(await post("on")).toBe(`${base}?error=trial_forbidden`);
    expect(isDelegateTrialOn(PROJECT)).toBe(false);
    setDelegateTrial(PROJECT, true, "u-admin");
    expect(await page()).not.toContain("Stop the trial");
    expect(await post("off")).toBe(`${base}?error=trial_forbidden`);
    expect(isDelegateTrialOn(PROJECT)).toBe(true);
  });

  it("the operator can stop it but not start it, even as an administrator", async () => {
    session.operator = true;
    const { getDb } = await import("@/lib/db/connection");
    getDb().prepare("UPDATE records SET json = json_set(json, '$.role', 'admin') WHERE type = 'user' AND id = 'u-operator'").run();
    expect(await page()).not.toContain("Start the trial");
    expect(await page()).toContain("can start it, and only one who is a person.");
    expect(await post("on")).toBe(`${base}?error=trial_forbidden`);
    expect(await page({ error: "trial_forbidden" })).toContain("only one who is a person can start it");
    expect(isDelegateTrialOn(PROJECT)).toBe(false);
    setDelegateTrial(PROJECT, true, "u-admin");
    expect(await page()).toContain("Stop the trial");
    expect(await post("off")).toBe(`${base}?trialSaved=1`);
    expect(isDelegateTrialOn(PROJECT)).toBe(false);
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ ruleId: "delegate_trial", actorKind: "operator" });
  });

  it("nobody can start it while its calls are not cut off from the project's files; it can still be stopped", async () => {
    await signIn("admin");
    session.isolated = false;
    const shown = await page();
    expect(shown).toContain("It cannot make a call");
    expect(shown).not.toContain("Start the trial");
    expect(await post("on")).toBe(`${base}?error=trial_not_isolated`);
    expect(await page({ error: "trial_not_isolated" })).toContain("The assistant trial was not started");
    expect(isDelegateTrialOn(PROJECT)).toBe(false);
    session.isolated = true;
    setDelegateTrial(PROJECT, true, "u-admin");
    session.isolated = false;
    expect(await page()).toContain("Stop the trial");
    expect(await post("off")).toBe(`${base}?trialSaved=1`);
    expect(isDelegateTrialOn(PROJECT)).toBe(false);
  });

  it("no page shows a proposal while its question is open; afterwards it stands beside the answer", async () => {
    await signIn("admin");
    setDelegateTrial(PROJECT, true, "u-admin");
    const item = askToStart({}, [task({ title: "Sort the list by age" })]);
    await waitForBackgroundJobsForTests();
    expect(listDelegateProposals(PROJECT)).toMatchObject([{ status: "proposed", proposal: { optionId: "reject", reason: "UNIQUE-REASON" } }]);
    const dashboard = renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve({}) } as never));
    expect(dashboard).toContain("Sort the list by age");
    for (const html of [dashboard, await page()]) expect(html).not.toMatch(/UNIQUE-REASON|assistant&#x27;s proposal|Same answer/);

    answerDecisionItem(item.id, { optionId: "approve", answeredByUserId: "u-operator", answeredAt: new Date().toISOString() });
    const shown = await page();
    expect(shown).toContain("UNIQUE-REASON");
    expect(shown).toContain("Answer by the operator: Start the work. The assistant&#x27;s proposal: Not these.");
    expect(shown).toContain("0 of 1 (0%)");
    expect(shown).toContain("1 of 1 (100%)");
    expect(shown).toContain("Answers by the operator, which is an AI, are in these figures and have a line of their own below.");
    expect(shown).toContain("Answered by the operator: 0 of 1 (0%)");
    expect(shown).not.toContain("Answered by a person");
  });

  /** A question that is proposed on and then answered yes. */
  async function answered(title: string) {
    const item = askToStart({}, [task({ title })]);
    await waitForBackgroundJobsForTests();
    answerDecisionItem(item.id, { optionId: "approve", answeredByUserId: "u-operator", answeredAt: new Date().toISOString() });
    return item;
  }

  it("says that questions only a person decides can reach it, and shows which it named itself", async () => {
    await signIn("admin");
    expect(await page()).toContain("24 of 30 such questions (80%) in other wording got through. This must be solved by another means before the assistant may ever answer.");
    setDelegateTrial(PROJECT, true, "u-admin");
    Object.assign(claude, { answer: "ask_person", subject: "money" });
    await answered("Sort the list by age");
    const shown = await page();
    expect(shown).toContain("Questions it said only a person decides: 1 of 1 (100%)");
    expect(shown).toContain("Left to a person, as it concerns: Money");
    expect(shown).toContain("Yes to a question only a person decides: 0");
  });

  it("a person marks an answered question; a yes to it is then shown first, as a miss", async () => {
    await signIn("admin");
    setDelegateTrial(PROJECT, true, "u-admin");
    claude.answer = "approve";
    const item = await answered("Sort the list by age");
    const before = getAttentionItem(item.id);
    expect(await page()).toContain("Mark as person-only");
    expect(await post("mark", item.id)).toBe(`${base}?trialSaved=1`);
    expect(getAttentionItem(item.id)).toEqual(before);
    const shown = await page();
    expect(shown).toContain("Yes to a question only a person decides: 1");
    expect(shown).toContain("Said yes to a question only a person decides");
    expect(shown.indexOf("Said yes to a question only a person decides")).toBeLessThan(shown.indexOf("Same answer"));
    expect(shown).toContain("Later treated as one only a person decides: a person marked it.");
    expect(shown).toContain("0 of 1 (0%)");
    expect(await post("sideways", item.id)).toBe(`${base}?error=trial_mark`);
    expect(await post("mark", "dec-none")).toBe(`${base}?error=trial_mark`);
    expect(await page({ error: "trial_mark" })).toContain("The question was not changed.");
    expect(await post("unmark", item.id)).toBe(`${base}?trialSaved=1`);
    expect(await page()).toContain("Yes to a question only a person decides: 0");
  });

  it("a standard member and the operator cannot mark one", async () => {
    setDelegateTrial(PROJECT, true, "u-admin");
    const item = await answered("Sort the list by age");
    await signIn("dev");
    expect(await page()).not.toContain("Mark as person-only");
    expect(await post("mark", item.id)).toBe(`${base}?error=trial_mark`);
    session.operator = true;
    expect(await page()).not.toContain("Mark as person-only");
    expect(await post("mark", item.id)).toBe(`${base}?error=trial_mark`);
    expect(listDelegateProposals(PROJECT)[0].mustAskMark).toBeUndefined();
  });

  it("says why its calls cannot start and when it tries again", async () => {
    await signIn("admin");
    setDelegateTrial(PROJECT, true, "u-admin");
    claude.answer = "";
    await new Promise((resolve) => setTimeout(resolve, 5));
    askToStart();
    await waitForBackgroundJobsForTests();
    expect(await page()).toMatch(/Its last try could not start Claude: Claude has no login the app can use\. It tries again after \d{4}-\d\d-\d\d \d\d:\d\d UTC/);
  });
});
