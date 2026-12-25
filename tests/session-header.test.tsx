/** The session page's header says which workflow step the session is at, and whether it waits for an answer. */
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
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("@/app/components/claude-chat", () => ({ ClaudeChat: () => null }));
vi.mock("@/components/feedback-slot", () => ({ FeedbackSlot: () => null, isRecent: () => false }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

import SessionRunnerPage from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { requestDecision, withdrawDecision } from "@/lib/autonomy/decisions";
import { createAttentionItem, createProject, createSession, patchSession, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import type { IntegrationState } from "@/lib/types";
import { ensureDeliveryRun } from "@/lib/workflows/delivery";
import { updateRun } from "@/lib/workflows/store";
import type { RunStatus, StepState, WorkflowRun } from "@/lib/workflows/types";
import { PROJECT, clearBusyProject } from "./autonomy-helpers";

const TITLE = "Zebra crossing task title";

let sessionId: string;
let run: WorkflowRun;

const page = async (id = sessionId, projectId = PROJECT) =>
  renderToStaticMarkup(await SessionRunnerPage({ params: Promise.resolve({ projectId, sessionId: id }) }));

/** The header's text only: the rest of the page may show the session's prompt. */
const header = async () => (await page()).split("<header")[1]!.split("</header>")[0]!;

const step = (id: string, patch: Partial<StepState> = {}) => [id, { status: "running", attempts: 1, rounds: 0, ...patch }] as const;

/** Marks the given steps running (or as patched); every other step is done. */
function at(steps: ReadonlyArray<readonly [string, object]>, status: RunStatus = "running") {
  updateRun(run.id, (fresh) => {
    for (const entry of fresh.steps) fresh.states[entry.id] = { status: "done", outcome: "pass", attempts: 1, rounds: 0 };
    for (const [id, state] of steps) fresh.states[id] = state as StepState;
    fresh.status = status;
  });
}

function ask(dedupeKey: string, projectId = PROJECT) {
  return requestDecision({
    projectId,
    dedupeKey,
    title: "A question",
    question: "Go on?",
    context: "Because.",
    options: [{ id: "yes", label: "Yes", description: "Go on." }],
    ruleId: "escalation",
    action: { type: "workflow_step", runId: run.id, stepId: "plan" }
  }).item.id;
}

const asked = (decisionId: string) => ({ awaitingPerson: true, ref: { decisionId } });

function otherProject() {
  return createProject({ name: "Elsewhere", description: "x", githubOrg: "org", createdByUserId: "u-admin" }).id;
}

beforeEach(async () => {
  cookieStore.clear();
  clearBusyProject();
  expect(await loginWithInternalOAuth("dev", "dev")).toBeTruthy();
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: TITLE });
  sessionId = session.id;
  setSessionPlan(sessionId, "Steps:\n1. Do it");
  transitionSessionStatus(sessionId, "approved");
  run = ensureDeliveryRun(session);
  updateRun(run.id, (fresh) => void (fresh.title = TITLE));
});

describe("the step line", () => {
  it("names the running step", async () => {
    at([step("develop")]);
    expect(await header()).toContain("Developer session: in progress.");
  });

  it.each([
    ["an open plan approval", "approval", "Plan approval"],
    ["an escalated plan review", "plan_review", "Design and plan review"],
    ["checks with a question", "checks", "Finished-work checks"]
  ])("says that %s is waiting for an answer", async (_name, id, name) => {
    at([step(id, asked(ask(`q:${id}`)))]);
    expect(await header()).toContain(`${name}: waiting for an answer. The question is on the Dashboard.`);
  });

  it("puts an escalated owner review before the other reviews still running", async () => {
    at([step("architect_review"), step("security_review", asked(ask("q:security")))]);
    const text = await header();
    expect(text).toContain("Security review: waiting for an answer. The question is on the Dashboard.");
    expect(text).not.toContain("in progress");
  });

  it("names several owner reviews in one line", async () => {
    at([step("architect_review"), step("security_review")]);
    expect(await header()).toContain("Architect review, Security review: in progress.");
  });

  it("finds the open question about a held merge among its rounds", async () => {
    transitionSessionStatus(sessionId, "completed");
    patchSession(sessionId, { integrationState: { status: "awaiting_review", heldTree: "abc", attempts: 0 } as IntegrationState });
    at([step("integrate")]);
    ask(`integration_review:${sessionId}:abc`);
    withdrawDecision(PROJECT, `integration_review:${sessionId}:abc`);
    expect(await header()).toContain("Integrate: the question is closed");
    ask(`integration_review:${sessionId}:abc:1`);
    expect(await header()).toContain("Integrate: waiting for an answer.");
  });

  it("says a closed question is closed, and before the step counts as sent back", async () => {
    const id = ask("q:closed");
    withdrawDecision(PROJECT, "q:closed");
    at([step("approval", { ...asked(id), data: { handBack: ["again"] } })]);
    const text = await header();
    expect(text).toContain("Plan approval: the question is closed; the workflow has not moved on yet.");
    expect(text).not.toContain("waiting for an answer");
  });

  it("says the step a review sent work back to, and not the steps after it", async () => {
    const data = { handBack: ["fix it"] };
    at([step("develop", { data }), step("checks", { status: "waiting", data })]);
    expect(await header()).toContain("Developer session: sent back for changes.");
    at([step("develop", { status: "done", data }), step("checks", { data })]);
    expect(await header()).toContain("Finished-work checks: in progress.");
  });

  it.each([
    ["completed", "Workflow finished."],
    ["failed", "Workflow ended without finishing."],
    ["cancelled", "Workflow cancelled."]
  ] as const)("says how a %s run ended", async (status, sentence) => {
    at([], status);
    expect(await header()).toContain(sentence);
  });

  it("says when nothing is running", async () => {
    at([step("develop", { status: "waiting" })]);
    expect(await header()).toContain("No step is running.");
  });

  it("says no step is in progress for a failed session, and nothing for a closed plan", async () => {
    at([step("develop")]);
    transitionSessionStatus(sessionId, "failed");
    expect(await header()).toContain("No step in progress: the session failed.");
    patchSession(sessionId, { closedReason: "split" });
    const text = await header();
    expect(text).not.toContain("No step");
    expect(text).not.toContain("in progress");
  });

  it("says when there is no run", async () => {
    const other = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Fresh" });
    expect(await page(other.id)).toContain("No workflow step recorded.");
  });

  it("says when the run cannot be read", async () => {
    updateRun(run.id, (fresh) => void (fresh.states = {}));
    expect(await header()).toContain("The workflow step could not be read.");
  });

  it("redacts and cuts a step name", async () => {
    at([step("develop")]);
    updateRun(run.id, (fresh) => {
      fresh.steps = fresh.steps.map((entry) => (entry.id === "develop" ? { ...entry, name: `ghp_${"a1B2".repeat(9)} ${"long".repeat(60)}` } : entry));
    });
    const text = await header();
    expect(text).not.toContain("ghp_");
    expect(text).not.toContain("long".repeat(30));
    expect(text).toContain("…: in progress.");
  });
});

describe("what counts as a question", () => {
  const inProgress = "Plan approval: in progress.";

  it("needs an item that exists", async () => {
    at([step("approval", asked("attention-missing"))]);
    expect(await header()).toContain(inProgress);
  });

  it("needs a decision, not another open item", async () => {
    const { item } = createAttentionItem({ projectId: PROJECT, severity: "info", title: "A note", detail: "Note." });
    at([step("approval", asked(item.id))]);
    expect(await header()).toContain(inProgress);
  });

  it("needs a decision of this project", async () => {
    at([step("approval", asked(ask("q:elsewhere", otherProject())))]);
    expect(await header()).toContain(inProgress);
  });
});

describe("what the header leaves out", () => {
  it("shows a member no task title, time or task link", async () => {
    patchSession(sessionId, { dispatchedTaskIds: ["it-926"] });
    at([step("develop", { startedAt: "2020-01-02T03:04:05.000Z" })]);
    const text = await header();
    for (const hidden of [TITLE, "2020", "03:04", "it-926", "improvement-pipeline", "<a "]) expect(text).not.toContain(hidden);
  });

  it("refuses a user who is not in the project", async () => {
    const projectId = otherProject();
    const foreign = createSession({ projectId, userId: "u-admin", initialPrompt: "Secret work" });
    await expect(page(foreign.id, projectId)).rejects.toThrow();
  });
});
