/** New session form: every earlier session of the project can be linked, newest first. */
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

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
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>
}));

import NewSessionPage from "@/app/(workspace)/projects/[projectId]/sessions/new/page";
import { getDb } from "@/lib/db/connection";
import { SETUP_RECORD_MESSAGE } from "@/lib/setup-record";
import { loginWithInternalOAuth } from "@/lib/auth";
import { createProject, createSession, listSessionsForProject } from "@/lib/mock-db";

afterEach(() => {
  vi.useRealTimers();
});

async function linkableIds(projectId: string): Promise<string[]> {
  const page = await NewSessionPage({ params: Promise.resolve({ projectId }), searchParams: Promise.resolve({}) });
  return [...renderToStaticMarkup(page).matchAll(/name="linkedSessionIds" value="([^"]+)"/g)].map((match) => match[1]);
}

function sessionAt(projectId: string, time: string): string {
  vi.setSystemTime(new Date(time));
  return createSession({ projectId, userId: "u-admin", initialPrompt: "Link check" }).id;
}

describe("new session: link previous sessions", () => {
  it("lists all of this project's sessions, newest first, and no other project's", async () => {
    expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
    vi.useFakeTimers({ toFake: ["Date"] });
    const projectId = "p-recursive-core";
    const other = createProject({ name: "Other", description: "Other project", githubOrg: "acme", createdByUserId: "u-admin" });
    const seeded = listSessionsForProject(projectId).map((session) => session.id);

    // Creation order differs from time order, and two sessions share a timestamp.
    const day3 = sessionAt(projectId, "2099-01-03T00:00:00.000Z");
    const day1 = sessionAt(projectId, "2099-01-01T00:00:00.000Z");
    const day5 = sessionAt(projectId, "2099-01-05T00:00:00.000Z");
    const day2 = sessionAt(projectId, "2099-01-02T00:00:00.000Z");
    const day4 = sessionAt(projectId, "2099-01-04T00:00:00.000Z");
    const day4Later = sessionAt(projectId, "2099-01-04T00:00:00.000Z");
    const foreign = sessionAt(other.id, "2099-01-06T00:00:00.000Z");

    vi.useRealTimers(); // the login would look expired at the pretend time
    const ids = await linkableIds(projectId);

    expect(ids.slice(0, 6)).toEqual([day5, day4Later, day4, day3, day2, day1]);
    expect([...ids.slice(6)].sort()).toEqual([...seeded].sort());
    expect(ids).not.toContain(foreign);
  });
});

describe("new session: the stored setup record", () => {
  const html = async () => {
    const page = await NewSessionPage({ params: Promise.resolve({ projectId: "p-recursive-core" }), searchParams: Promise.resolve({}) });
    return renderToStaticMarkup(page).replaceAll("&#x27;", "'");
  };

  it("says what is wrong and disables Start Session without a usable record", async () => {
    expect(await loginWithInternalOAuth("admin", "admin")).toBeTruthy();
    const start = /<button[^>]*>Start Session<\/button>/;
    expect((await html()).match(start)![0]).not.toContain("disabled=");
    expect(await html()).not.toContain(SETUP_RECORD_MESSAGE);

    getDb().prepare("DELETE FROM records WHERE type = 'agent'").run();
    const without = await html();
    expect(without).toContain(SETUP_RECORD_MESSAGE);
    expect(without.match(start)![0]).toContain('disabled=""');
  });
});
