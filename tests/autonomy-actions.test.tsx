import { renderToStaticMarkup } from "react-dom/server";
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

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/background-runtime", () => ({
  startAgentInBackground: vi.fn(async () => ({ ok: true, runtimeSessionId: "rs-1", alreadyRunning: true }))
}));

import { answerDecisionAction } from "@/app/(workspace)/autonomy/actions";
import AutonomyPage from "@/app/(workspace)/projects/[projectId]/autonomy/page";
import { askMainDoorNowAction, savePolicyAction } from "@/app/(workspace)/projects/[projectId]/autonomy/actions";
import { DecisionPanel } from "@/components/decision-panel";
import { AutopilotActivity } from "@/components/autopilot-activity";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { APPROVE_OPTION, MAX_DECISION_DETAILS, REJECT_OPTION, requestDecision } from "@/lib/autonomy/decisions";
import { parsePolicyForm } from "@/lib/autonomy/form";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { buildExecutionPrompt } from "@/lib/claude/session-plan";
import { getDb } from "@/lib/db/connection";
import { holdNewTasks, pauseDispatch, releaseNewTasks } from "@/lib/dispatch/pause";
import { answerDecisionItem, createImprovementTaskFromPlaybook, getAttentionItem, getSessionById, listAttentionItems, listAutopilotAudit, mainDoorAskNowKey, readMetadataValue } from "@/lib/mock-db";
import { ASK_NOW_SAID } from "@/lib/must-ask/main-door";
import { PROJECT, executingSession } from "./autonomy-helpers";

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    data.append(key, value);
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
  return `${outcome!.redirectTo}`;
}

function acceptDecision() {
  const session = executingSession({ idle: false });
  return requestDecision({
    projectId: PROJECT,
    dedupeKey: `accept:${session.id}:1`,
    title: "Review finished work",
    question: "Accept?",
    context: "Checks passed.",
    options: [
      { id: "accept", label: "Accept the work", description: "Complete it." },
      { id: "keep_going", label: "Keep going", description: "Send a note.", needsText: true }
    ],
    ruleId: "session_acceptance",
    action: { type: "accept_work", sessionId: session.id }
  }).item;
}

function planDecision(projectId: string = PROJECT) {
  const session = executingSession({ idle: false, projectId });
  const { item } = requestDecision({
    projectId,
    dedupeKey: `plan:${session.id}`,
    title: "Approve a plan",
    question: "Go ahead?",
    context: "c",
    options: [APPROVE_OPTION, REJECT_OPTION],
    ruleId: "plan_approval",
    action: { type: "approve_plan", sessionId: session.id }
  });
  return { item, sessionId: session.id };
}

const promptFor = (sessionId: string) => buildExecutionPrompt(getSessionById(sessionId)!);

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
});

describe("answerDecisionAction", () => {
  it("sends signed-out callers to login and changes nothing", async () => {
    const item = acceptDecision();
    expect(await redirectOf(answerDecisionAction(form({ itemId: item.id, optionId: "accept" })))).toBe("/login");
    expect(getAttentionItem(item.id)?.status).toBe("open");
  });

  it("lets a project member answer and continues the flow, then ignores a repeat", async () => {
    const item = acceptDecision();
    await signInAs("dev");
    expect(await redirectOf(answerDecisionAction(form({ itemId: item.id, optionId: "accept", returnTo: "/dashboard" })))).toBe("/dashboard");
    expect(getAttentionItem(item.id)).toMatchObject({ status: "answered", decision: { answer: { answeredByUserId: "u-standard" } } });
    expect(getSessionById((item.decision!.action as { sessionId: string }).sessionId)?.status).toBe("completed");
    const again = await redirectOf(answerDecisionAction(form({ itemId: item.id, optionId: "accept" })));
    expect(again).toBe("/dashboard");
    expect(listAutopilotAudit(PROJECT).filter((entry) => entry.kind === "decision_answered")).toHaveLength(1);
  });

  it("refuses users who are not members of the project", async () => {
    const other = executingSession({ idle: false, projectId: "p-security-audit" });
    const { item } = { item: requestDecision({
      projectId: "p-security-audit",
      dedupeKey: "k",
      title: "t",
      question: "q",
      context: "c",
      options: [{ id: "stop", label: "Stop", description: "x" }],
      ruleId: "session_acceptance",
      action: { type: "accept_work", sessionId: other.id }
    }).item };
    await signInAs("dev");
    await redirectOf(answerDecisionAction(form({ itemId: item.id, optionId: "stop" })));
    expect(getAttentionItem(item.id)?.status).toBe("open");
    expect(getSessionById(other.id)?.status).toBe("executing");
  });

  it("does not follow an external returnTo", async () => {
    const item = acceptDecision();
    await signInAs("admin");
    expect(await redirectOf(answerDecisionAction(form({ itemId: item.id, optionId: "accept", returnTo: "//evil.example" })))).toBe("/dashboard");
  });
});

