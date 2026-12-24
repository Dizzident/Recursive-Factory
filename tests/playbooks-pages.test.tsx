/**
 * UI smoke tests for the playbook pages, without a browser.
 *
 * Approach: the pages are async server components, and they can be awaited directly
 * (`renderToStaticMarkup(await Page({ params, searchParams }))`). The seams are the same as in
 * playbooks-actions.test.ts: `next/headers` is mocked with an in-memory cookie jar so the real
 * `requireRole` / session-cookie logic runs, and `next/navigation` is left real, so redirects surface as
 * NEXT_REDIRECT errors that `controlFlowOutcome` decodes. Client components such as PlaybookForm render through
 * react-dom/server as plain markup; AutoRefresh (needs a mounted router) and next/link are replaced by simple stand-ins. The data comes from the real (test) SQLite store.
 */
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

// AutoRefresh needs a mounted app router (useRouter); replace it with a marker so the test can see it was rendered.
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => <span data-auto-refresh="true" /> }));

vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

import PlaybookDetailPage from "@/app/(workspace)/playbooks/[playbookId]/page";
import NewPlaybookPage from "@/app/(workspace)/playbooks/new/page";
import PlaybooksPage from "@/app/(workspace)/playbooks/page";
import { AttentionPanel } from "@/components/attention-panel";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { createAttentionItem, createPlaybookRun, listAttentionItemsForUser, updatePlaybookRun } from "@/lib/mock-db";
import { recordInstructionCorrection } from "@/lib/playbooks/instruction-proposals";
import { canManagePlaybooks } from "@/lib/playbooks/access";
import type { UserRole } from "@/lib/types";
import { makeFactoryProject, makePlaybook } from "./playbooks-helpers";

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

const noQuery = Promise.resolve({});

async function redirectOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  const outcome = controlFlowOutcome(error);
  expect(outcome, `expected a redirect, got ${String(error)}`).toBeDefined();
  return outcome!.redirectTo!;
}

function seed() {
  const playbook = makePlaybook({ name: "Smoke watcher", trigger: { kind: "cron", cron: "0 3 * * *" } });
  const manual = makePlaybook({ name: "Manual checker", trigger: { kind: "manual" } });
  const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
  updatePlaybookRun(run.id, {
    status: "completed",
    startedAt: "2026-12-21T03:00:00.000Z",
    finishedAt: "2026-12-21T03:02:00.000Z",
    costUsd: 0.1234,
    usage: { inputTokens: 1200, outputTokens: 340, cacheCreationTokens: 0, cacheReadTokens: 5000 },
    report: {
      summary: "Everything mostly fine.",
      health: "degraded",
      findings: [{ severity: "warning", kind: "attention", title: "Slow claim query", detail: "Takes 3s.", recommendation: "Add an index." }]
    }
  });
  const item = createAttentionItem({
    projectId: "p-recursive-core",
    severity: "critical",
    title: "Disk almost full",
    detail: "92% used",
    recommendation: "Prune old logs",
    link: `/playbooks/${playbook.id}`
  }).item;
  return { playbook, manual, run, item };
}

