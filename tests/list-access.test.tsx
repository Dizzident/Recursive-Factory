/**
 * Who sees which rows of the paged lists, counts and live streams, and which pages, actions and routes refuse whom.
 *
 * Two kinds of case. "scope:" cases call the paged queries with the scope built from a user; most were written and seen
 * to fail while the queries still ignored the scope (not the administrator's thread and workflow-run case under a
 * member scope, added later). "gate:" cases call pages, actions and routes, whose own access
 * checks predate the paged lists and must stay.
 *
 * The seeded users: admin and power belong to p-recursive-core and p-security-audit, dev to p-recursive-core only.
 * "Secret" below is a project none of the three belongs to.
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
// The layout asks the agent host for the frame status; these tests must not reach a real one.
vi.mock("@/lib/frame-status", () => ({ getFrameStatus: vi.fn(async () => "unknown") }));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => null }));
vi.mock("@/components/live-refresh", () => ({ LiveRefresh: () => null }));
vi.mock("@/components/main-nav", () => ({ MainNav: ({ attentionCount }: { attentionCount: number }) => <nav data-attention={attentionCount} /> }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));
vi.mock("@/lib/startup", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/startup")>()), ensureApplicationRuntimeStarted: vi.fn() }));

import { updateFeedbackStatusAction } from "@/app/(workspace)/feedback/actions";
import AdminPage from "@/app/(workspace)/admin/page";
import { rollUpNotices } from "@/lib/notices/rollup";
import DashboardPage from "@/app/(workspace)/dashboard/page";
import { approvePlaybookProposalAction, rejectPlaybookProposalAction, updateTaskStatusAction } from "@/app/(workspace)/improvement-pipeline/actions";
import PipelinePage from "@/app/(workspace)/improvement-pipeline/page";
import { startInvestigationAction } from "@/app/(workspace)/investigations/actions";
import InvestigationsPage from "@/app/(workspace)/investigations/page";
import AppLayout from "@/app/(workspace)/layout";
import PlaybookPage from "@/app/(workspace)/playbooks/[playbookId]/page";
import { acknowledgeAttentionAction, dismissAttentionAction, gradeRunAction, markReferenceExampleAction } from "@/app/(workspace)/playbooks/actions";
import AutonomyPage from "@/app/(workspace)/projects/[projectId]/autonomy/page";
import ProjectPage from "@/app/(workspace)/projects/[projectId]/page";
import { postOwnersChatAction } from "@/app/(workspace)/projects/[projectId]/actions";
import { applyFiltersAction } from "@/app/(workspace)/projects/[projectId]/sessions/actions";
import { startSessionAction } from "@/app/(workspace)/projects/[projectId]/sessions/new/actions";
import NewSessionPage from "@/app/(workspace)/projects/[projectId]/sessions/new/page";
import SessionsPage from "@/app/(workspace)/projects/[projectId]/sessions/page";
import { cancelRunAction, saveWorkflowGraphAction, saveWorkflowSettingsAction, startWorkflowAction } from "@/app/(workspace)/projects/[projectId]/workflows/actions";
import RunPage from "@/app/(workspace)/projects/[projectId]/workflows/[runId]/page";
import WorkflowsPage from "@/app/(workspace)/projects/[projectId]/workflows/page";
import { GET as repositoriesRoute } from "@/app/api/projects/[projectId]/repositories/route";
import { GET as streamRoute } from "@/app/api/projects/[projectId]/workflows/stream/route";
import { GET as projectsRoute } from "@/app/api/projects/route";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { getDb } from "@/lib/db/connection";
import { postOwnersChat } from "@/lib/owners-chat";
import { encodeCursor } from "@/lib/list-query";
import { adminOrMemberScope, adminScope, attentionScope, managerScope, memberScope, pipelineScope } from "@/lib/list-scope";
import {
  appendAutopilotAudit,
  countAttentionItems,
  countImprovementTasks,
  countOpenAttentionForUser,
  countSessions,
  createAttentionItem,
  createFeedbackRecord,
  createImprovementTaskFromPlaybook,
  createInvestigation,
  createPlaybookProposal,
  createPlaybookRun,
  createProject,
  createSession,
  getAttentionItem,
  getFeedback,
  getImprovementTask,
  getPlaybookProposal,
  getScopedPlaybookRun,
  listAttentionItemsForUser,
  listSnapshotRuns,
  listThreadStart,
  listUsers,
  pageAttentionItems,
  pageAuditEntries,
  pageFeedback,
  pageImprovementTasks,
  pageInvestigations,
  listOwnersChatMessages,
  pageOwnersChat,
  pagePlaybookProposals,
  pagePlaybookRuns,
  pageProjects,
  pageRepositories,
  pageSessions,
  pageThreadMessages,
  pageWorkflowRuns
} from "@/lib/mock-db";
import { putWorkflowRecord } from "@/lib/workflows/records";
import { getRun } from "@/lib/workflows/store";
import type { Playbook, PlaybookRun, ProposalGrade } from "@/lib/types";
import type { WorkflowRun } from "@/lib/workflows/types";
import { makePlaybook } from "./playbooks-helpers";

const CORE = "p-recursive-core";
const MARK = "HIDDEN-MARKER";

async function signIn(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

const user = (username: string) => listUsers().find((entry) => entry.username === username)!;

/** The whole redirect target (controlFlowOutcome drops the query, which names the refusal). */
async function redirectOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  expect(controlFlowOutcome(error)?.redirectTo, `expected a redirect, got ${String(error)}`).toBeDefined();
  return (error as { digest: string }).digest.split(";")[2]!;
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

