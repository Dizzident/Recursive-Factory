/** Loading, error and empty states of workspace screens, and the autonomy rule table's sideways scroll. */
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

import WorkspaceError from "@/app/(workspace)/error";
import WorkspaceLoading from "@/app/(workspace)/loading";
import AutonomyPage from "@/app/(workspace)/projects/[projectId]/autonomy/page";
import SessionsPage from "@/app/(workspace)/projects/[projectId]/sessions/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { encodeCursor } from "@/lib/list-query";
import { createProject, createSession } from "@/lib/mock-db";

let projectId = "";

beforeEach(async () => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
  expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
  const project = createProject({ name: "Empty project", description: "", githubOrg: "acme", createdByUserId: "u-admin",
    // Imported, so the list is shown, not the setup panel. It starts with no sessions.
    existingRepository: { githubRepoName: "empty", githubRepoId: "1", githubUrl: "https://github.example/acme/empty", defaultBranch: "main" }
  });
  projectId = project.id;
});

const sessionsPage = async (query: Record<string, string> = {}) =>
  renderToStaticMarkup(await SessionsPage({ params: Promise.resolve({ projectId }), searchParams: Promise.resolve(query) }));

const addSession = () => createSession({ projectId, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Do the thing" });

describe("sessions list", () => {
  it("says there are no sessions yet instead of drawing an empty table", async () => {
    for (const query of [{}, { projectId: "p-somewhere-else" }] as Record<string, string>[]) {
      const html = await sessionsPage(query);
      expect(html).toContain("No Sessions Yet");
      expect(html).toContain("Start a new session to see it listed here.");
      expect(html).not.toContain("No Matching Sessions");
      expect(html).not.toContain("<table");
      expect(html).toContain("Start New Session");
      expect(html).toContain("0 matching");
    }
  });

  it("says nothing matches when a filter leaves no session", async () => {
    addSession();
    for (const query of [{ q: "zz-no-such-text" }, { status: "failed" }, { from: "2999-01-01" }] as Record<string, string>[]) {
      const html = await sessionsPage(query);
      expect(html).toContain("No Matching Sessions");
      expect(html).toContain("Change or clear the filters.");
      expect(html).not.toContain("No Sessions Yet");
      expect(html).not.toContain("<table");
      expect(html).toContain("Apply Filters");
    }
  });

  it("shows neither message when sessions match but the page is past the end", async () => {
    addSession();
    const cursor = encodeCursor({ back: false, segment: 0, keys: ["1000-01-01T00:00:00.000Z", "s-0"] });
    const html = await sessionsPage({ cursor });
    expect(html).not.toContain("Do the thing");
    expect(html).toContain("1 matching");
    expect(html).toContain("First page");
    expect(html).toContain("<table");
    expect(html).not.toContain("No Sessions Yet");
    expect(html).not.toContain("No Matching Sessions");
  });
});

describe("autonomy rule table", () => {
  it("scrolls sideways inside its own wrapper", async () => {
    const html = renderToStaticMarkup(await AutonomyPage({ params: Promise.resolve({ projectId: "p-recursive-core" }), searchParams: Promise.resolve({}) }));
    expect(html).toMatch(/<div class="overflow-x-auto"><table[^>]*><thead[^>]*><tr><th[^>]*>Rule<\/th>/);
  });
});

describe("route states", () => {
  it("shows a fixed sentence, not the error's own message", () => {
    const html = renderToStaticMarkup(<WorkspaceError error={new Error("SQLITE_BUSY at /srv/private/db")} reset={() => undefined} />);
    expect(html).not.toContain("SQLITE_BUSY");
    expect(html).not.toContain("/srv/private");
    expect(html).toContain("This page could not be loaded. Retry, and if it keeps failing tell an administrator.");
    expect(html).toContain('role="alert"');
    expect(html).toContain("rf-button-secondary");
  });

  it("announces loading and stops pulsing for reduced motion", () => {
    const html = renderToStaticMarkup(<WorkspaceLoading />);
    expect(html).toMatch(/<p role="status" class="sr-only">Loading<\/p>/);
    expect(html.match(/animate-pulse motion-reduce:animate-none/g)).toHaveLength(3);
    expect(html).not.toContain("rounded");
  });
});
