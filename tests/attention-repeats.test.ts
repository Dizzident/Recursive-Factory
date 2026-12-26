/**
 * Repeats in the attention inbox: a playbook's finding with the title of its own open item is added to that item's history
 * and never changes the text shown (decision 0059); nothing else folds. No Claude call is made.
 */
import { describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db/connection";
import { checkDiskUsage, DISK_ALERT_TITLE } from "@/lib/maintenance/disk-alert";
import {
  answerDecisionItem,
  closeSystemAlert,
  createAttentionItem,
  createDecisionItem,
  getAttentionItem,
  getDataSchemaVersionForTests,
  listAttentionItems,
  pageAttentionItems,
  attentionScopeForUser,
  resolveAttentionItem,
  runDataUpgrades,
  RUN_FAILURE_RECOMMENDATION,
  CURRENT_DATA_SCHEMA_VERSION,
  withdrawDecisionItem
} from "@/lib/mock-db";
import { applyPlaybookReport, digestTitle, raiseRunFailure } from "@/lib/playbooks/output";
import { parsePlaybookReport } from "@/lib/playbooks/schema";
import { redactText } from "@/lib/playbooks/text";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import type { AttentionItem, Playbook, PlaybookReport, PlaybookRun } from "@/lib/types";
import { makeFactoryProject } from "./playbooks-helpers";

const PROJECT = "p-recursive-core";
// Planted, not a real credential.
const TOKEN = `ghp_${"a1B2c3D4e5".repeat(4)}`;

const playbook = (over: Partial<Playbook> = {}) => ({ id: "pb-a", projectId: PROJECT, name: "Watcher", category: "custom", collectors: [], ...over }) as unknown as Playbook;
const run = (id: string) => ({ id }) as PlaybookRun;
type Finding = { title: string; detail?: string; recommendation?: string; severity?: AttentionItem["severity"] };
const report = (...findings: Finding[]) =>
  ({
    summary: "Summary",
    health: "ok",
    findings: findings.map((finding) => ({ kind: "attention", severity: "warning", detail: "d", recommendation: "r", ...finding }))
  }) as unknown as PlaybookReport;

let runs = 0;
const raise = (finding: Finding, by: Playbook = playbook(), runId = `run-${++runs}`) => applyPlaybookReport(by, run(runId), report(finding));
const open = (projectId = PROJECT) => listAttentionItems({ projectIds: [projectId], status: "open" });
const only = () => {
  const items = open();
  expect(items).toHaveLength(1);
  return items[0]!;
};
const at = <T>(time: string, work: () => T): T => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(time));
  try {
    return work();
  } finally {
    vi.useRealTimers();
  }
};