function patch(type: string, id: string, changes: Record<string, unknown>) {
  const row = getDb().prepare("SELECT json FROM records WHERE type = ? AND id = ?").get(type, id) as { json: string };
  getDb().prepare("UPDATE records SET json = ? WHERE type = ? AND id = ?").run(JSON.stringify({ ...JSON.parse(row.json), ...changes }), type, id);
}

function leaveAllProjects(userId: string) {
  getDb().prepare("DELETE FROM records WHERE type = 'project_member' AND json_extract(json, '$.userId') = ?").run(userId);
}

const GRADE = { overall: 4, priority: 70, scores: {}, justification: "ok" } as unknown as ProposalGrade;

let secret: string;
let playbook: Playbook;
let otherPlaybook: Playbook;
let run: PlaybookRun;
let otherRun: PlaybookRun;
let workflowRun: WorkflowRun;
let ids: { session: string; task: string; proposal: string; item: string; hiddenItem: string; feedback: string; investigation: string };

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
  secret = createProject({ name: "Secret", description: MARK, githubOrg: "acme", createdByUserId: "u-nobody" }).id;

  const session = createSession({ projectId: secret, userId: "u-nobody", initialPrompt: `${MARK} session` });
  patch("session", session.id, { status: "approved" });
  const running = createSession({ projectId: secret, userId: "u-nobody", initialPrompt: `${MARK} running` });
  patch("session", running.id, { status: "executing" });
  appendAutopilotAudit({ projectId: secret, actor: "autopilot", ruleId: "r", kind: "automatic", summary: `${MARK} audit`, outcome: "done" });
  postOwnersChat({ projectId: secret, authorType: "owner", authorName: "Architect", text: `${MARK} chat` });

  playbook = makePlaybook({ name: "Secret watcher", projectId: secret });
  otherPlaybook = makePlaybook({ name: "Core watcher", projectId: CORE });
  run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
  patch("playbook_run", run.id, { status: "completed", report: { summary: `${MARK} run`, health: "ok", findings: [] } });
  otherRun = createPlaybookRun({ playbookId: otherPlaybook.id, trigger: "manual" })!;
  const proposal = createPlaybookProposal({
    playbookId: playbook.id,
    sourceRunId: run.id,
    change: { instructions: "New." } as never,
    rationale: `${MARK} rationale`,
    grade: GRADE,
    description: `${MARK} proposal`,
    proposedChange: "change"
  })!;
  const task = createImprovementTaskFromPlaybook({ projectId: secret, runId: run.id, title: `${MARK} task`, detail: "d", recommendation: "r" })!;

  const item = createAttentionItem({ projectId: secret, severity: "warning", title: `${MARK} ordinary`, detail: "d" }).item;
  const hiddenItem = createAttentionItem({ projectId: secret, severity: "critical", title: `${MARK} members only`, detail: "d", membersOnly: true }).item;
  const feedback = createFeedbackRecord({ userId: "u-nobody", projectId: secret, subjectType: "page", subjectId: "x", rating: "bad", comment: `${MARK} feedback`, pagePath: "/" });
  const investigation = createInvestigation({ projectId: secret, userId: "u-nobody", query: `${MARK} investigation`, scope: "parent_repo" });

  const now = new Date().toISOString();
  workflowRun = putWorkflowRecord<WorkflowRun>("workflow_run", {
    id: "wr-secret",
    projectId: secret,
    workflowId: "wf",
    templateKey: "new-feature",
    version: 1,
    title: `${MARK} workflow`,
    steps: [],
    states: {},
    status: "running",
    trigger: { kind: "manual", key: "k" },
    subject: {},
    ownerRole: "architect",
    budgetUsd: 1,
    createdAt: now,
    updatedAt: now
  });
  putWorkflowRecord("workflow_message", { id: "wm-secret", runId: workflowRun.id, projectId: secret, seq: 1, role: "x", kind: "note", summary: `${MARK} message`, createdAt: now });

  ids = { session: session.id, task: task.id, proposal: proposal.proposal.id, item: item.id, hiddenItem: hiddenItem.id, feedback: feedback.id, investigation: investigation.id };
});

