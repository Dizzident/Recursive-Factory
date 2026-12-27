/**
 * The sentences of the Dashboard's "What the app is doing now" panel (lib/dashboard/now.ts), for every state on its own:
 * each line, the time limits, an unreadable setting, a failed read, several projects, and someone's own words.
 */
import { describe, expect, it } from "vitest";

import {
  describeNow,
  describeProject,
  formatWhen,
  MAX_QUOTE_CHARS,
  MERGE_QUIET_LIMIT_MS,
  NO_PROJECTS,
  NOTHING_HAPPENS,
  quoteStored,
  READ_FAILED,
  RUN_OVERDUE_GRACE_MS,
  taskCardParts,
  type NowLine,
  type ProjectNowFacts
} from "@/lib/dashboard/now";

const NOW = new Date("2026-12-27T15:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function facts(patch: Partial<ProjectNowFacts> = {}): ProjectNowFacts {
  return {
    projectId: "p-1",
    projectName: "Recursive Factory",
    working: 0,
    interrupted: 0,
    betweenTurns: 0,
    plansBeingWritten: 0,
    plansWaitingToBeWritten: 0,
    runs: [],
    merges: [],
    mergeQueue: { count: 0 },
    mergeWaitsForPerson: 0,
    startWaits: [],
    questions: { total: 0, titles: [] },
    investigations: 0,
    ...patch
  };
}

const texts = (lines: NowLine[]) => lines.map((line) => line.text);
const one = (patch: Partial<ProjectNowFacts>) => {
  const lines = describeProject(facts(patch), NOW);
  expect(lines).toHaveLength(1);
  return lines[0]!;
};

/** Today's state as the owner saw it: work being added, no session running, 89 tasks held by the project's switch. */
const TODAY = facts({
  merges: [{ sessionId: "s-1605", title: "Fix the question text", since: ago(12), lastRecorded: ago(12), reviewers: [] }],
  hold: { since: "2026-12-26T19:30:00.000Z", reason: "Rework of the workflow first." },
  tasks: { queued: 89, ownDate: { count: 0 }, declined: 0, blocked: 0 }
});

describe("today's state", () => {
  it("says that work is being added and why the tasks wait, word for word", () => {
    expect(describeProject(TODAY, NOW)).toEqual([
      {
        tone: "running",
        text: "Adding the finished work of s-1605 to the shared version (rf/integration) since 14:48 UTC.",
        quotes: [{ label: "Task", text: "Fix the question text" }],
        href: "/projects/p-1/sessions/s-1605"
      },
      {
        tone: "waiting",
        text: "New tasks are on hold since 26 Dec 2026, 19:30 UTC: 89 queued tasks are not planned while it lasts.",
        quotes: [{ label: "Reason given", text: "Rework of the workflow first." }]
      }
    ]);
  });

  it("never says that nothing happens, and the card says on hold, not queued", () => {
    const panel = describeNow([TODAY], NOW);
    expect(panel.quiet).toBeUndefined();
    const all = JSON.stringify(panel);
    for (const idle of ["No active sessions.", "89 tasks queued", "nominal", NOTHING_HAPPENS]) expect(all).not.toContain(idle);
    expect(taskCardParts(89, 89)).toEqual(["89 tasks on hold"]);
  });
});