describe("a yes that starts nothing yet", () => {
  const codeOf = async (item: { id: string }, optionId: string) => {
    const error = await answerDecisionAction(form({ itemId: item.id, optionId })).catch((caught: unknown) => caught);
    return new URL((error as { digest: string }).digest.split(";")[2], "http://x").searchParams.get("decision");
  };
  const start = () => {
    const made = createImprovementTaskFromPlaybook({ projectId: PROJECT, sourceSessionId: "s-x", title: `Tidy ${Math.random()}`, detail: "d", recommendation: "r" })!;
    return requestDecision({ projectId: PROJECT, dedupeKey: `dispatch:${made.id}`, title: "Start?", question: "Start?", context: "", options: [APPROVE_OPTION, REJECT_OPTION], ruleId: "task_dispatch", action: { type: "dispatch_tasks", taskIds: [made.id] } }).item;
  };

  it("says so while new tasks are on hold or new work is paused", async () => {
    await signInAs("admin");
    holdNewTasks(PROJECT, "rework");
    expect(await codeOf(start(), "approve")).toBe("answered_waits");
    expect(await codeOf(start(), "reject")).toBe("answered");
    // A plan that exists goes on while only new tasks are on hold.
    expect(await codeOf(planDecision().item, "approve")).toBe("answered");
    releaseNewTasks(PROJECT);
    pauseDispatch(PROJECT, "rework");
    expect(await codeOf(planDecision().item, "approve")).toBe("answered_waits");
    expect(await codeOf(start(), "approve")).toBe("answered_waits");
  });
});

describe("a note with a plan approval", () => {
  it("is stored with the answer and reaches the execution prompt", async () => {
    const { item, sessionId } = planDecision();
    await signInAs("dev");
    await redirectOf(answerDecisionAction(form({ itemId: item.id, optionId: "approve", text: "One restart attempt only." })));
    expect(getAttentionItem(item.id)).toMatchObject({ status: "answered", decision: { answer: { answeredByUserId: "u-standard", text: "One restart attempt only." } } });
    expect(promptFor(sessionId)).toContain(";> One restart attempt only.");
  });

  it("is optional", async () => {
    const { item, sessionId } = planDecision();
    await signInAs("dev");
    await redirectOf(answerDecisionAction(form({ itemId: item.id, optionId: "approve", text: "" })));
    expect(getAttentionItem(item.id)?.status).toBe("answered");
    expect(promptFor(sessionId)).not.toContain("## Conditions from the person who approved");
    expect(promptFor(sessionId)).toContain("A person approved this session's plan on");
  });

  it("is refused from a user without access to the project", async () => {
    const { item, sessionId } = planDecision("p-security-audit");
    await signInAs("dev");
    await redirectOf(answerDecisionAction(form({ itemId: item.id, optionId: "approve", text: "Sneaked condition." })));
    expect(getAttentionItem(item.id)?.status).toBe("open");
    expect(promptFor(sessionId)).not.toContain("Sneaked condition.");
  });
});

