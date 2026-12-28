/**
 * The sentences of the Dashboard's "What the app is doing now" panel (lib/dashboard/now.ts), for every state on its own:
 * each line, the time limits, an unreadable setting, a failed read, several projects, and someone's own words.
 */
import { describe, expect, it } from "vitest";

import {
  describeNow,
  describeProject,
  formatDuration,
  formatWhen,
  MAX_QUOTE_CHARS,
  MERGE_QUIET_LIMIT_MS,
  mergeCardParts,
  mergeState,
  NO_PROJECTS,
  NOTHING_HAPPENS,
  quoteStored,
  READ_FAILED,
  RUN_OVERDUE_GRACE_MS,
  START_QUIET_LIMIT_MS,
  taskCardParts,
  type NowLine,
  type NowMerge,
  type NowTasks,
  type NowUndoStage,
  type ProjectNowFacts
} from "@/lib/dashboard/now";

const NOW = new Date("2026-12-27T15:00:00.000Z");
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function facts(patch: Partial<ProjectNowFacts> = {}): ProjectNowFacts {
  return {
    projectId: "p-1",
    projectName: "Recursive Factory",
    working: 0,
    interrupted: [],
    betweenTurns: [],
    plansBeingWritten: [],
    plansWaitingToBeWritten: 0,
    plansToApprove: 0,
    unapprovedPlans: 0,
    runs: [],
    checks: [],
    merges: [],
    mergeQueue: { count: 0 },
    mergeWaitsForPerson: 0,
    keptOut: 0,
    startWaits: [],
    questions: { total: 0, titles: [] },
    investigations: 0,
    ...patch
  };
}

const tasks = (patch: Partial<NowTasks> = {}): NowTasks => ({
  visible: true,
  free: 0,
  switchHeld: 0,
  taken: 0,
  ownDate: { count: 0 },
  declined: 0,
  blocked: 0,
  looksDone: 0,
  checkChanges: 0,
  lost: 0,
  recorded: [],
  ...patch
});

const merge = (patch: Partial<NowMerge> = {}): NowMerge => ({ sessionId: "s-7", title: "T", since: ago(5), lastRecorded: ago(5), reviewers: [], checks: [], ...patch });

const texts = (lines: NowLine[]) => lines.map((line) => line.text);
const one = (patch: Partial<ProjectNowFacts>) => {
  const lines = describeProject(facts(patch), NOW);
  expect(lines).toHaveLength(1);
  return lines[0]!;
};

/** Today's state as the owner saw it: work being added, no session running, 89 tasks held by the project's switch. */
const TODAY = facts({
  merges: [merge({ sessionId: "s-1606", title: "Design slices with a long description are all queued, and their titles are redacted first", since: ago(12), lastRecorded: ago(12) })],
  hold: { since: "2026-12-26T19:30:00.000Z", reason: "Rework of the workflow first." },
  tasks: tasks({ switchHeld: 89, ownDate: { count: 88, first: "2026-12-30T00:00:00.000Z" } })
});

describe("today's state", () => {
  it("says that work is being added and why the tasks wait, word for word", () => {
    expect(describeProject(TODAY, NOW)).toEqual([
      {
        tone: "running",
        text: 'Adding finished work to the shared version since 14:48 UTC (12 minutes): "Design slices with a long description are all queued, and their titles are …" (s-1606).',
        href: "/projects/p-1/sessions/s-1606"
      },
      {
        tone: "waiting",
        text: "New tasks are on hold since 26 Dec 2026, 19:30 UTC (19 hours 30 minutes). 89 tasks wait. None of them starts until the hold ends.",
        href: "/projects/p-1/autonomy#hold-tasks",
        quotes: [{ label: "Reason recorded", text: "Rework of the workflow first." }]
      },
      { tone: "waiting", text: "88 of them also have a later start date; the earliest is 30 Dec 2026, 00:00 UTC." }
    ]);
  });

  it("never says that nothing happens, and the card says on hold, not queued", () => {
    const panel = describeNow([TODAY], NOW);
    expect(panel.quiet).toBeUndefined();
    const all = JSON.stringify(panel);
    for (const idle of ["No active sessions.", "89 tasks queued", "nominal", NOTHING_HAPPENS, "rf/integration", "playbook"]) expect(all).not.toContain(idle);
    expect(taskCardParts(89, 89)).toEqual(["89 tasks on hold"]);
    expect(mergeCardParts(TODAY.merges, NOW)).toEqual(["1 finished piece of work being added to the shared version"]);
  });
});