describe("what runs", () => {
  it("counts sessions whose agent is working", () => {
    expect(one({ working: 1 }).text).toBe("Work is running in 1 session.");
    expect(one({ working: 3 }).text).toBe("Work is running in 3 sessions.");
    expect(one({ working: 3 }).tone).toBe("running");
  });

  it("counts plans being written", () => {
    expect(one({ plansBeingWritten: 1 }).text).toBe("1 plan is being written.");
    expect(one({ plansBeingWritten: 2 }).text).toBe("2 plans are being written.");
  });

  it("names the owner and what it reviews", () => {
    const run = (patch: Partial<ProjectNowFacts["runs"][number]>) => one({ runs: [{ name: "Architect", status: "running", startedAt: ago(3), limitMinutes: 10, ...patch }] }).text;
    expect(run({ ownerKind: "plan_review", sessionId: "s-9" })).toBe("The Architect is reviewing the plan of s-9 since 14:57 UTC.");
    expect(run({ ownerKind: "plan_review" })).toBe("The Architect is reviewing the plan since 14:57 UTC.");
    expect(run({ ownerKind: "review", sessionId: "s-9" })).toBe("The Architect is checking the finished work of s-9 since 14:57 UTC.");
    expect(run({ ownerKind: "review" })).toBe("The Architect is reviewing a workflow step since 14:57 UTC.");
    expect(run({ ownerKind: "consult" })).toBe("The Architect is answering a question since 14:57 UTC.");
    expect(run({ ownerKind: "joint_chair" })).toBe("The Architect is taking part in a joint review since 14:57 UTC.");
    expect(run({ name: "Daily review" })).toBe('The playbook "Daily review" is running since 14:57 UTC.');
    expect(run({ name: undefined })).toBe("A playbook that was removed is running since 14:57 UTC.");
    expect(run({ name: undefined, ownerKind: "consult" })).toBe("An owner whose playbook was removed is answering a question since 14:57 UTC.");
  });

  it("says a run marked as running long past its own limit may have been cut off", () => {
    const limit = 10;
    const atLimit = ago(limit + RUN_OVERDUE_GRACE_MS / 60_000);
    expect(one({ runs: [{ name: "Architect", ownerKind: "plan_review", status: "running", startedAt: atLimit, limitMinutes: limit }] }).tone).toBe("running");
    const late = one({ runs: [{ name: "Architect", ownerKind: "plan_review", status: "running", startedAt: ago(limit + RUN_OVERDUE_GRACE_MS / 60_000 + 1), limitMinutes: limit }] });
    expect(late).toEqual({ tone: "attention", text: "The Architect was reviewing the plan: it started at 14:39 UTC and is still marked as running, longer than its own limit of 10 minutes. It may have been cut off." });
  });

  it("names five runs and counts the rest", () => {
    const runs = Array.from({ length: 7 }, (_, index) => ({ name: `Owner ${index}`, ownerKind: "consult" as const, status: "running" as const }));
    const lines = texts(describeProject(facts({ runs }), NOW));
    expect(lines).toHaveLength(6);
    expect(lines.at(-1)).toBe("2 more owner or playbook runs are running.");
  });

  it("counts investigations", () => {
    expect(one({ investigations: 1 }).text).toBe("1 investigation is running.");
  });

  it("names the owners reviewing a merge on the merge's line, not twice", () => {
    const lines = describeProject(
      facts({
        merges: [{ sessionId: "s-7", title: "T", since: ago(5), lastRecorded: ago(2), reviewers: ["Architect", "Security Owner"] }],
        runs: [
          { name: "Architect", ownerKind: "review", sessionId: "s-7", status: "running" },
          { name: "Security Owner", ownerKind: "review", sessionId: "s-7", status: "running" }
        ]
      }),
      NOW
    );
    expect(texts(lines)).toEqual(["Adding the finished work of s-7 to the shared version (rf/integration) since 14:55 UTC. Now: the Architect, the Security Owner are reviewing the combined result."]);
  });
});

