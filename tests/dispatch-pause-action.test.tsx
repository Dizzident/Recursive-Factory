/** Pause new work and Resume on a project's Autonomy page. */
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
vi.mock("@/lib/startup", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/startup")>()), ensureApplicationRuntimeStarted: vi.fn() }));

import { setDispatchPauseAction } from "@/app/(workspace)/projects/[projectId]/autonomy/actions";
import AutonomyPage from "@/app/(workspace)/projects/[projectId]/autonomy/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { getDispatchPause, isDispatchPaused, pauseDispatch } from "@/lib/dispatch/pause";
import { createProject, writeMetadataValue } from "@/lib/mock-db";

const PROJECT = "p-recursive-core";

beforeEach(() => {
  cookieStore.clear();
});

async function signIn(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

async function post(intent: string, projectId = PROJECT) {
  const form = new FormData();
  form.set("projectId", projectId);
  form.set("intent", intent);
  const error = await setDispatchPauseAction(form).then(
    () => undefined,
    (caught: unknown) => caught
  );
  return (error as { digest: string }).digest.split(";")[2];
}

const page = async (query: Record<string, string> = {}) => renderToStaticMarkup(await AutonomyPage({ params: Promise.resolve({ projectId: PROJECT }), searchParams: Promise.resolve(query) }));
const base = `/projects/${PROJECT}/autonomy`;

describe("pause new work", () => {
  it("lets a member administrator pause and resume, and shows the stored state", async () => {
    await signIn("admin");
    expect(await page()).toContain("Pause new work");
    expect(await post("pause")).toBe(`${base}?pauseSaved=pause`);
    expect(getDispatchPause(PROJECT)).toMatchObject({ reason: "Paused from the Autonomy page." });
    const paused = await page({ pauseSaved: "pause" });
    expect(paused).toContain("New work is paused since");
    expect(paused).toContain(">Resume<");
    expect(await post("resume")).toBe(`${base}?pauseSaved=resume`);
    expect(isDispatchPaused(PROJECT)).toBe(false);
    // An old address does not claim a pause that has ended.
    expect(await page({ pauseSaved: "pause" })).not.toContain("New work is paused.");
  });

  it.each(["dev", "power"] as const)("refuses a member %s, in both directions, and offers no button", async (account) => {
    await signIn(account);
    expect(await post("pause")).toBe(`${base}?error=pause_forbidden`);
    expect(isDispatchPaused(PROJECT)).toBe(false);
    pauseDispatch(PROJECT, "held");
    expect(await post("resume")).toBe(`${base}?error=pause_forbidden`);
    expect(isDispatchPaused(PROJECT)).toBe(true);
    const html = await page();
    expect(html).not.toContain(">Resume<");
    expect(html).toContain("Only an administrator of this project can change this.");
    expect(await page({ error: "pause_forbidden" })).toContain("Only an administrator of this project can pause or resume new work.");
    expect(html).toContain("New work is paused");
  });

  it("refuses an administrator who is not a member of the project, in both directions", async () => {
    // The project exists, so only the membership check stands between the administrator and its pause.
    const outside = createProject({ name: "Outside", description: "o", githubOrg: "acme", createdByUserId: "u-nobody" }).id;
    await signIn("admin");
    expect(await post("pause", outside)).toBe("/projects?error=project_access_denied");
    expect(isDispatchPaused(outside)).toBe(false);
    pauseDispatch(outside, "held");
    expect(await post("resume", outside)).toBe("/projects?error=project_access_denied");
    expect(isDispatchPaused(outside)).toBe(true);
  });

  it("changes nothing for an unknown intent", async () => {
    await signIn("admin");
    pauseDispatch(PROJECT, "held");
    expect(await post("")).toBe(`${base}?error=invalid_pause`);
    expect(isDispatchPaused(PROJECT)).toBe(true);
  });

  it("shows an unreadable stored pause as a pause and lets it be resumed", async () => {
    await signIn("admin");
    writeMetadataValue(`dispatch_paused:${PROJECT}`, "{not json");
    expect(await page()).toContain("A pause is stored but could not be read.");
    await post("resume");
    expect(isDispatchPaused(PROJECT)).toBe(false);
  });
});
