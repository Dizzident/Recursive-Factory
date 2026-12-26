/**
 * The Dashboard's "Pending Approvals" card counts only the open questions "Needs your decision" lists for the viewer;
 * queued and waiting work is a small line under "Running Sessions".
 *
 * The seeded users: admin and power belong to p-recursive-core and p-security-audit, dev to p-recursive-core only.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

import DashboardPage from "@/app/(workspace)/dashboard/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { getDb } from "@/lib/db/connection";
import {
  answerDecisionItem,
  createAttentionItem,
  createDecisionItem,
  createImprovementTaskFromPlaybook,
  createProject,
  createSession,
  patchSession,
  setSessionPlan
} from "@/lib/mock-db";
import { releaseSlot, reserveSlot } from "@/lib/parallel/capacity";

const CORE = "p-recursive-core";

let taskNumber = 0;
let decisionNumber = 0;

beforeEach(async () => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
  // The seeded rows the counts would pick up.
  getDb().prepare("DELETE FROM records WHERE type IN ('session', 'improvement_task', 'attention_item')").run();
});

async function signIn(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

function task(projectId = CORE) {
  taskNumber += 1;
  createImprovementTaskFromPlaybook({ projectId, title: `Queued task ${taskNumber}`, detail: "d", recommendation: "r" });
}

function decision(options: { projectId?: string; membersOnly?: boolean; dedupeKey?: string; severity?: "warning" | "critical" } = {}) {
  decisionNumber += 1;
  return createDecisionItem({
    projectId: options.projectId ?? CORE,
    title: `Question ${decisionNumber}`,
    detail: "d",
    severity: options.severity ?? "warning",
    membersOnly: options.membersOnly,
    decision: {
      question: "Go on?",
      options: [{ id: "approve", label: "Approve", description: "Go ahead." }],
      ruleId: "plan_approval",
      dedupeKey: options.dedupeKey ?? `key-${decisionNumber}`,
      batchId: "b",
      action: { type: "close_task", taskId: "it-1", fixedByTaskId: "it-2" }
    }
  });
}

/** An approved session: a person's saved plan unless `patch` says otherwise. */
function approved(patch: Parameters<typeof patchSession>[1] = {}, projectId = CORE) {
  const session = createSession({ projectId, userId: "u-power", initialPrompt: "Work" });
  setSessionPlan(session.id, "Plan");
  patchSession(session.id, patch);
  return session.id;
}

async function dashboard(query: Record<string, string> = {}) {
  const html = renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve(query) }));
  const card = html.match(/Pending Approvals<\/h2><p[^>]*>(\d+)<\/p>/)?.[1];
  const line = html.match(/Running Sessions<\/h2><p[^>]*>\d+<\/p>(?:<p class="([^"]*)">([^<]*)<\/p>)?<\/article>/);
  expect(card, "the Pending Approvals card").toBeDefined();
  expect(line, "the Running Sessions card").not.toBeNull();
  return { card, line: line![2], lineClass: line![1] };
}

describe("what the Dashboard says after an answer", () => {
  beforeEach(() => signIn("power"));
  const said = async (query: Record<string, string>) => renderToStaticMarkup(await DashboardPage({ searchParams: Promise.resolve(query) }));

  it.each([
    ["needs_person", "only a person can give it, and your account belongs to an AI. The question stays open. Ask a person on the project to answer it."],
    ["forbidden", "your account may not give it. The question stays open. Ask an administrator"],
    ["not_found", "this question is gone. Reload the page"],
    ["invalid_option", "Reload the page and choose one that is listed."],
    ["text_required", "Write the note in the field beside the button and send it again."],
    ["toString", "Your answer was not recorded. Reload the page and try again."]
  ])("names the reason and the next step for %s, not the code", async (decisionError, text) => {
    const html = await said({ decisionError });
    expect(html).toContain(text);
    expect(html).not.toContain(`(${decisionError.replace(/_/g, " ")})`);
  });

  it("does not say that work goes on while new work waits", async () => {
    expect(await said({ decision: "answered" })).toContain("the work continues");
    expect(await said({ decision: "answered_waits" })).toContain("The work starts when new work is no longer paused and new tasks are no longer on hold");
    expect(await said({ decision: "answered_waits" })).not.toContain("the work continues");
  });
});