const inSecret = <T extends { projectId?: string }>(rows: T[]) => rows.filter((row) => row.projectId === secret);
const FILTERS = () => [{}, { projectId: secret }, { q: MARK }];
const forged = () => [encodeCursor({ back: false, segment: 0, keys: ["9999", "zzzz"] }), encodeCursor({ back: true, segment: 0, keys: ["", ""] }), "not-a-cursor"];

describe("scope: membership lists refuse non-members, administrators included", () => {
  it.each(["admin", "power", "dev"])("sessions and their counts (%s)", (name) => {
    const scope = memberScope(user(name));
    for (const filters of FILTERS()) {
      expect(inSecret(pageSessions(scope, filters, {}).items)).toEqual([]);
    }
    for (const cursor of forged()) expect(inSecret(pageSessions(scope, {}, { cursor }).items)).toEqual([]);
    expect(countSessions(scope, { projectId: secret })).toBe(0);
    expect(countSessions(scope, { q: MARK })).toBe(0);
  });

  it("audit, investigations, projects and repositories", () => {
    const scope = memberScope(user("admin"));
    expect(pageAuditEntries(scope, secret, {}, {}).items).toEqual([]);
    for (const filters of FILTERS()) expect(inSecret(pageInvestigations(scope, filters, {}).items)).toEqual([]);
    expect(pageProjects(scope, {}, {}).items.map((project) => project.id)).not.toContain(secret);
    expect(pageProjects(scope, { q: MARK }, {}).items).toEqual([]);
    expect(pageRepositories(scope, secret, {}, {}).items).toEqual([]);
  });

  it("workflow runs, threads and the live snapshot under a member scope (administrator)", () => {
    const scope = memberScope(user("admin"));
    const day = new Date().toISOString().slice(0, 10);
    for (const filters of [{}, { q: MARK }]) {
      expect(pageWorkflowRuns(scope, secret, filters, {}).items).toEqual([]);
      expect(pageThreadMessages(scope, workflowRun.id, filters, {}).items).toEqual([]);
    }
    expect(listThreadStart(scope, workflowRun.id, 10).messages).toEqual([]);
    expect(listSnapshotRuns(scope, secret, "new-feature", day, {}, 100)).toEqual([]);
  });

  it("a user with no memberships gets nothing, not everything", () => {
    leaveAllProjects("u-standard");
    const scope = memberScope(user("dev"));
    expect(pageSessions(scope, {}, {}).items).toEqual([]);
    expect(countSessions(scope, {})).toBe(0);
    expect(pageInvestigations(scope, {}, {}).items).toEqual([]);
    expect(pageProjects(scope, {}, {}).items).toEqual([]);
    expect(countAttentionItems(attentionScope(user("dev")), {})).toBe(0);
    expect(countOpenAttentionForUser("u-standard")).toBe(0);
  });
});

