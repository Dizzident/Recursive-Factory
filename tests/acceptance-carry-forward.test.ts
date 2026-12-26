import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
const agentStart = vi.hoisted(() => vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false })));
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: agentStart }));

import { MAX_DELTA_CHARS, acceptanceCarry, compareWithAcceptance, latestAcceptance, refusalToCarry, stillAt, verifiedIntegrationTip } from "@/lib/autonomy/acceptance-carry";
import { answerDecision } from "@/lib/autonomy/decisions";
import { checkFinishedTurn, concludeFinishedTurn, defaultCheckoutRunner, evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { clearFailures } from "@/lib/autonomy/guards";
import { carriedAcceptanceDigestLines, recordCarriedAcceptance } from "@/lib/autonomy/skipped-questions";
import { describeRule } from "@/lib/autonomy/labels";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { runDecisionContinuation } from "@/lib/autonomy/continuations";
import { OWNER_TEMPLATES, QUALITY_MANAGER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import { runIntegration, enqueueIntegration } from "@/lib/integration";
import { checkTimeoutKey,
  answerDecisionItem,
  carriedDigestKey,
  createPlaybook,
  createSession,
  deleteProjectWithOptions,
  getSessionById,
  getSystemSettings,
  installOwnerTemplatesForProject,
  integrationHeadKey,
  listAttentionItems,
  listAutopilotAudit,
  listPlaybooks,
  patchSession,
  readMetadataValue,
  recordAgentTurn,
  setDecisionOutcome,
  setProjectMaxParallelSessions,
  setSessionPlan,
  transitionSessionStatus,
  writeMetadataValue
} from "@/lib/mock-db";
import { applyPlaybookReport } from "@/lib/playbooks/output";
import { parseVerdict } from "@/lib/playbooks/owner-run";
import { reviewFinishedWork } from "@/lib/playbooks/owner-review";
import { VERDICT_SCHEMA } from "@/lib/playbooks/verdict-schema";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import type { Playbook, PlaybookReport, PlaybookRun, Session } from "@/lib/types";
import { PROJECT, clearBusyProject, clearQueuedTasks, setPolicy } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

/** As shipped; the tests below switch carrying on. */
const SHIPPED = acceptanceCarry.enabled;

const repo = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");

// As root (CI) the app runs git as the project's user, so the fixtures belong to that user.
const AS_ROOT = process.getuid?.() === 0;

function asProjectUser() {
  if (!AS_ROOT) return {};
  const { uid, gid, homeDir } = ensureProjectUnixIdentity(PROJECT);
  return { uid, gid, env: { ...process.env, HOME: homeDir } };
}

function handOver() {
  if (!AS_ROOT) return;
  const { uid, gid } = ensureProjectUnixIdentity(PROJECT);
  const folder = join(getSystemSettings().sourceCodeRoot, PROJECT);
  if (existsSync(folder)) execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, folder]);
}

function git(...args: string[]) {
  handOver();
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd: repo(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...asProjectUser() }).trim();
}

function write(file: string, content: string) {
  mkdirSync(dirname(join(repo(), file)), { recursive: true });
  writeFileSync(join(repo(), file), content);
}

const read = (file: string) => readFileSync(join(repo(), file), "utf8");

function commit(files: Record<string, string>, message = "change") {
  for (const [file, content] of Object.entries(files)) write(file, content);
  git("add", "-A");
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}

const GATE = "lib/autonomy/dispatcher.ts";
/** An unprotected file: only work without protected files can be carried. */
const CODE = "lib/util.ts";
const LOG = "docs/security/change-log.md";
const TM = "docs/security/threat-model.md";
const SCHEMA = "lib/mock-db.ts";
const BRANCH = "rf/session-a";

const GATE_BASE = "export const one = 1;\nexport const two = 2;\nexport const three = 3;\n";
const MODEL = "# Threats\n\n1. **First gap.** Text.\n\nMiddle.\n\nMore.\n\nEnd of list.\n";
const schema = (version: number) => `export const CURRENT_DATA_SCHEMA_VERSION = "${version}";\n\n\n\nexport const other = 1;\n`;

/** main, rf/integration (recorded as the app's last merge) and the session's branch, checked out. */
function setupRepo() {
  mkdirSync(repo(), { recursive: true });
  writeDefaultGitIdentity(ensureProjectUnixIdentity(PROJECT));
  git("init", "-q", "-b", "main");
  commit(
    {
      "package.json": JSON.stringify({ scripts: { typecheck: "x", test: "y" } }),
      ".gitattributes": `${LOG} merge=union\n`,
      [GATE]: GATE_BASE,
      [LOG]: "# Log\n\n- 2026-01-01, s-0: start.\n",
      [TM]: MODEL,
      [SCHEMA]: schema(26),
      [CODE]: GATE_BASE,
      "lib/other.ts": "export const o = 1;\n",
      "docs/decisions/0001-first.md": "# 0001. First\n"
    },
    "base"
  );
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("branch", "rf/integration");
  writeMetadataValue(integrationHeadKey(PROJECT), git("rev-parse", "rf/integration"));
  git("checkout", "-q", "-b", BRANCH);
}

/** Commits on rf/integration, as an accepted merge of other work: the app's record moves with it. */
function integrationMoves(files: Record<string, string>) {
  git("checkout", "-q", "rf/integration");
  const tip = commit(files, "other work");
  writeMetadataValue(integrationHeadKey(PROJECT), tip);
  git("checkout", "-q", BRANCH);
  return tip;
}

const mergeIntegration = () => git("merge", "-q", "--no-edit", "rf/integration");

/** Real git; the checks always pass. */
const runner: CheckoutRunner = async (input) =>
  input.command === "npm" ? { status: 0, stdout: "", stderr: "", timedOut: false } : defaultCheckoutRunner(input);

function newSession(): Session {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the work" });
  setSessionPlan(session.id, "Steps:\n1. Do it");
  patchSession(session.id, { branchName: BRANCH });
  transitionSessionStatus(session.id, "executing");
  return getSessionById(session.id)!;
}

type Verdict = Record<string, unknown>;
const whoIs = (input: ClaudeOneShotInput) => {
  const prompt = input.systemPrompt ?? "";
  return prompt.includes("you are the adversary of every change") ? "Quality Manager" : prompt.includes("docs/security/") ? "Security" : "Architect";
};
const fine = [{ file: LOG, verdict: "does_not_weaken", reason: "It records." }];
const APPROVE = { decision: "approve", summary: "Fine.", weakeningVerdicts: fine };
const unchanged = { ...APPROVE, sinceAcceptance: { verdict: "no_new_weakening", reason: "Only tests changed." } };
const ESCALATE = { decision: "escalate", summary: "A person should look.", recommendation: "Look." };