describe("savePolicyAction", () => {
  it("sends signed-out callers to login and changes nothing", async () => {
    expect(await redirectOf(savePolicyAction(form({ projectId: PROJECT, preset: "autonomous", mode: "preset" })))).toBe("/login");
    expect(loadPolicy(PROJECT).label).toBe("balanced");
  });

  it("lets a power user of the project change the policy and audits it", async () => {
    await signInAs("power");
    expect(await redirectOf(savePolicyAction(form({ projectId: PROJECT, preset: "guided", mode: "preset" })))).toBe(`/projects/${PROJECT}/autonomy`);
    expect(loadPolicy(PROJECT).label).toBe("guided");
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ actor: "u-power", ruleId: "hard_stop:policy_change" });
  });

  it("turns a standard user's change into a decision for someone who may approve it", async () => {
    await signInAs("dev");
    await redirectOf(savePolicyAction(form({ projectId: PROJECT, preset: "autonomous", mode: "preset" })));
    expect(loadPolicy(PROJECT).label).toBe("balanced");
    const [decision] = listAttentionItems({ status: "open" });
    expect(decision).toMatchObject({ kind: "decision", decision: { ruleId: "hard_stop:policy_change" } });
    expect(decision.decision?.action).toMatchObject({ type: "policy_change", requestedByUserId: "u-standard" });
    // They cannot approve their own request either.
    await redirectOf(answerDecisionAction(form({ itemId: decision.id, optionId: "approve" })));
    expect(loadPolicy(PROJECT).label).toBe("balanced");
    await signInAs("admin");
    await redirectOf(answerDecisionAction(form({ itemId: decision.id, optionId: "approve" })));
    expect(loadPolicy(PROJECT).label).toBe("autonomous");
  });

  it("asks once more when a standard user asks for the same change after an answer", async () => {
    const ask = async () => {
      await signInAs("dev");
      await redirectOf(savePolicyAction(form({ projectId: PROJECT, preset: "autonomous", mode: "preset" })));
      return listAttentionItems({ status: "open" }).filter((item) => item.decision?.action.type === "policy_change");
    };
    const [first] = await ask();
    expect(await ask()).toHaveLength(1);
    await signInAs("admin");
    await redirectOf(answerDecisionAction(form({ itemId: first.id, optionId: "reject" })));
    const again = await ask();
    expect(again).toHaveLength(1);
    expect(again[0].id).not.toBe(first.id);
  });

  it("rejects an invalid preset and a project the user cannot access", async () => {
    await signInAs("power");
    expect(await redirectOf(savePolicyAction(form({ projectId: PROJECT, preset: "yolo", mode: "preset" })))).toBe(`/projects/${PROJECT}/autonomy`);
    expect(loadPolicy(PROJECT).label).toBe("balanced");
    await signInAs("dev");
    expect(await redirectOf(savePolicyAction(form({ projectId: "p-security-audit", preset: "guided", mode: "preset" })))).toBe("/projects");
    expect(loadPolicy("p-security-audit").label).toBe("balanced");
  });

  it("keeps the preset when the rule table is unchanged, shows Custom for real differences", async () => {
    await signInAs("admin");
    const unchanged = form({ projectId: PROJECT, preset: "balanced", mode: "custom", planApproval: "ask_when_risky", dailyUsd: "20", monthlyUsd: "200", feedbackCheckins: "on", delivery: "digest" });
    await redirectOf(savePolicyAction(unchanged));
    expect(loadPolicy(PROJECT).label).toBe("balanced");
    await redirectOf(savePolicyAction(form({ projectId: PROJECT, preset: "balanced", mode: "custom", planApproval: "ask", dailyUsd: "5", feedbackCheckins: "on" })));
    const policy = loadPolicy(PROJECT);
    expect(policy.label).toBe("custom");
    expect(policy.rules.planApproval).toBe("ask");
    expect(policy.rules.spend.dailyUsd).toBe(5);
  });

  it("parses the form and refuses an unknown preset", () => {
    expect(parsePolicyForm(form({ preset: "x", mode: "preset" }))).toBeUndefined();
    expect(parsePolicyForm(form({ preset: "autonomous", mode: "preset" }))).toEqual({ preset: "autonomous", overrides: {} });
  });
});

