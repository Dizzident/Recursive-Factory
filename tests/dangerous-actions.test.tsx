/** "Reject" (where it closes the session) and "Cancel Run" are styled as dangerous and say what stops. */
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
import WorkflowRunPage from "@/app/(workspace)/projects/[projectId]/workflows/[runId]/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { releaseRejectedSession } from "@/lib/autonomy/dispatcher";
import { createSession, patchSession, setSessionPlan } from "@/lib/mock-db";
import { cancelRun, startRun } from "@/lib/workflows/engine";
import { updateRun } from "@/lib/workflows/store";
import { PROJECT, clearBusyProject } from "./autonomy-helpers";
import { customDefinition, reviewLoopSteps } from "./workflows-helpers";

const DANGER = ["rf-button-secondary", "border-danger", "text-danger", "not-disabled:hover:bg-danger"];
const REJECT_SENTENCE = "Rejecting closes this session, and it will show as failed. Its tasks go back to the queue and are not planned again for 24 hours.";
const CANCEL_SENTENCE = "Cancelling stops this run from starting more steps. Sessions and playbook runs it already started keep going.";

async function signInAs(account: "admin" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

beforeEach(() => {
  cookieStore.clear();
  clearBusyProject();
});

/** The button with this label, with its classes and the text of what describes it. */
function button(markup: string, label: string) {
  const found = [...markup.matchAll(/<button([^>]*)>([^<]*)<\/button>/g)].filter((match) => match[2] === label);
  expect(found.length).toBeLessThanOrEqual(1);
  if (!found.length) return undefined;
  const attributes = found[0][1];
  const describedBy = /aria-describedby="([^"]*)"/.exec(attributes)?.[1];
  const description = describedBy ? new RegExp(`<p id="${describedBy}" class="([^"]*)">([^<]*)</p>`).exec(markup) : null;
  return {
    classes: (/class="([^"]*)"/.exec(attributes)?.[1] ?? "").split(" "),
    describedBy,
    description: description?.[2],
    descriptionClasses: description?.[1].split(" ")
  };
}

describe("rejecting a plan on the session page", () => {
  function approved(dispatchedTaskIds?: string[]) {
    const created = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Work" });
    setSessionPlan(created.id, "Steps:\n1. Do it");
    if (dispatchedTaskIds) patchSession(created.id, { dispatchedTaskIds });
    return created.id;
  }

  const page = async (sessionId: string) =>
    renderToStaticMarkup(await SessionRunnerPage({ params: Promise.resolve({ projectId: PROJECT, sessionId }) }));

  it("is a described danger action when it closes the session", async () => {
    const id = approved(["it-x1"]);
    await signInAs("dev");
    const markup = await page(id);
    const reject = button(markup, "Reject and Close Session")!;
    expect(reject.classes).toEqual(expect.arrayContaining(DANGER));
    expect(reject.describedBy).toBeTruthy();
    expect(reject.description).toBe(REJECT_SENTENCE);
    expect(reject.descriptionClasses).toEqual(["text-xs", "text-muted"]);
    expect(button(markup, "Reject")).toBeUndefined();
  });

  it("stays a neutral button when the session stays open", async () => {
    const id = approved();
    await signInAs("dev");
    const markup = await page(id);
    const reject = button(markup, "Reject")!;
    expect(reject.classes).toContain("rf-button-secondary");
    expect(reject.classes).not.toContain("text-danger");
    expect(reject.describedBy).toBeUndefined();
    expect(markup).not.toContain("Rejecting");
    expect(button(markup, "Reject and Close Session")).toBeUndefined();
  });

  it.each([
    ["a dispatched session", ["it-x1"]],
    ["a session a person started", undefined],
    ["a session with an empty task list", []]
  ])("warns exactly when rejecting %s closes it", async (_name, taskIds) => {
    const id = approved(taskIds);
    await signInAs("dev");
    const warned = (await page(id)).includes(REJECT_SENTENCE);
    expect(releaseRejectedSession(id, "u-admin")).toBe(warned);
  });
});

describe("cancelling a workflow run", () => {
  const newRun = () => startRun({ definition: customDefinition(reviewLoopSteps(1)), trigger: { kind: "manual", key: `cancel:${Math.random()}` }, title: "Cancel me" }).run;
  const page = async (runId: string) =>
    renderToStaticMarkup(await WorkflowRunPage({ params: Promise.resolve({ projectId: PROJECT, runId }) }));

  it("is a described danger action for a manager of an active run", async () => {
    const run = newRun();
    await signInAs("admin");
    const cancel = button(await page(run.id), "Cancel Run")!;
    expect(cancel.classes).toEqual(expect.arrayContaining(DANGER));
    expect(cancel.describedBy).toBeTruthy();
    expect(cancel.description).toBe(CANCEL_SENTENCE);
    expect(cancel.descriptionClasses).toEqual(["text-xs", "text-muted"]);
  });

  it("is not offered to a member who cannot manage playbooks", async () => {
    const run = newRun();
    await signInAs("dev");
    const markup = await page(run.id);
    expect(markup).toContain("Cancel me");
    expect(button(markup, "Cancel Run")).toBeUndefined();
    expect(markup).not.toContain(CANCEL_SENTENCE);
  });

  it.each(["cancelled", "completed", "failed"] as const)("is not offered once the run is %s", async (status) => {
    const run = newRun();
    if (status === "cancelled") expect(cancelRun(run.id, "u-admin")).toBe(true);
    else updateRun(run.id, (fresh) => void (fresh.status = status));
    await signInAs("admin");
    const markup = await page(run.id);
    expect(button(markup, "Cancel Run")).toBeUndefined();
    expect(markup).not.toContain(CANCEL_SENTENCE);
  });
});