describe("scope: workflow, playbook, pipeline, attention and feedback queries", () => {
  it.each(["power", "dev"])("workflow runs, threads and the live snapshot refuse a non-member (%s)", (name) => {
    const scope = adminOrMemberScope(user(name));
    const day = new Date().toISOString().slice(0, 10);
    expect(pageWorkflowRuns(scope, secret, {}, {}).items).toEqual([]);
    expect(pageThreadMessages(scope, workflowRun.id, {}, {}).items).toEqual([]);
    expect(listThreadStart(scope, workflowRun.id, 10).messages).toEqual([]);
    expect(listSnapshotRuns(scope, secret, "new-feature", day, {}, 100)).toEqual([]);
  });

  it("an administrator who is not a member passes the stream's scope", () => {
    const scope = adminOrMemberScope(user("admin"));
    expect(pageWorkflowRuns(scope, secret, {}, {}).items.map((row) => row.id)).toEqual([workflowRun.id]);
    expect(pageThreadMessages(scope, workflowRun.id, {}, {}).items).toHaveLength(1);
  });

  it.each(["power", "dev"])("playbook runs and proposals refuse a non-member (%s)", (name) => {
    const scope = managerScope(user(name));
    expect(pagePlaybookRuns(scope, playbook.id, {}, {}).items).toEqual([]);
    expect(pagePlaybookProposals(scope, playbook.id, {}).items).toEqual([]);
    expect(getScopedPlaybookRun(scope, playbook.id, run.id)).toBeUndefined();
  });

  it("playbook runs: a plain member gets none, an administrator all, and a run of another playbook is not found", () => {
    expect(pagePlaybookRuns(managerScope(user("dev")), otherPlaybook.id, {}, {}).items).toEqual([]);
    const scope = managerScope(user("admin"));
    expect(pagePlaybookRuns(scope, playbook.id, {}, {}).items.map((row) => row.id)).toEqual([run.id]);
    expect(pagePlaybookProposals(scope, playbook.id, {}).items).toHaveLength(1);
    expect(getScopedPlaybookRun(scope, playbook.id, run.id)?.id).toBe(run.id);
    expect(getScopedPlaybookRun(scope, playbook.id, otherRun.id)).toBeUndefined();
  });

  it("the pipeline shows a plain user nothing", () => {
    const scope = pipelineScope(user("dev"));
    for (const filters of [{}, { q: MARK }, { projectId: CORE }, { status: "queued" }]) {
      expect(pageImprovementTasks(scope, filters, {}).items).toEqual([]);
      expect(countImprovementTasks(scope, filters)).toBe(0);
    }
  });

  it.each(["admin", "power"])("the pipeline: %s sees every task unfiltered, but a project filter only narrows to memberships", (name) => {
    const scope = pipelineScope(user(name));
    expect(pageImprovementTasks(scope, { q: MARK }, {}).items.map((task) => task.id).sort()).toEqual([ids.task, getPlaybookProposal(ids.proposal)!.taskId].sort());
    expect(pageImprovementTasks(scope, { projectId: secret }, {}).items).toEqual([]);
    expect(countImprovementTasks(scope, { projectId: secret })).toBe(0);
  });

  it("members-only attention items need membership, administrators included", () => {
    const scope = attentionScope(user("admin"));
    const titles = pageAttentionItems(scope, { q: MARK }, {}).items.map((item) => item.id);
    expect(titles).toEqual([ids.item]);
    expect(countAttentionItems(scope, { projectId: secret, status: "open" })).toBe(1);
    expect(pageAttentionItems(scope, { projectId: secret, q: "members only" }, {}).items).toEqual([]);
    for (const cursor of forged()) expect(pageAttentionItems(scope, {}, { cursor }).items.map((item) => item.id)).not.toContain(ids.hiddenItem);
  });

  it.each(["power", "dev"])("attention items of another project are not shown to %s", (name) => {
    const scope = attentionScope(user(name));
    for (const filters of FILTERS()) expect(inSecret(pageAttentionItems(scope, filters, {}).items)).toEqual([]);
    expect(countAttentionItems(scope, { projectId: secret })).toBe(0);
  });

  it.each(["power", "dev"])("feedback is for administrators (%s)", (name) => {
    const scope = adminScope(user(name));
    expect(pageFeedback(scope, {}, {}).items).toEqual([]);
    expect(pageFeedback(scope, { projectId: secret }, {}).items).toEqual([]);
  });
});