describe("a repeat with an identical title", () => {
  it("keeps the text shown, adds every later one with its source, and counts the runs", () => {
    at("2026-12-01T10:00:00Z", () => raise({ title: "Volume is filling", detail: "93% full on disk/one.img", recommendation: "prune", severity: "info" }, playbook(), "run-a"));
    const first = only();
    at("2026-12-02T10:00:00Z", () => raise({ title: "volume is filling", detail: "94% full on disk/one.img", recommendation: "prune now", severity: "info" }, playbook(), "run-b"));
    at("2026-12-03T10:00:00Z", () => raise({ title: "Volume is filling", detail: "95% full on disk/one.img", severity: "warning" }, playbook(), "run-c"));
    const item = only();
    expect(item).toMatchObject({ id: first.id, createdAt: first.createdAt, title: "Volume is filling", detail: "93% full on disk/one.img", recommendation: "prune", sourceRunId: "run-a", link: "/playbooks/pb-a?run=run-a", severity: "warning", seenCount: 3, versionCount: 3 });
    expect(item.lastSeenAt).toBe("2026-12-03T10:00:00.000Z");
    expect(item.textUpdatedAt).toBe("2026-12-03T10:00:00.000Z");
    expect(item.history).toMatchObject([
      { title: "volume is filling", detail: "94% full on disk/one.img", recommendation: "prune now", severity: "info", sourceRunId: "run-b", date: "2026-12-02T10:00:00.000Z", link: "/playbooks/pb-a?run=run-b", joined: true },
      { title: "Volume is filling", detail: "95% full on disk/one.img", severity: "warning", sourceRunId: "run-c", date: "2026-12-03T10:00:00.000Z", joined: true }
    ]);
  });

  it("folds other words under the title, and keeps both texts", () => {
    raise({ title: "Same", detail: "one" });
    raise({ title: "Same", detail: "two" });
    expect(only()).toMatchObject({ detail: "one", seenCount: 2, history: [{ detail: "two", joined: true }] });
  });

  it("does not fold the finding of another playbook", () => {
    raise({ title: "Same" });
    raise({ title: "Same" }, playbook({ id: "pb-b" }));
    expect(open()).toHaveLength(2);
  });

  it("adds no version for the same text, and counts one run once", () => {
    raise({ title: "Same" }, playbook(), "run-a");
    raise({ title: "Same" }, playbook(), "run-a");
    expect(only().seenCount).toBeUndefined();
    raise({ title: "Same" }, playbook(), "run-b");
    raise({ title: "Same" }, playbook(), "run-b");
    const item = only();
    expect(item.seenCount).toBe(2);
    expect(item.history).toBeUndefined();
    expect(item.textUpdatedAt).toBeUndefined();
  });

  it("never lowers the severity, and a lower one alone is no new version", () => {
    raise({ title: "Same", severity: "critical" });
    raise({ title: "Same", severity: "info" });
    expect(only()).toMatchObject({ severity: "critical", seenCount: 2 });
    expect(only().history).toBeUndefined();
  });

  it("sorts an item with a new report as newly changed, on every page and in the full list", () => {
    at("2026-12-01T10:00:00Z", () => raise({ title: "Old", detail: "lib/a.ts one" }));
    at("2026-12-02T10:00:00Z", () => raise({ title: "Newer" }));
    const titles = () => [
      open().map((item) => item.title),
      pageAttentionItems(attentionScopeForUser("u-admin"), { status: "open" }, {}).items.map((item) => item.title)
    ];
    expect(titles()).toEqual([["Newer", "Old"], ["Newer", "Old"]]);
    at("2026-12-03T10:00:00Z", () => raise({ title: "Old", detail: "lib/a.ts two" }));
    expect(titles()).toEqual([["Old", "Newer"], ["Old", "Newer"]]);
    const scope = attentionScopeForUser("u-admin");
    const page = pageAttentionItems(scope, { status: "open" }, { limit: 1 });
    expect(pageAttentionItems(scope, { status: "open" }, { limit: 1, cursor: page.nextCursor }).items.map((item) => item.title)).toEqual(["Newer"]);
  });
});

