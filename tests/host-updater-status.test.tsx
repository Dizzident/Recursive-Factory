/** The host updater's report as the app reads it (lib/host-updater/status.ts) and shows it on the project page. */
import { spawnSync } from "node:child_process";
import { linkSync, mkdirSync, readFileSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
import { MAX_HISTORY, UPDATER_OUTCOMES, UPDATER_STALE_MS, UPDATING_STALE_MS, readUpdaterHistory, readUpdaterStatus, updaterStatusDir } from "@/lib/host-updater/status";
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
const report = (over: Record<string, unknown> = {}) => ({ time: time(), outcome: "ci_waiting", candidate: CANDIDATE, deployed: DEPLOYED, schemaChanged: false, savedCopies: 0, savedCopiesMb: 0, ...over });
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
  const tones: Record<(typeof UPDATER_OUTCOMES)[number], string> = {
    up_to_date: "text-muted",
    busy: "text-muted",
    quiescing: "text-warning",
    gave_up_waiting: "text-warning",
    updating: "text-muted",
    rolled_back: "text-danger",
    stopped_after_failures: "text-danger",
    needs_person: "text-warning",
    ci_waiting: "text-muted",
    ci_failed: "text-warning",
    github_unreachable: "text-warning",
    switched_off: "text-warning",
    policy_off: "text-muted",
    no_record: "text-warning",
    hand_deploy_seen: "text-warning",
    main_rewritten: "text-danger",
    disk_low: "text-danger",
    check_failed: "text-danger",
    nothing_running: "text-danger",
    hand_deploy_running: "text-muted",
    door_waiting: "text-warning",
    door_unchecked: "text-warning",
    door_unavailable: "text-warning"
  };
  const expected = Object.fromEntries(UPDATER_OUTCOMES.map((outcome) => [outcome, [tones[outcome], UPDATER_MESSAGES[outcome].text]])) as Record<
    (typeof UPDATER_OUTCOMES)[number],
    [string, string]
  >;

  it.each(UPDATER_OUTCOMES)("shows the sentence and tone of %s, and no raw code", (outcome) => {
    put(report({ outcome }));
    const [tone, text] = expected[outcome];
    const html = block();
    expect(html).toContain(`<p class="mt-1 text-sm ${tone}">${text.replaceAll("'", "&#x27;")}</p>`);
    expect(html).not.toMatch(/[a-z]+_[a-z]+|schemaChanged/);
    // Plain words for a person who does not program: no file, command, commit or git term.
    expect(text).not.toMatch(/docs\/|\.md\b|recursive-factory-updater|journalctl|commit|\bgit\b|\bmain\b|CI\b/);
  });

  it("has the tone each outcome is tested for, and every outcome the script can write", () => {
    for (const outcome of UPDATER_OUTCOMES) expect(UPDATER_MESSAGES[outcome].tone, outcome).toBe(tones[outcome]);
    const script = readFileSync(resolve(__dirname, "..", "scripts", "host-updater.sh"), "utf8");
    const written = [...script.matchAll(/\breport (?:"?)([a-z_]+)\b/g)].map((match) => match[1]);
    expect(new Set(written)).toEqual(new Set(UPDATER_OUTCOMES));
  });

  it("shows how many copies of the database failed updates left, and how large, only when there are some", () => {
    put(report());
    expect(block()).not.toContain("copies of the app");
    put(report({ savedCopies: 2, savedCopiesMb: 340 }));
    expect(block()).toContain("The server keeps 2 copies of the app&#x27;s data from failed updates (340 MB)");
    expect(block()).toContain("never deleted by themselves");
  });

  it.each([
    ["a negative count", { savedCopies: -1 }],
    ["a size that is not a whole number", { savedCopiesMb: 1.5 }],
    ["a count as text", { savedCopies: "2" }]
  ])("rejects a report with %s of saved copies", (_name, over) => {
    put(report(over));
    expect(readUpdaterStatus()).toEqual({ state: "rejected" });
  });

  it("shows the time in UTC and no commit ids", () => {
    put(report({ time: "2026-01-02T03:04:59Z" }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-01-02T03:10:00Z"));
      expect(block()).toContain("Checked 2026-01-02 03:04 UTC</p>");
      expect(block()).not.toMatch(/aaaaaaa|bbbbbbb|(Running|Waiting) version/);
      put(report({ time: "2026-01-02T03:04:59Z", outcome: "no_record", candidate: null, deployed: null, schemaChanged: null }));
      expect(block()).toContain("Checked 2026-01-02 03:04 UTC</p>");
    } finally {
      vi.useRealTimers();
    }
  });

  it("an old report says the updater has stopped reporting, not its old outcome", () => {
    put(report({ outcome: "up_to_date", time: time(UPDATER_STALE_MS + 60_000) }));
    const html = block();
    expect(html).toMatch(/text-warning">The server has not reported on updates since \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC, so its automatic updates may have stopped\. Tell the person who looks after the server\.<\/p>/);
    expect(html).not.toContain(UPDATER_MESSAGES.up_to_date.text);
    expect(html).not.toContain("aaaaaaa");
    put(report({ outcome: "up_to_date", time: time(UPDATER_STALE_MS - 60_000) }));
    expect(block()).toContain(UPDATER_MESSAGES.up_to_date.text);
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
    ["an outcome of the report-only updater", report({ outcome: "update_waiting" })],
    ["an outcome from the object prototype", report({ outcome: "constructor" })],
    ["a short commit", report({ candidate: "abc1234" })],
    ["markup for a commit", report({ deployed: "<script>" })],
    ["a time in the future", report({ time: time(-3_600_000) })],
    ["a time in another form", report({ time: "yesterday" })],
    ["a text flag", report({ schemaChanged: "no" })]
  ])("says the status could not be read when it is %s", (_name, value) => {
    put(value);
    expect(readUpdaterStatus()).toEqual({ state: "rejected" });
    expect(block()).toContain('<p class="mt-1 text-sm text-muted">The server&#x27;s update status could not be read. If this lasts, tell the person who looks after the server.</p>');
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
      expect(block()).toContain("The server&#x27;s update status could not be read. If this lasts, tell the person who looks after the server.");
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

describe("the list of updates", () => {
  const history = () => join(dir, "history.json");
  const record = (over: Record<string, unknown> = {}) => ({
    id: `20261226T130000Z-${CANDIDATE.slice(0, 12)}`,
    from: DEPLOYED,
    to: CANDIDATE,
    startedAt: "2026-12-25T13:00:00Z",
    endedAt: "2026-12-25T13:20:00Z",
    result: "deployed",
    reason: null,
    hostUpdated: false,
    dataRestored: false,
    savedCopy: null,
    ...over
  });
  const putHistory = (value: unknown) => writeFileSync(history(), typeof value === "string" ? value : JSON.stringify(value));

  it("shows when, what happened and why one failed, newest first, without commit ids or file names", () => {
    put(report({ outcome: "rolled_back" }));
    const failed = record({
      id: `20261226T140000Z-${"c".repeat(12)}`,
      to: "c".repeat(40),
      startedAt: "2026-12-25T14:00:00Z",
      endedAt: "2026-12-25T14:12:00Z",
      result: "rolled_back",
      reason: "login_page",
      hostUpdated: true,
      dataRestored: true,
      savedCopy: `failed-20261226T141100Z-${"c".repeat(12)}.sqlite`
    });
    putHistory({ updates: [record(), failed] });
    const html = block();
    const deployed = html.indexOf("2026-12-25 13:00 UTC: the live app was updated");
    const rolled = html.indexOf("2026-12-25 14:00 UTC: the update did not work, and the version before came back, because the new version&#x27;s sign-in page did not answer (the part that runs the agents was updated too; the app&#x27;s data went back to the copy made when the update began; what was recorded after that is kept in a separate copy)");
    expect(html).not.toMatch(/aaaaaaa|ccccccc|\.sqlite/);
    expect(deployed).toBeGreaterThan(-1);
    expect(rolled).toBeGreaterThan(-1);
    expect(rolled).toBeLessThan(deployed);
    expect(readUpdaterHistory()).toMatchObject({ state: "history", updates: [{ result: "rolled_back" }, { result: "deployed" }] });
  });

  it("is left out when there is none", () => {
    put(report());
    expect(readUpdaterHistory()).toEqual({ state: "missing" });
    expect(block()).not.toContain("<ul");
  });

  it.each([
    ["not JSON", "{"],
    ["an extra key", { updates: [], more: 1 }],
    ["an extra field", { updates: [{ ...record(), note: "x" }] }],
    ["a deployed update with a reason", { updates: [record({ reason: "login_page" })] }],
    ["a failed update without a reason", { updates: [record({ result: "rolled_back" })] }],
    ["an unknown reason", { updates: [record({ result: "rolled_back", reason: "because" })] }],
    ["an id that is not the commit's", { updates: [record({ id: `20261226T130000Z-${"d".repeat(12)}` })] }],
    ["a restored database without its copy", { updates: [record({ result: "rolled_back", reason: "login_page", dataRestored: true })] }],
    ["a copy name with a path", { updates: [record({ result: "rolled_back", reason: "login_page", dataRestored: true, savedCopy: "../x.sqlite" })] }],
    ["an end before the start", { updates: [record({ endedAt: "2026-12-25T12:00:00Z" })] }],
    ["the same update twice", { updates: [record(), record()] }],
    ["too many updates", { updates: Array.from({ length: MAX_HISTORY + 1 }, (_, index) => record({ id: `20261226T13${String(index).padStart(2, "0")}00Z-${CANDIDATE.slice(0, 12)}` })) }]
  ])("is not shown when it is %s", (_name, value) => {
    put(report());
    putHistory(value);
    expect(readUpdaterHistory()).toEqual({ state: "rejected" });
    expect(block()).toContain("The list of past updates could not be read.");
    expect(block()).not.toContain("<li");
  });

  it("keeps an update report fresh for longer than a waiting one", () => {
    put(report({ outcome: "updating", time: time(UPDATER_STALE_MS + 60_000) }));
    expect(readUpdaterStatus()).toMatchObject({ state: "report", stale: false });
    put(report({ outcome: "updating", time: time(UPDATING_STALE_MS + 60_000) }));
    expect(readUpdaterStatus()).toMatchObject({ state: "report", stale: true });
  });
});