describe("a merge left over from a crash", () => {
  const merge = (lastRecorded: string, since = ago(200)) => one({ merges: [{ sessionId: "s-7", title: "T", since, lastRecorded, reviewers: [] }] });

  it("is still being added up to the limit, measured from the last thing recorded", () => {
    expect(merge(ago(MERGE_QUIET_LIMIT_MS / 60_000)).tone).toBe("running");
  });

  it("has taken unusually long after the limit, and says since when nothing was recorded", () => {
    const line = merge(ago(MERGE_QUIET_LIMIT_MS / 60_000 + 1));
    expect(line.tone).toBe("attention");
    expect(line.text).toBe(
      "Adding the finished work of s-7 to the shared version (rf/integration) has taken unusually long: it started at 11:40 UTC, and nothing has been recorded for it since 13:29 UTC, more than 90 minutes ago. It may have been interrupted."
    );
    expect(line.text).not.toMatch(/ since \d\d:\d\d UTC\.$/);
  });

  it("names the day when it started on another day, and does not repeat a start that is the last record", () => {
    const old = "2026-12-25T08:00:00.000Z";
    expect(merge(old, old).text).toBe(
      "Adding the finished work of s-7 to the shared version (rf/integration) has taken unusually long: nothing has been recorded for it since 25 Dec 2026, 08:00 UTC, more than 90 minutes ago. It may have been interrupted."
    );
  });

  it("does not claim progress when its start cannot be read", () => {
    const line = merge("not a time", "not a time");
    expect(line.tone).toBe("attention");
    expect(line.text).toContain("cannot tell whether it is still going on");
    expect(line.text).not.toContain(" since ");
  });

  it("is not counted by the limit of 90 minutes chosen for a merge, which covers its longest quiet step", () => {
    // One owner's run may take 60 minutes, the checks after the review 50: the limit stays above both.
    expect(MERGE_QUIET_LIMIT_MS).toBeGreaterThan(60 * 60_000);
    expect(MERGE_QUIET_LIMIT_MS).toBeGreaterThan((10 + 5 + 30 + 5) * 60_000);
  });
});

