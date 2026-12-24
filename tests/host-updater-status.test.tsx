/** The host updater's report as the app reads it (lib/host-updater/status.ts) and shows it on the project page. */
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import ProjectPage from "@/app/(workspace)/projects/[projectId]/page";
import { ParallelSessionsPanel, UPDATER_MESSAGES } from "@/components/parallel-sessions-panel";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { UPDATER_OUTCOMES, UPDATER_STALE_MS, readUpdaterStatus, updaterStatusDir } from "@/lib/host-updater/status";
import { createProject } from "@/lib/mock-db";
import { buildParallelSummary } from "@/lib/parallel/summary";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";

import { makeTempDir } from "./temp";

const DEPLOYED = "a".repeat(40);
const CANDIDATE = "b".repeat(40);
const HEADING = "Server Updates";

let dir: string;
const file = () => join(dir, "status.json");

/** `ago` in milliseconds before now, in the script's time format. */
const time = (ago = 0) => `${new Date(Date.now() - ago).toISOString().slice(0, 19)}Z`;
const report = (over: Record<string, unknown> = {}) => ({ time: time(), outcome: "update_waiting", candidate: CANDIDATE, deployed: DEPLOYED, schemaChanged: false, ...over });
const put = (value: unknown) => writeFileSync(file(), typeof value === "string" ? value : `${JSON.stringify(value)}\n`);
const panel = (projectId = TEMPLATE_PROJECT_ID) => renderToStaticMarkup(<ParallelSessionsPanel projectId={projectId} summary={buildParallelSummary(projectId)} />);
/** The block alone, so the rest of the panel cannot satisfy an assertion. */
const block = () => panel().split(HEADING)[1] ?? "";