describe("playbook pages", () => {
  beforeEach(() => {
    cookieStore.clear();
  });

  it("lists playbooks with trigger, last run status, cost and run/toggle controls", async () => {
    await signInAs("admin");
    const { playbook, manual } = seed();
    const html = renderToStaticMarkup(await PlaybooksPage({ searchParams: noQuery }));
    expect(html).toContain("Playbooks");
    expect(html).toContain("Smoke watcher");
    expect(html).toContain("Manual checker");
    expect(html).toContain("cron 0 3 * * * (UTC)");
    expect(html).toContain("Completed");
    expect(html).toContain("$0.1234");
    expect(html).toContain("never run");
    expect(html).toContain("Run now");
    expect(html).toContain(`value="${playbook.id}"`);
    expect(html).toContain(`value="${manual.id}"`);
    expect(html).toContain("New Playbook");
    expect(html).toMatch(/aria-pressed="true"[^>]*>On</);
  });

  it("shows a toast and an error banner from the query string", async () => {
    await signInAs("power");
    seed();
    const html = renderToStaticMarkup(await PlaybooksPage({ searchParams: Promise.resolve({ toast: "created", error: "not_found" }) }));
    expect(html).toContain("Playbook created.");
    expect(html).toContain("Playbook not found.");
  });

  it("renders the new-playbook form", async () => {
    await signInAs("power");
    const html = renderToStaticMarkup(await NewPlaybookPage({ searchParams: noQuery }));
    expect(html).toContain("New Playbook");
    expect(html).toContain("Create playbook");
    expect(html).toContain('name="name"');
    expect(html).toContain('name="promptTemplate"');
  });

  it("renders the detail page: run history, report findings, cost and edit/delete/run controls", async () => {
    await signInAs("power");
    const { playbook, run } = seed();
    const html = renderToStaticMarkup(
      await PlaybookDetailPage({ params: Promise.resolve({ playbookId: playbook.id }), searchParams: Promise.resolve({ run: run.id }) })
    );
    expect(html).toContain("Smoke watcher");
    expect(html).toContain("Run history");
    expect(html).toContain("Completed");
    expect(html).toContain("$0.1234");
    expect(html).toContain("Health:");
    expect(html).toContain("degraded");
    expect(html).toContain("Everything mostly fine.");
    expect(html).toContain("Slow claim query");
    expect(html).toContain("Recommendation: Add an index.");
    expect(html).toContain("tokens in 1200");
    expect(html).toContain("Run now");
    expect(html).toContain("Save changes");
    expect(html).toContain("Delete playbook and its run history");
  });

  it.each([
    [false, "Not graded yet. The Playbook Reviewer grades finished runs daily; you can set or override the grade here."],
    [true, "Not graded. The Playbook Reviewer skips runs that did not use the model. You can set a grade here."]
  ])("says whether the reviewer will grade a run (noModelCall: %s)", async (noModelCall, sentence) => {
    await signInAs("power");
    const { playbook, run } = seed();
    updatePlaybookRun(run.id, { noModelCall });
    const html = renderToStaticMarkup(await PlaybookDetailPage({ params: Promise.resolve({ playbookId: playbook.id }), searchParams: Promise.resolve({ run: run.id }) }));
    expect(html).toContain(sentence);
    expect(html.match(/Not graded/g)).toHaveLength(1);
  });

  it("disables Run now while a run is in progress", async () => {
    await signInAs("admin");
    const playbook = makePlaybook({ name: "Busy one" });
    createPlaybookRun({ playbookId: playbook.id, trigger: "manual" });
    const html = renderToStaticMarkup(await PlaybookDetailPage({ params: Promise.resolve({ playbookId: playbook.id }), searchParams: noQuery }));
    expect(html).toContain("Run in progress…");
    expect(html).toContain("data-auto-refresh");
    expect(html).toMatch(/<button[^>]*disabled/);
  });

  it("renders the attention panel with acknowledge and dismiss controls, and the empty state", async () => {
    const { item } = seed();
    const projectNames = new Map([["p-recursive-core", "Recursive Core"]]);
    const html = renderToStaticMarkup(<AttentionPanel items={listAttentionItemsForUser("u-admin", "open")} projectNames={projectNames} />);
    expect(html).toContain("Needs your attention");
    expect(html).toContain("1 open");
    expect(html).toContain("Disk almost full");
    expect(html).toContain("critical");
    expect(html).toContain("92% used");
    expect(html).toContain("Next: Prune old logs");
    expect(html).toContain("Recursive Core");
    expect(html).toContain("Acknowledge");
    expect(html).toContain("Dismiss");
    expect(html).toContain(`value="${item.id}"`);
    expect(html).toContain("View report");

    const empty = renderToStaticMarkup(<AttentionPanel items={[]} projectNames={projectNames} />);
    expect(empty).toContain("All clear");
    expect(empty).not.toContain("Acknowledge");
  });

  it("only shows attention items of projects the user belongs to", () => {
    seed();
    const other = makeFactoryProject();
    createAttentionItem({ projectId: other.id, severity: "info", title: "Hidden from power user", detail: "" });
    const power = renderToStaticMarkup(<AttentionPanel items={listAttentionItemsForUser("u-power", "open")} projectNames={new Map()} />);
    expect(power).toContain("Disk almost full");
    expect(power).not.toContain("Hidden from power user");
    const admin = renderToStaticMarkup(<AttentionPanel items={listAttentionItemsForUser("u-admin", "open")} projectNames={new Map()} />);
    expect(admin).toContain("Hidden from power user");
  });

  it("keeps standard users out of every playbook page", async () => {
    const { playbook } = seed();
    await signInAs("dev");
    expect(await redirectOf(PlaybooksPage({ searchParams: noQuery }))).toBe("/dashboard");
    expect(await redirectOf(NewPlaybookPage({ searchParams: noQuery }))).toBe("/dashboard");
    expect(await redirectOf(PlaybookDetailPage({ params: Promise.resolve({ playbookId: playbook.id }), searchParams: noQuery }))).toBe("/dashboard");
  });

  // There is no read-only role: see "UI and authorization" in docs/PLAYBOOKS.md.
  it("knows every role and which of them may manage playbooks", () => {
    // Exhaustive on purpose: a new role fails typecheck here until this behaviour and the doc are revisited.
    const mayManage: Record<UserRole, boolean> = { standard: false, power_user: true, admin: true };
    for (const [role, expected] of Object.entries(mayManage)) {
      expect(canManagePlaybooks({ role: role as UserRole }), role).toBe(expected);
    }
  });

  it("sends signed-out visitors to login", async () => {
    expect(await redirectOf(PlaybooksPage({ searchParams: noQuery }))).toBe("/login");
  });

  it("redirects a power user who is not a member of the playbook's project", async () => {
    const foreign = makeFactoryProject();
    const playbook = makePlaybook({ name: "Foreign playbook", projectId: foreign.id });
    await signInAs("power");
    expect(await redirectOf(PlaybookDetailPage({ params: Promise.resolve({ playbookId: playbook.id }), searchParams: noQuery }))).toBe("/playbooks");
    const list = renderToStaticMarkup(await PlaybooksPage({ searchParams: noQuery }));
    expect(list).not.toContain("Foreign playbook");
  });
});