describe("why waiting work waits", () => {
  it("says the hold is on when its stored value cannot be read, without a reason or a date", () => {
    const line = one({ hold: { since: "", reason: "A hold is stored but could not be read." }, tasks: { queued: 4, ownDate: { count: 0 }, declined: 0, blocked: 0 } });
    expect(line).toEqual({ tone: "waiting", text: "New tasks are on hold: the stored setting could not be read, so it counts as on, and 4 queued tasks are not planned while it lasts." });
  });

  it("does not count tasks for a viewer who may not see them", () => {
    expect(one({ hold: { since: ago(60), reason: "" } }).text).toBe("New tasks are on hold since 14:00 UTC: no queued task is planned while it lasts.");
    expect(one({ hold: { since: ago(60), reason: "" } }).quotes).toBeUndefined();
    expect(one({ hold: { since: ago(60), reason: "" }, tasks: { queued: 0, ownDate: { count: 0 }, declined: 0, blocked: 0 } }).text).toBe(
      "New tasks are on hold since 14:00 UTC: no task is queued now, and any that is added is not planned while it lasts."
    );
    expect(one({ hold: { since: ago(60), reason: "" }, tasks: { queued: 1, ownDate: { count: 0 }, declined: 0, blocked: 0 } }).text).toBe("New tasks are on hold since 14:00 UTC: 1 queued task is not planned while it lasts.");
  });

  it("says what a pause stops, and that it counts as on when unreadable", () => {
    expect(one({ pause: { since: ago(30), reason: "Cleanup." } })).toEqual({
      tone: "waiting",
      text: "New work is paused since 14:30 UTC: no queued task is planned and no approved plan starts on its own while it lasts. Work already under way carries on.",
      quotes: [{ label: "Reason given", text: "Cleanup." }]
    });
    expect(one({ pause: { since: "", reason: "A pause is stored but could not be read." } }).text).toMatch(/^New work is paused: the stored setting could not be read, so it counts as on, and no queued task/);
  });

  it("shows a stored reason as a redacted, shortened quote and builds no sentence from it", () => {
    const secret = "sk-ant-api03-" + "x".repeat(40);
    const reason = `Held until the release ships, then start everything. Key: ${secret}\nnext line ${"word ".repeat(200)}`;
    const line = one({ hold: { since: ago(5), reason } });
    expect(line.text).toBe("New tasks are on hold since 14:55 UTC: no queued task is planned while it lasts.");
    const quote = line.quotes![0]!.text;
    expect(quote).not.toContain(secret);
    expect(quote).not.toContain("\n");
    expect(quote.length).toBeLessThanOrEqual(MAX_QUOTE_CHARS + 80);
    expect(quote.startsWith("Held until the release ships, then start everything.")).toBe(true);
    // The app's own sentence promises nothing the reason says.
    expect(line.text).not.toMatch(/release|start everything|until/);
  });

  it("does not let a reason pass for the app's text", () => {
    const line = one({ hold: { since: ago(5), reason: "Nothing is running and nothing is waiting." } });
    expect(line.text).not.toContain(NOTHING_HAPPENS);
    expect(line.quotes).toEqual([{ label: "Reason given", text: NOTHING_HAPPENS }]);
  });

  it("lists accepted work waiting to be added, behind a merge or not", () => {
    expect(describeProject(facts({ mergeQueue: { count: 1, firstSince: ago(20) } }), NOW).map((line) => line.text)).toEqual(["1 piece of accepted work waits to be added to the shared version, queued since 14:40 UTC."]);
    const behind = describeProject(facts({ merges: [{ sessionId: "s-1", title: "T", since: ago(1), lastRecorded: ago(1), reviewers: [] }], mergeQueue: { count: 2, firstSince: ago(20) } }), NOW);
    expect(behind[1]!.text).toBe("2 more pieces of accepted work wait to be added to the shared version, the first since 14:40 UTC.");
  });

  it("says when adding work needs a person, with the app's note apart", () => {
    expect(one({ mergeAttention: "Accepted work is not being combined because the checkout's git settings can change how files are combined: merge.ours.driver." })).toEqual({
      tone: "attention",
      text: "Adding accepted work to the shared version needs a person.",
      quotes: [{ label: "The app's note", text: "Accepted work is not being combined because the checkout's git settings can change how files are combined: merge.ours.driver." }]
    });
    expect(one({ mergeWaitsForPerson: 1 }).text).toBe("1 piece of accepted work waits for a person before it is added to the shared version.");
    expect(one({ mergeWaitsForPerson: 2 }).text).toBe("2 pieces of accepted work wait for a person before they are added to the shared version.");
  });

  it("counts sessions that stopped mid-turn and sessions between turns", () => {
    expect(one({ interrupted: 1 }).text).toBe("1 session stopped in the middle of a turn and waits to be resumed.");
    expect(one({ interrupted: 2 }).text).toBe("2 sessions stopped in the middle of a turn and wait to be resumed.");
    expect(one({ betweenTurns: 1 }).text).toBe("1 session has finished its turn; no agent is working in it now.");
    expect(one({ betweenTurns: 2 }).text).toBe("2 sessions have finished their turn; no agent is working in them now.");
  });

  it("counts plans waiting to be written and approved plans waiting to start, with the app's reason", () => {
    expect(one({ plansWaitingToBeWritten: 1 }).text).toBe("1 plan waits for its turn to be written.");
    expect(one({ startWaits: [{ reason: "All projects together are already running 4 of 4 sessions at once.", count: 2 }] })).toEqual({
      tone: "waiting",
      text: "2 approved plans wait to start.",
      quotes: [{ label: "The app's reason", text: "All projects together are already running 4 of 4 sessions at once." }]
    });
    expect(one({ startWaits: [{ reason: "", count: 1 }] })).toEqual({ tone: "waiting", text: "1 approved plan waits to start." });
  });

  it("counts tasks waiting for a date of their own, a declined answer or a person", () => {
    const tasks = (patch: Partial<NonNullable<ProjectNowFacts["tasks"]>>) => ({ queued: 5, ownDate: { count: 0 }, declined: 0, blocked: 0, ...patch });
    expect(one({ tasks: tasks({ ownDate: { count: 2, first: "2026-12-28T09:00:00.000Z" } }) }).text).toBe("2 queued tasks wait for a later date of their own; the earliest is 28 Dec 2026, 09:00 UTC.");
    expect(one({ tasks: tasks({ ownDate: { count: 1, first: "9999-12-31T00:00:00.000Z" } }) }).text).toBe("1 queued task waits for a later date of its own.");
    expect(one({ tasks: tasks({ declined: 1 }) }).text).toBe("1 queued task is not planned: a person's answer declined it.");
    expect(one({ tasks: tasks({ blocked: 3 }) }).text).toBe("3 queued tasks wait for a person's answer before they are planned again.");
    // Tasks that may start are on the card, not here.
    expect(describeProject(facts({ tasks: tasks({}) }), NOW)).toEqual([]);
  });

  it("counts runs waiting to start", () => {
    expect(one({ runs: [{ name: "Daily", status: "queued" }] }).text).toBe("1 owner or playbook run waits to start.");
  });

  it("links the questions, names three and counts the rest", () => {
    const line = one({ questions: { total: 5, titles: ["Accept s-1?", "Plan for it-2", "Keep s-3 out?"] } });
    expect(line.href).toBe("#decisions");
    expect(line.text).toBe('5 questions wait for an answer in "Needs your decision" below; 2 more are not named here.');
    expect(line.quotes?.map((quote) => quote.text)).toEqual(["Accept s-1?", "Plan for it-2", "Keep s-3 out?"]);
    expect(one({ questions: { total: 1, titles: ["Accept s-1?"] } }).text).toBe('1 question waits for an answer in "Needs your decision" below.');
  });
});