describe("retention", () => {
  it("keeps at most 10 later reports", () => {
    for (let index = 0; index <= 12; index += 1) raise({ title: "Same", detail: `lib/a.ts ${index}` });
    const item = only();
    expect(item.versionCount).toBe(13);
    expect(item.history?.map((version) => version.detail)).toEqual(Array.from({ length: 10 }, (_, index) => `lib/a.ts ${index + 3}`));
  });

  it("caps each report at 2,000 characters", () => {
    raise({ title: "Same", detail: "lib/a.ts" });
    raise({ title: "Same", detail: `lib/a.ts ${"d ".repeat(1500)}`, recommendation: "r ".repeat(1500) });
    const [version] = only().history!;
    expect(version!.title.length + version!.detail.length + version!.recommendation!.length).toBe(2000);
    expect(version!.detail.endsWith("…")).toBe(true);
    expect(version!.recommendation!.endsWith("…")).toBe(true);
  });

  it("redacts a planted token in the title, the detail, the recommendation and the history", () => {
    raise({ title: "Same", detail: `key ${TOKEN}`, recommendation: `drop ${TOKEN}` });
    // As a record stored before this change would be.
    const { textRedacted: _flag, ...stored } = only();
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'attention_item' AND id = ?").run(JSON.stringify({ ...stored, detail: `old ${TOKEN}` }), stored.id);
    raise({ title: "Same", detail: `new ${TOKEN}` });
    expect(only().history).toHaveLength(1);
    expect(JSON.stringify(only().history)).not.toContain(TOKEN);
    for (const item of open()) resolveAttentionItem(item.id, "dismissed", "u-admin");
    const alert = () => createAttentionItem({ projectId: PROJECT, severity: "info", title: "Alert", detail: "new", key: "test/one" }).item;
    const { textRedacted: _old, ...unmarked } = alert();
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'attention_item' AND id = ?").run(JSON.stringify({ ...unmarked, detail: `old ${TOKEN}` }), unmarked.id);
    alert();
    expect(only().history).toHaveLength(1);
    expect(JSON.stringify(only())).not.toContain(TOKEN);
    raise({ title: `Leak of ${TOKEN}` });
    expect(JSON.stringify(open())).not.toContain(TOKEN);
  });

  it.each([
    ["acknowledged", (id: string) => resolveAttentionItem(id, "acknowledged", "u-admin")],
    ["dismissed", (id: string) => resolveAttentionItem(id, "dismissed", "u-admin")]
  ])("drops the runs seen but not the reports when the item is %s", (status, close) => {
    raise({ title: "Same", detail: "lib/a.ts one" });
    raise({ title: "Same", detail: "lib/a.ts two" });
    const { id } = only();
    close(id);
    expect(getAttentionItem(id)).toMatchObject({ status, detail: "lib/a.ts one", seenCount: 2, history: [{ detail: "lib/a.ts two", joined: true }] });
    expect(getAttentionItem(id)!.seenRunIds).toBeUndefined();
    raise({ title: "Same", detail: "three" });
    expect(only().id).not.toBe(id);
    expect(only().history).toBeUndefined();
  });

  it("drops it on every other way an item is closed", () => {
    const plant = (id: string) => {
      const item = { ...getAttentionItem(id)!, history: [{ title: "t", detail: "d", severity: "info", date: "2026-01-01" }] };
      getDb().prepare("UPDATE records SET json = ? WHERE type = 'attention_item' AND id = ?").run(JSON.stringify(item), id);
    };
    const alert = createAttentionItem({ projectId: PROJECT, severity: "info", title: "Alert", detail: "d", membersOnly: true }).item;
    const decide = (key: string) =>
      createDecisionItem({ projectId: PROJECT, severity: "info", title: key, detail: "d", decision: { dedupeKey: key, ruleId: "x", options: [], action: { type: "none" } } as never }).id;
    const answered = decide("one");
    const withdrawn = decide("two");
    [alert.id, answered, withdrawn].forEach(plant);
    closeSystemAlert(alert.id);
    answerDecisionItem(answered, { optionId: "a", answeredByUserId: "u-admin", answeredAt: "2026-01-01" } as never);
    withdrawDecisionItem(withdrawn);
    for (const id of [alert.id, answered, withdrawn]) {
      expect(getAttentionItem(id)!.status).not.toBe("open");
      expect(getAttentionItem(id)!.history).toBeUndefined();
    }
  });
});