const params = <T extends object>(value: T) => Promise.resolve(value);
const none = () => params({});
const renderPage = async (page: Promise<React.ReactNode> | React.ReactNode) => renderToStaticMarkup(<>{await page}</>);

describe("gate: pages, actions and routes that need membership refuse an administrator who is not a member, and others", () => {
  it.each(["admin", "power", "dev"] as const)("starting a session (%s)", async (name) => {
    await signIn(name);
    const before = countSessions({ projectIds: [secret], memberProjectIds: [] }, {});
    const data = form({ projectId: secret, agentId: "a-fullstack", prompt: "p" });
    expect(await redirectOf(startSessionAction(data))).toBe("/projects?error=project_access_denied");
    expect(countSessions({ projectIds: [secret], memberProjectIds: [] }, {})).toBe(before);
  });

  it.each(["admin", "power", "dev"] as const)("another project's run is not found through one's own project (%s)", async (name) => {
    await signIn(name);
    const page = RunPage({ params: params({ projectId: CORE, runId: workflowRun.id }), searchParams: params({ q: MARK }) });
    const error = await page.then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(controlFlowOutcome(error)?.status).toBe(404);
  });

  it.each(["admin", "power", "dev"] as const)("sessions list, its filter action and the new-session page (%s)", async (name) => {
    await signIn(name);
    const project = () => params({ projectId: secret });
    const denied = "/projects?error=project_access_denied";
    expect(await redirectOf(SessionsPage({ params: project(), searchParams: none() }))).toBe(denied);
    expect(await redirectOf(applyFiltersAction(form({ projectId: secret, status: "all" })))).toBe(denied);
    expect(await redirectOf(NewSessionPage({ params: project(), searchParams: none() }))).toBe(denied);
    expect(await redirectOf(ProjectPage({ params: project(), searchParams: none() }))).toBe(denied);
    expect(await redirectOf(AutonomyPage({ params: project(), searchParams: none() }))).toBe(denied);
    expect(await redirectOf(WorkflowsPage({ params: project(), searchParams: none() }))).toBe(denied);
    expect(await redirectOf(RunPage({ params: params({ projectId: secret, runId: workflowRun.id }), searchParams: none() }))).toBe(denied);
    for (const action of [saveWorkflowSettingsAction, saveWorkflowGraphAction, startWorkflowAction, cancelRunAction]) {
      expect(await redirectOf(action(form({ projectId: secret, templateKey: "new-feature", runId: workflowRun.id, description: "d" })))).toBe(denied);
    }
    expect(getRun(workflowRun.id)?.status).toBe("running");
    // The owners' chat: membership to post and to read, for every role.
    expect(await redirectOf(postOwnersChatAction(form({ projectId: secret, message: "let me in" })))).toBe(denied);
    expect(listOwnersChatMessages(secret)).toHaveLength(1);
    expect(pageOwnersChat(memberScope(user(name)), secret, {}).items).toEqual([]);
    const response = await repositoriesRoute(new Request("http://test/repositories"), { params: project() });
    expect(response.status).toBe(403);
  });

  it("investigations: list, detail by id and create", async () => {
    await signIn("admin");
    const html = await renderPage(InvestigationsPage({ searchParams: params({ id: ids.investigation, projectId: secret, q: MARK }) }));
    expect(html).toContain("Investigation not found.");
    expect(html).not.toContain(`${MARK} investigation`);
    expect(await redirectOf(startInvestigationAction(form({ projectId: secret, query: "q" })))).toBe("/investigations?error=project_access_denied");
  });

  it("/api/projects lists memberships only", async () => {
    await signIn("admin");
    const body = (await (await projectsRoute(new Request("http://test/api/projects"))).json()) as { projects: Array<{ id: string }> };
    expect(body.projects.map((project) => project.id)).toContain(CORE);
    expect(body.projects.map((project) => project.id)).not.toContain(secret);
  });

  it("the dashboard shows an administrator nothing of a project they do not belong to, except ordinary attention", async () => {
    await signIn("admin");
    const html = await renderPage(DashboardPage({ searchParams: params({ att_projectId: secret }) }));
    expect(html).toContain(`${MARK} ordinary`);
    for (const hidden of ["members only", "session", "running", "investigation", "workflow"]) expect(html).not.toContain(`${MARK} ${hidden}`);
    expect(html).not.toContain(`/projects/${secret}/sessions/`);
  });
});