describe("pages and panels", () => {
  it("shows files, commits and sessions only folded away under Details, and keeps the stored details short (decision 0066)", () => {
    const session = executingSession({ idle: false });
    const draft = { projectId: PROJECT, title: "T", question: "Q?", context: "Plain words only.", options: [{ id: "accept", label: "Accept", description: "D." }], ruleId: "session_acceptance", action: { type: "accept_work" as const, sessionId: session.id } };
    const withDetails = requestDecision({ ...draft, dedupeKey: `details:${session.id}:1`, details: `Session ${session.id}, branch rf/session-x.` }).item;
    const html = renderToStaticMarkup(<DecisionPanel items={[withDetails]} projectNames={new Map([[PROJECT, "Core"]])} viewerId="u-admin" />);
    expect(html).toMatch(/<details[^>]*><summary[^>]*>Details \(files, commits and sessions, for someone who reads code\)<\/summary><p[^>]*>Session s-\d+, branch rf\/session-x\.<\/p><\/details>/);
    const without = requestDecision({ ...draft, dedupeKey: `details:${session.id}:2` }).item;
    expect(renderToStaticMarkup(<DecisionPanel items={[without]} projectNames={new Map([[PROJECT, "Core"]])} viewerId="u-admin" />)).not.toContain("<details");
    const long = requestDecision({ ...draft, dedupeKey: `details:${session.id}:3`, details: "x".repeat(MAX_DECISION_DETAILS + 50) }).item;
    expect(long.decision!.details).toHaveLength(MAX_DECISION_DETAILS);
  });

  it("renders the Autonomy page with the preset cards, the rule table and the preview", async () => {
    await signInAs("admin");
    const html = renderToStaticMarkup(await AutonomyPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve({}) }));
    for (const name of ["Guided", "Balanced", "Autonomous"]) {
      expect(html).toContain(name);
    }
    expect(html).toContain("You will be asked about");
    expect(html).toContain("Rule table");
    expect(html).toContain("What you will be asked about");
    expect(html).toContain("Always asks you, whatever you choose");
    const preview = renderToStaticMarkup(await AutonomyPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve({ preview: "autonomous" }) }));
    expect(preview).toContain("with Autonomous");
  });

  it("tells a standard user that changes need an administrator", async () => {
    await signInAs("dev");
    const html = renderToStaticMarkup(await AutonomyPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve({}) }));
    expect(html).toContain("sent to an administrator");
  });

  it("shows decisions with their question, options, rule and answer controls", () => {
    const item = acceptDecision();
    const html = renderToStaticMarkup(<DecisionPanel items={[item]} projectNames={new Map([[PROJECT, "Core"]])} viewerId="u-admin" />);
    expect(html).toContain("Needs your decision");
    expect(html).toContain("Accept?");
    expect(html).toContain("Checks passed.");
    expect(html).toContain("Accept the work");
    expect(html).toContain("Asked because: Accepting finished work");
    expect(html).toContain('name="text"');
    expect(renderToStaticMarkup(<DecisionPanel items={[]} projectNames={new Map()} viewerId="u-admin" />)).toContain("Nothing needs you");
  });

  it("says on finished work that only a person can accept it, and why", () => {
    const panel = (item: ReturnType<typeof acceptDecision>) => renderToStaticMarkup(<DecisionPanel items={[item]} projectNames={new Map([[PROJECT, "Core"]])} viewerId="u-admin" />);
    const item = acceptDecision();
    expect(panel(item)).not.toContain("Waits for a person");
    expect(panel({ ...item, decision: { ...item.decision!, ruleId: "hard_stop:policy_change" } })).toContain("Waits for a person, who alone can accept this work. Always needs a person:");
  });

  it("offers the operator no answer it may not give, says why, and leaves it the others", () => {
    getDb().prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES ('project_member', 'pm-operator', ?, '', '')").run(JSON.stringify({ id: "pm-operator", projectId: PROJECT, userId: "u-operator" }));
    const panel = (item: ReturnType<typeof acceptDecision>, viewerId: string) => renderToStaticMarkup(<DecisionPanel items={[item]} projectNames={new Map([[PROJECT, "Core"]])} viewerId={viewerId} />);
    const buttons = (html: string) => [...html.matchAll(/name="optionId" value="([^"]+)"/g)].map((match) => match[1]);
    const work = acceptDecision();
    const needsPerson = { ...work, decision: { ...work.decision!, ruleId: "hard_stop:policy_change" } };
    expect(buttons(panel(needsPerson, "u-admin"))).toEqual(["accept", "keep_going"]);
    expect(buttons(panel(needsPerson, "u-operator"))).toEqual(["keep_going"]);
    expect(panel(needsPerson, "u-operator")).toContain("Accept the work: Only a person can give this answer.");
    const merge = { ...work, decision: { ...work.decision!, options: [{ id: "send_back", label: "Send it back", description: "d" }, { id: "merged_by_hand", label: "Already merged by hand", description: "d" }], action: { type: "integration_review" as const, sessionId: "s-x", tree: "t" } } };
    // "Already merged by hand" of a question of older code is shown to nobody (decision 0066).
    expect(buttons(panel(merge, "u-admin"))).toEqual(["send_back"]);
    expect(buttons(panel(merge, "u-operator"))).toEqual(["send_back"]);
    expect(panel(merge, "u-admin")).not.toContain("by hand");
    // A question about spending is for people, whatever the answer.
    const spend = { ...work, decision: { ...work.decision!, ruleId: "spend" } };
    expect(buttons(panel(spend, "u-operator"))).toEqual([]);
    expect(panel(spend, "u-operator")).toContain("Your account may not answer this question.");
  });

  it("offers an optional conditions input on the Approve option of a plan approval only", () => {
    const panel = (item: ReturnType<typeof acceptDecision>) => renderToStaticMarkup(<DecisionPanel items={[item]} projectNames={new Map([[PROJECT, "Core"]])} viewerId="u-admin" />);
    const html = panel(planDecision().item);
    const [approve, reject] = html.split("<form").slice(1);
    expect(approve).toContain('name="text"');
    expect(approve).toContain('aria-label="Conditions (optional)"');
    expect(approve).not.toContain("required");
    expect(reject).not.toContain('name="text"');
    const other = requestDecision({
      projectId: PROJECT,
      dedupeKey: "other-approve",
      title: "t",
      question: "q",
      context: "c",
      options: [APPROVE_OPTION, REJECT_OPTION],
      ruleId: "session_acceptance",
      action: { type: "accept_work", sessionId: "s-x" }
    }).item;
    expect(panel(other)).not.toContain('name="text"');
  });

  it("lists autopilot activity with who decided and the outcome", () => {
    const html = renderToStaticMarkup(
      <AutopilotActivity
        users={new Map([["u-admin", "admin"]])}
        entries={[{ id: "au-1", projectId: PROJECT, actor: "u-admin", ruleId: "session_acceptance", actorKind: "person", kind: "decision_answered", summary: "Accepted", outcome: "completed", createdAt: "2026-12-21T10:00:00.000Z" }]}
      />
    );
    expect(html).toContain("A person decided");
    expect(html).toContain("admin (a person)");
    expect(html).toContain("Accepting finished work");
  });
});

