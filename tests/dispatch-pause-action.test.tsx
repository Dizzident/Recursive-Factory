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
import PipelinePage from "@/app/(workspace)/improvement-pipeline/page";
import { loginWithInternalOAuth } from "@/lib/auth";
import { areNewTasksHeld, getDispatchPause, getNewTaskHold, holdNewTasks, isDispatchPaused, pauseDispatch, releaseNewTasks } from "@/lib/dispatch/pause";
import { createImprovementTaskFromPlaybook, createProject, patchImprovementTask, writeMetadataValue } from "@/lib/mock-db";
import { dispatchProject } from "@/lib/autonomy/dispatcher";
import { clearQueuedTasks } from "./autonomy-helpers";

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

describe("hold new tasks", () => {
  it("lets a member administrator hold and release, apart from the pause, and shows the stored state", async () => {
    await signIn("admin");
    expect(await page()).toContain(">Hold new tasks<");
    expect(await post("hold")).toBe(`${base}?pauseSaved=hold`);
    expect(getNewTaskHold(PROJECT)).toMatchObject({ reason: "Set on the Autonomy page.", byUserId: "u-admin" });
    expect(isDispatchPaused(PROJECT)).toBe(false);
    const held = await page({ pauseSaved: "hold" });
    expect(held).toContain("New tasks are on hold since");
    expect(held).toContain(">Release new tasks<");
    expect(held).toContain(">Pause new work<");
    expect(await post("resume")).toBe(`${base}?pauseSaved=resume`);
    expect(areNewTasksHeld(PROJECT)).toBe(true);
    expect(await post("release")).toBe(`${base}?pauseSaved=release`);
    expect(areNewTasksHeld(PROJECT)).toBe(false);
  });

  it.each(["dev", "power"] as const)("refuses a member %s, in both directions, and offers no button", async (account) => {
    await signIn(account);
    expect(await post("hold")).toBe(`${base}?error=pause_forbidden`);
    expect(areNewTasksHeld(PROJECT)).toBe(false);
    holdNewTasks(PROJECT, "rework");
    expect(await post("release")).toBe(`${base}?error=pause_forbidden`);
    expect(areNewTasksHeld(PROJECT)).toBe(true);
    expect(await page()).not.toContain(">Release new tasks<");
  });

  it("refuses an administrator who is not a member of the project, in both directions", async () => {
    const outside = createProject({ name: "Outside", description: "o", githubOrg: "acme", createdByUserId: "u-nobody" }).id;
    await signIn("admin");
    expect(await post("hold", outside)).toBe("/projects?error=project_access_denied");
    expect(areNewTasksHeld(outside)).toBe(false);
    holdNewTasks(outside, "rework");
    expect(await post("release", outside)).toBe("/projects?error=project_access_denied");
    expect(areNewTasksHeld(outside)).toBe(true);
  });

  it("the queue page says why a slice waits, and that a question is open only while one is", async () => {
    await signIn("admin");
    clearQueuedTasks();
    const slice = (number: number) => {
      const made = createImprovementTaskFromPlaybook({ projectId: PROJECT, sourceSessionId: "s-x", title: `Slice ${number}`, detail: "d", recommendation: "r" })!;
      return patchImprovementTask(made.id, { design: { fromTaskId: "it-design", slice: number, record: "docs/decisions/x.md" } as never })!.id;
    };
    const [one, two] = [slice(1), slice(2)];
    const shown = async () => renderToStaticMarkup(await PipelinePage({ searchParams: Promise.resolve({ filter: "queued", taskId: two }) }));
    expect(await shown()).toContain(`Waiting for slice 1 of the same design (${one})`);
    patchImprovementTask(one, { dispatchState: "declined" });
    holdNewTasks(PROJECT, "rework");
    await dispatchProject(PROJECT);
    expect(await shown()).toContain("Waiting for slice 1 of the same design, which will not be merged by itself");
    expect(await shown()).not.toContain("An open question asks");
    expect(await shown()).toContain("Nothing starts until you decide whether to go on without it.");
    releaseNewTasks(PROJECT);
    await dispatchProject(PROJECT);
    expect(await shown()).toContain("An open question asks whether to go on without it.");
    patchImprovementTask(two, { dispatchState: "declined" });
    expect(await shown()).toContain("This task was turned down, so nothing starts it.");
    expect(await shown()).not.toContain("An open question asks");
  });

  it("shows a hold on the queue page to the project's members only", async () => {
    const outside = createProject({ name: "Outside", description: "o", githubOrg: "acme", createdByUserId: "u-nobody" }).id;
    const queue = async () => renderToStaticMarkup(await PipelinePage({ searchParams: Promise.resolve({}) }));
    await signIn("admin");
    expect(await queue()).not.toContain("are on hold");
    holdNewTasks(PROJECT, "rework");
    holdNewTasks(outside, "rework");
    const html = await queue();
    expect(html).toMatch(/New tasks of [^<]* are on hold since/);
    expect(html).toContain(`/projects/${PROJECT}/autonomy#hold-tasks`);
    expect(html).not.toContain("New tasks of Outside");
  });
});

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
    expect(await page({ error: "pause_forbidden" })).toContain("Only an administrator of this project can pause, resume, hold or release.");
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