describe("gate: a non-member with no projects gets zero counts", () => {
  it("on the dashboard and in the layout", async () => {
    leaveAllProjects("u-standard");
    await signIn("dev");
    const html = await renderPage(DashboardPage({ searchParams: none() }));
    expect(html).not.toContain(MARK);
    for (const label of ["Active Projects", "Running Sessions", "Pending Approvals"]) {
      expect(html).toMatch(new RegExp(`${label}</h2><p[^>]*>000<`));
    }
    const layout = await renderPage(AppLayout({ children: null }));
    expect(layout).toContain('data-attention="0"');
    expect(layout).toMatch(/<button[^>]*aria-expanded="false"[^>]*>Menu<\/button>/);
  });
});

describe("gate: rules of the pipeline, playbooks, attention and feedback", () => {
  it("a plain user is refused on the pipeline page and all its actions", async () => {
    await signIn("dev");
    const denied = "/dashboard?error=access_denied";
    expect(await redirectOf(PipelinePage({ searchParams: none() }))).toBe(denied);
    expect(await redirectOf(updateTaskStatusAction(form({ taskId: ids.task, status: "rejected" })))).toBe(denied);
    expect(await redirectOf(approvePlaybookProposalAction(form({ proposalId: ids.proposal })))).toBe(denied);
    expect(await redirectOf(rejectPlaybookProposalAction(form({ proposalId: ids.proposal, reason: "no" })))).toBe(denied);
    expect(getImprovementTask(ids.task)?.status).toBe("queued");
    expect(getPlaybookProposal(ids.proposal)?.status).toBe("pending");
  });

  it("a power user who is not a member sees pipeline tasks but cannot change status or decide the proposal", async () => {
    await signIn("power");
    expect(await renderPage(PipelinePage({ searchParams: none() }))).toContain(`${MARK} task`);
    expect(await redirectOf(updateTaskStatusAction(form({ taskId: ids.task, status: "rejected" })))).toBe("/projects?error=project_access_denied");
    expect(await redirectOf(rejectPlaybookProposalAction(form({ proposalId: ids.proposal, reason: "no" })))).toBe("/improvement-pipeline?error=invalid_update");
    expect(getImprovementTask(ids.task)?.status).toBe("queued");
    expect(getPlaybookProposal(ids.proposal)?.status).toBe("pending");
  });

  it("an administrator who is not a member cannot change a task's status but may decide a proposal", async () => {
    await signIn("admin");
    expect(await redirectOf(updateTaskStatusAction(form({ taskId: ids.task, status: "rejected" })))).toBe("/projects?error=project_access_denied");
    expect(getImprovementTask(ids.task)?.status).toBe("queued");
    await redirectOf(rejectPlaybookProposalAction(form({ proposalId: ids.proposal, reason: "no" })));
    expect(getPlaybookProposal(ids.proposal)?.status).toBe("rejected");
  });

  it("a non-member power user and a plain user are refused on playbook history, grading and examples", async () => {
    await signIn("power");
    expect(await redirectOf(PlaybookPage({ params: params({ playbookId: playbook.id }), searchParams: params({ run: run.id }) }))).toBe("/playbooks?error=not_found");
    expect(await redirectOf(gradeRunAction(form({ runId: run.id })))).toBe("/playbooks?error=not_found");
    expect(await redirectOf(markReferenceExampleAction(form({ runId: run.id, kind: "good", note: "n" })))).toBe("/playbooks?error=not_found");
    await signIn("dev");
    expect(await redirectOf(PlaybookPage({ params: params({ playbookId: playbook.id }), searchParams: none() }))).toBe("/dashboard?error=access_denied");
    expect(await redirectOf(gradeRunAction(form({ runId: run.id })))).toBe("/dashboard?error=access_denied");
  });

  it("an administrator who is not a member passes on playbook history, and another playbook's run id is not shown", async () => {
    patch("playbook_run", otherRun.id, { report: { summary: "OTHER-PLAYBOOK-REPORT", health: "ok", findings: [] } });
    await signIn("admin");
    const html = await renderPage(PlaybookPage({ params: params({ playbookId: playbook.id }), searchParams: params({ run: otherRun.id }) }));
    expect(html).toContain(`${MARK} run`);
    expect(html).not.toContain("OTHER-PLAYBOOK-REPORT");
    expect(await redirectOf(markReferenceExampleAction(form({ runId: run.id, kind: "good", note: "n" })))).toContain("toast=example_saved");
  });

  it("an administrator who is not a member passes the workflow stream; a power user and a plain user do not", async () => {
    const open = () => streamRoute(new Request("http://test/stream?q=" + MARK), { params: params({ projectId: secret }) });
    for (const name of ["power", "dev"] as const) {
      await signIn(name);
      expect((await open()).status).toBe(404);
    }
    await signIn("admin");
    const response = await open();
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(workflowRun.id);
    await reader.cancel();
  });

  it("attention: an administrator acts on ordinary items only; other non-members on none", async () => {
    for (const name of ["power", "dev"] as const) {
      await signIn(name);
      for (const itemId of [ids.item, ids.hiddenItem]) {
        expect(await redirectOf(acknowledgeAttentionAction(form({ itemId })))).toBe("/dashboard?error=access_denied");
        expect(await redirectOf(dismissAttentionAction(form({ itemId })))).toBe("/dashboard?error=access_denied");
      }
    }
    await signIn("admin");
    expect(await redirectOf(acknowledgeAttentionAction(form({ itemId: ids.hiddenItem })))).toBe("/dashboard?error=access_denied");
    expect(getAttentionItem(ids.hiddenItem)?.status).toBe("open");
    await redirectOf(acknowledgeAttentionAction(form({ itemId: ids.item })));
    expect(getAttentionItem(ids.item)?.status).toBe("acknowledged");
  });

  it("feedback status needs the administrator role", async () => {
    for (const name of ["power", "dev"] as const) {
      await signIn(name);
      expect(await redirectOf(updateFeedbackStatusAction(form({ feedbackId: ids.feedback, status: "resolved" })))).toBe("/dashboard?error=access_denied");
    }
    expect(getFeedback(ids.feedback)?.status).toBe("new");
    await signIn("admin");
    await redirectOf(updateFeedbackStatusAction(form({ feedbackId: ids.feedback, status: "resolved" })));
    expect(getFeedback(ids.feedback)?.status).toBe("resolved");
  });
});

