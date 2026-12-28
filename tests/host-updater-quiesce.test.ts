/**
 * The host updater's request that the app start nothing new (lib/host-updater/quiesce.ts), what it stops, and the
 * notices the app raises from the updater's files (lib/host-updater/notices.ts).
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isHostDraining, mayAttemptHostWork, resetHostBackoffForTests } from "@/lib/agent-host/backoff";
import { getDispatchPause, holdNewTasks, isDispatchPaused, releaseNewTasks } from "@/lib/dispatch/pause";
import { DOOR_UNCHECKED_SINCE_KEY, DOOR_UNCHECKED_TELL_MS, NOTICED_KEY, raiseHostUpdateNotices } from "@/lib/host-updater/notices";
import { MAX_QUIESCE_MS, isUpdateQuiesced, readQuiesceRequest } from "@/lib/host-updater/quiesce";
import { createProject, getProjectById, listAttentionItems, readMetadataValue, resolveAttentionItem, writeMetadataValue } from "@/lib/mock-db";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";

import { makeTempDir } from "./temp";

let dir: string;
const iso = (offset: number) => `${new Date(Date.now() + offset).toISOString().slice(0, 19)}Z`;
const ask = (since = iso(-60_000), until = iso(30 * 60_000)) => writeFileSync(join(dir, "quiesce.json"), JSON.stringify({ since, until }));

beforeEach(() => {
  dir = makeTempDir("rf-quiesce-");
  vi.stubEnv("RF_UPDATER_STATUS_DIR", dir);
  resetHostBackoffForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the request to start nothing new", () => {
  it("holds between its start and its end", () => {
    expect(isUpdateQuiesced()).toBe(false);
    ask();
    expect(readQuiesceRequest()).toEqual({ since: expect.any(String), until: expect.any(String) });
    expect(isUpdateQuiesced()).toBe(true);
  });

  it("pauses every project and keeps the app from new work with the agent host, without a stored pause", () => {
    ask();
    for (const project of ["p-recursive-core", TEMPLATE_PROJECT_ID, "p-any"]) expect(isDispatchPaused(project), project).toBe(true);
    expect(getDispatchPause("p-recursive-core")).toBeUndefined();
    expect(mayAttemptHostWork()).toBe(false);
    expect(isHostDraining()).toBe(true);
  });

  it("changes nothing without a request", () => {
    expect(isDispatchPaused("p-recursive-core")).toBe(false);
    expect(mayAttemptHostWork()).toBe(true);
    expect(isHostDraining()).toBe(false);
  });

  it.each<[string, () => void]>([
    ["has ended", () => ask(iso(-60 * 60_000), iso(-60_000))],
    ["starts in the future", () => ask(iso(10 * 60_000), iso(40 * 60_000))],
    ["is longer than three hours", () => ask(iso(-60_000), iso(MAX_QUIESCE_MS))],
    ["has an extra field", () => writeFileSync(join(dir, "quiesce.json"), JSON.stringify({ since: iso(-60_000), until: iso(60_000), more: 1 }))],
    ["is not JSON", () => writeFileSync(join(dir, "quiesce.json"), "{")],
    ["has a time in another form", () => ask("yesterday", iso(60_000))],
    ["is a link", () => (writeFileSync(join(dir, "real.json"), JSON.stringify({ since: iso(-60_000), until: iso(60_000) })), symlinkSync(join(dir, "real.json"), join(dir, "quiesce.json")))],
    ["is a folder", () => mkdirSync(join(dir, "quiesce.json"))]
  ])("counts as no request when it %s", (_name, make) => {
    make();
    expect(isUpdateQuiesced()).toBe(false);
    expect(isDispatchPaused("p-recursive-core")).toBe(false);
    expect(mayAttemptHostWork()).toBe(true);
  });
});

describe("notices from the updater's files", () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const time = (ago = 0) => `${new Date(Date.now() - ago).toISOString().slice(0, 19)}Z`;
  const failed = (over: Record<string, unknown> = {}) => ({
    id: `20261226T130000Z-${B.slice(0, 12)}`,
    from: A,
    to: B,
    startedAt: time(60 * 60_000),
    endedAt: time(30 * 60_000),
    result: "rolled_back",
    reason: "login_page",
    hostUpdated: false,
    dataRestored: true,
    savedCopy: `failed-20261226T131000Z-${B.slice(0, 12)}.sqlite`,
    ...over
  });
  const history = (...updates: unknown[]) => writeFileSync(join(dir, "history.json"), JSON.stringify({ updates }));
  const status = (outcome: string, candidate: string | null = B) =>
    writeFileSync(join(dir, "status.json"), JSON.stringify({ time: time(), outcome, candidate, deployed: A, schemaChanged: false, savedCopies: 0, savedCopiesMb: 0 }));
  beforeEach(() => {
    if (!getProjectById(TEMPLATE_PROJECT_ID)) createProject({ name: "Recursive Factory", description: "self", githubOrg: "acme", createdByUserId: "u-admin" });
    expect(getProjectById(TEMPLATE_PROJECT_ID)).toBeTruthy();
  });
  const items = () => listAttentionItems().filter((item) => item.projectId === TEMPLATE_PROJECT_ID && /update of the live app|updates of the live app|new version waits/i.test(item.title));

  it("raises one item for a rolled-back update, saying what happened, and not again", () => {
    history(failed());
    expect(raiseHostUpdateNotices()).toBe(1);
    const [item] = items();
    expect(item.title).toBe("An update of the live app did not work and was undone: the new version's sign-in page did not answer");
    expect(item.detail).toContain("the live app runs the version before again");
    expect(item.detail).toContain("kept in a separate copy on the server");
    expect(item.detail).toContain("New tasks are on hold in every project");
    // Plain words for a person who does not program: no commit, file name or command.
    expect(`${item.title} ${item.detail} ${item.recommendation}`).not.toMatch(/[0-9a-f]{7}|\.sqlite|recursive-factory-updater|journalctl|docs\/|commit|git /i);
    expect(raiseHostUpdateNotices()).toBe(0);
    resolveAttentionItem(item.id, "dismissed", "u-admin");
    expect(raiseHostUpdateNotices()).toBe(0);
    expect(items().filter((entry) => entry.status === "open")).toHaveLength(0);
    expect(JSON.parse(readMetadataValue(NOTICED_KEY)!)).toEqual([failed().id]);
  });

  it("raises nothing for a deployed update", () => {
    history(failed({ result: "deployed", reason: null, dataRestored: false, savedCopy: null }));
    expect(raiseHostUpdateNotices()).toBe(0);
  });

  it("is critical when going back did not finish, and says which version may run", () => {
    history(failed({ result: "rollback_failed" }));
    raiseHostUpdateNotices();
    expect(items()[0]).toMatchObject({ severity: "critical", title: "An update of the live app failed, and going back did not finish" });
    expect(items()[0].detail).toContain("started the new one again with new tasks on hold");
    expect(items()[0].detail).not.toContain("did not answer either");
  });

  it("raises one notice, not two, for the failure that stopped the updates", () => {
    history(failed());
    status("stopped_after_failures");
    expect(raiseHostUpdateNotices()).toBe(1);
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ severity: "critical" });
    expect(items()[0].detail).toContain("automatic updates stopped until the person who looks after the server starts them again");
    expect(raiseHostUpdateNotices()).toBe(0);
  });

  it("raises one item for a version that waits for a person, and one when updates stopped", () => {
    status("needs_person");
    expect(raiseHostUpdateNotices()).toBe(1);
    expect(items()[0].recommendation).toContain("Tell the person who looks after the server");
    expect(`${items()[0].title} ${items()[0].detail} ${items()[0].recommendation}`).not.toMatch(/[0-9a-f]{7}|recursive-factory-updater|docs\/|commit|git /i);
    expect(raiseHostUpdateNotices()).toBe(0);
    status("stopped_after_failures");
    expect(raiseHostUpdateNotices()).toBe(1);
    status("busy");
    expect(raiseHostUpdateNotices()).toBe(0);
  });

  it("closes a failure notice by itself once a later update went live, no project holds new tasks and updates run", () => {
    history(failed());
    status("up_to_date");
    holdNewTasks(TEMPLATE_PROJECT_ID, "The host updater went back to the earlier version after a failed update.");
    expect(raiseHostUpdateNotices()).toBe(1);
    const [item] = items();
    expect(item.key).toMatch(/^host-update\/failure\//);
    const later = failed({ id: `20261226T150000Z-${A.slice(0, 12)}`, from: A, to: A, startedAt: time(20 * 60_000), endedAt: time(10 * 60_000), result: "deployed", reason: null, dataRestored: false, savedCopy: null });
    history(later, failed());
    // Still held: the notice asks for that, so it stays open.
    raiseHostUpdateNotices();
    expect(items()[0].status).toBe("open");
    releaseNewTasks(TEMPLATE_PROJECT_ID);
    // Updates stopped: not settled either.
    status("stopped_after_failures", null);
    raiseHostUpdateNotices();
    expect(items()[0].status).toBe("open");
    status("up_to_date");
    expect(raiseHostUpdateNotices()).toBe(0);
    expect(items()[0]).toMatchObject({ status: "cleared", closed: { by: "app", reason: expect.stringContaining("A later update went live") } });
    // Never raised again.
    expect(raiseHostUpdateNotices()).toBe(0);
    expect(items()).toHaveLength(1);
  });

  it("keeps a failure notice open without a later update, or when the history cannot be read", () => {
    history(failed());
    status("up_to_date");
    raiseHostUpdateNotices();
    raiseHostUpdateNotices(Date.now() + 10 * 60_000);
    expect(items()[0].status).toBe("open");
    writeFileSync(join(dir, "history.json"), "{");
    raiseHostUpdateNotices(Date.now() + 20 * 60_000);
    expect(items()[0].status).toBe("open");
  });

  it("closes a wait for a person once two tests eight minutes apart show it over, and raises it again when it comes back", () => {
    status("needs_person");
    expect(raiseHostUpdateNotices()).toBe(1);
    status("busy");
    raiseHostUpdateNotices();
    expect(items()[0].status).toBe("open");
    // A pass that shows the wait again starts the closing over.
    status("needs_person");
    raiseHostUpdateNotices(Date.now() + 5 * 60_000);
    status("busy");
    raiseHostUpdateNotices(Date.now() + 6 * 60_000);
    raiseHostUpdateNotices(Date.now() + 10 * 60_000);
    expect(items()[0].status).toBe("open");
    raiseHostUpdateNotices(Date.now() + 15 * 60_000);
    expect(items()[0]).toMatchObject({ status: "cleared", closed: { reason: expect.stringContaining("no longer waits for a person") } });
    status("needs_person");
    expect(raiseHostUpdateNotices(Date.now() + 20 * 60_000)).toBe(1);
    expect(items()).toHaveLength(1);
    expect(items()[0].status).toBe("open");
  });

  it("closes a wait at once when its version went live, and closes nothing on a stale report", () => {
    status("needs_person");
    raiseHostUpdateNotices();
    writeFileSync(join(dir, "status.json"), JSON.stringify({ time: time(2 * 60 * 60_000), outcome: "up_to_date", candidate: B, deployed: A, schemaChanged: false, savedCopies: 0, savedCopiesMb: 0 }));
    raiseHostUpdateNotices(Date.now() + 10 * 60_000);
    raiseHostUpdateNotices(Date.now() + 20 * 60_000);
    expect(items()[0].status).toBe("open");
    history(failed({ result: "deployed", reason: null, dataRestored: false, savedCopy: null }));
    raiseHostUpdateNotices();
    expect(items()[0].status).toBe("cleared");
  });

  it("tells a person once when the app could not check a new version for a day, and closes that once it can", () => {
    const told = () => listAttentionItems().filter((item) => item.projectId === TEMPLATE_PROJECT_ID && item.key?.startsWith("host-update/door-unchecked/"));
    status("door_unchecked");
    // The panel says it at once; a notice only once it lasted a day.
    expect(raiseHostUpdateNotices()).toBe(0);
    expect(readMetadataValue(DOOR_UNCHECKED_SINCE_KEY)).toBe(time());
    expect(raiseHostUpdateNotices(Date.now() + 30 * 60_000)).toBe(0);
    expect(told()).toEqual([]);
    writeMetadataValue(DOOR_UNCHECKED_SINCE_KEY, time(DOOR_UNCHECKED_TELL_MS));
    expect(raiseHostUpdateNotices()).toBe(1);
    const [item] = told();
    expect(item).toMatchObject({ status: "open", title: "For a day the live app was not updated: the app could not check the new version" });
    expect(item.recommendation).toContain("Tell the person who looks after the server");
    expect(`${item.title} ${item.detail} ${item.recommendation}`).not.toMatch(/[0-9a-f]{7}|recursive-factory-updater|docs\/|commit|git /i);
    expect(raiseHostUpdateNotices()).toBe(0);
    // Another state in two tests eight minutes apart: the notice is over, and the day starts again.
    status("up_to_date");
    raiseHostUpdateNotices(Date.now() + 1 * 60_000);
    expect(readMetadataValue(DOOR_UNCHECKED_SINCE_KEY)).toBe("");
    raiseHostUpdateNotices(Date.now() + 10 * 60_000);
    expect(told()[0]).toMatchObject({ status: "cleared", closed: { reason: expect.stringContaining("can check the new version again") } });
    // A wait that ends before a day raises nothing.
    status("door_unchecked");
    expect(raiseHostUpdateNotices(Date.now() + 20 * 60_000)).toBe(0);
    expect(told().filter((entry) => entry.status === "open")).toEqual([]);
  });

  it("raises nothing from files it cannot read", () => {
    writeFileSync(join(dir, "history.json"), "{");
    writeFileSync(join(dir, "status.json"), "{");
    expect(raiseHostUpdateNotices()).toBe(0);
  });
});