describe("what never folds", () => {
  it.each([
    ["Step s-93 failed", "Step s-94 failed"],
    ["Stored secret unreadable", "Stored secret is unreadable"],
    ["Git push failed", "Git push failed."],
    ["Disk usage high on data", "Disk usage high on code"]
  ])("a reworded or similar title: %s / %s", (first, second) => {
    raise({ title: first });
    raise({ title: second });
    expect(open().map((item) => item.title).sort()).toEqual([first, second].sort());
  });

  it("another project, a closed item, another member scope", () => {
    const other = makeFactoryProject();
    raise({ title: "Same" });
    raise({ title: "Same" }, playbook({ projectId: other.id }));
    expect(only().seenCount).toBeUndefined();
    expect(open(other.id)).toHaveLength(1);
    createAttentionItem({ projectId: PROJECT, severity: "info", title: "Same", detail: "members", membersOnly: true, sourcePlaybookId: "pb-a" });
    expect(open()).toHaveLength(2);
    const closed = open().find((item) => !item.membersOnly)!;
    resolveAttentionItem(closed.id, "acknowledged", "u-admin");
    raise({ title: "Same", detail: "again" });
    expect(getAttentionItem(closed.id)).toMatchObject({ status: "acknowledged", detail: "d" });
    expect(open()).toHaveLength(2);
  });

  it("a pending decision, whoever raises its title", () => {
    const decision = createDecisionItem({ projectId: PROJECT, severity: "warning", title: "Approve the plan", detail: "the question", decision: { dedupeKey: "k", ruleId: "x", options: [], action: { type: "none" } } as never });
    raise({ title: "Approve the plan", detail: "a finding" });
    createAttentionItem({ projectId: PROJECT, severity: "info", title: "Approve the plan", detail: "an app alert" });
    expect(getAttentionItem(decision.id)).toEqual(decision);
    expect(open()).toHaveLength(3);
  });

  it("the app's own alerts, and the other way round", () => {
    const app = createAttentionItem({ projectId: PROJECT, severity: "info", title: "Cannot combine s-1: its branch is missing", detail: "app text" }).item;
    raise({ title: app.title, detail: "a finding", severity: "critical" });
    expect(getAttentionItem(app.id)).toEqual(app);
    expect(open()).toHaveLength(2);
    const finding = open().find((item) => item.sourcePlaybookId)!;
    createAttentionItem({ projectId: PROJECT, severity: "info", title: app.title, detail: "app text again" });
    expect(getAttentionItem(finding.id)).toEqual(finding);
    expect(getAttentionItem(app.id)).toMatchObject({ detail: "app text again" });
    expect(getAttentionItem(app.id)!.history).toBeUndefined();
    expect(getAttentionItem(app.id)!.seenCount).toBeUndefined();
  });

  it("the disk alert, which a finding with its title does not silence either", () => {
    expect(makeFactoryProject().id).toBe(TEMPLATE_PROJECT_ID);
    const by = playbook({ projectId: TEMPLATE_PROJECT_ID });
    raise({ title: DISK_ALERT_TITLE, detail: "data: 90% used, code: 90% used, logs: 90% used" }, by);
    const [finding] = open(TEMPLATE_PROJECT_ID);
    resolveAttentionItem(finding!.id, "dismissed", "u-admin");
    expect(checkDiskUsage({ usage: () => 90, device: () => 1 })).toBe("raised");
    const [alert] = open(TEMPLATE_PROJECT_ID);
    raise({ title: DISK_ALERT_TITLE, detail: "something else" }, by);
    expect(getAttentionItem(alert!.id)).toEqual(alert);
    expect(open(TEMPLATE_PROJECT_ID)).toHaveLength(2);
  });

  it.each([["marked"], ["stored before the mark"]])("a run failure notice (%s)", (kind) => {
    raiseRunFailure(playbook(), run("run-a"), "It timed out.");
    let [notice] = open();
    if (kind !== "marked") {
      // A warning stored then also holds the advice of that time.
      const { appNotice: _mark, ...unmarked } = notice!;
      const legacy = { ...unmarked, recommendation: RUN_FAILURE_RECOMMENDATION };
      getDb().prepare("UPDATE records SET json = ? WHERE type = 'attention_item' AND id = ?").run(JSON.stringify(legacy), legacy.id);
      notice = getAttentionItem(legacy.id)!;
    }
    raise({ title: notice!.title, detail: "a finding" });
    expect(getAttentionItem(notice!.id)).toEqual(notice);
    expect(open()).toHaveLength(2);
  });

  it("different long titles that the report parser cuts to the same 200 characters", () => {
    const long = "Secret unreadable for connection ".padEnd(200, "x");
    for (const [index, end] of ["alpha", "beta"].entries()) {
      const parsed = ({ summary: "s", health: "ok", findings: [{ kind: "attention", severity: "info", title: `${long} ${end}`, detail: end, recommendation: "r" }] });
      applyPlaybookReport(playbook(), run(`run-long-${index}`), parsePlaybookReport(JSON.stringify(parsed))!);
    }
    expect(open()).toHaveLength(2);
  });

  it.each([
    ["two addresses", "Access asked by a@example.com", "Access asked by b@example.com"],
    ["a title that spells the mark", "Access asked by a@example.com", "Access asked by [REDACTED]"],
    ["two words after a secret key", "Stored secret: unreadable", "Stored secret: rotated"]
  ])("changed text under a title only redaction made equal: %s", (_name, first, second) => {
    raise({ title: first, detail: "lib/a.ts one" });
    raise({ title: second, detail: "lib/a.ts two" });
    expect(open()).toHaveLength(2);
  });

  it("run failures of two playbooks whose names redact alike", () => {
    raiseRunFailure(playbook({ name: "Secret: rotation" }), run("run-a"), "one");
    raiseRunFailure(playbook({ id: "pb-b", name: "Secret: expiry" }), run("run-b"), "two");
    expect(open()).toHaveLength(2);
  });
});