/**
 * The attention rule exists twice: in the paged query, which screens and counts use, and in listAttentionItemsForUser,
 * kept as its reference. Both must return the same items for every role, member or not.
 */
describe("attention parity", () => {
  it.each(["admin", "power", "dev"])("the query and listAttentionItemsForUser agree (%s)", (name) => {
    createAttentionItem({ projectId: CORE, severity: "info", title: "core ordinary", detail: "" });
    createAttentionItem({ projectId: CORE, severity: "critical", title: "core members only", detail: "", membersOnly: true });
    const closed = createAttentionItem({ projectId: CORE, severity: "warning", title: "core acknowledged", detail: "" }).item;
    patch("attention_item", closed.id, { status: "acknowledged" });
    const viewer = user(name);
    const scope = attentionScope(viewer);
    for (const status of [undefined, "open", "acknowledged"] as const) {
      const expected = listAttentionItemsForUser(viewer.id, status).map((item) => item.id).sort();
      const filters = status ? { status } : {};
      expect(pageAttentionItems(scope, filters, { limit: 100 }).items.map((item) => item.id).sort()).toEqual(expected);
      expect(countAttentionItems(scope, filters)).toBe(expected.length);
    }
    expect(countOpenAttentionForUser(viewer.id)).toBe(listAttentionItemsForUser(viewer.id, "open").length);
    expect(countOpenAttentionForUser(viewer.id)).toBeGreaterThan(0);
  });
});

