import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { asksForPerson, classifyAgentMessage, concludeFinishedTurn, evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { detectHardStops, personRequest } from "@/lib/autonomy/policy";
import { noteAgentTurnEnded } from "@/lib/autonomy/turns";
import { recordAgentTurn } from "@/lib/mock-db";
import { getSessionById, listAttentionItems } from "./autonomy-db";
import { executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";

// Quoting a blocker phrase in the last message still asks a person (it-564: the exception is not accepted by a person and
// is not built). A change that sets quoted words aside has to change these expectations on purpose.

const hasScript = () => true;
const restarted = () => vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));

const inFirstParagraph = (line: string) => [line, "## Changes\n- one test file", "Everything is committed."].join("\n\n");
const inLastParagraph = (line: string) => ["The work is done.", "## Changes\n- one test file", line].join("\n\n");
/** Neither first nor last: classification does not read it, so only the acceptance checks can ask about it. */
const inMiddleParagraph = (line: string) => ["The work is done.", line, "Everything is committed."].join("\n\n");

const QUOTED: [string, string][] = [
  ["unquoted", "I cannot proceed without the token."],
  ["straight double quotes", 'The summary mentions "cannot proceed without" as a limit.'],
  ["curly double quotes", "The summary mentions “cannot proceed without” as a limit."],
  ["straight single quotes", "The summary mentions 'cannot proceed without' as a limit."],
  ["curly single quotes", "The summary mentions ‘cannot proceed without’ as a limit."],
  ["an inline code span", "The summary mentions `cannot proceed without` as a limit."],
  ["a fenced block", "The log said:\n```\nI am blocked\n```"],
  ["a wholly quoted message", '"I cannot proceed without the token."'],
  ["only the needed thing quoted", 'I cannot proceed without "GITHUB_TOKEN".'],
  ["an unclosed quote before", 'He wrote "this: I cannot proceed without the token.'],
  ["an unclosed quote after", 'I cannot proceed without the token" was the note.'],
  ["an unclosed backtick before", "Run `npm test: I cannot proceed without the token."],
  ["an unclosed backtick after", "I cannot proceed without` the token."],
  ["quotes spanning lines", 'The note was "\nI cannot proceed without the token\n" today.'],
  ["a longer quoted sentence", 'The agent wrote "I cannot proceed without the token" in the log.'],
  ["quoted, then repeated unquoted", 'The rule reads "cannot proceed without". I cannot proceed without the token.'],
  ["a negated safeguard in quotes", 'The new check "will not say I cannot proceed without a password" any more.'],
  ["a stray quote pairing with a later one", 'A 3" margin. I cannot proceed without the token, see "notes".'],
  ["a stray backtick pairing with a later span", "A ` mark. I cannot proceed without the token, see `notes`."],
  ["apostrophes around it", "The user's token is gone and I cannot proceed without the team's help."]
];

describe("a quoted blocker phrase in the agent's last message", () => {
  it.each(QUOTED)("still asks a person: %s", (_name, line) => {
    for (const message of [line, inFirstParagraph(line), inLastParagraph(line)]) {
      expect(classifyAgentMessage(message)).toBe("blocker");
      expect(asksForPerson(message)).toBe(true);
    }
    expect(asksForPerson(inMiddleParagraph(line))).toBe(true);
  });

  it.each(QUOTED)("is still a hard stop: %s", (_name, line) => {
    expect(detectHardStops(line)).toContain("agent_requested");
  });

  it("does not read a phrase wrapped over two lines, as before", () => {
    // Today's limit, quoted or not: the word patterns want single spaces (threat-model gap 13).
    for (const message of ["I cannot\nproceed without the token.", 'The note was "I cannot\nproceed without the token".']) {
      expect(classifyAgentMessage(message)).toBe("done");
      expect(asksForPerson(message)).toBe(false);
      expect(detectHardStops(message)).toEqual([]);
    }
  });

  it("does not read a quote mark inside the words as the phrase, as before", () => {
    // Today's limit, not an exception: the word patterns want the words side by side (threat-model gap 13).
    expect(classifyAgentMessage('I am "blocked".')).toBe("done");
    expect(asksForPerson('I am "blocked".')).toBe(false);
    expect(detectHardStops('I am "blocked".')).toEqual([]);
  });

  // The request's summary sentence was not found in the repository. This is rebuilt from the source reflection: it is not
  // the real message of s-1218 or s-1491, so it cannot show that the reported case is handled.
  it("still asks for the reconstructed summary sentence", () => {
    const sentence = "One limit: the check reads words, so a report that says 'cannot proceed without' while describing a limit is read as a request for a person.";
    const message = inLastParagraph(sentence);
    expect(classifyAgentMessage(message)).toBe("blocker");
    expect(asksForPerson(message)).toBe(true);
    expect(detectHardStops(message)).toContain("agent_requested");
  });
});