interface Options {
  security?: Verdict;
  architect?: Verdict;
  quality?: Verdict;
  lastText?: string;
  runner?: CheckoutRunner;
  seen?: ClaudeOneShotInput[];
}

let turns = 0;

/** One finished turn of the session, evaluated with real git. */
async function turn(session: Session, options: Options = {}) {
  turns += 1;
  recordAgentTurn(session.id, { state: "idle", endedAt: new Date(Date.UTC(2030, 0, 1, 0, 0, turns)).toISOString(), subtype: "success", lastText: options.lastText ?? "All done." });
  const oneShot = async (input: ClaudeOneShotInput) => {
    options.seen?.push(input);
    const who = whoIs(input);
    const verdict = who === "Security" ? (options.security ?? unchanged) : ((who === "Architect" ? options.architect : options.quality) ?? { decision: "approve", summary: "Fine." });
    return { ok: true as const, text: JSON.stringify(verdict), costUsd: 0.01 };
  };
  handOver();
  return evaluateFinishedSession(session.id, { runner: options.runner ?? runner, hasScript: () => true, owner: { oneShot, repoRoot: "/nonexistent" }, startAgent: agentStart as never, gitMode: "real" });
}

const openDecision = (session: Session) => listAttentionItems({ status: "open" }).find((item) => item.decision?.action.type === "accept_work" && item.decision.action.sessionId === session.id);

async function answer(session: Session, optionId = "accept") {
  const item = openDecision(session)!;
  const result = await answerDecision({ itemId: item.id, user: { id: "u-admin", role: "admin" }, optionId, text: "note" });
  expect(result.ok).toBe(true);
  return result;
}

/** A log line that says "weakening" always needs a person, so Security's approval of it becomes an escalation. */
const WEAKENING = "- 2026-12-24, s-a: a weakening of the util.\n";

/** The session does its work (code and such a log line), is asked about, and a person accepts it. */
async function accepted(files: Record<string, string> = {}, options: { log?: boolean } = {}) {
  const session = newSession();
  const commitId = commit({ [CODE]: GATE_BASE.replace("two = 2", "two = 22"), ...(options.log === false ? {} : { [LOG]: `${read(LOG)}${WEAKENING}` }), ...files }, "work");
  const first = await turn(session, { security: APPROVE });
  expect(first.action).toBe("asked");
  await answer(session);
  // As integration does when it sends completed work back to update onto rf/integration.
  expect(getSessionById(session.id)!.status).toBe("completed");
  transitionSessionStatus(session.id, "executing");
  return { session, commitId };
}

const carried = () => listAutopilotAudit(PROJECT, 500).filter((entry) => entry.ruleId === "carried_acceptance");