beforeEach(() => {
  cookieStore.clear();
  dir = makeTempDir("rf-updater-status-");
  vi.stubEnv("RF_UPDATER_STATUS_DIR", dir);
  expect(createProject({ name: "Recursive Factory", description: "self", githubOrg: "acme", createdByUserId: "u-admin" }).id).toBe(TEMPLATE_PROJECT_ID);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the panel", () => {
  const expected: Record<(typeof UPDATER_OUTCOMES)[number], [string, string]> = {
    up_to_date: ["text-muted", "No new version on the server."],
    busy: ["text-muted", "Skipped for now: the app is busy. The updater tries again in 15 minutes."],
    integration_attention: ["text-warning", "Waiting: the integration branch needs attention. See Integration branch above."],
    no_record: ["text-warning", "Waiting: the updater does not know which version is running. Record it on the server, see docs/HOST_UPDATER.md."],
    update_waiting: ["text-warning", "A newer version is waiting. The updater only reports: deploy it by hand, see docs/HOST_UPDATER.md."],
    integration_unavailable: [
      "text-warning",
      "The integration branch has work the server does not have yet, so the updater cannot compare the two. Update the server by hand, see docs/HOST_UPDATER.md."
    ],
    check_failed: ["text-danger", "The updater could not check the app or the server, so it did nothing. Read its log on the server, see docs/HOST_UPDATER.md."]
  };

  it.each(UPDATER_OUTCOMES)("shows the sentence and tone of %s, and no raw code", (outcome) => {
    put(report({ outcome }));
    const [tone, text] = expected[outcome];
    const html = block();
    expect(html).toContain(`<p class="mt-1 text-sm ${tone}">${text}</p>`);
    expect(html.replaceAll("docs/HOST_UPDATER.md", "")).not.toMatch(/[a-z]+_[a-z]+|schemaChanged/);
  });

  it("claims no build or deploy anywhere: the updater only reports", () => {
    for (const { text } of Object.values(UPDATER_MESSAGES)) expect(text).not.toMatch(/\b(deployed|built|rolled back|put back|checking a new version)\b/i);
  });

  it("shows the time in UTC and short commits with plain labels", () => {
    put(report({ time: "2026-01-02T03:04:59Z" }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-02T03:10:00Z"));
      expect(block()).toContain("Checked 2026-01-02 03:04 UTC • Running version aaaaaaa • Waiting version bbbbbbb");
      put(report({ time: "2026-01-02T03:04:59Z", outcome: "no_record", candidate: null, deployed: null, schemaChanged: null }));
      expect(block()).toContain("Checked 2026-01-02 03:04 UTC</p>");
      expect(block()).not.toMatch(/(Running|Waiting) version/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an old report says the updater has stopped reporting, not its old outcome", () => {
    put(report({ outcome: "up_to_date", time: time(UPDATER_STALE_MS + 60_000) }));
    const html = block();
    expect(html).toMatch(/text-warning">The updater has not reported since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\. Check the timer on the server, see docs\/HOST_UPDATER\.md\.<\/p>/);
    expect(html).not.toContain("No new version");
    expect(html).not.toContain("aaaaaaa");
    put(report({ outcome: "up_to_date", time: time(UPDATER_STALE_MS - 60_000) }));
    expect(block()).toContain("No new version");
  });

  it("is hidden when there is no file or no folder", () => {
    expect(panel()).not.toContain(HEADING);
    vi.stubEnv("RF_UPDATER_STATUS_DIR", join(dir, "nope"));
    expect(readUpdaterStatus()).toEqual({ state: "missing" });
  });

  it.each([
    ["not JSON", "{"],
    ["an array", "[]"],
    ["null", "null"],
    ["oversized", `${JSON.stringify(report())}${" ".repeat(2000)}`],
    ["an extra field", { ...report(), note: "hello" }],
    ["a missing field", (({ schemaChanged: _gone, ...rest }) => rest)(report())],
    ["an unknown outcome", report({ outcome: "deployed" })],
    ["an outcome from the object prototype", report({ outcome: "constructor" })],
    ["a short commit", report({ candidate: "abc1234" })],
    ["markup for a commit", report({ deployed: "<script>" })],
    ["a time in the future", report({ time: time(-3_600_000) })],
    ["a time in another form", report({ time: "yesterday" })],
    ["a text flag", report({ schemaChanged: "no" })]
  ])("says the status could not be read when it is %s", (_name, value) => {
    put(value);
    expect(readUpdaterStatus()).toEqual({ state: "rejected" });
    expect(block()).toContain('<p class="mt-1 text-sm text-muted">The updater status could not be read. Check the status file on the server, see docs/HOST_UPDATER.md.</p>');
  });

  it.each([
    ["a link", () => (writeFileSync(join(dir, "real"), JSON.stringify(report())), symlinkSync(join(dir, "real"), file()))],
    ["a dangling link", () => symlinkSync(join(dir, "gone"), file())],
    ["a hard link", () => (writeFileSync(join(dir, "real"), JSON.stringify(report())), linkSync(join(dir, "real"), file()))],
    ["a folder", () => mkdirSync(file())],
    ["a pipe", () => expect(spawnSync("mkfifo", [file()]).status).toBe(0)]
  ])("rejects %s in place of the file", (_name, make) => {
    make();
    try {
      expect(readUpdaterStatus()).toEqual({ state: "rejected" });
      expect(block()).toContain("The updater status could not be read. Check the status file on the server, see docs/HOST_UPDATER.md.");
    } finally {
      try {
        unlinkSync(file());
      } catch {
        rmdirSync(file());
      }
    }
  });

  it("rejects a status folder that is a file", () => {
    writeFileSync(join(dir, "plain"), "x");
    vi.stubEnv("RF_UPDATER_STATUS_DIR", join(dir, "plain"));
    expect(readUpdaterStatus()).toEqual({ state: "rejected" });
  });
});

it("looks where compose mounts the folder", () => {
  vi.stubEnv("RF_UPDATER_STATUS_DIR", "");
  vi.stubEnv("RF_RUNTIME_DATA_ROOT", "/srv/recursive-factory/data");
  expect(updaterStatusDir()).toBe("/srv/recursive-factory/updater-status");
});

describe("who sees it", () => {
  async function page(account: "admin" | "dev", projectId: string) {
    cookieStore.clear();
    expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
    return ProjectPage({ params: Promise.resolve({ projectId }), searchParams: Promise.resolve({}) });
  }

  it("only the factory's own project page", async () => {
    put(report());
    expect(renderToStaticMarkup(await page("admin", TEMPLATE_PROJECT_ID))).toContain(HEADING);
    expect(renderToStaticMarkup(await page("admin", "p-recursive-core"))).not.toContain(HEADING);
    expect(buildParallelSummary("p-recursive-core").updater).toBeNull();
  });

  it("not a user without access to that project, who is refused the page", async () => {
    put(report());
    const error = await page("dev", TEMPLATE_PROJECT_ID).then(
      () => undefined,
      (caught: unknown) => caught
    );
    expect(controlFlowOutcome(error)?.redirectTo).toContain("/projects");
    expect((error as { digest: string }).digest).toContain("project_access_denied");
  });
});