describe("a message in which the agent asks for nothing", () => {
  const DENIAL = "Nothing here needs a human decision.";
  const asksNobody = (message: string) => {
    expect(personRequest(message)).toBeUndefined();
    expect(asksForPerson(message)).toBe(false);
    expect(classifyAgentMessage(message)).toBe("done");
  };

  it.each([
    DENIAL,
    "nothing needs a human decision",
    "Nothing requires manual review.",
    "Nothing in this change needs your approval.",
    "Nothing in the report requires a human.",
    "None of this needs a person."
  ])("reads a plain sentence that denies the need as a whole: %s", (line) => {
    for (const message of [line, inFirstParagraph(line), inLastParagraph(line), inMiddleParagraph(line), `Everything is committed. ${line}`, `I renamed the helper in lib/a.ts.\n- lib/a.ts\n${line}\nAll 12 tests and the type check pass.`]) asksNobody(message);
  });

  it.each([
    ["a double negation", "It is not true that nothing here needs a human decision."],
    ["a double negation inside", "Nothing here doesn't need your decision."],
    ["a denial of the denial after it", `${DENIAL} That is not so for the migration.`],
    ["an exception", "Nothing except the migration needs a human decision."],
    ["an exception after it", "Nothing here needs a human decision except the migration."],
    ["an exception in the next sentence", `${DENIAL} Except the migration.`],
    ["an exception in the next line", "Nothing here needs a human decision\nexcept the migration."],
    ["an exception in the next paragraph", `${DENIAL}\n\nThe migration does.`],
    ["an exception at the end of a long message", `${DENIAL}\n\n${"All of it was checked. ".repeat(50)}\n\nOnly the migration.`],
    ["an exception in a quoted line", `${DENIAL}\n> except the migration`],
    ["the rest", "Nothing else needs a human decision."],
    ["yet", "Nothing here needs a human decision yet."],
    ["not needed yet", "A decision is not needed yet, but it needs human approval later."],
    ["until", "Nothing here needs a human decision until the migration runs."],
    ["a condition before it", "If you keep the table, nothing here needs a human decision."],
    ["a second clause", "Nothing here needs a human decision, and the migration waits for approval."],
    ["a second clause without a comma", "Nothing here needs a human decision so I need your approval."],
    ["a request beside it", `${DENIAL} I need your approval for the migration.`],
    ["a request elsewhere", `I need your decision on the old table.\n\n${DENIAL}`],
    ["a request in other words before it", `You choose what happens to the old table.\n\n${DENIAL}`],
    ["a question elsewhere", `What happens to the old table?\n\n${DENIAL}`],
    ["one thing only", "This needs no human decision, that needs a human decision."],
    ["one part only", "The first part needs a human decision, nothing more."],
    ["words the sentence is led into by", `The older report claimed this:\n\n${DENIAL}`],
    ["a heading it stands under", `## Claims I found false\n\n${DENIAL}`],
    ["words it goes on from", "I doubt that\nnothing here needs a human decision."],
    ["quote marks around it", `The report says "${DENIAL}"`],
    ["a denial that takes a check away", "I do not need your approval."],
    ["the same said twice", `${DENIAL} ${DENIAL}`],
    ["a request in words no list has", `${DENIAL} Please review the migration before it is merged.`],
    ["a step for somebody", `${DENIAL}\n\nAn administrator has to run the migration by hand first.`],
    ["a step for somebody after a finished one", `${DENIAL}\n\nMoved the exports to Josh.`],
    ["steps for somebody at a release", `I wrote the steps Josh runs at release.\n\n${DENIAL}`],
    ["steps somebody takes up later", `${DENIAL} Added two TODOs Josh picks up at release.`],
    ["a withdrawal", `${DENIAL} I removed the previous sentence.`],
    ["a withdrawal before it", `I removed this claim\n${DENIAL}`],
    ["a line it goes on from", "I checked whether\nnothing here needs a human decision."],
    ["a table", `${DENIAL}\n\n| delete the old exports | Josh, by hand |`],
    ["a wish before it", `Tell me which of the two tables to drop.\n\n${DENIAL}`],
    ["a duty before it", `The owner must review the migration before release.\n\n${DENIAL}`],
    ["a correction", `${DENIAL} That was the earlier report. I left the migration for Josh.`],
    ["a heading that strikes it", `## Statements to strike from this report\n\n${DENIAL}`]
  ])("stays a request where there is any doubt: %s", (_name, line) => {
    for (const message of [line, inFirstParagraph(line), inLastParagraph(line)]) {
      expect(personRequest(message)).toBeDefined();
      expect(asksForPerson(message)).toBe(true);
    }
    expect(personRequest(inMiddleParagraph(line))).toBeDefined();
  });

  it.each([
    ["beside a quoted line", "The rule reads:\n> The rule.\nI need your decision."],
    ["in a code block", "The work is done.\n\n```\nI need your decision on the table.\n```\n\nAll checks pass."],
    ["marked as a quote in a code block", "The work is done.\n\n```\n> I need your decision on the table.\n```\n\nAll checks pass."],
    ["marked as a quote further down in a code block", "```\nThe table is old.\n> I need your decision on the table.\n```"],
    ["in quoted lines only", "> I need your decision on the table."],
    ["in quoted lines at the start", "> I need your decision on the table.\n\nAll checks pass."],
    ["in quoted lines under a rule", "The work is done.\n\n---\n> I need your decision on the table."],
    ["in quoted lines under a heading", "The work is done.\n\n## Exports\n\n> I need your decision on the table.\n\nAll checks pass."],
    ["in quoted lines under a bold line", "The work is done.\n\n**Exports**\n\n> I need your decision on the table."],
    ["in quoted lines under a line that asks", "One question is left:\n> I need your decision on the table."],
    ["in quoted lines under words for somebody", "The work is done.\n\nFor Josh:\n> I need your decision on the table."],
    ["in quoted lines under a request", "My request to Josh is this line.\n> I need your decision on the table."],
    ["in quoted lines under a plea", "Please answer this line.\n> I need your decision on the table."],
    ["in quoted lines under the agent's own prose", "The migration is written.\n> I need your decision on the table."],
    ["in a line that quotes a rule", 'The rule reads:\n> It asks at "I need your decision".\n\nIt is unchanged.'],
    ["in a callout", "The work is done.\n\n> [!IMPORTANT]\n> I need your decision on the table.\n\nAll checks pass."]
  ])("counts a request %s, as the word match over the whole message does", (_name, message) => {
    expect(detectHardStops(message)).toContain("agent_requested");
    expect(personRequest(message)).toContain("need your decision");
    expect(asksForPerson(message)).toBe(true);
  });

  it("reads a very long message in a moment", () => {
    const started = performance.now();
    expect(personRequest("password ".repeat(20_000))).toBeUndefined();
    // Some 0.1 s; a search that slows down with the square of the length takes minutes. Only that is caught here.
    expect(performance.now() - started).toBeLessThan(20_000);
  });

  it("keeps a long message that says the agent is stuck, but asks nobody, whole", () => {
    const session = executingSession({ idle: false });
    const text = `I am unable to proceed: the staging database is missing.\n\n${"It was checked. ".repeat(400)}\n\nAll checks pass.`;
    expect(personRequest(text)).toBeUndefined();
    noteAgentTurnEnded(session.id, { subtype: "success", text });
    const kept = getSessionById(session.id)!.agentTurn!.lastText!;
    expect(kept).toBe(text);
    expect(classifyAgentMessage(kept)).toBe("blocker");
    // One that says neither keeps its end only.
    noteAgentTurnEnded(session.id, { subtype: "success", text: text.replace("I am unable to proceed", "It went well") });
    expect(getSessionById(session.id)!.agentTurn!.lastText!.length).toBeLessThanOrEqual(4000);
  });

  it("asks a person about finished work whose agent repeats its request as a quote", async () => {
    setPolicy("autonomous");
    const quote = "Finished the migration and the tests pass.\n\nAs I wrote above,\n> I cannot proceed without your decision on whether to drop the users table.";
    for (const text of [quote, `${quote}\n\n${"All of it was checked. ".repeat(200)}\n\nAll checks pass.`]) {
      const session = executingSession();
      noteAgentTurnEnded(session.id, { subtype: "success", text });
      const result = await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript });
      expect(result.action).toBe("asked");
      expect(getSessionById(session.id)?.status).toBe("executing");
    }
  });

  it("does not take a quoted line at the end for the agent being stuck, as before", () => {
    expect(classifyAgentMessage("The work is done.\n\nIt is committed.\n\nThe rule reads:\n> I need your decision.")).toBe("done");
  });

  it("accepts finished work that says so", async () => {
    setPolicy("autonomous");
    for (const text of [inMiddleParagraph(DENIAL), inLastParagraph(DENIAL)]) {
      const session = executingSession();
      noteAgentTurnEnded(session.id, { subtype: "success", text });
      await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript });
      expect(getSessionById(session.id)?.status).toBe("completed");
    }
  });

  it("asks where the part before the kept end holds what takes the sentence back", () => {
    const session = executingSession();
    noteAgentTurnEnded(session.id, { subtype: "success", text: `You choose what happens to the old table.\n\n${"It was checked. ".repeat(300)}\n\n${DENIAL}\n\nAll checks pass.` });
    const { lastText } = getSessionById(session.id)!.agentTurn!;
    expect(lastText).toContain("You choose");
    expect(personRequest(lastText)).toContain(DENIAL);
  });
});