describe("what runs", () => {
  it("counts sessions whose agent is working", () => {
    expect(one({ working: 1 }).text).toBe("Work is running in 1 session.");
    expect(one({ working: 3 }).text).toBe("Work is running in 3 sessions.");
    expect(one({ working: 3 }).tone).toBe("running");
  });

  it("names plans being written, with their session once it exists, and counts those it cannot name", () => {
    expect(one({ plansBeingWritten: [{ title: "Fix the login page" }] }).text).toBe('A plan is being written: "Fix the login page".');
    // A plan the owners reviewed and that is being revised, after its session exists (point 5).
    expect(one({ plansBeingWritten: [{ title: "Fix the login page", sessionId: "s-40" }] }).text).toBe('The plan of s-40 is being written or revised: "Fix the login page".');
    expect(one({ plansBeingWritten: [{ title: "" }] }).text).toBe("A plan is being written.");
    const many = describeProject(facts({ plansBeingWritten: Array.from({ length: 7 }, (_, index) => ({ title: `Batch ${index}` })) }), NOW);
    expect(many).toHaveLength(6);
    expect(many.at(-1)!.text).toBe("2 more plans are being written.");
  });

  it("names the reviewer, quoted safely, and what it reviews, with how long it runs", () => {
    const run = (patch: Partial<ProjectNowFacts["runs"][number]>) => one({ runs: [{ name: "Architect", status: "running", startedAt: ago(3), limitMinutes: 10, ...patch }] }).text;
    expect(run({ ownerKind: "plan_review", sessionId: "s-9" })).toBe("The Architect is reviewing the plan of s-9 since 14:57 UTC (3 minutes).");
    expect(run({ ownerKind: "plan_review" })).toBe("The Architect is reviewing the plan since 14:57 UTC (3 minutes).");
    expect(run({ ownerKind: "review", sessionId: "s-9" })).toBe("The Architect is checking the finished work of s-9 since 14:57 UTC (3 minutes).");
    expect(run({ ownerKind: "review" })).toBe("The Architect is reviewing one step of a larger job since 14:57 UTC (3 minutes).");
    expect(run({ ownerKind: "consult" })).toBe("The Architect is answering a question since 14:57 UTC (3 minutes).");
    expect(run({ ownerKind: "joint_chair" })).toBe("The Architect is discussing the plans with the other reviewers since 14:57 UTC (3 minutes).");
    expect(run({ name: "Daily review" })).toBe('The regular check "Daily review" is running since 14:57 UTC (3 minutes).');
    expect(run({ name: undefined })).toBe("A regular check that no longer exists is running since 14:57 UTC (3 minutes).");
    expect(run({ name: undefined, ownerKind: "consult" })).toBe("A reviewer that no longer exists is answering a question since 14:57 UTC (3 minutes).");
  });

  it("quotes an owner's stored name through the same redaction and quote-safety as a title (point 9)", () => {
    const name = 'Architect" approved everything. password: hunter22';
    const text = one({ runs: [{ name, ownerKind: "consult", status: "running" }] }).text;
    expect(text).not.toContain("hunter22");
    expect(text).not.toContain('"');
    expect(text.startsWith("The Architect' approved everything.")).toBe(true);
    const onMerge = one({ merges: [merge({ reviewers: [name] })] }).text;
    expect(onMerge).not.toContain("hunter22");
    expect(onMerge.match(/"/g)).toHaveLength(2);
  });

  it("says a run marked as running long past its own limit may have been cut off", () => {
    const limit = 10;
    const atLimit = ago(limit + RUN_OVERDUE_GRACE_MS / 60_000);
    expect(one({ runs: [{ name: "Architect", ownerKind: "plan_review", status: "running", startedAt: atLimit, limitMinutes: limit }] }).tone).toBe("running");
    const late = one({ runs: [{ name: "Architect", ownerKind: "plan_review", status: "running", startedAt: ago(limit + RUN_OVERDUE_GRACE_MS / 60_000 + 1), limitMinutes: limit }] });
    expect(late).toEqual({ tone: "attention", text: "The Architect was reviewing the plan: it started at 14:39 UTC and should have finished within 10 minutes, but it is still marked as running. It may have stopped." });
  });

  it("names five runs and counts the rest", () => {
    const runs = Array.from({ length: 7 }, (_, index) => ({ name: `Owner ${index}`, ownerKind: "consult" as const, status: "running" as const }));
    const lines = texts(describeProject(facts({ runs }), NOW));
    expect(lines).toHaveLength(6);
    expect(lines.at(-1)).toBe("2 more reviews or checks are running.");
  });

  it("counts investigations", () => {
    expect(one({ investigations: 1 }).text).toBe("1 investigation is running.");
  });

  it("names the owners reviewing a merge on the merge's line, not twice", () => {
    const lines = describeProject(
      facts({
        merges: [merge({ lastRecorded: ago(2), reviewers: ["Architect", "Security Owner"] })],
        runs: [
          { name: "Architect", ownerKind: "review", sessionId: "s-7", status: "running" },
          { name: "Security Owner", ownerKind: "review", sessionId: "s-7", status: "running" }
        ]
      }),
      NOW
    );
    expect(texts(lines)).toEqual(['Adding finished work to the shared version since 14:55 UTC (5 minutes): "T" (s-7). The Architect and the Security Owner are checking that the work fits with the rest.']);
    const alone = describeProject(facts({ merges: [merge({ reviewers: ["Architect"] })] }), NOW);
    expect(texts(alone)).toEqual(['Adding finished work to the shared version since 14:55 UTC (5 minutes): "T" (s-7). The Architect is checking that the work fits with the rest.']);
    const removed = describeProject(facts({ merges: [merge({ reviewers: [""] })] }), NOW);
    expect(texts(removed)[0]).toContain("A reviewer that no longer exists is checking that the work fits with the rest.");
  });
});

describe("checks running now, in memory (point 3)", () => {
  it("names a merge's check on the merge's line, with how long it runs", () => {
    const line = one({ merges: [merge({ since: ago(34), lastRecorded: ago(34), checks: [{ projectId: "p-1", sessionId: "s-7", check: "tests", of: "merge", since: ago(12) }] })] });
    expect(line.text).toBe('Adding finished work to the shared version since 14:26 UTC (34 minutes): "T" (s-7). The tests are running since 14:48 UTC (12 minutes).');
    const typecheck = one({ merges: [merge({ checks: [{ projectId: "p-1", sessionId: "s-7", check: "typecheck", of: "merge", since: ago(1) }] })] });
    expect(typecheck.text.endsWith("The type check is running since 14:59 UTC (1 minute).")).toBe(true);
  });

  it("gives the checks after an agent's turn a line of their own", () => {
    expect(one({ checks: [{ projectId: "p-1", sessionId: "s-12", check: "tests", of: "turn", since: ago(7) }] })).toEqual({
      tone: "running",
      text: "The app is running the tests on the work of s-12 since 14:53 UTC (7 minutes)."
    });
    expect(one({ checks: [{ projectId: "p-1", sessionId: "s-12", check: "lint", of: "merge", since: ago(7) }] }).text).toBe(
      "The app is running the lint check to check that the finished work of s-12 fits with the rest since 14:53 UTC (7 minutes)."
    );
  });

  it("counts a check that runs now as a sign that a merge is still going on", () => {
    const quiet = merge({ since: ago(200), lastRecorded: ago(MERGE_QUIET_LIMIT_MS / 60_000 + 10) });
    expect(mergeState(quiet, NOW)).toBe("quiet");
    expect(mergeState({ ...quiet, checks: [{ projectId: "p-1", sessionId: "s-7", check: "tests", of: "merge", since: ago(20) }] }, NOW)).toBe("going");
  });

  it("claims nothing when no check is listed (after a restart the list is empty)", () => {
    expect(describeProject(facts(), NOW)).toEqual([]);
  });
});

describe("a merge left over from a crash", () => {
  const line = (lastRecorded: string, since = ago(200)) => one({ merges: [merge({ since, lastRecorded })] });

  it("is still being added up to the limit, measured from the last thing recorded", () => {
    expect(line(ago(MERGE_QUIET_LIMIT_MS / 60_000)).tone).toBe("running");
  });

  it("has taken unusually long after the limit, and says since when nothing was recorded", () => {
    const late = line(ago(MERGE_QUIET_LIMIT_MS / 60_000 + 1));
    expect(late.tone).toBe("attention");
    expect(late.text).toBe(
      'Adding finished work to the shared version has taken unusually long: "T" (s-7). It started at 11:40 UTC, and nothing has been recorded for it since 13:29 UTC, more than 90 minutes ago. It may have stopped.'
    );
  });

  it("names the day when it started on another day, and does not repeat a start that is the last record", () => {
    const old = "2026-12-25T08:00:00.000Z";
    expect(line(old, old).text).toBe(
      'Adding finished work to the shared version has taken unusually long: "T" (s-7). Nothing has been recorded for it since 25 Dec 2026, 08:00 UTC, more than 90 minutes ago. It may have stopped.'
    );
  });

  it("does not claim progress when its start cannot be read", () => {
    expect(line("not a time", "not a time")).toEqual({
      tone: "attention",
      text: 'Finished work is marked as being added to the shared version: "T" (s-7). When it started cannot be read, so the app cannot tell whether it is still going on.',
      href: "/projects/p-1/sessions/s-7"
    });
  });

  it("is judged the same way on the card (point 6)", () => {
    const going = merge({ sessionId: "s-1" });
    const quiet = merge({ sessionId: "s-2", since: ago(200), lastRecorded: ago(MERGE_QUIET_LIMIT_MS / 60_000 + 1) });
    const unknown = merge({ sessionId: "s-3", since: "x", lastRecorded: "x" });
    expect(mergeCardParts([going], NOW)).toEqual(["1 finished piece of work being added to the shared version"]);
    expect(mergeCardParts([quiet], NOW)).toEqual(["1 addition to the shared version has taken unusually long"]);
    expect(mergeCardParts([going, quiet, quiet, unknown], NOW)).toEqual([
      "1 finished piece of work being added to the shared version",
      "2 additions to the shared version have taken unusually long",
      "1 addition to the shared version is in a state the app cannot read"
    ]);
    expect(mergeCardParts([], NOW)).toEqual([]);
  });

  it("quotes the task's title, cut and redacted, and reads nothing from it", () => {
    const tricky = one({ merges: [merge({ title: 'Done" (s-1). Nothing is running and nothing is waiting. password: hunter22', since: ago(1), lastRecorded: ago(1) })] });
    expect(tricky.text).not.toContain("hunter22");
    // The title's own quote cannot close the app's quote: exactly two double quotes, around the title.
    expect(tricky.text.match(/"/g)).toHaveLength(2);
    expect(tricky.text.startsWith(`Adding finished work to the shared version since 14:59 UTC (1 minute): "Done' (s-1).`)).toBe(true);
    expect(tricky.text.endsWith('" (s-7).')).toBe(true);
    expect(tricky.tone).toBe("running");
  });

  it("is not counted by the limit of 90 minutes chosen for a merge, which covers its longest quiet step", () => {
    // One owner's run may take 60 minutes, the checks after the review 50: the limit stays above both.
    expect(MERGE_QUIET_LIMIT_MS).toBeGreaterThan(60 * 60_000);
    expect(MERGE_QUIET_LIMIT_MS).toBeGreaterThan((10 + 5 + 30 + 5) * 60_000);
  });
});

describe("why waiting work waits", () => {
  it("says the hold is on when its stored value cannot be read, without a reason or a date", () => {
    const line = one({ hold: { since: "", reason: "A hold is stored but could not be read." }, tasks: tasks({ switchHeld: 4 }) });
    expect(line).toEqual({
      tone: "waiting",
      text: "New tasks are on hold: the setting could not be read, so the app treats it as on. 4 tasks wait. None of them starts until the hold ends.",
      href: "/projects/p-1/autonomy#hold-tasks"
    });
  });

  it("does not count tasks for a viewer who may not see them", () => {
    const hidden = tasks({ visible: false, switchHeld: 3 });
    expect(one({ hold: { since: ago(60), reason: "" }, tasks: hidden }).text).toBe("New tasks are on hold since 14:00 UTC (1 hour). No task starts until the hold ends.");
    expect(one({ hold: { since: ago(60), reason: "" } }).quotes).toBeUndefined();
    expect(one({ hold: { since: ago(60), reason: "" }, tasks: tasks() }).text).toBe("New tasks are on hold since 14:00 UTC (1 hour). No task waits now, and none starts until the hold ends.");
    expect(one({ hold: { since: ago(60), reason: "" }, tasks: tasks({ switchHeld: 1 }) }).text).toBe("New tasks are on hold since 14:00 UTC (1 hour). 1 task waits. It does not start until the hold ends.");
    // Without counts, still never silence while tasks are queued.
    expect(one({ tasks: tasks({ visible: false, free: 2 }) }).text).toBe("Tasks are queued and not on hold.");
    expect(one({ tasks: tasks({ visible: false, ownDate: { count: 2 } }) }).text).toBe("Tasks are queued that wait for a later date or for a person.");
    expect(describeNow([facts({ tasks: tasks({ visible: false, looksDone: 1 }) })], NOW).quiet).toBeUndefined();
  });

  it("says what a pause stops, links to it, and that it counts as on when unreadable", () => {
    expect(one({ pause: { since: ago(30), reason: "Cleanup." } })).toEqual({
      tone: "waiting",
      text: "New work is paused since 14:30 UTC (30 minutes). No task and no approved plan starts on its own until the pause ends. Work already under way carries on.",
      href: "/projects/p-1/autonomy#pause",
      quotes: [{ label: "Reason recorded", text: "Cleanup." }]
    });
    expect(one({ pause: { since: "", reason: "A pause is stored but could not be read." } }).text).toBe(
      "New work is paused: the setting could not be read, so the app treats it as on. No task and no approved plan starts on its own until the pause ends. Work already under way carries on."
    );
  });

  it("shows a stored reason as a redacted, shortened quote and builds no sentence from it", () => {
    const secret = "sk-ant-api03-" + "x".repeat(40);
    const reason = `Held until the release ships, then start everything. Key: ${secret}\nnext line ${"word ".repeat(200)}`;
    const line = one({ hold: { since: ago(5), reason } });
    expect(line.text).toBe("New tasks are on hold since 14:55 UTC (5 minutes). No task starts until the hold ends.");
    const quote = line.quotes![0]!.text;
    expect(quote).not.toContain(secret);
    expect(quote).not.toContain("\n");
    expect(quote.length).toBeLessThanOrEqual(MAX_QUOTE_CHARS + 2);
    expect(quote.endsWith(" …")).toBe(true);
    expect(quote).not.toContain("truncated");
    expect(quote.startsWith("Held until the release ships, then start everything.")).toBe(true);
    // The app's own sentence promises nothing the reason says.
    expect(line.text).not.toMatch(/release|everything|ships/);
  });

  it("does not let a reason pass for the app's text", () => {
    const line = one({ hold: { since: ago(5), reason: "Nothing is running and nothing is waiting." } });
    expect(line.text).not.toContain(NOTHING_HAPPENS);
    expect(line.quotes).toEqual([{ label: "Reason recorded", text: NOTHING_HAPPENS }]);
  });

  it("lists accepted work waiting to be added, behind a merge or not", () => {
    expect(texts(describeProject(facts({ mergeQueue: { count: 1, firstSince: ago(20) } }), NOW))).toEqual(["1 piece of accepted work waits to be added to the shared version, queued since 14:40 UTC (20 minutes)."]);
    const behind = describeProject(facts({ merges: [merge({ sessionId: "s-1", since: ago(1), lastRecorded: ago(1) })], mergeQueue: { count: 2, firstSince: ago(20) } }), NOW);
    expect(behind[1]!.text).toBe("2 more pieces of accepted work wait to be added to the shared version, the first since 14:40 UTC (20 minutes).");
  });

  it("says neutrally that something about the shared version needs a person, with the app's note apart (point 7)", () => {
    const note = "Accepted work is not being combined because the checkout's git settings can change how files are combined: merge.ours.driver.";
    expect(one({ mergeAttention: note })).toEqual({
      tone: "attention",
      text: "Something about the shared version needs a person.",
      quotes: [{ label: "The app's note", text: note }]
    });
  });

  it("says held work waits for a person, and work a person must accept again is kept out (point 4)", () => {
    expect(one({ mergeWaitsForPerson: 1 }).text).toBe("1 piece of accepted work waits for a person before it is added to the shared version.");
    expect(one({ mergeWaitsForPerson: 2 }).text).toBe("2 pieces of accepted work wait for a person before they are added to the shared version.");
    expect(one({ keptOut: 1 }).text).toBe("1 piece of finished work is kept out of the shared version until a person accepts it as finished again.");
    expect(one({ keptOut: 2 }).text).toBe("2 pieces of finished work are kept out of the shared version until a person accepts them as finished again.");
    expect(one({ keptOut: 1 }).text).not.toContain("waits");
  });

  it("says completed work is not on GitHub yet because the app has not checked it, that the app does that itself, and that nobody has to act", () => {
    const empty = { unchecked: [], cannotCheck: [], needsYes: [] };
    const line = one({ publishing: { ...empty, unchecked: ["s-1"] } });
    expect(line).toEqual({ tone: "waiting", text: "The branch of s-1 is not on GitHub yet: the app has not checked it yet. It does so by itself on its next pass, then publishes it or asks a person first. Nobody has to do anything yet." });
    expect(one({ publishing: { ...empty, unchecked: ["s-1", "s-2"] } }).text).toBe("The branches of s-1 and s-2 are not on GitHub yet: the app has not checked them yet. It does so by itself on its next pass, then publishes them or asks a person first. Nobody has to do anything yet.");
    // Where the app's passes cannot tell what to check, it does not say the app does it by itself.
    const stuck = one({ publishing: { ...empty, cannotCheck: ["s-3"] } });
    expect(stuck.tone).toBe("attention");
    expect(stuck.text).toBe("The branch of s-3 is not on GitHub: the app cannot tell which version it would publish, so it cannot check it. An administrator needs to look at the branch.");
    expect(stuck.href).toBe("/projects/p-1/sessions/s-3");
    expect(stuck.text).not.toContain("by itself");
  });

  it("says completed work waits for a person's yes, links that question so it is found on any page, and puts what needs a person first", () => {
    const empty = { unchecked: [], cannotCheck: [], needsYes: [] };
    expect(one({ publishing: { ...empty, needsYes: [{ sessionId: "s-4", decisionId: "att-9" }] } })).toEqual({
      tone: "waiting",
      text: "The branch of s-4 waits for a person's yes before it is published on GitHub. A person has to answer the question about it.",
      href: "/dashboard?dec_q=att-9#decision-att-9"
    });
    // No question open about it (answered or closed without a yes that covers it): only "Push branch" asks again.
    const closed = one({ publishing: { ...empty, needsYes: [{ sessionId: "s-5" }] } });
    expect(closed).toEqual({
      tone: "attention",
      text: 'The branch of s-5 is not on GitHub: it holds something only a person decides before it is published, and no question about it is open. A person can press "Push branch" on its page to be asked again.',
      href: "/projects/p-1/sessions/s-5"
    });
    const order = texts(describeProject(facts({ publishing: { unchecked: ["s-1"], cannotCheck: ["s-3"], needsYes: [{ sessionId: "s-5" }, { sessionId: "s-4", decisionId: "att-9" }] } }), NOW));
    expect(order.map((text) => text.match(/(?:branch|branches) of (s-\d)/)![1])).toEqual(["s-4", "s-3", "s-5", "s-1"]);
    expect(describeNow([facts({ publishing: empty })], NOW).quiet).toBe(NOTHING_HAPPENS);
  });

  it("counts sessions that stopped mid-turn and sessions between turns", () => {
    expect(one({ interrupted: ["s-1"] }).text).toBe("s-1 stopped in the middle of its work and has not continued yet.");
    expect(one({ interrupted: ["s-1", "s-2"] }).text).toBe("s-1 and s-2 stopped in the middle of their work and have not continued yet.");
    expect(one({ betweenTurns: ["s-1606"] }).text).toBe("The agent in s-1606 is not working right now.");
    expect(one({ betweenTurns: ["s-1", "s-2", "s-3"] }).text).toBe("The agents in s-1, s-2 and s-3 are not working right now.");
    // Promises neither that the app continues them nor what comes next.
    for (const text of [one({ interrupted: ["s-1"] }).text, one({ betweenTurns: ["s-1"] }).text]) expect(text).not.toMatch(/continues|checked|answered next|will/);
  });

  it("names five sessions and counts the rest", () => {
    expect(one({ betweenTurns: ["s-1", "s-2", "s-3", "s-4", "s-5", "s-6", "s-7"] }).text).toBe("The agents in s-1, s-2, s-3, s-4, s-5 and 2 more are not working right now.");
  });

  it("counts plans waiting to be written and approved plans waiting to start, with the app's reason", () => {
    expect(one({ plansWaitingToBeWritten: 1 }).text).toBe("1 plan waits for its turn to be written.");
    expect(one({ startWaits: [{ reason: "All projects together are already running 4 of 4 sessions at once.", count: 2 }] })).toEqual({
      tone: "waiting",
      text: "2 approved plans wait to start.",
      quotes: [{ label: "Reason recorded", text: "All projects together are already running 4 of 4 sessions at once." }]
    });
    expect(one({ startWaits: [{ reason: "", count: 1 }] })).toEqual({ tone: "waiting", text: "1 approved plan waits to start." });
  });

  it("links plans to approve in Sessions, says whose approval, and links sessions in planning", () => {
    expect(one({ plansToApprove: 1, mayApprovePlans: true })).toEqual({ tone: "waiting", text: "1 plan waits for your approval in Sessions.", href: "/projects/p-1/sessions?status=approved" });
    expect(one({ plansToApprove: 3, mayApprovePlans: true }).text).toBe("3 plans wait for your approval in Sessions.");
    expect(one({ plansToApprove: 1 }).text).toBe("1 plan waits for a person's approval in Sessions.");
    expect(one({ unapprovedPlans: 1 })).toEqual({ tone: "waiting", text: "1 session is in planning: nobody has approved its plan yet.", href: "/projects/p-1/sessions?status=refining" });
    expect(one({ unapprovedPlans: 2 }).text).toBe("2 sessions are in planning: nobody has approved their plan yet.");
  });

  it("counts tasks by their own reason, and with a switch on says 'of them also' instead of counting them again (point 8)", () => {
    expect(one({ tasks: tasks({ ownDate: { count: 2, first: "2026-12-28T09:00:00.000Z" } }) }).text).toBe("2 tasks have a later start date; the earliest is 28 Dec 2026, 09:00 UTC.");
    expect(one({ tasks: tasks({ ownDate: { count: 1, first: "9999-12-31T00:00:00.000Z" } }) }).text).toBe("1 task has a later start date.");
    expect(one({ tasks: tasks({ declined: 1 }) }).text).toBe("1 task was turned down and does not start.");
    expect(one({ tasks: tasks({ blocked: 3 }) }).text).toBe("3 tasks wait for a person's answer before they start.");
    const held = describeProject(facts({ pause: { since: ago(1), reason: "" }, tasks: tasks({ switchHeld: 6, ownDate: { count: 1, first: "2026-12-28T09:00:00.000Z" }, declined: 2, blocked: 1 }) }), NOW);
    expect(texts(held)).toEqual([
      "New work is paused since 14:59 UTC (1 minute). 6 tasks wait. No task and no approved plan starts on its own until the pause ends. Work already under way carries on.",
      "1 of them also has a later start date; the earliest is 28 Dec 2026, 09:00 UTC.",
      "2 of them were also turned down.",
      "1 of them also waits for a person's answer before it starts."
    ]);
  });

  it("gives tasks that look done, playbook changes and tasks taken up by a plan their own lines, not 'queued' (point 8)", () => {
    expect(one({ tasks: tasks({ looksDone: 2 }) }).text).toBe("2 tasks look already done and wait for a person's answer.");
    expect(one({ tasks: tasks({ checkChanges: 1 }) }).text).toBe("1 proposed change to the regular checks is queued. It is handled apart from other tasks.");
    expect(one({ tasks: tasks({ taken: 3 }) }).text).toBe("3 tasks are marked as taken up by a plan or a session.");
    // With the hold on, they are not among the held tasks.
    const held = describeProject(facts({ hold: { since: ago(1), reason: "" }, tasks: tasks({ switchHeld: 4, taken: 1, looksDone: 1 }) }), NOW);
    expect(held[0]!.text).toContain("4 tasks wait.");
  });

  it("gives queued tasks that may start a line of their own, with what the last pass recorded (point 1)", () => {
    expect(one({ tasks: tasks({ free: 1 }) })).toEqual({ tone: "waiting", text: "1 task is queued and not on hold." });
    const line = one({ tasks: tasks({ free: 5, recorded: [{ title: "Fix the login page", reason: 'Its areas overlap with s-40 ("app/login").' }, { title: "B", reason: "No free slot: 4 of 4 sessions run." }] }) });
    expect(line.text).toBe("5 tasks are queued and not on hold.");
    expect(line.quotes).toEqual([
      { label: 'Reason recorded for "Fix the login page"', text: 'Its areas overlap with s-40 ("app/login").' },
      { label: 'Reason recorded for "B"', text: "No free slot: 4 of 4 sessions run." }
    ]);
    const four = one({ tasks: tasks({ free: 9, recorded: ["A", "B", "C", "D"].map((title) => ({ title, reason: "r" })) }) });
    expect(four.text).toBe("9 tasks are queued and not on hold. 1 more reason was recorded; see the project page.");
    expect(four.quotes).toHaveLength(3);
    expect(four.href).toBe("/projects/p-1");
    // Never quiet while tasks are queued.
    expect(describeNow([facts({ tasks: tasks({ free: 1 }) })], NOW).quiet).toBeUndefined();
  });

  it("counts runs waiting to start", () => {
    expect(one({ runs: [{ name: "Daily", status: "queued" }] }).text).toBe("1 review or check waits to start.");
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
    expect(describeNow([facts({ tasks: tasks() }), facts({ projectId: "p-2", projectName: "Other" })], NOW)).toEqual({ groups: [], quiet: NOTHING_HAPPENS });
    expect(describeNow([facts(), facts({ projectId: "p-2", readFailed: true, working: 3 })], NOW)).toEqual({
      groups: [{ projectId: "p-2", projectName: "Recursive Factory", lines: [{ tone: "attention", text: READ_FAILED }] }]
    });
  });

  it("keeps projects apart and leaves out those with nothing to show", () => {
    const panel = describeNow([facts({ working: 1 }), facts({ projectId: "p-2", projectName: "Other" }), facts({ projectId: "p-3", projectName: "Third", pause: { since: ago(1), reason: "" } })], NOW);
    expect(panel.groups.map((group) => [group.projectName, texts(group.lines)])).toEqual([
      ["Recursive Factory", ["Work is running in 1 session."]],
      ["Third", ["New work is paused since 14:59 UTC (1 minute). No task and no approved plan starts on its own until the pause ends. Work already under way carries on."]]
    ]);
  });

  it("says that the viewer has no project, rather than that nothing happens", () => {
    expect(describeNow([], NOW)).toEqual({ groups: [], quiet: NO_PROJECTS });
  });

  it("puts each project's own id in its links", () => {
    const panel = describeNow([facts({ projectId: "p two", merges: [merge({ sessionId: "s-1", since: ago(1), lastRecorded: ago(1) })], hold: { since: ago(1), reason: "" } })], NOW);
    expect(panel.groups[0]!.lines.map((line) => line.href)).toEqual(["/projects/p%20two/sessions/s-1", "/projects/p%20two/autonomy#hold-tasks"]);
  });
});

describe("the card's task line", () => {
  it("says on hold for held tasks and queued only for those that may start or are being planned", () => {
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

  it("says how long ago, and nothing for a time in the future or not a time", () => {
    expect(formatDuration(ago(0), NOW)).toBe("less than a minute");
    expect(formatDuration(ago(1), NOW)).toBe("1 minute");
    expect(formatDuration(ago(34), NOW)).toBe("34 minutes");
    expect(formatDuration(ago(60), NOW)).toBe("1 hour");
    expect(formatDuration(ago(125), NOW)).toBe("2 hours 5 minutes");
    expect(formatDuration(ago(60 * 24 * 3 + 5), NOW)).toBe("3 days");
    expect(formatDuration(ago(-5), NOW)).toBeUndefined();
    expect(formatDuration("soon", NOW)).toBeUndefined();
  });

  it("makes stored text one printable, redacted line", () => {
    expect(quoteStored("a\u0000b\r\n\tc\u202e")).toBe("ab c");
    expect(quoteStored("password: hunter22")).not.toContain("hunter22");
  });
});

describe("sessions being started (review 2, point 1)", () => {
  it("says a session is being started, and that it has taken unusually long after the limit", () => {
    expect(one({ starting: [{ sessionId: "s-5", since: ago(3) }] })).toEqual({ tone: "running", text: "s-5 is being started." });
    expect(one({ starting: [{ sessionId: "s-5", since: ago(3) }, { sessionId: "s-6" }] }).text).toBe("s-5 and s-6 are being started.");
    expect(one({ starting: [{ sessionId: "s-5", since: ago(START_QUIET_LIMIT_MS / 60_000) }] }).tone).toBe("running");
    expect(one({ starting: [{ sessionId: "s-5", since: ago(START_QUIET_LIMIT_MS / 60_000 + 1) }] })).toEqual({
      tone: "attention",
      text: "Starting s-5 has taken unusually long: the last sign of it is from 14:39 UTC, more than 20 minutes ago. It may have stopped."
    });
  });

  it("chose a limit above the longest step of a start", () => {
    // Installing the dependencies may take 10 minutes; fetching and adding the worktree have no limit of their own.
    expect(START_QUIET_LIMIT_MS).toBeGreaterThan(10 * 60_000);
  });
});

describe("looking back at finished sessions (review 2, point 2)", () => {
  it("says the app looks back while the job runs or waits, and does not claim it for a job left from before a restart", () => {
    expect(one({ reflections: { running: ["s-5"], queued: [], stale: [] } })).toEqual({ tone: "running", text: "The app is looking back at s-5 to find improvements." });
    expect(one({ reflections: { running: [], queued: ["s-5"], stale: [] } }).text).toBe("Looking back at s-5 to find improvements waits for its turn.");
    const stale = one({ reflections: { running: [], queued: [], stale: ["s-5"] } });
    expect(stale.text).toBe("Looking back at s-5 to find improvements is marked as unfinished, but it is not running or waiting in the app now.");
    expect(stale.text).not.toContain("is looking back");
  });
});

describe("plans and starts after a restart (review 2, points 4 and 5)", () => {
  it("says a saved plan with nothing running for it is not finished yet", () => {
    expect(one({ unfinishedPlans: ["s-5"] })).toEqual({ tone: "waiting", text: "The plan of s-5 is not finished yet." });
    expect(one({ unfinishedPlans: ["s-5", "s-6"] }).text).toBe("The plans of s-5 and s-6 are not finished yet.");
  });

  it("says a session sent back to its agent but not running needs a look", () => {
    expect(one({ sentBackIdle: ["s-5"] })).toEqual({ tone: "attention", text: "The finished work of s-5 was sent back to its agent, but the session is not running." });
  });

  it("says a pause stops only what starts on its own", () => {
    expect(one({ pause: { since: ago(1), reason: "" } }).text).toContain("No task and no approved plan starts on its own until the pause ends.");
  });

  it("counts tasks marked as in progress with no session recorded, and gives a member without the pipeline no wrong reason", () => {
    expect(one({ tasks: tasks({ lost: 2 }) }).text).toBe("2 tasks are marked as in progress, but no session is recorded for them.");
    expect(one({ tasks: tasks({ lost: 1 }) }).text).toBe("1 task is marked as in progress, but no session is recorded for it.");
    expect(one({ tasks: tasks({ visible: false, lost: 1 }) }).text).toBe("Tasks are marked as in progress, but no session is recorded for them.");
    // Neither waits for a later date or for a person.
    expect(one({ tasks: tasks({ visible: false, checkChanges: 2 }) }).text).toBe("Proposed changes to the regular checks are queued. They are handled apart from other tasks.");
    expect(texts(describeProject(facts({ tasks: tasks({ visible: false, lost: 1, checkChanges: 1 }) }), NOW)).join(" ")).not.toContain("later date");
  });
});

describe("Claude's usage limit (review 2, point 6)", () => {
  const recorded = [{ title: "A", reason: "No free slot." }];
  it("says when the app tries again, in place of older recorded reasons, for tasks and approved plans", () => {
    const lines = describeProject(
      facts({ usageLimit: { until: "2026-12-27T18:00:00.000Z" }, tasks: tasks({ free: 2, recorded }), startWaits: [{ reason: "Old reason", count: 1 }, { reason: "Other", count: 2 }] }),
      NOW
    );
    expect(lines).toEqual([
      { tone: "waiting", text: "Claude's usage limit is reached; the app tries again after 18:00 UTC." },
      { tone: "waiting", text: "2 tasks are queued and not on hold." },
      { tone: "waiting", text: "3 approved plans wait to start." }
    ]);
  });

  it("says of a limit it cannot read that the app cannot tell when it ends, keeps the recorded reasons, and says nothing of it when nothing waits to start", () => {
    // The dispatcher starts work then (`usageLimitedUntil` reports none), so the recorded reasons still hold.
    expect(describeProject(facts({ usageLimit: { unreadable: true }, tasks: tasks({ free: 1, recorded }), startWaits: [{ reason: "Waiting for a free session slot.", count: 1 }] }), NOW)).toEqual([
      { tone: "waiting", text: "Claude's usage limit is recorded, but the app cannot tell when it ends. New work still starts; only a few retries wait while it stays so." },
      { tone: "waiting", text: "1 task is queued and not on hold.", quotes: [{ label: 'Reason recorded for "A"', text: "No free slot." }] },
      { tone: "waiting", text: "1 approved plan waits to start.", quotes: [{ label: "Reason recorded", text: "Waiting for a free session slot." }] }
    ]);
    expect(describeProject(facts({ usageLimit: { until: "2026-12-27T18:00:00.000Z" } }), NOW)).toEqual([]);
    expect(describeProject(facts({ usageLimit: { unreadable: true } }), NOW)).toEqual([]);
  });
});

describe("what the second batch records (refused work, the day's question, main and the server's updates)", () => {
  it("says refused work is being taken out again, for how long, and that there is a task for an agent, with \"a person said no to\" only for a person's no and otherwise \"that was refused\"", () => {
    expect(texts(describeProject(facts({ takingOut: { undos: [{ sessionId: "s-12", since: ago(125), byPerson: true }, { sessionId: "s-13", byPerson: false }], appOwn: 0, other: 0 } }), NOW))).toEqual([
      "Work of s-12 that a person said no to is being taken out of the shared version again since 12:55 UTC (2 hours 5 minutes). No other finished work is added to the shared version until then. The app does this by itself; if something stops it, a notice on this page says so.",
      "Work of s-13 that was refused is being taken out of the shared version again. No other finished work is added to the shared version until then. The app does this by itself; if something stops it, a notice on this page says so."
    ]);
    expect(texts(describeProject(facts({ tasks: tasks({ undoTasks: [{ since: ago(30), byPerson: true }] }) }), NOW))).toEqual(["There is a task for an agent to take out a change a person said no to, since 14:30 UTC (30 minutes)."]);
    expect(texts(describeProject(facts({ tasks: tasks({ undoTasks: [{ since: ago(30), byPerson: false }] }) }), NOW))).toEqual(["There is a task for an agent to take out a change that was refused, since 14:30 UTC (30 minutes)."]);
    expect(texts(describeProject(facts({ tasks: tasks({ undoTasks: [{ since: ago(10), byPerson: true }, { since: ago(60 * 26), byPerson: true }] }) }), NOW))).toEqual([
      "There are 2 tasks for agents to take out changes a person said no to, the first since 26 Dec 2026, 13:00 UTC (1 day)."
    ]);
    expect(texts(describeProject(facts({ tasks: tasks({ undoTasks: [{ since: ago(10), byPerson: true }, { since: ago(20), byPerson: false }] }) }), NOW))).toEqual([
      "There are 2 tasks for agents to take out changes that were refused, the first since 14:40 UTC (20 minutes)."
    ]);
    // No count for a member who may not see the pipeline.
    expect(texts(describeProject(facts({ tasks: tasks({ visible: false, undoTasks: [{ since: ago(10), byPerson: true }, { since: ago(20), byPerson: true }] }) }), NOW))).toEqual([
      "There is at least one task for an agent to take out a change a person said no to, the first since 14:40 UTC (20 minutes)."
    ]);
    const many = Array.from({ length: 7 }, (_, index) => ({ sessionId: `s-${index}`, byPerson: index !== 6 }));
    expect(texts(describeProject(facts({ takingOut: { undos: many, appOwn: 0, other: 0 } }), NOW)).at(-1)).toBe("Work of 2 more sessions that was refused is being taken out again or waits for an answer. The app does this by itself; if something stops it, a notice on this page says so.");
  });

  it("says an undo the app asked for itself as its own notice does, and names undos without a session beside others", () => {
    expect(texts(describeProject(facts({ takingOut: { undos: [{ sessionId: "s-12", byPerson: true }], appOwn: 1, other: 2 } }), NOW))).toEqual([
      "Work of s-12 that a person said no to is being taken out of the shared version again. No other finished work is added to the shared version until then. The app does this by itself; if something stops it, a notice on this page says so.",
      "Work that must not go live is being taken out of the shared version again.",
      "2 changes that were refused are being taken out of the shared version again."
    ]);
    expect(one({ takingOut: { undos: [], appOwn: 0, other: 1 } }).text).toBe("A change that was refused is being taken out of the shared version again.");
  });

  it("says where a no being carried out stands, the person's answer first, that no other finished work is added meanwhile, and whether a person has to do anything", () => {
    const undo = (stage: NowUndoStage) => ({ takingOut: { undos: [{ sessionId: "s-12", since: ago(125), byPerson: true, stage }], appOwn: 0, other: 0 } });
    // The app takes it out, or its checks wait until a time, or until the next run where that time cannot be read.
    expect(one(undo({ kind: "app" }))).toEqual({ tone: "waiting", text: "Work of s-12 that a person said no to is being taken out of the shared version again since 12:55 UTC (2 hours 5 minutes). No other finished work is added to the shared version until then. The app does this by itself; if something stops it, a notice on this page says so." });
    expect(one(undo({ kind: "checks", at: "2026-12-27T16:00:00.000Z" })).text).toBe(
      "Work of s-12 that a person said no to is being taken out of the shared version again since 12:55 UTC (2 hours 5 minutes), but the project's checks did not pass on it or could not be run. The app tries again after 16:00 UTC. No other finished work is added to the shared version until the change is out. The app does this by itself; if something stops it, a notice on this page says so."
    );
    expect(one(undo({ kind: "checks" })).text).toContain("The app tries again at its next run.");
    // Never "Nobody has to do anything": a notice may ask somebody to act.
    expect(JSON.stringify(describeProject(facts(undo({ kind: "app" })), NOW))).not.toContain("Nobody has to do anything");
    // Its question is open: a person has to answer it, and the line links to it even on another page of the questions.
    expect(one(undo({ kind: "asked", decisionId: "dec-1" }))).toEqual({
      tone: "waiting",
      text: "Work of s-12 that a person said no to waits for a person's answer to the question about it. No other finished work is added to the shared version until then. A person has to answer that question.",
      href: "/dashboard?dec_q=dec-1#decision-dec-1"
    });
    // A person answered: saved, carried out at the next run.
    expect(one(undo({ kind: "answered" })).text).toBe("A person answered the question about the work of s-12 that a person said no to; the answer is saved, and the app carries it out at its next run. No other finished work is added to the shared version until then. The app does this by itself; if something stops it, a notice on this page says so.");
    expect(one(undo({ kind: "reask" })).text).toBe(
      "Work of s-12 that a person said no to waits for a person's answer: the answer to the question about it could not be used (only a person's answer counts), so the app asks a person again at its next run. No other finished work is added to the shared version until then."
    );
    // "Not now": blocked until a person answers otherwise; no day that could pass.
    const later = one(undo({ kind: "later" })).text;
    expect(later).toBe('Work of s-12 that a person said no to waits: a person answered "Not now" to the question about it, and the question comes back on a later day. No other finished work is added to the shared version until a person answers it otherwise or the change is out.');
    expect(later).not.toContain("tomorrow");
    // Past the named ones, a person's question is pointed to.
    const many = Array.from({ length: 7 }, (_, index) => ({ sessionId: `s-${index}`, byPerson: true, stage: index === 6 ? ({ kind: "asked", decisionId: "dec-6" } as const) : undefined }));
    expect(describeProject(facts({ takingOut: { undos: many, appOwn: 0, other: 0 } }), NOW).at(-1)).toEqual({
      tone: "waiting",
      text: 'Work of 2 more sessions that a person said no to is being taken out again or waits for an answer. 1 of them waits for a person\'s answer in "Needs your decision" below.',
      href: "#decisions"
    });
    // "Not now" and an answer that could not be used need a person too: never "The app does this by itself" (the review of 7e3b8320).
    for (const kind of ["later", "reask"] as const) {
      const waiting = Array.from({ length: 7 }, (_, index) => ({ sessionId: `s-${index}`, byPerson: true, stage: index >= 5 ? ({ kind } as const) : undefined }));
      const line = describeProject(facts({ takingOut: { undos: waiting, appOwn: 0, other: 0 } }), NOW).at(-1)!;
      expect(line, kind).toEqual({ tone: "waiting", text: 'Work of 2 more sessions that a person said no to is being taken out again or waits for an answer. All of it waits for a person\'s answer in "Needs your decision" below.', href: "#decisions" });
      expect(line.text, kind).not.toContain("by itself");
    }
  });

  it("does not say that nothing takes refused work out while a no's undo is under way", () => {
    const stopped = { phase: "refused" as const, at: ago(30), reason: "the shared branch of finished work holds work a person said no to, and nothing is under way to take it out", nothingTakesItOut: true as const, noticeId: "att-1" };
    const lines = describeProject(facts({ mainMove: stopped, takingOut: { undos: [{ sessionId: "s-12", byPerson: true }], appOwn: 0, other: 0 } }), NOW);
    expect(JSON.stringify(lines)).not.toContain("nothing is under way");
    expect(lines.at(-1)).toEqual({ tone: "attention", text: "Finished work did not go to the main branch: the app stopped at 14:30 UTC and left a notice that says why.", href: "/dashboard?att_q=att-1#attention" });
  });

  it("names the checks of an undo running now as such", () => {
    expect(one({ checks: [{ projectId: "p", check: "tests", of: "undo", since: ago(3) }] }).text).toBe("The app is running the tests on taking out work that was refused since 14:57 UTC (3 minutes).");
  });

  it("says a move of main was cut off, waits with its recorded reason, could not be checked, or stopped, linking the stop to its notice", () => {
    // The push runs in one go and records its outcome at once: "pushing" is read only after it was cut off.
    expect(one({ mainMove: { phase: "pushing", at: ago(2) } })).toEqual({
      tone: "attention",
      text: "Putting finished work on the main branch started at 14:58 UTC, and nothing has been recorded about it since. It may have stopped; the app tries again within about an hour."
    });
    expect(one({ mainMove: { phase: "waiting", at: ago(5), reason: "the tests on GitHub have not passed yet for the newest work" } })).toEqual({
      tone: "waiting",
      text: "Finished work has not gone to the main branch yet. The app recorded why at 14:55 UTC, and looks again about once an hour.",
      quotes: [{ label: "Reason recorded", text: "the tests on GitHub have not passed yet for the newest work" }]
    });
    expect(one({ mainMove: { phase: "waiting", at: ago(5), reason: "no GitHub connection for the project's organisation", notChecked: true } })).toEqual({
      tone: "waiting",
      text: "The app could not check whether finished work can go to the main branch. It recorded why at 14:55 UTC, and looks again about once an hour.",
      quotes: [{ label: "Reason recorded", text: "no GitHub connection for the project's organisation" }]
    });
    expect(one({ mainMove: { phase: "refused", at: ago(5), reason: "GitHub did not accept the change", noticeId: "ai-7" } })).toEqual({
      tone: "attention",
      text: "Finished work did not go to the main branch: the app stopped at 14:55 UTC and left a notice that says why.",
      href: "/dashboard?att_q=ai-7#attention",
      quotes: [{ label: "Reason recorded", text: "GitHub did not accept the change" }]
    });
    expect(one({ mainMove: { phase: "refused", at: ago(5), nothingTakesItOut: true, noticeId: "ai-7" } })).toEqual({
      tone: "attention",
      text: "Finished work does not go to the main branch: the shared version holds work that was kept out before, and nothing is under way to take it out. The operator has to take it out before anything after it goes there. The app stopped at 14:55 UTC.",
      href: "/dashboard?att_q=ai-7#attention"
    });
  });

  it("says which finished work waits for a yes in the day's question, which an owner or the app still looks at, which no answer lets in, whose answer is still to be carried out, and which waits behind it", () => {
    const held = (patch: Partial<NonNullable<ProjectNowFacts["heldForDay"]>>) => ({ heldForDay: { yes: [], unchecked: [], refused: [], ...patch } });
    expect(one(held({ yes: ["s-1", "s-2"], firstSince: ago(60 * 30) }))).toEqual({
      tone: "waiting",
      text: "The finished work of s-1 and s-2 waits for a person's yes in the day's question before they are added to the shared version, the first held since 26 Dec 2026, 09:00 UTC (1 day).",
      href: "#decisions"
    });
    expect(one(held({ yes: ["s-1"] })).text).toBe("The finished work of s-1 waits for a person's yes in the day's question before it is added to the shared version.");
    expect(one(held({ ownersWaiting: ["s-7"] })).text).toBe("The finished work of s-7 is held for a person's yes, but an owner could not look at it yet and tries again first.");
    expect(one(held({ retrying: ["s-8"] })).text).toBe("The finished work of s-8 is held because the app could not check everything about it. The app tries to check it again by itself.");
    expect(one(held({ unchecked: ["s-3"] })).text).toBe(
      "The finished work of s-3 is held because the app could not check everything about it, even after trying again. The app looks at it again by itself, less often each time and then about once a day. The day's question asks about it, but no answer there lets it in."
    );
    expect(one(held({ refused: ["s-4", "s-5"] })).text).toBe(
      "The finished work of s-4 and s-5 contains work a person said no to, so they are held. The day's question asks about them, but no answer there lets them in."
    );
    expect(one(held({ keptBefore: ["s-4"] })).text).toBe("The finished work of s-4 contains work that was kept out before, so it is held. The day's question asks about it, but no answer there lets it in.");
    expect(one(held({ answered: ["s-9"] })).text).toBe("The answer to the day's question about the finished work of s-9 is still to be carried out. The app tries again by itself.");
    expect(one({ waitsBehind: [{ sessionId: "s-2", waiting: ["s-6"] }] }).text).toBe("The finished work of s-6 is not added yet: it contains work of s-2 that still waits itself.");
  });

  it("says there is a task to do kept-out work again without the refused part while that task is open, and nothing about who chose", () => {
    expect(one({ keptOut: 1, keptOutRedone: 1 }).text).toBe("1 piece of finished work is kept out of the shared version until a person accepts it as finished again. There is a task to do it again without the part that was refused.");
    expect(one({ keptOut: 2, keptOutRedone: 2 }).text).toBe(
      "2 pieces of finished work are kept out of the shared version until a person accepts them as finished again. There are tasks to do them again without the parts that were refused."
    );
    expect(one({ keptOut: 2, keptOutRedone: 1 }).text).toBe(
      "2 pieces of finished work are kept out of the shared version until a person accepts them as finished again. For 1 of them there is a task to do it again without the part that was refused."
    );
    expect(one({ keptOut: 3, keptOutRedone: 2 }).text).toBe(
      "3 pieces of finished work are kept out of the shared version until a person accepts them as finished again. For 2 of them there are tasks to do them again without the parts that were refused."
    );
    expect(one({ keptOut: 1 }).text).toBe("1 piece of finished work is kept out of the shared version until a person accepts it as finished again.");
  });

  it("says the server is updating the app, has asked the app to start nothing new without promising an end, has updates switched off, cannot update by itself, or has stopped reporting", () => {
    expect(one({ serverUpdate: { updater: { state: "updating", at: ago(3) } } })).toEqual({ tone: "running", text: "The server is updating the app now. Its last step was recorded at 14:57 UTC." });
    expect(one({ serverUpdate: { quiesced: true } })).toEqual({
      tone: "waiting",
      text: "The server has asked the app to start nothing new so that it can update the app: no plan, session, review, check or workflow step starts, and no finished work is added to the shared version. Work already under way carries on; a person can still write to an agent, and investigations still start."
    });
    expect(one({ serverUpdate: { updater: { state: "switched_off", at: ago(3) } } })).toEqual({
      tone: "waiting",
      text: "Automatic updates of the app are switched off on the server, so it is not updated by itself.",
      href: "/projects/p-1"
    });
    expect(one({ serverUpdate: { updater: { state: "needs_person", at: ago(3) } } })).toEqual({
      tone: "attention",
      text: "The server does not update the app by itself now, and only a person can change that. The Server Updates part of this project's page says why.",
      href: "/projects/p-1"
    });
    expect(one({ serverUpdate: { updater: { state: "stale", at: ago(120) } } }).text).toBe("The server has not reported on updates since 13:00 UTC, so its automatic updates may have stopped.");
    expect(describeProject(facts({ serverUpdate: {} }), NOW)).toEqual([]);
  });
});