async function expectAsked(session: Session, why: string | RegExp, options: Options = {}) {
  const result = await turn(session, options);
  expect(result.action).toBe("asked");
  const detail = openDecision(session)!.detail;
  expect(detail).toMatch(why instanceof RegExp ? why : new RegExp(why.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  expect(getSessionById(session.id)!.status).toBe("executing");
  expect(carried()).toEqual([]);
  return detail;
}

beforeEach(() => {
  const root = makePassableTempDir("carry-code-");
  vi.stubEnv("RF_SOURCE_CODE_ROOT", root);
  expect(getSystemSettings().sourceCodeRoot).toBe(root);
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("balanced");
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
  setupRepo();
  acceptanceCarry.enabled = true;
});

afterEach(() => {
  acceptanceCarry.enabled = SHIPPED;
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("what a person accepted is recorded", () => {
  it("stores the commit and the verified integration tip on the decision", async () => {
    const session = newSession();
    const commitId = commit({ [CODE]: "export const one = 0;\n", [LOG]: `${read(LOG)}${WEAKENING}` });
    await turn(session, { security: APPROVE });
    expect(openDecision(session)!.decision!.action).toMatchObject({ reviewedCommit: commitId, base: git("rev-parse", "rf/integration") });
    expect(latestAcceptance(session)).toBeUndefined();
    await answer(session);
    expect(latestAcceptance(session)).toMatchObject({ commit: commitId, weakenings: [LOG] });
  });
});

describe("carrying as shipped", () => {
  it("is switched off: the person is asked again, and Security is shown no comparison", async () => {
    expect(SHIPPED).toBe(false);
    const { session, commitId } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    acceptanceCarry.enabled = SHIPPED;
    const seen: ClaudeOneShotInput[] = [];
    const detail = await expectAsked(session, "The agent says it has finished", { seen });
    expect(detail).not.toContain("Not carried over");
    expect(seen.map((input) => input.prompt).join("\n")).not.toContain(commitId);
  });
});

describe("an acceptance carries forward", () => {
  it("when only tests changed, over Security's escalation, and records it", async () => {
    // lib/mock-db.ts, so the Architect reviews it too.
    const { session, commitId } = await accepted({ [SCHEMA]: `${schema(26)}// note\n` });
    const head = commit({ "tests/a.test.ts": "it();\n" });
    const seen: ClaudeOneShotInput[] = [];
    const result = await turn(session, { seen });
    expect(result.action).toBe("accepted");
    expect(seen.map(whoIs)).toContain("Architect");
    expect(getSessionById(session.id)!.status).toBe("completed");
    expect(seen.find((input) => whoIs(input) === "Security")!.prompt).toContain(commitId);
    const [entry] = carried();
    expect(entry.refs).toMatchObject({ sessionId: session.id, accepted: commitId, head, base: git("rev-parse", "rf/integration") });
    expect(entry.outcome).toContain("tests/a.test.ts");
    const note = listAttentionItems({ status: "open" }).find((item) => item.title.startsWith("Acceptances carried forward"))!;
    for (const text of [session.id, commitId.slice(0, 12), head.slice(0, 12)]) expect(note.detail).toContain(text);
    expect(describeRule("carried_acceptance")).toBe("Your earlier acceptance was carried forward");
    // Not a person's acceptance of this commit: the review of the merge still runs as usual.
    expect(getSessionById(session.id)!.reviewRecord?.personAccepted).toBeFalsy();
  });

  it("but not for a turn whose check timed out: the owner's question is asked as usual", async () => {
    const { session } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    // Noted before a restart, for the turn the next call evaluates.
    writeMetadataValue(checkTimeoutKey(session.id), new Date(Date.UTC(2030, 0, 1, 0, 0, turns + 1)).toISOString());
    const detail = await expectAsked(session, "An earlier check of this turn timed out");
    // The reason shown first is the owner's own, not the one for work that would otherwise be accepted.
    expect(detail).not.toContain("A check of this work timed out before");
  });

  it("after a clean merge of rf/integration", async () => {
    const { session } = await accepted();
    integrationMoves({ "lib/other.ts": "export const o = 2;\n" });
    mergeIntegration();
    expect((await turn(session)).action).toBe("accepted");
    expect(carried()).toHaveLength(1);
  });

  it("when the only protected change is one rf/integration already has, which the merge does not bring", async () => {
    const { session } = await accepted();
    integrationMoves({ [GATE]: GATE_BASE.replace("two = 2", "two = 22") });
    mergeIntegration();
    expect((await turn(session)).action).toBe("accepted");
  });

  it("lists each carried acceptance in the next digest once", async () => {
    // A fixed clock, so no step falls on the other side of midnight UTC.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-27T12:00:00.000Z"));
    const { session, commitId } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    await turn(session);
    const orchestrator = { ...listPlaybooks({ projectIds: [PROJECT] })[0], id: "pb-orch", category: "orchestrator" } as Playbook;
    const report = { summary: "All well.", health: "ok", findings: [] } as unknown as PlaybookReport;
    const digest = (at: Date) => {
      applyPlaybookReport(orchestrator, { id: `run-${at.getTime()}` } as PlaybookRun, report, at);
      return listAttentionItems().find((item) => item.title === `Daily digest — ${at.toISOString().slice(0, 10)}`)!.detail;
    };
    const today = new Date(Date.now() + 1000);
    expect(digest(today)).toContain(commitId.slice(0, 12));
    // A later run of the same day replaces the item, so it keeps listing it; the next day does not.
    expect(digest(new Date(today.getTime() + 1000))).toContain(commitId.slice(0, 12));
    expect(digest(new Date(today.getTime() + 24 * 60 * 60 * 1000))).not.toContain(commitId.slice(0, 12));
  });
});

describe("a carried acceptance and a marked reversal", () => {
  it("asks, and lists nothing as carried, when an owner marks a request as reversing an earlier one", async () => {
    const { session } = await accepted({ [SCHEMA]: `${schema(26)}// note\n` });
    commit({ "tests/a.test.ts": "it();\n" });
    await expectAsked(session, "marked a request that reverses", { architect: { decision: "request_changes", summary: "No.", reasons: ["Reverses an earlier request: undo it."] } });
    expect(agentStart).not.toHaveBeenCalled();
  });
});

describe("a carried acceptance needs every owner to have judged the checked commit", () => {
  /** An accepted session with only tests changed since, evaluated to the point of the conclusion. */
  async function concluded(edit: (decision: { judgedCommit?: string }) => void) {
    const { session } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    turns += 1;
    const endedAt = new Date(Date.UTC(2030, 0, 1, 0, 0, turns)).toISOString();
    recordAgentTurn(session.id, { state: "idle", endedAt, subtype: "success", lastText: "All done." });
    handOver();
    const deps = { runner, hasScript: () => true, gitMode: "real" as const };
    const owner = { repoRoot: "/nonexistent", oneShot: async (input: ClaudeOneShotInput) => ({ ok: true as const, text: JSON.stringify(whoIs(input) === "Security" ? unchanged : { decision: "approve", summary: "Fine." }), costUsd: 0.01 }) };
    const checked = await checkFinishedTurn(session.id, { id: getSessionById(session.id)!.agentTurn!.id, endedAt, lastText: "All done." }, deps);
    if (!checked.proceed) throw new Error(checked.result.action);
    const review = await reviewFinishedWork(session.id, runner, { ...owner, gitMode: "real" });
    expect(review.status).toBe("escalate");
    if (review.status !== "none") edit(review.decisions[0]);
    const result = await concludeFinishedTurn(session.id, { id: getSessionById(session.id)!.agentTurn!.id, endedAt, lastText: "All done." }, checked.inspection, review, deps);
    return { session, result };
  }

  it("carries when they did", async () => {
    const { result } = await concluded(() => undefined);
    expect(result.action).toBe("accepted");
    expect(carried()).toHaveLength(1);
  });

  it.each([
    ["no commit", (decision: { judgedCommit?: string }) => void delete decision.judgedCommit],
    ["another commit", (decision: { judgedCommit?: string }) => void (decision.judgedCommit = "b".repeat(40))]
  ])("asks, and lists nothing as carried, when a review names %s", async (_case, edit) => {
    const { session, result } = await concluded(edit);
    expect(result.action).toBe("asked");
    expect(openDecision(session)!.detail).toContain("cannot tell that every owner reviewed the commit");
    expect(getSessionById(session.id)!.status).toBe("executing");
    expect(carried()).toEqual([]);
  });
});

describe("every carried acceptance stays listed", () => {
  it("in further attention items once one is full, and all of them in the digest", () => {
    const ids = Array.from({ length: 120 }, (_, at) => `s-many-${at}`);
    for (const sessionId of ids) {
      recordCarriedAcceptance({ projectId: PROJECT, sessionId, accepted: "a".repeat(40), head: "b".repeat(40), base: "c".repeat(40), expectedTree: "d", headTree: "e", tests: ["tests/a.test.ts"], renumbered: [] });
    }
    const notes = listAttentionItems({ status: "open" }).filter((item) => item.title.startsWith("Acceptances carried forward"));
    expect(notes.length).toBeGreaterThan(1);
    const text = notes.map((item) => item.detail).join("\n");
    const digest = carriedAcceptanceDigestLines(PROJECT, new Date(Date.now() + 1000)).join("\n");
    for (const sessionId of ids) {
      expect(text).toContain(`- ${sessionId}: `);
      expect(digest).toContain(sessionId);
    }
  });
});

describe("when something cannot be read or a check throws, the person is asked", () => {
  const failingOn = (argument: string): CheckoutRunner => async (input) => {
    if (input.args.includes(argument)) throw new Error("boom");
    return runner(input);
  };

  /** Asked because of the throw, and carried without it. */
  async function expectStoppedOnlyByTheThrow(session: Session, command: string) {
    await expectAsked(session, "the comparison could not run", { runner: failingOn(command) });
    expect((await turn(session)).action).toBe("accepted");
  }

  it.each(["fsck", "merge-tree", "diff-tree"])("git %s throwing while finished work is judged", async (command) => {
    const { session } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    await expectStoppedOnlyByTheThrow(session, command);
  });

  it("git merge-base throwing while the session's renumbering is read", async () => {
    const { session } = await accepted({ "docs/decisions/0002-mine.md": "# 0002. Mine\n\nText.\n" });
    integrationMoves({ "docs/decisions/0002-theirs.md": "# 0002. Theirs\n" });
    mergeIntegration();
    renameSync(join(repo(), "docs/decisions/0002-mine.md"), join(repo(), "docs/decisions/0003-mine.md"));
    commit({ "docs/decisions/0003-mine.md": "# 0003. Mine\n\nText.\n" });
    await expectStoppedOnlyByTheThrow(session, "merge-base");
  });
});

/** Its template is installed only for the factory's own project, so it is added by hand here. */
function installQualityManager() {
  const { templateKey, ...fields } = OWNER_TEMPLATES.find((template) => template.templateKey === QUALITY_MANAGER_TEMPLATE_KEY)!;
  expect(createPlaybook({ ...fields, enabled: false, projectId: PROJECT, agentId: "a-fullstack" }, { id: "pb-quality", templateKey }).ok).toBe(true);
}

describe("an rf/integration tip that cannot be read", () => {
  it("leaves the tip off the decision and still asks the person", async () => {
    const session = newSession();
    commit({ [CODE]: "export const one = 0;\n", [LOG]: `${read(LOG)}${WEAKENING}` });
    let thrown = false;
    const failing: CheckoutRunner = async (input) => {
      if (input.args.includes("rev-parse") && input.args.includes("refs/heads/rf/integration^{commit}")) {
        thrown = true;
        throw new Error("boom");
      }
      return runner(input);
    };
    expect((await turn(session, { security: APPROVE, runner: failing })).action).toBe("asked");
    expect(thrown).toBe(true);
    expect(openDecision(session)!.decision!.action).not.toHaveProperty("base");
  });
});

describe("it asks again, showing what changed since", () => {
  it("for a one-line change in a code file", async () => {
    const { session, commitId } = await accepted();
    commit({ [CODE]: read(CODE).replace("three = 3", "three = 4") });
    const detail = await expectAsked(session, "differ from the accepted work");
    expect(detail).toContain(commitId.slice(0, 12));
    expect(detail).toContain("+export const three = 4;");
    expect(detail).not.toContain("+export const two = 22;");
    // The answer settles the whole review, so what the owner recommends is there to read too.
    expect(detail).toContain("Only approve this if you really want the policy relaxed");
  });

  it("for a moved unchanged line", async () => {
    const { session } = await accepted();
    commit({ [CODE]: "export const two = 22;\nexport const one = 1;\nexport const three = 3;\n" });
    await expectAsked(session, "differ from the accepted work");
  });

  it("for a weakening added in a test helper outside tests/**", async () => {
    const { session } = await accepted();
    commit({ "lib/test-helpers.ts": "export const skipOwnerReview = true;\n" });
    await expectAsked(session, "lib/test-helpers.ts");
  });

  it("for a security document edit", async () => {
    const { session } = await accepted();
    commit({ [LOG]: `${read(LOG)}- 2026-12-24, s-a: another line.\n` });
    await expectAsked(session, LOG);
  });

  it("for a merge conflict, even resolved", async () => {
    const { session } = await accepted();
    integrationMoves({ [CODE]: GATE_BASE.replace("two = 2", "two = 3") });
    expect(() => mergeIntegration()).toThrow();
    commit({ [CODE]: GATE_BASE.replace("two = 2", "two = 22") }, "resolve");
    await expectAsked(session, `conflicts in ${CODE}`);
  });

  it("when rf/integration is not where the app left it", async () => {
    const { session } = await accepted();
    git("checkout", "-q", "rf/integration");
    commit({ "lib/other.ts": "export const o = 'forged';\n" }, "forged");
    git("checkout", "-q", BRANCH);
    mergeIntegration();
    await expectAsked(session, "could not be verified");
  });

  it("when the app never recorded a merge", async () => {
    const { session } = await accepted();
    writeMetadataValue(integrationHeadKey(PROJECT), "");
    commit({ "tests/a.test.ts": "it();\n" });
    await expectAsked(session, "could not be verified");
  });

  it("when the repository has info/attributes", async () => {
    const { session } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    write(".git/info/attributes", "* merge=ours\n");
    await expectAsked(session, "Not carried over");
  });

  it("when the repository has info/grafts", async () => {
    const { session, commitId } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    write(".git/info/grafts", `${git("rev-parse", "HEAD")}\n`);
    // The session's changed files cannot be told either, so the acceptance is not weighed at all, and what cannot be read
    // might hold a secret that accepting it publishes: only a person may accept it (decision 0062).
    expect(await expectAsked(session, "could not read all of what this work changes")).not.toContain("Not carried over");
    handOver();
    expect(await compareWithAcceptance({ session, accepted: commitId, head: git("rev-parse", "HEAD"), runner, mode: "real" })).toMatchObject({ ok: false });
  });

  it("when HEAD moves after the comparison", async () => {
    const { session } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    let compared = false;
    let moved = false;
    const moving: CheckoutRunner = async (input) => {
      const result = await runner(input);
      // The second rebuild of the merge is the one the decision rests on: the branch moves right after it.
      if (input.args.includes("diff-tree") && compared && !moved) {
        moved = true;
        commit({ [CODE]: "export const slipped = true;\n" });
      }
      compared ||= input.args.includes("diff-tree");
      return result;
    };
    await expectAsked(session, "Not carried over", { runner: moving });
    expect(moved).toBe(true);
  });

  it.each([
    ["gives no answer about what changed", APPROVE, "gave no answer"],
    ["gives a blank reason", { ...APPROVE, sinceAcceptance: { verdict: "no_new_weakening", reason: " " } }, "could not say"],
    ["gives an unknown answer", { ...APPROVE, sinceAcceptance: { verdict: "fine", reason: "x" } }, "could not say"],
    ["finds a new weakening", { ...APPROVE, sinceAcceptance: { verdict: "new_weakening", reason: "It skips a check." } }, "found a new weakening"],
    ["finds a weakening the acceptance did not show", { ...unchanged, weakeningVerdicts: [...fine, { file: TM, verdict: "weakens", reason: "It grants." }] }, "did not show"],
    ["escalates", { ...unchanged, ...ESCALATE }, "did not approve"],
    ["finds that a hard stop now applies", { ...unchanged, hardStops: [{ category: "credentials", finding: "acts", reason: "It reads a token." }] }, "a hard stop covers"]
  ])("when Security %s", async (_name, security, why) => {
    const { session } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    await expectAsked(session, why, { security });
  });

  it("when a person sent the work back since", async () => {
    const { session } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    patchSession(session.id, { integrationState: { status: "changes_requested", attempts: 1, queuedAt: "2030-01-01T00:00:00.000Z", updatedAt: "2030-01-01T00:00:00.000Z", personMustAccept: true } });
    await expectAsked(session, "sent this work back");
  });

  it.each(["keep_going", "stop"])("when a later answer was %s", async (option) => {
    const { session } = await accepted();
    commit({ [CODE]: "export const changed = 1;\n" });
    await turn(session);
    await answer(session, option);
    expect(latestAcceptance(session)).toBeUndefined();
  });

  it.each<[string, string, string]>([
    ["the operator's", "u-operator", "2031-01-01T00:00:00.000Z"],
    ["the operator's, given through the admin account it used then", "u-admin", "2026-12-26T03:15:59.999Z"],
    ["of an account that is gone", "u-gone", "2031-01-01T00:00:00.000Z"]
  ])("when the only yes is %s", async (_name, answeredByUserId, answeredAt) => {
    const session = newSession();
    commit({ [CODE]: GATE_BASE.replace("two = 2", "two = 22"), [LOG]: `${read(LOG)}${WEAKENING}` }, "work");
    await turn(session, { security: APPROVE });
    const item = openDecision(session)!;
    answerDecisionItem(item.id, { optionId: "accept", answeredByUserId, answeredAt });
    setDecisionOutcome(item.id, "Work accepted; the session is completed.");
    expect(latestAcceptance(session)).toBeUndefined();
    commit({ "tests/a.test.ts": "it();\n" });
    expect((await turn(session)).action).toBe("asked");
    expect(carried()).toEqual([]);
  });

  it("when the latest answer has no answering user", async () => {
    const { session } = await accepted();
    commit({ [CODE]: "export const changed = 1;\n" });
    await turn(session);
    const item = openDecision(session)!;
    answerDecisionItem(item.id, { optionId: "accept", answeredByUserId: "", answeredAt: "2031-01-01T00:00:00.000Z" });
    setDecisionOutcome(item.id, "Work accepted; the session is completed.");
    expect(latestAcceptance(session)).toBeUndefined();
  });

  it("when a person's yes did nothing, because the session was stopped", async () => {
    const session = newSession();
    commit({ [CODE]: GATE_BASE.replace("two = 2", "two = 22"), [LOG]: `${read(LOG)}${WEAKENING}` }, "work");
    await turn(session, { security: APPROVE });
    transitionSessionStatus(session.id, "failed");
    expect(await answer(session)).toMatchObject({ outcome: expect.stringContaining("nothing to do") });
    expect(latestAcceptance(session)).toBeUndefined();
  });

  it("when the latest yes is the operator's", async () => {
    const { session } = await accepted();
    commit({ [CODE]: "export const changed = 1;\n" });
    await turn(session);
    answerDecisionItem(openDecision(session)!.id, { optionId: "accept", answeredByUserId: "u-operator", answeredAt: "2031-01-01T00:00:00.000Z" });
    expect(latestAcceptance(session)).toBeUndefined();
  });

  it("when the policy asks for every acceptance", async () => {
    const { session } = await accepted();
    commit({ "tests/a.test.ts": "it();\n" });
    setPolicy("balanced", { sessionAcceptance: "ask" });
    expect((await turn(session)).action).toBe("asked");
    expect(carried()).toEqual([]);
  });

  it("when another owner asks for changes", async () => {
    const { session } = await accepted({ [SCHEMA]: `${schema(26)}// note\n` });
    commit({ "tests/a.test.ts": "it();\n" });
    const result = await turn(session, { architect: { decision: "request_changes", summary: "No.", reasons: ["Fix."] } });
    expect(result.action).not.toBe("accepted");
    expect(carried()).toEqual([]);
  });

  it.each([
    ["Architect", { architect: ESCALATE }],
    ["Quality Manager", { quality: ESCALATE }]
  ])("when the %s asks for a person for a reason of its own", async (owner, verdicts) => {
    if (owner === "Quality Manager") installQualityManager();
    // lib/mock-db.ts, so the Architect reviews it too.
    const { session } = await accepted({ [SCHEMA]: `${schema(26)}// note\n` });
    commit({ "tests/a.test.ts": "it();\n" });
    const seen: ClaudeOneShotInput[] = [];
    await expectAsked(session, `the ${owner} asked for a person for a reason of its own`, { ...verdicts, seen });
    expect(seen.map(whoIs)).toContain(owner);
  });

  it("when what changed since is too long to show Security whole, though it approves", async () => {
    const { session } = await accepted();
    commit({ "tests/a.test.ts": "// a line of a long test\n".repeat(Math.ceil(MAX_DELTA_CHARS / 20)) });
    await expectAsked(session, "the Security owner was not shown all it had to judge");
  });
});

describe("work that touches a protected file is never carried", () => {
  it.each([
    ["the accepted work, then only tests", { [GATE]: GATE_BASE }, { "tests/a.test.ts": "it();\n" }],
    ["only the later commit", {}, { [GATE]: GATE_BASE }],
    ["a protected file under tests/", {}, { "tests/.gitattributes": "* merge=ours\n" }]
  ])("when it is in %s", async (_name, first, later) => {
    const changed = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).map(([file, content]) => [file, file === GATE ? content.replace("two = 2", "two = 22") : content]));
    const { session } = await accepted(changed(first));
    commit(changed(later));
    const detail = await expectAsked(session, "The agent says it has finished");
    expect(detail).not.toContain("Not carried over");
  });

  it("so the person's answer combines it, rather than the merge holding it", async () => {
    // No change-log line: the change log is frozen, and a merge that changes it is refused (decision 0060).
    const { session } = await accepted({ [GATE]: GATE_BASE.replace("two = 2", "two = 22") }, { log: false });
    commit({ "tests/a.test.ts": "it();\n" });
    expect((await turn(session)).action).toBe("asked");
    // answerDecision reads git in the test mode, so the continuation is run with real git to record the acceptance.
    const item = answerDecisionItem(openDecision(session)!.id, { optionId: "accept", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() })!;
    handOver();
    await runDecisionContinuation(item, item.decision!.options.find((option) => option.id === "accept")!, undefined, { id: "u-admin", role: "admin" }, { gitMode: "real" });
    expect(getSessionById(session.id)!.status).toBe("completed");
    expect(getSessionById(session.id)!.reviewRecord?.personAccepted).toBe(true);
    git("checkout", "-q", "main");
    setProjectMaxParallelSessions(PROJECT, 2);
    enqueueIntegration(session.id);
    handOver();
    const owners = async () => ({ ok: true as const, text: JSON.stringify(APPROVE), costUsd: 0.01 });
    const outcomes = await runIntegration(PROJECT, { mode: "real", hasScript: () => true, startAgent: agentStart as never, owner: { oneShot: owners }, runner });
    expect(outcomes).toMatchObject([{ result: "merged" }]);
  });
});

describe("what an agent can do to the repository does not get a change past", () => {
  const object = (id: string) => join(repo(), ".git/objects", id.slice(0, 2), id.slice(2));

  it.each(["the accepted commit", "rf/integration"])("a forged tree object for %s", async (which) => {
    const { session, commitId } = await accepted();
    const forged = which === "rf/integration" ? git("rev-parse", "rf/integration") : commitId;
    commit({ [CODE]: "export const slipped = true;\n" });
    const target = object(git("rev-parse", `${forged}^{tree}`));
    const source = object(git("rev-parse", "HEAD^{tree}"));
    chmodSync(target, 0o644);
    copyFileSync(source, target);
    handOver();
    const result = await compareWithAcceptance({ session, accepted: commitId, head: git("rev-parse", "HEAD"), runner, mode: "real" });
    expect(result).toMatchObject({ ok: false, why: "the repository's objects could not be verified" });
  });

  it("an object forged while the comparison is reading", async () => {
    const { session, commitId } = await accepted();
    const head = commit({ "tests/a.test.ts": "it();\n" });
    let forged = false;
    const forging: CheckoutRunner = async (input) => {
      if (input.args.includes("merge-tree")) {
        forged = true;
        const target = object(git("rev-parse", `${commitId}^{tree}`));
        chmodSync(target, 0o644);
        copyFileSync(object(git("rev-parse", "HEAD^{tree}")), target);
        handOver();
      }
      return runner(input);
    };
    const result = await compareWithAcceptance({ session, accepted: commitId, head, runner: forging, mode: "real" });
    expect(forged).toBe(true);
    expect(result).toMatchObject({ ok: false });
  });

  it("an object forged before the comparison and put back while it reads", async () => {
    const { session, commitId } = await accepted();
    const head = commit({ [CODE]: "export const slipped = true;\n" });
    const target = object(git("rev-parse", `${commitId}^{tree}`));
    const genuine = readFileSync(target);
    chmodSync(target, 0o644);
    copyFileSync(object(git("rev-parse", "HEAD^{tree}")), target);
    handOver();
    let restored = false;
    // Put back on the last read, so only the check before the reads can see the forged object.
    const restoring: CheckoutRunner = async (input) => {
      if (input.args.includes("-U3")) {
        restored = true;
        writeFileSync(target, genuine);
      }
      return runner(input);
    };
    const result = await compareWithAcceptance({ session, accepted: commitId, head, runner: restoring, mode: "real" });
    expect(result).toMatchObject({ ok: false, why: "the repository's objects could not be verified" });
    expect(restored).toBe(false);
  });

  it.each([
    ["a NUL byte in the test file", { "tests/a.test.ts": "\u0000\nit.skip('owner review is required');\n" }],
    ["a -diff attribute", { "tests/a.test.ts": "it.skip('owner review is required');\n", "tests/.gitattributes": "*.ts -diff\n" }]
  ])("test changes hidden from Security by %s", async (_name, files) => {
    const { session } = await accepted();
    if ("tests/.gitattributes" in files) {
      write(".git/info/exclude", "tests/.gitattributes\n");
      write("tests/.gitattributes", "*.ts -diff\n");
    }
    commit({ "tests/a.test.ts": files["tests/a.test.ts"] });
    const seen: ClaudeOneShotInput[] = [];
    await turn(session, { seen });
    expect(seen.find((input) => whoIs(input) === "Security")!.prompt).toContain("+it.skip('owner review is required');");
  });

  it("a diff setting that moves which lines count as the session's own", async () => {
    const lines = (change: Record<number, string>) => `${Array.from({ length: 12 }, (_, at) => change[at + 1] ?? `// line ${at + 1}`).join("\n")}\n`;
    integrationMoves({ "lib/util.ts": lines({}) });
    mergeIntegration();
    const own = { 1: "// a", 2: "// b", 3: "// c", 4: "// d", 9: "// e", 10: "// f" };
    const session = newSession();
    const commitId = commit({ "lib/util.ts": lines(own), [TM]: `${MODEL}2. **Session gap.** Mine.\n` }, "work");
    integrationMoves({ "lib/util.ts": lines({ 6: "// see gap 2" }), [TM]: MODEL.replace("Middle.\n", "2. **Other gap.** Theirs.\n") });
    mergeIntegration();
    commit({ [TM]: read(TM).replace("2. **Session gap.**", "3. **Session gap.**"), "lib/util.ts": read("lib/util.ts").replace("see gap 2", "see gap 3") });
    git("config", "diff.interHunkContext", "100");
    handOver();
    const result = await compareWithAcceptance({ session, accepted: commitId, head: git("rev-parse", "HEAD"), runner, mode: "real" });
    expect(result).toMatchObject({ ok: true, other: ["lib/util.ts"] });
  });
});

describe("renumbering", () => {
  const compare = async (session: Session, commitId: string) => {
    handOver();
    const result = await compareWithAcceptance({ session, accepted: commitId, head: git("rev-parse", "HEAD"), runner, mode: "real" });
    if (!result.ok) throw new Error(result.why);
    return result;
  };
  /** The session's own commit, with no review: only the comparison is under test. */
  const work = (files: Record<string, string>) => {
    const session = newSession();
    return { session, commitId: commit(files, "work") };
  };
  const RISK = "2. **Session gap.** Mine, see gap 2 and gaps 1 and 2.\n";

  /** Integration takes gap 2 earlier in the file, so the merge is clean and the session renumbers its own to 3. */
  const gapCase = () => {
    const made = work({ [TM]: `${MODEL}${RISK}`, "lib/util.ts": "// covered by gap 2\nexport const u = 1;\n" });
    integrationMoves({ [TM]: MODEL.replace("Middle.\n", "2. **Other gap.** Theirs, gap 2.\n") });
    mergeIntegration();
    return made;
  };

  it("of the session's own threat-model gap and references to it", async () => {
    const { session, commitId } = gapCase();
    commit({ [TM]: read(TM).replace(RISK, "3. **Session gap.** Mine, see gap 3 and gaps 1 and 3.\n"), "lib/util.ts": "// covered by gap 3\nexport const u = 1;\n" });
    const result = await compare(session, commitId);
    expect(result.other).toEqual([]);
    expect(result.renumbered).toEqual(["threat-model gap 2 -> 3"]);
  });

  it("not of a number on a line that is not the session's own", async () => {
    const { session, commitId } = gapCase();
    commit({ [TM]: read(TM).replace(RISK, "3. **Session gap.** Mine, see gap 3 and gaps 1 and 3.\n").replace("Theirs, gap 2.", "Theirs, gap 3.") });
    expect((await compare(session, commitId)).other).toEqual([TM]);
  });

  it("not when it comes with another edit", async () => {
    const { session, commitId } = gapCase();
    commit({ [TM]: read(TM).replace(RISK, "3. **Session gap.** Mine, now allowed, see gap 3 and gaps 1 and 3.\n") });
    expect((await compare(session, commitId)).other).toEqual([TM]);
  });

  it("not to a number someone else holds", async () => {
    const { session, commitId } = gapCase();
    commit({ [TM]: read(TM).replace(RISK, "1. **Session gap.** Mine, see gap 1 and gaps 1 and 1.\n") });
    expect((await compare(session, commitId)).other).toEqual([TM]);
  });

  it("of the session's own decision record, its file name and references to it", async () => {
    const made = work({ "docs/decisions/0002-mine.md": "# 0002. Mine\n\nText.\n", "lib/util.ts": "// decision 0002, ../decisions/0002-mine.md\nexport const u = 1;\n" });
    integrationMoves({ "docs/decisions/0002-theirs.md": "# 0002. Theirs\n" });
    mergeIntegration();
    renameSync(join(repo(), "docs/decisions/0002-mine.md"), join(repo(), "docs/decisions/0003-mine.md"));
    commit({ "docs/decisions/0003-mine.md": "# 0003. Mine\n\nText.\n", "lib/util.ts": "// decision 0003, ../decisions/0003-mine.md\nexport const u = 1;\n" });
    const result = await compare(made.session, made.commitId);
    expect(result.other).toEqual([]);
    expect(result.renumbered).toEqual(["decision 0002 -> 0003"]);
  });

  it("not to a decision number that is already taken", async () => {
    const made = work({ "docs/decisions/0002-mine.md": "# 0002. Mine\n\nText.\n" });
    integrationMoves({ "docs/decisions/0002-theirs.md": "# 0002. Theirs\n", "docs/decisions/0003-third.md": "# 0003. Third\n" });
    mergeIntegration();
    renameSync(join(repo(), "docs/decisions/0002-mine.md"), join(repo(), "docs/decisions/0003-mine.md"));
    commit({ "docs/decisions/0003-mine.md": "# 0003. Mine\n\nText.\n" });
    const result = await compare(made.session, made.commitId);
    expect(result.other).toEqual(["docs/decisions/0002-mine.md", "docs/decisions/0003-mine.md"]);
    expect(result.renumbered).toEqual([]);
  });

  it("of the session's own data schema version", async () => {
    const made = work({ [SCHEMA]: schema(27) });
    integrationMoves({ [SCHEMA]: schema(27).replace("other = 1", "other = 2") });
    mergeIntegration();
    commit({ [SCHEMA]: read(SCHEMA).replace('"27"', '"28"') });
    const result = await compare(made.session, made.commitId);
    expect(result.other).toEqual([]);
    expect(result.renumbered).toEqual(["schema version 27 -> 28"]);
  });

  it("not of a schema version that skips the next free one", async () => {
    const made = work({ [SCHEMA]: schema(27) });
    integrationMoves({ [SCHEMA]: schema(27).replace("other = 1", "other = 2") });
    mergeIntegration();
    commit({ [SCHEMA]: read(SCHEMA).replace('"27"', '"30"') });
    expect((await compare(made.session, made.commitId)).other).toEqual([SCHEMA]);
  });
});

describe("the decision itself and its inputs", () => {
  const comparison = { ok: true as const, accepted: "a".repeat(40), head: "b".repeat(40), base: "c".repeat(40), expectedTree: "d", headTree: "e", tests: [], renumbered: [], other: [], delta: "", deltaCut: false };
  const since = { verdict: "no_new_weakening" as const, reason: "r", accepted: comparison.accepted, head: comparison.head };
  const security = { ownAnswer: "approve", notShown: false, weakened: [] as string[], since };
  const input = {
    acceptance: { decisionId: "d", commit: comparison.accepted, weakenings: [] as string[] },
    comparison,
    checksPassed: true,
    heldByPerson: false,
    reviews: [{ ownerName: "Security", decision: "approve", security }],
    agentAskedForPerson: false,
    instructionsWaiting: false
  };

  it("carries only when everything holds", () => {
    expect(refusalToCarry(input)).toBeUndefined();
    const review = (extra: object) => [{ ownerName: "Security", decision: "approve", security: { ...security, ...extra } }];
    for (const change of [
      { checksPassed: false },
      { heldByPerson: true },
      { agentAskedForPerson: true },
      { instructionsWaiting: true },
      { reviews: [] },
      { reviews: [{ ownerName: "Architect", decision: "escalate" }] },
      { reviews: [...input.reviews, { ownerName: "Architect", decision: "unavailable" }] },
      { reviews: [...input.reviews, { ownerName: "Quality Manager", decision: "escalate" }] },
      { reviews: review({ notShown: true }) },
      { reviews: review({ since: undefined }) },
      { reviews: review({ since: { ...since, reason: " " } }) },
      { reviews: review({ since: { ...since, head: "f".repeat(40) } }) },
      { reviews: review({ since: { ...since, accepted: "f".repeat(40) } }) },
      { comparison: { ...comparison, other: ["lib/x.ts"] } },
      { comparison: { ok: false as const, why: "git failed" } },
      { acceptance: { ...input.acceptance, commit: "f".repeat(40) } }
    ]) {
      expect(refusalToCarry({ ...input, ...change }), JSON.stringify(change)).toBeTruthy();
    }
    expect(refusalToCarry({ ...input, acceptance: { ...input.acceptance, weakenings: [LOG] }, reviews: review({ weakened: [LOG] }) })).toBeUndefined();
  });

  it("reads anything unclear in Security's answer as cannot_judge", () => {
    expect(VERDICT_SCHEMA.properties.sinceAcceptance.properties.verdict.enum).toEqual(["no_new_weakening", "new_weakening", "cannot_judge"]);
    const parse = (sinceAcceptance: unknown) => (parseVerdict(JSON.stringify({ decision: "approve", summary: "s", sinceAcceptance })) as { sinceAcceptance?: { verdict: string } }).sinceAcceptance?.verdict;
    expect(parse(undefined)).toBeUndefined();
    expect(parse("fine")).toBe("cannot_judge");
    expect(parse({ verdict: "no_new_weakening" })).toBe("cannot_judge");
    expect(parse({ verdict: "no_new_weakening", reason: "r" })).toBe("no_new_weakening");
  });

  it("cannot compare without a recorded commit or head", async () => {
    const session = newSession();
    for (const [acceptedCommit, head] of [[undefined, "a".repeat(40)], ["a".repeat(40), undefined], ["--upload-pack=x", "a".repeat(40)], ["a".repeat(40), "a".repeat(40)]]) {
      expect((await compareWithAcceptance({ session, accepted: acceptedCommit, head, runner, mode: "real" })).ok).toBe(false);
    }
  });

  it("cannot compare a commit the branch is not at, or one that is not in the repository", async () => {
    const { session, commitId } = await accepted();
    const later = commit({ "tests/a.test.ts": "it();\n" });
    const at = (acceptedCommit: string, head: string) => compareWithAcceptance({ session, accepted: acceptedCommit, head, runner, mode: "real" });
    expect(await at(commitId, later)).toMatchObject({ ok: true });
    expect(await at(commitId, commitId)).toMatchObject({ ok: false, why: "the branch is not at the commit that was checked" });
    expect(await at("f".repeat(40), later)).toMatchObject({ ok: false, why: "the accepted commit is not in the repository" });
  });

  it("does not count a protected file under tests/ as a test file", async () => {
    const { session, commitId } = await accepted();
    const head = commit({ "tests/.gitattributes": "* merge=ours\n" });
    expect(await compareWithAcceptance({ session, accepted: commitId, head, runner, mode: "real" })).toMatchObject({ ok: true, tests: [], other: ["tests/.gitattributes"] });
  });

  it("does not count a link under tests/ as a test file", async () => {
    const { session, commitId } = await accepted();
    mkdirSync(join(repo(), "tests"), { recursive: true });
    symlinkSync("../lib/other.ts", join(repo(), "tests/link.ts"));
    const head = commit({});
    expect(await compareWithAcceptance({ session, accepted: commitId, head, runner, mode: "real" })).toMatchObject({ ok: true, tests: [], other: ["tests/link.ts"] });
  });

  it("cannot compare from output that was cut", async () => {
    const { session, commitId } = await accepted();
    const head = commit({ "tests/a.test.ts": "it();\n" });
    const cut: CheckoutRunner = async (input) => ({ ...(await runner(input)), ...(input.args.includes("diff-tree") ? { overflowed: true } : {}) });
    expect((await compareWithAcceptance({ session, accepted: commitId, head, runner: cut, mode: "real" })).ok).toBe(false);
  });

  it("does not take the branch as unmoved, or rf/integration as verified without a tip, when git throws", async () => {
    const { session, commitId } = await accepted();
    const throwing: CheckoutRunner = async () => {
      throw new Error("boom");
    };
    expect(await stillAt(session, commitId, throwing)).toBe(false);
    await expect(verifiedIntegrationTip(session, throwing)).rejects.toThrow("boom");
  });

  it("cannot compare when git cannot run", async () => {
    const { session, commitId } = await accepted();
    const failing: CheckoutRunner = async (input) => {
      if (input.args.includes("merge-tree")) throw new Error("boom");
      return runner(input);
    };
    expect((await compareWithAcceptance({ session, accepted: commitId, head: commitId, runner: failing, mode: "real" })).ok).toBe(false);
  });
});

describe("the app's record of rf/integration", () => {
  it("is written by the integration merge and removed with the project", async () => {
    git("checkout", "-q", "main");
    git("branch", "-q", "-D", "rf/integration");
    git("checkout", "-q", "-b", "rf/session-b");
    commit({ "lib/util.ts": "export const u = 5;\n" });
    git("checkout", "-q", "main");
    writeMetadataValue(integrationHeadKey(PROJECT), "");
    setProjectMaxParallelSessions(PROJECT, 2);
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "b" });
    setSessionPlan(session.id, "Steps:\n1. Do it");
    patchSession(session.id, { branchName: "rf/session-b" });
    transitionSessionStatus(session.id, "completed");
    enqueueIntegration(session.id);
    handOver();
    const owners = async () => ({ ok: true as const, text: JSON.stringify({ decision: "approve", summary: "Fine." }), costUsd: 0.01 });
    const outcomes = await runIntegration(PROJECT, { mode: "real", hasScript: () => true, startAgent: agentStart as never, owner: { oneShot: owners }, runner });
    expect(outcomes).toMatchObject([{ result: "merged" }]);
    expect(readMetadataValue(integrationHeadKey(PROJECT))).toBe(git("rev-parse", "rf/integration"));
    writeMetadataValue(carriedDigestKey(PROJECT), "{}");
    await deleteProjectWithOptions({ actorUserId: "u-admin", projectId: PROJECT, projectNameConfirmation: "Recursive Core", deleteRepositories: false });
    expect(readMetadataValue(integrationHeadKey(PROJECT))).toBeUndefined();
    expect(readMetadataValue(carriedDigestKey(PROJECT))).toBeUndefined();
  });
});