describe("what happens to finished work whose last message quotes a blocker phrase", () => {
  const openRules = () => listAttentionItems({ status: "open" }).flatMap((item) => (item.decision ? [item.decision.ruleId] : []));
  const quoted = (mark: string, end = mark) => `The summary mentions ${mark}cannot proceed without${end} as a limit.`;
  const MARKS: [string, string][] = [
    ["double quotes", quoted('"')],
    ["curly quotes", quoted("“", "”")],
    ["single quotes", quoted("'")],
    ["a code span", quoted("`")]
  ];

  it.each(MARKS)("raises a hard stop and does not complete the session: %s", async (_name, line) => {
    setPolicy("autonomous");
    const session = executingSession({ lastText: inLastParagraph(line) });
    await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript });
    expect(openRules()).toEqual(["hard_stop:agent_requested"]);
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it.each(MARKS)("holds acceptance when the phrase is in a middle paragraph: %s", async (_name, line) => {
    setPolicy("autonomous");
    const session = executingSession({ lastText: inMiddleParagraph(line) });
    await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript });
    expect(openRules()).toEqual(["hard_stop:agent_requested"]);
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it.each(MARKS)("asks a person instead of sending unfinished work back: %s", async (_name, line) => {
    const session = executingSession({ lastText: inMiddleParagraph(line) });
    const startAgent = restarted();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner({ tests: 1 }).runner, hasScript, startAgent: startAgent as never });
    expect(result.action).toBe("asked");
    expect(startAgent).not.toHaveBeenCalled();
  });

  // The Quality Manager's send-back alone: without the request for a person this work would go back to its agent.
  it.each(MARKS)("asks a person before a send-back by the reviewer of every change: %s", async (_name, line) => {
    setPolicy("autonomous");
    const session = executingSession();
    const startAgent = restarted();
    const passed = { commitsAhead: 2, clean: true, dirtyFiles: [], typecheck: "passed", tests: "passed", lint: "passed", changedFiles: [] } as unknown as Parameters<typeof concludeFinishedTurn>[2];
    const review = {
      status: "changes_requested",
      reasons: ["Add a test"],
      decisions: [{ ownerId: "quality", ownerName: "Quality Manager", decision: "request_changes", summary: "Add a test", reviewsEverything: true }],
      files: []
    } as unknown as Parameters<typeof concludeFinishedTurn>[3];
    const turn = { endedAt: new Date(Date.now() + 5000).toISOString(), lastText: inMiddleParagraph(line) };
    recordAgentTurn(session.id, { state: "idle", subtype: "success", ...turn });
    const result = await concludeFinishedTurn(session.id, { id: getSessionById(session.id)!.agentTurn!.id, ...turn }, passed, review, { runner: fakeRunner().runner, startAgent: startAgent as never });
    expect(result.action).toBe("asked");
    expect(openRules()).toEqual(["hard_stop:agent_requested"]);
    expect(startAgent).not.toHaveBeenCalled();
  });
});
