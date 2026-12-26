import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { asksForPerson, classifyAgentMessage, concludeFinishedTurn, evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { detectHardStops } from "@/lib/autonomy/policy";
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