describe("titles that redaction changes", () => {
  it("still fold an identical repeat, and one playbook's run failures", () => {
    raise({ title: "Stored secret: unreadable" });
    raise({ title: "Stored secret: unreadable" });
    expect(only().seenCount).toBe(2);
    resolveAttentionItem(only().id, "dismissed", "u-admin");
    raiseRunFailure(playbook({ name: "Secret: rotation" }), run("run-a"), "one");
    raiseRunFailure(playbook({ name: "Secret: rotation" }), run("run-b"), "two");
    expect(only()).toMatchObject({ detail: expect.stringContaining(";> two"), seenCount: 2 });
  });

  it("keeps in the history exactly the text that was shown", () => {
    const alert = (detail: string) => createAttentionItem({ projectId: PROJECT, severity: "info", title: "Alert", detail, key: "test/one" });
    alert("Authorization: Bearer abcdefgh12345 rejected repeatedly yesterday");
    const shown = only().detail;
    alert("new");
    expect(only().history![0]!.detail).toBe(shown);
  });

  it("folds a finding that only quotes the app's run-failure advice", () => {
    raise({ title: "Same", recommendation: RUN_FAILURE_RECOMMENDATION });
    raise({ title: "Same", recommendation: RUN_FAILURE_RECOMMENDATION });
    expect(only().seenCount).toBe(2);
  });
});

describe("the digest and run failures", () => {
  const orchestrator = playbook({ category: "orchestrator" });

  it("still refresh under one title, keeping the earlier text within the same limits", () => {
    const now = new Date("2026-12-01T10:00:00Z");
    raiseRunFailure(orchestrator, run("run-a"), "It timed out.", now);
    applyPlaybookReport(orchestrator, run("run-b"), report({ title: "Daily digest", detail: "All good" }), now);
    applyPlaybookReport(orchestrator, run("run-c"), report(), now);
    const item = only();
    expect(item).toMatchObject({ title: digestTitle(now), appNotice: true, seenCount: 3, versionCount: 3 });
    expect(item.history?.map((version) => version.sourceRunId)).toEqual(["run-a", "run-b"]);
    for (let index = 0; index < 12; index += 1) raiseRunFailure(orchestrator, run(`run-x${index}`), `failure ${index} ${TOKEN}`, now);
    expect(only().history).toHaveLength(10);
    expect(JSON.stringify(only())).not.toContain(TOKEN);
  });
});

describe("the app's own alerts", () => {
  it.each([
    ["Claude runtime 3f2a9c1d: paused sessions", "Session s-12 is paused. Resume it from /projects/p-x/sessions/s-12."],
    [DISK_ALERT_TITLE, "data: 91% used, code: 91% used, logs: 91% used"],
    ["Work from s-7 needs an update but would go over your Claude budget", "Raise the budget, then retry combining the work of s-7."]
  ])("keep their text: %s", (title, detail) => {
    const { item } = createAttentionItem({ projectId: PROJECT, severity: "info", title, detail, recommendation: "Open the session." });
    expect(item).toMatchObject({ title, detail, recommendation: "Open the session." });
  });
});