describe("an owner's page", () => {
  const owner = () => {
    const project = makeFactoryProject();
    const playbook = makePlaybook({ name: "Design owner", projectId: project.id, owner: true, ownedPaths: ["docs/architecture/**"] });
    recordInstructionCorrection(playbook, { rule: "Record the design choice.", recurring: false }, { sessionId: "s-77", kind: "work", reason: "No record was written.", at: "2026-12-20T00:00:00.000Z" });
    return playbook;
  };
  const render = async (playbookId: string) => renderToStaticMarkup(await PlaybookDetailPage({ params: Promise.resolve({ playbookId }), searchParams: noQuery }));

  it("shows what it instructs and the corrections behind its proposed rules", async () => {
    const playbook = owner();
    await signInAs("admin");
    const html = await render(playbook.id);
    expect(html).toContain("Instructions to planners and builders");
    expect(html).toContain("planning and building");
    expect(html).toContain("Record the design choice.");
    expect(html).toContain("No record was written.");
  });

  it("pages the corrections, newest first", async () => {
    const playbook = owner();
    for (let n = 0; n < 50; n += 1) {
      const at = new Date(Date.UTC(2026, 11, 21, 0, n)).toISOString();
      recordInstructionCorrection(playbook, { rule: `Later rule number ${n}x.` }, { sessionId: "s-78", kind: "work", reason: "Again.", at });
    }
    await signInAs("admin");
    const first = await render(playbook.id);
    expect(first).toContain("Later rule number 49x.");
    expect(first).not.toContain("Record the design choice.");
    const cursor = /ins_cursor=([\w-]+)/.exec(first)![1];
    const second = renderToStaticMarkup(await PlaybookDetailPage({ params: Promise.resolve({ playbookId: playbook.id }), searchParams: Promise.resolve({ ins_cursor: cursor }) }));
    expect(second).toContain("Record the design choice.");
    expect(second).not.toContain("Later rule number 49x.");
  });

  it("shows none of it to a user who may not see the project or manage playbooks", async () => {
    const playbook = owner();
    for (const account of ["power", "dev"] as const) {
      await signInAs(account);
      expect(await redirectOf(PlaybookDetailPage({ params: Promise.resolve({ playbookId: playbook.id }), searchParams: noQuery }))).toBeTruthy();
    }
  });
});
