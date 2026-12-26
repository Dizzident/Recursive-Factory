/** The assistant trial on a project's Autonomy page, and that the question a person answers shows no proposal. */
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();
const session = vi.hoisted(() => ({ operator: false, flags: [] as string[] }));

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
  buildOneShotArgs: () => session.flags,
  runClaudeOneShot: vi.fn(async () => ({ ok: true, text: JSON.stringify({ answer: "reject", reason: "UNIQUE-REASON" }), costUsd: 0.2 }))
}));

import { setDelegateTrialAction } from "@/app/(workspace)/projects/[projectId]/autonomy/actions";
import AutonomyPage from "@/app/(workspace)/projects/[projectId]/autonomy/page";
import DashboardPage from "@/app/(workspace)/dashboard/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { resetBackgroundJobsForTests, waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { isDelegateTrialOn } from "@/lib/delegate/trial";
import { answerDecisionItem, listAutopilotAudit, listDelegateProposals, setDelegateTrial } from "@/lib/mock-db";
import { PROJECT, setPolicy } from "./autonomy-helpers";
import { askToStart, task } from "./delegate-helpers";

const base = `/projects/${PROJECT}/autonomy`;
beforeEach(() => {
  cookieStore.clear();
  session.operator = false;
  session.flags = ["--tools", "", "--strict-mcp-config", "--setting-sources", ""];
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
async function post(intent: string) {
  const form = new FormData();
  form.set("projectId", PROJECT);
  form.set("intent", intent);
  const error = await setDelegateTrialAction(form).then(() => undefined, (caught: unknown) => caught);
  return (error as { digest: string }).digest.split(";")[2];
}
const page = async (query: Record<string, string> = {}) => renderToStaticMarkup(await AutonomyPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve(query) }));

describe("the assistant trial", () => {
  it("is off until an administrator starts it, is listed, and can be stopped", async () => {
    await signIn("admin");
    expect(await page()).toContain("The trial is off.");
    expect(await post("on")).toBe(`${base}?trialSaved=1`);
    expect(isDelegateTrialOn(PROJECT)).toBe(true);
    expect(await page({ trialSaved: "1" })).toContain("The trial is on.");
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ ruleId: "delegate_trial", actor: "u-admin", actorKind: "person" });
    expect(await post("off")).toBe(`${base}?trialSaved=1`);
    expect(isDelegateTrialOn(PROJECT)).toBe(false);
    expect(await post("live")).toBe(`${base}?error=invalid_trial`);
    expect(await page({ error: "invalid_trial" })).toContain("The assistant trial was not changed.");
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
    session.flags = [];
    const shown = await page();
    expect(shown).toContain("It cannot make a call");
    expect(shown).not.toContain("Start the trial");
    expect(await post("on")).toBe(`${base}?error=trial_not_isolated`);
    expect(await page({ error: "trial_not_isolated" })).toContain("The assistant trial was not started");
    expect(isDelegateTrialOn(PROJECT)).toBe(false);
    setDelegateTrial(PROJECT, true, "u-admin");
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
  });
});