describe("the whole panel", () => {
  it("says plainly that nothing happens only when nothing runs, nothing waits and every read worked", () => {
    expect(describeNow([facts(), facts({ projectId: "p-2", projectName: "Other" })], NOW)).toEqual({ groups: [], quiet: NOTHING_HAPPENS });
    expect(describeNow([facts(), facts({ projectId: "p-2", readFailed: true, working: 3 })], NOW)).toEqual({
      groups: [{ projectId: "p-2", projectName: "Recursive Factory", lines: [{ tone: "attention", text: READ_FAILED }] }]
    });
  });

  it("keeps projects apart and leaves out those with nothing to show", () => {
    const panel = describeNow([facts({ working: 1 }), facts({ projectId: "p-2", projectName: "Other" }), facts({ projectId: "p-3", projectName: "Third", pause: { since: ago(1), reason: "" } })], NOW);
    expect(panel.groups.map((group) => [group.projectName, texts(group.lines)])).toEqual([
      ["Recursive Factory", ["Work is running in 1 session."]],
      ["Third", ["New work is paused since 14:59 UTC: no queued task is planned and no approved plan starts on its own while it lasts. Work already under way carries on."]]
    ]);
  });

  it("says that the viewer has no project, rather than that nothing happens", () => {
    expect(describeNow([], NOW)).toEqual({ groups: [], quiet: NO_PROJECTS });
  });

  it("puts each project's own id in a merge's link", () => {
    const panel = describeNow([facts({ projectId: "p two", merges: [{ sessionId: "s-1", title: "T", since: ago(1), lastRecorded: ago(1), reviewers: [] }] })], NOW);
    expect(panel.groups[0]!.lines[0]!.href).toBe("/projects/p%20two/sessions/s-1");
  });
});

describe("the card's task line", () => {
  it("says on hold for held tasks and queued only for those that may start", () => {
    expect(taskCardParts(0, 0)).toEqual([]);
    expect(taskCardParts(1, 0)).toEqual(["1 task queued"]);
    expect(taskCardParts(89, 89)).toEqual(["89 tasks on hold"]);
    expect(taskCardParts(90, 89)).toEqual(["89 tasks on hold", "1 task queued"]);
  });
});

describe("times and quotes", () => {
  it("formats times in UTC, with the day when it is not today", () => {
    expect(formatWhen("2026-12-27T00:05:00.000Z", NOW)).toBe("00:05 UTC");
    expect(formatWhen("2026-12-26T23:59:00.000Z", NOW)).toBe("26 Dec 2026, 23:59 UTC");
    expect(formatWhen("", NOW)).toBeUndefined();
    expect(formatWhen("soon", NOW)).toBeUndefined();
  });

  it("makes stored text one printable, redacted line", () => {
    expect(quoteStored("a\u0000b\r\n\tc\u202e")).toBe("ab c");
    expect(quoteStored("password: hunter22")).not.toContain("hunter22");
  });
});
