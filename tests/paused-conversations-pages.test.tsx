/** The paused/resuming banner on the project and session pages, and who gets to see it. */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => <span data-auto-refresh="true" /> }));
vi.mock("@/app/components/claude-chat", () => ({ ClaudeChat: () => null }));
vi.mock("@/components/feedback-slot", () => ({ FeedbackSlot: () => null, isRecent: () => false }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

import ProjectOverviewPage from "@/app/(workspace)/projects/[projectId]/page";
import SessionRunnerPage from "@/app/(workspace)/projects/[projectId]/sessions/[sessionId]/page";
import { HostClient, setHostClientForTests } from "@/lib/agent-host/client";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { updateRuntimeSession, upsertRuntimeSessionByComposite } from "@/lib/claude/runtime-session-repo";
import { createProject } from "@/lib/mock-db";
import { PROJECT, executingSession } from "./autonomy-helpers";
import { isolateTempDir } from "./agent-host-harness";

isolateTempDir();

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

function paused(projectId: string) {
  const session = executingSession({ idle: false, projectId });
  const runtimeSessionId = `rt-page-${session.id}`;
  upsertRuntimeSessionByComposite({ runtimeSessionId, userId: "u-admin", projectId, appSessionId: session.id, tabId: "t", cwd: "/tmp", snapshotDir: "/tmp", status: "active", started: true });
  updateRuntimeSession(runtimeSessionId, { hostOwned: true, hostState: "paused", pausedAt: new Date(Date.now() - 600_000).toISOString() });
  return session;
}

const sessionPage = async (projectId: string, sessionId: string) =>
  renderToStaticMarkup(await SessionRunnerPage({ params: Promise.resolve({ projectId, sessionId }), searchParams: Promise.resolve({}) }));
const projectPage = async (projectId: string) =>
  renderToStaticMarkup(await ProjectOverviewPage({ params: Promise.resolve({ projectId }), searchParams: Promise.resolve({}) }));

async function outcomeOf(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  return { digest: String((error as { digest?: string } | undefined)?.digest ?? error), status: controlFlowOutcome(error)?.status };
}

let mine: string;
let other: string;
let privateProject: string;
let privateSession: string;
const banner = /role="status"/;

beforeEach(() => {
  setHostClientForTests(new HostClient({ socketPath: join(mkdtempSync(join(tmpdir(), "rf-gone-")), "none.sock"), connectTimeoutMs: 300 }));
  mine = paused(PROJECT).id;
  other = paused("p-security-audit").id;
  privateProject = createProject({ name: "Paused Pages", description: "x", githubOrg: "acme", createdByUserId: "u-power" }).id;
  privateSession = paused(privateProject).id;
});

describe("paused conversations on the pages", () => {
  it("shows the session page's own paused conversation and keeps the page refreshing", async () => {
    await signInAs("dev");
    const markup = await sessionPage(PROJECT, mine);
    expect(markup).toMatch(banner);
    expect(markup).toContain("Paused");
    expect(markup).toContain('data-auto-refresh="true"');
  });

  it("shows only this project's conversations on the project page", async () => {
    await signInAs("dev");
    const markup = await projectPage(PROJECT);
    expect(markup).toMatch(banner);
    const shown = markup.slice(markup.indexOf('role="status"'), markup.indexOf("</ul>", markup.indexOf('role="status"')));
    expect(shown).toContain(mine);
    expect(shown).not.toContain(other);
    expect(shown).not.toContain(privateSession);
  });

  it("turns a non-member away, administrators included", async () => {
    await signInAs("dev");
    expect((await outcomeOf(sessionPage("p-security-audit", other))).digest).toContain("project_access_denied");
    await signInAs("admin");
    expect((await outcomeOf(sessionPage(privateProject, privateSession))).digest).toContain("project_access_denied");
    expect((await outcomeOf(projectPage(privateProject))).digest).toContain("project_access_denied");
  });

  it("answers not found for another project's session under an accessible project", async () => {
    await signInAs("dev");
    const outcome = await outcomeOf(sessionPage(PROJECT, other));
    expect(outcome.status).toBe(404);
  });
});
