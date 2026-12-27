/**
 * The host updater's request that the app start nothing new (lib/host-updater/quiesce.ts), what it stops, and the
 * notices the app raises from the updater's files (lib/host-updater/notices.ts).
 */
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { isHostDraining, mayAttemptHostWork, resetHostBackoffForTests } from "@/lib/agent-host/backoff";
import { getDispatchPause, isDispatchPaused } from "@/lib/dispatch/pause";
import { NOTICED_KEY, raiseHostUpdateNotices } from "@/lib/host-updater/notices";
import { MAX_QUIESCE_MS, isUpdateQuiesced, readQuiesceRequest } from "@/lib/host-updater/quiesce";
import { createProject, getProjectById, listAttentionItems, readMetadataValue, resolveAttentionItem } from "@/lib/mock-db";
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

  it("raises nothing from files it cannot read", () => {
    writeFileSync(join(dir, "history.json"), "{");
    writeFileSync(join(dir, "status.json"), "{");
    expect(raiseHostUpdateNotices()).toBe(0);
  });
});
