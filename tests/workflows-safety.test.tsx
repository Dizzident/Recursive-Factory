/** Thread links, redaction before storage and on the live view, and reviews read by acceptance however they are wired. */
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));

import WorkflowRunPage from "@/app/(workspace)/projects/[projectId]/workflows/[runId]/page";
import { GET } from "@/app/api/projects/[projectId]/workflows/stream/route";
import { loginWithInternalOAuth } from "@/lib/auth";
import { cancelRun, startRun } from "@/lib/workflows/engine";
import { isAppPath } from "@/lib/workflows/links";
import { putWorkflowRecord } from "@/lib/workflows/records";
import { getRun } from "@/lib/workflows/store";
import { listThread, postMessage } from "@/lib/workflows/thread";
import { workflowSnapshot } from "@/lib/workflows/view/snapshot";
import { PROJECT } from "./autonomy-helpers";
import { changes, customDefinition, drive, installOwners, ownerVerdicts, reviewLoopSteps } from "./workflows-helpers";

const bad = ["javascript:alert(1)", "https://evil.example/x", "//evil.example/x", "/\\evil.example", "/\t/evil.example", "data:text/html,x", "relative/path"];
const newRun = (title: string) => startRun({ definition: customDefinition(reviewLoopSteps(1)), trigger: { kind: "manual", key: `${title}:${Math.random()}` }, title }).run;

describe("thread links", () => {
  it("are stored only when they stay inside the app", () => {
    for (const href of bad) expect(isAppPath(href)).toBe(false);
    const run = newRun("links");
    const stored = postMessage(run, { role: "x", kind: "note", summary: "s", evidence: [...bad, "/playbooks/p?run=1"].map((href) => ({ label: "l", href })) });
    expect(stored.evidence).toEqual([{ label: "l", href: "/playbooks/p?run=1" }]);
  });

  it("are dropped by the page even when a bad one is already stored", async () => {
    expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
    const run = newRun("page");
    cancelRun(run.id, "u-admin");
    const message = postMessage(run, { role: "x", kind: "note", summary: "s" });
    putWorkflowRecord("workflow_message", { ...message, evidence: [{ label: "bad", href: "javascript:alert(1)" }, { label: "other", href: "https://evil.example/x" }, { label: "good", href: "/dashboard" }] });
    const html = renderToStaticMarkup(await WorkflowRunPage({ params: Promise.resolve({ projectId: PROJECT, runId: run.id }) }));
    expect(html).toContain(">good</a>");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("evil.example");
  });
});

describe("secrets in what steps say", () => {
  it("never reach the thread, the run or the live stream", async () => {
    installOwners();
    expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
    const secret = `ghp_${"a1B2".repeat(8)}`;
    const verdict = () => ({ ...changes(`Remove ${secret}`, "cookie: rf_session=verysecretvalue"), summary: `Found ${secret}` });
    const run = newRun(`Rotate ${secret}`);
    await drive(run.id, { owner: { oneShot: ownerVerdicts({ architect: verdict, security: verdict }), repoRoot: "/nonexistent" }, ownerDecide: async () => ({ decision: "ask", summary: `Still ${secret}` }) });
    expect(listThread(run.id).some((message) => message.kind === "handback")).toBe(true);

    const response = await GET(new Request("http://test/stream"), { params: Promise.resolve({ projectId: PROJECT }) });
    const reader = response.body!.getReader();
    const streamed = new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(streamed).toContain(run.id);

    const stored = getRun(run.id)!;
    const visible = [JSON.stringify(listThread(run.id)), JSON.stringify(workflowSnapshot(PROJECT, { projectIds: null, memberProjectIds: [] })), streamed, stored.title, JSON.stringify(Object.values(stored.states).map((state) => [state.detail, state.reasons, state.data?.handBack]))];
    for (const text of visible) {
      expect(text).not.toContain(secret);
      expect(text).not.toContain("verysecretvalue");
    }
  });
});