describe("the Pending Approvals card", () => {
  beforeEach(() => signIn("power"));

  it("shows 000 with queued tasks and approved sessions but no open question", async () => {
    task();
    task();
    approved();
    approved({ autoStart: true });
    expect((await dashboard()).card).toBe("000");
  });

  it("shows 002 with two open decisions", async () => {
    decision();
    decision({ projectId: "p-security-audit" });
    task();
    task();
    approved();
    expect((await dashboard()).card).toBe("002");
  });

  it("does not count information items or answered decisions", async () => {
    decision();
    createAttentionItem({ projectId: CORE, severity: "critical", title: "For your information", detail: "d" });
    answerDecisionItem(decision().id, { optionId: "approve", answeredByUserId: "u-power", answeredAt: new Date().toISOString() });
    expect((await dashboard()).card).toBe("001");
  });

  it("is not changed by the panel's project or severity filter", async () => {
    decision();
    decision({ projectId: "p-security-audit", severity: "critical" });
    expect((await dashboard({ dec_projectId: CORE })).card).toBe("002");
    expect((await dashboard({ dec_type: "critical" })).card).toBe("002");
  });

  it("counts past the panel's page of 50", async () => {
    for (let index = 0; index < 51; index += 1) decision();
    expect((await dashboard()).card).toBe("051");
  });
});

describe("the line under Running Sessions", () => {
  beforeEach(() => signIn("power"));

  it("is not there when nothing is queued or waiting", async () => {
    expect((await dashboard()).line).toBeUndefined();
  });

  it("uses the singular for one of each, as small grey text that wraps", async () => {
    task();
    approved({ autoStart: true });
    approved();
    const { line, lineClass } = await dashboard();
    expect(line).toBe("1 task queued · 1 plan waiting to start · 1 plan to approve in Sessions");
    expect(lineClass).toContain("text-xs");
    expect(lineClass).toContain("text-muted");
    expect(lineClass).not.toMatch(/truncate|whitespace-nowrap/);
  });

  it("uses the plural for several", async () => {
    for (let index = 0; index < 2; index += 1) {
      task();
      approved({ autoStart: true });
      approved();
    }
    expect((await dashboard()).line).toBe("2 tasks queued · 2 plans waiting to start · 2 plans to approve in Sessions");
  });

  it("leaves out the zero parts", async () => {
    approved({ autoStart: true });
    expect((await dashboard()).line).toBe("1 plan waiting to start");
  });

  it("counts an autopilot plan set to start as waiting", async () => {
    approved({ autoStart: true, dispatchedTaskIds: ["it-1"] });
    expect((await dashboard()).line).toBe("1 plan waiting to start");
  });

  it("counts every page of approved sessions", async () => {
    for (let index = 0; index < 101; index += 1) approved({ autoStart: true });
    expect((await dashboard()).line).toBe("101 plans waiting to start");
  });

  it("leaves a plan with an open plan question to the card, set to start or not", async () => {
    for (const patch of [{}, { autoStart: true }]) {
      const id = approved(patch);
      decision({ dedupeKey: `plan:${id}` });
    }
    const { card, line } = await dashboard();
    expect(card).toBe("002");
    expect(line).toBeUndefined();
  });

  it("counts a plan whose plan question is answered", async () => {
    const id = approved();
    answerDecisionItem(decision({ dedupeKey: `plan:${id}` }).id, { optionId: "approve", answeredByUserId: "u-power", answeredAt: new Date().toISOString() });
    expect((await dashboard()).line).toBe("1 plan to approve in Sessions");
  });

  it("does not list an autopilot plan without a question as one to approve", async () => {
    approved({ dispatchedTaskIds: ["it-1"] });
    expect((await dashboard()).line).toBeUndefined();
  });

  it("does not list a session whose start holds a slot as one to approve", async () => {
    const id = approved();
    reserveSlot(id);
    try {
      expect((await dashboard()).line).toBeUndefined();
    } finally {
      releaseSlot(id);
    }
  });
});

describe("access", () => {
  function secretProject() {
    const secret = createProject({ name: "Secret", description: "d", githubOrg: "acme", createdByUserId: "u-nobody" }).id;
    approved({}, secret);
    approved({ autoStart: true }, secret);
    decision({ projectId: secret, membersOnly: true });
    task(secret);
    return secret;
  }

  it("gives an administrator who is not a member no session counts and no members-only questions of a project", async () => {
    const secret = secretProject();
    await signIn("admin");
    const hidden = await dashboard();
    expect(hidden.card).toBe("000");
    // Queued tasks keep the pipeline's scope: administrators see every project's.
    expect(hidden.line).toBe("1 task queued");
    // An ordinary question is one the panel lists for an administrator, so the card counts it.
    decision({ projectId: secret });
    expect((await dashboard()).card).toBe("001");
  });

  it("shows a plain user no queued task count", async () => {
    task();
    approved();
    await signIn("dev");
    expect((await dashboard()).line).toBe("1 plan to approve in Sessions");
  });

  it("shows a user with no projects 000 and no line", async () => {
    secretProject();
    task();
    approved();
    decision();
    getDb().prepare("DELETE FROM records WHERE type = 'project_member' AND json_extract(json, '$.userId') = 'u-standard'").run();
    await signIn("dev");
    const { card, line } = await dashboard();
    expect(card).toBe("000");
    expect(line).toBeUndefined();
  });
});