describe("links keep the view", () => {
  it("in the page and task links of the pipeline and the sessions list", async () => {
    for (let index = 0; index < 3; index += 1) {
      createImprovementTaskFromPlaybook({ projectId: CORE, runId: run.id, title: `needle ${index}`, detail: "d", recommendation: "r" });
      createSession({ projectId: CORE, userId: "u-admin", initialPrompt: `needle ${index}` });
    }
    await signIn("admin");
    const pipeline = await renderPage(PipelinePage({ searchParams: params({ filter: "queued", q: "needle", limit: "2", toast: "task_updated" }) }));
    const next = pipeline.match(/href="(\/improvement-pipeline\?[^"]*cursor=[^"]*)"[^>]*>Next</)![1]!.replaceAll("&amp;", "&");
    const query = new URL(next, "http://test").searchParams;
    expect([query.get("filter"), query.get("q"), query.get("limit"), query.get("toast")]).toEqual(["queued", "needle", "2", null]);
    expect(pipeline).toContain("3 matching");
    expect(pipeline).toMatch(/href="\/improvement-pipeline\?filter=queued&amp;q=needle&amp;limit=2&amp;taskId=it-\d+"/);

    const sessions = await renderPage(SessionsPage({ params: params({ projectId: CORE }), searchParams: params({ status: "refining", q: "needle", limit: "2" }) }));
    expect(sessions).toContain("3 matching");
    const sessionsNext = sessions.match(new RegExp(`href="(/projects/${CORE}/sessions\\?[^"]*cursor=[^"]*)"[^>]*>Next<`))![1]!.replaceAll("&amp;", "&");
    expect(new URL(sessionsNext, "http://test").searchParams.get("status")).toBe("refining");
    expect(new URL(sessionsNext, "http://test").searchParams.get("q")).toBe("needle");
  });
});

describe("nothing is silently lost on the screens", () => {
  it("the admin feedback list filters by what the feedback is about", async () => {
    createFeedbackRecord({ userId: "u-admin", projectId: CORE, subjectType: "plan", subjectId: "p1", rating: "good", comment: "ABOUT-A-PLAN", pagePath: "/" });
    createFeedbackRecord({ userId: "u-admin", projectId: CORE, subjectType: "session", subjectId: "s1", rating: "good", comment: "ABOUT-A-SESSION", pagePath: "/" });
    await signIn("admin");
    const html = await renderPage(AdminPage({ searchParams: params({ tab: "feedback" as const, subjectType: "plan" }) }));
    expect(html).toContain("ABOUT-A-PLAN");
    expect(html).not.toContain("ABOUT-A-SESSION");
  });

  it("the dashboard lists what a playbook's rollup holds, by severity, title and link", async () => {
    const sourcePlaybookId = "pb-many";
    const items = Array.from({ length: 12 }, (_, index) => createAttentionItem({ projectId: CORE, severity: index ? "warning" : "info", title: `Page p${index} is slow`, detail: "", sourcePlaybookId }).item);
    rollUpNotices(CORE, sourcePlaybookId, new Date());
    await signIn("admin");
    const html = await renderPage(DashboardPage({ searchParams: params({ att_projectId: CORE, att_type: "warning" }) }));
    expect(html).toContain("More notices from a deleted playbook");
    expect(html).toContain(`href="/dashboard?att_q=${items[0]!.id}#attention"`);
    expect(html).toContain("in full");
  });

  it("the dashboard says how many running sessions its list leaves out, and the new-session page that its picker is capped", async () => {
    for (let index = 0; index < 52; index += 1) {
      const session = createSession({ projectId: CORE, userId: "u-admin", initialPrompt: `busy ${index}` });
      patch("session", session.id, { status: "executing" });
    }
    await signIn("dev");
    const dashboard = await renderPage(DashboardPage({ searchParams: none() }));
    expect(dashboard).toMatch(/\d+ more running sessions are not listed here/);
    const picker = await renderPage(NewSessionPage({ params: params({ projectId: CORE }), searchParams: none() }));
    expect(picker).toContain("Only the 50 newest sessions can be linked.");
  });

  it("a last day at the end of the calendar still includes everything", () => {
    createSession({ projectId: CORE, userId: "u-admin", initialPrompt: "far" });
    expect(pageSessions(memberScope(user("dev")), { to: "9999-12-31" }, {}).items.length).toBeGreaterThan(0);
  });
});