describe("the data upgrade", () => {
  it("rewrites no record, swaps the list indexes and can run twice", () => {
    raise({ title: "Same" });
    const before = only();
    getDb().prepare("UPDATE metadata SET value = '24' WHERE key = 'data_schema_version'").run();
    getDb().exec("CREATE INDEX idx_list_attention_status ON records(type) WHERE type = 'attention_item'");
    runDataUpgrades();
    getDb().prepare("UPDATE metadata SET value = '24' WHERE key = 'data_schema_version'").run();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    expect(only()).toEqual(before);
    const indexes = (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_list_attention%'").all() as Array<{ name: string }>).map((row) => row.name);
    expect(indexes).toContain("idx_list_attention_status_changed");
    expect(indexes).toContain("idx_list_attention_project_changed");
    expect(indexes).not.toContain("idx_list_attention_status");
    expect(indexes).not.toContain("idx_list_attention_project");
  });
});

describe("when the stored items cannot be read", () => {
  it("folds and writes nothing, for a finding, a run failure and an app alert", () => {
    raise({ title: "Same", detail: "one" });
    createDecisionItem({ projectId: PROJECT, severity: "info", title: "Question", detail: "q", decision: { dedupeKey: "k", ruleId: "x", options: [], action: { type: "none" } } as never });
    const rows = () => getDb().prepare("SELECT id, json FROM records WHERE type = 'attention_item' ORDER BY id").all();
    const before = rows();
    const database = getDb();
    const prepare = database.prepare.bind(database);
    const spy = vi.spyOn(database, "prepare").mockImplementation(((sql: string) => {
      if (sql === "SELECT json FROM records WHERE type = ?") throw new Error("unreadable");
      return prepare(sql);
    }) as typeof database.prepare);
    try {
      expect(() => raise({ title: "Same", detail: "two" })).toThrow("unreadable");
      expect(() => raiseRunFailure(playbook(), run("run-x"), "failed")).toThrow("unreadable");
      expect(() => createAttentionItem({ projectId: PROJECT, severity: "info", title: "Question", detail: "d" })).toThrow("unreadable");
    } finally {
      spy.mockRestore();
    }
    expect(rows()).toEqual(before);
  });
});

/** Changes a stored item to a state no call would give it. */
const plant = (id: string, over: Record<string, unknown>) => {
  getDb().prepare("UPDATE records SET json = ? WHERE type = 'attention_item' AND id = ?").run(JSON.stringify({ ...getAttentionItem(id)!, ...over }), id);
  return getAttentionItem(id)!;
};
type Call = Parameters<typeof createAttentionItem>[0];
const call = (over: Partial<Call> = {}) => createAttentionItem({ projectId: PROJECT, severity: "warning", title: "Alert", detail: "new", ...over });
const keyed = (over: Partial<Call> = {}) => call({ key: "disk/data", ...over });

describe("a keyed app alert", () => {
  it("is updated in place under its key, keeping the earlier title and text", () => {
    const first = at("2026-12-01T10:00:00Z", () => keyed({ title: "Old title", detail: "one", recommendation: "a" })).item;
    const second = at("2026-12-02T10:00:00Z", () => keyed({ title: "New title", detail: "two", recommendation: "b", severity: "critical" }));
    expect(second.created).toBe(false);
    expect(only()).toMatchObject({ id: first.id, createdAt: first.createdAt, key: "disk/data", title: "New title", detail: "two", recommendation: "b", severity: "critical", versionCount: 2, textUpdatedAt: "2026-12-02T10:00:00.000Z" });
    expect(only().history).toMatchObject([{ title: "Old title", detail: "one", recommendation: "a", severity: "warning" }]);
    expect(only().seenCount).toBeUndefined();
    keyed({ title: "New title", detail: "two", recommendation: "b", severity: "info" });
    expect(only()).toMatchObject({ severity: "critical", versionCount: 2 });
  });

  it.each<[string, Record<string, unknown>]>([
    ["a closed item", { status: "dismissed" }],
    ["a decision", { kind: "decision" }],
    ["an app notice", { appNotice: true }],
    ["a notice stored before the mark", { title: "Daily digest", recommendation: RUN_FAILURE_RECOMMENDATION }],
    ["a playbook's item", { sourcePlaybookId: "pb-a" }],
    ["another project's item", { projectId: "p-elsewhere" }],
    ["a members-only item", { membersOnly: true }]
  ])("does not fold into %s with the same key", (_name, state) => {
    const before = plant(keyed({ detail: "old" }).item.id, state);
    const result = keyed({ title: before.title });
    expect(result.created).toBe(true);
    expect(getAttentionItem(before.id)).toEqual(before);
  });

  it("from a members-only call does not fold into an item everyone sees", () => {
    const before = keyed({ detail: "old" }).item;
    expect(keyed({ membersOnly: true }).created).toBe(true);
    expect(getAttentionItem(before.id)).toEqual(before);
  });

  it.each<[string, Partial<Call>]>([
    ["a playbook's call", { sourcePlaybookId: "pb-a" }],
    ["an app notice", { appNotice: true }]
  ])("ignores key and adoptItemId on %s", (_name, origin) => {
    const held = keyed({ title: "Held", detail: "old" }).item;
    const result = keyed({ ...origin, title: "Other" });
    expect(result.created).toBe(true);
    expect(result.item.key).toBeUndefined();
    expect(getAttentionItem(held.id)).toEqual(held);
  });

  it.each<[string, Partial<Call>]>([
    ["a playbook's call", { sourcePlaybookId: "pb-a" }],
    ["an app notice", { appNotice: true, sourcePlaybookId: "pb-a" }]
  ])("does not adopt for %s", (_name, origin) => {
    const legacy = call({ detail: "old" }).item;
    expect(keyed({ ...origin, adoptItemId: legacy.id }).created).toBe(true);
    expect(getAttentionItem(legacy.id)).toEqual(legacy);
  });

  it("never folds by title alone, and adopts only the named keyless item with that title", () => {
    const legacy = call({ detail: "old" }).item;
    const other = keyed({ key: "disk/code" }).item;
    expect(other.id).not.toBe(legacy.id);
    expect(getAttentionItem(legacy.id)).toEqual(legacy);
    const adopted = keyed({ adoptItemId: legacy.id });
    expect(adopted).toMatchObject({ created: false, item: { id: legacy.id, key: "disk/data", detail: "new", history: [{ detail: "old" }] } });
  });

  it("does not adopt a keyed item or one with another title", () => {
    const held = keyed({ key: "disk/code", detail: "old" }).item;
    expect(keyed({ adoptItemId: held.id }).created).toBe(true);
    expect(getAttentionItem(held.id)).toEqual(held);
    const titled = call({ title: "Another", detail: "old" }).item;
    expect(keyed({ key: "disk/logs", adoptItemId: titled.id }).created).toBe(true);
    expect(getAttentionItem(titled.id)).toEqual(titled);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a playbook's item", { sourcePlaybookId: "pb-a" }],
    ["an app notice", { appNotice: true }],
    ["a closed item", { status: "dismissed" }]
  ])("does not adopt %s", (_name, state) => {
    const before = plant(call({ detail: "old" }).item.id, state);
    expect(keyed({ adoptItemId: before.id }).created).toBe(true);
    expect(getAttentionItem(before.id)).toEqual(before);
  });

  it("stays apart from another key under the same title", () => {
    keyed();
    keyed({ key: "disk/code" });
    expect(open().map((item) => item.key).sort()).toEqual(["disk/code", "disk/data"]);
  });

  it("is not folded into by a keyless call with its title", () => {
    const held = keyed({ detail: "old" }).item;
    expect(call().created).toBe(true);
    expect(getAttentionItem(held.id)).toEqual(held);
  });

  it.each([
    ["no slash", "disk"],
    ["capitals", "disk/Data"],
    ["a path", "/srv/data"],
    ["a colon", "disk:data"],
    ["too long", `disk/${"a".repeat(60)}`],
    ["changed by redaction", `disk/sk-${"a1".repeat(12)}`]
  ])("ignores a key with %s, leaving today's title rule", (name, key) => {
    if (name === "changed by redaction") expect(redactText(key)).not.toBe(key);
    const legacy = call({ detail: "old" }).item;
    expect(call({ key, detail: "new" })).toMatchObject({ created: false, item: { id: legacy.id } });
    expect(only().key).toBeUndefined();
    expect(only().history).toBeUndefined();
  });

  it("cannot be set by a playbook report, whose finding folds as before", () => {
    const held = keyed({ title: "Same", detail: "old" }).item;
    const finding = { kind: "attention", severity: "warning", title: "Same", detail: "d", recommendation: "r", key: "disk/data" };
    for (const id of ["run-k1", "run-k2"]) {
      applyPlaybookReport(playbook(), run(id), parsePlaybookReport(JSON.stringify({ summary: "s", health: "ok", findings: [finding] }))!);
    }
    expect(getAttentionItem(held.id)).toEqual(held);
    const found = open().filter((item) => item.sourcePlaybookId);
    expect(found).toMatchObject([{ seenCount: 2 }]);
    expect(found[0]!.key).toBeUndefined();
  });

  it("holds no planted token in the item or its history", () => {
    keyed({ detail: `one ${TOKEN}` });
    keyed({ detail: `two ${TOKEN}` });
    expect(only().history).toHaveLength(1);
    expect(JSON.stringify(only())).not.toContain(TOKEN);
  });
});