// Decision 0066: a person who answered the day's question can ask once more the same day, when something is urgent.
describe("ask me now", () => {
  const today = () => new Date().toISOString().slice(0, 10);
  function answeredToday(projectId = PROJECT) {
    const { item } = requestDecision({ projectId, dedupeKey: `main-door-today:${projectId}`, title: "t", question: "q", context: "c", options: [{ id: "allow", label: "Allow it", description: "d" }], ruleId: "must_ask:rules", action: { type: "record_only", topic: "main_door", main: "a".repeat(40), tip: "b".repeat(40), day: today(), files: [], culprits: [] } });
    answerDecisionItem(item.id, { optionId: "allow", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
  }
  const page = async (query: Record<string, string> = {}) => renderToStaticMarkup(await AutonomyPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve(query) }));
  /** The whole address redirected to, with its query (`redirectOf` keeps the path only). */
  const target = async (promise: Promise<unknown>) => {
    const error = await promise.then(() => undefined, (caught: unknown) => caught);
    const digest = String((error as { digest?: unknown } | undefined)?.digest ?? "");
    expect(digest, String(error)).toMatch(/^NEXT_REDIRECT;/);
    return digest.split(";")[2];
  };
  const panel = (html: string) => /<form[^>]*id="ask-now"[\s\S]*?<\/form>/.exec(html)?.[0] ?? "";

  it("is offered only after the day's question was answered", async () => {
    await signInAs("admin");
    expect(await page()).not.toContain("Something urgent?");
    answeredToday();
    const html = await page();
    expect(html).toContain("Something urgent?");
    expect(html).toContain("Ask me now");
  });

  it("asks once, says what happened in plain words, and is not offered again that day", async () => {
    answeredToday();
    await signInAs("admin");
    const to = await target(askMainDoorNowAction(form({ projectId: PROJECT })));
    const said = decodeURIComponent(/[?&]askedNow=([^#&]*)/.exec(to)![1]);
    expect(to).toMatch(new RegExp(`^/projects/${PROJECT}/autonomy\\?askedNow=.*#ask-now$`));
    expect([ASK_NOW_SAID.asked, ASK_NOW_SAID.nothing, ASK_NOW_SAID.failed]).toContain(said);
    expect(readMetadataValue(mainDoorAskNowKey(PROJECT))).toBe(today());
    const after = panel(await page({ askedNow: said }));
    expect(after).toContain(said);
    expect(after).not.toContain("Ask me now");
    // A second time the same day: refused by the check itself, not only by the page.
    const again = decodeURIComponent(/[?&]askedNow=([^#&]*)/.exec(await target(askMainDoorNowAction(form({ projectId: PROJECT }))))![1]);
    expect(again).toBe(ASK_NOW_SAID.notNow);
  });

  it("never shows a text the address brings that the app did not write", async () => {
    await signInAs("admin");
    const html = panel(await page({ askedNow: "Your account is locked, call this number" }));
    expect(html).toContain('<p role="status" class="text-sm text-text">Done.</p>');
    expect(html).not.toContain("call this number");
  });

  it("changes nothing for a caller who is signed out or not a member of the project", async () => {
    answeredToday("p-security-audit");
    cookieStore.clear();
    expect(await redirectOf(askMainDoorNowAction(form({ projectId: PROJECT })))).toMatch(/login/);
    expect(readMetadataValue(mainDoorAskNowKey(PROJECT))).toBeUndefined();
    await signInAs("dev");
    expect(await target(askMainDoorNowAction(form({ projectId: "p-security-audit" })))).toBe("/projects?error=project_access_denied");
    expect(readMetadataValue(mainDoorAskNowKey("p-security-audit"))).toBeUndefined();
  });
});
