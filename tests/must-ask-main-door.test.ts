/**
 * The door to main (B8, decision 0062), with real git: which commit of rf/integration may go to main and be deployed, the
 * daily question about what waits there, whose yes counts, and the undo of what the owner rejects. Faked: Claude runs.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { setGitRemoteUrlForTests } from "@/lib/git-network";
import { answerDecision, requestDecision, withdrawDecision } from "@/lib/autonomy/decisions";
import { getDb } from "@/lib/db/connection";
import { answerDecisionItem, autopilotActorUserId, connectGithubForUser, createSession, listAppLogEntries, saveAppLogEntry, getParentRepositoryByProjectId, getAttentionItem, getSessionById, integrationKeptIntentsKey, inviteUser, listAttentionItems, resolveAttentionItem, listAttentionItemsForUser, listAutopilotAudit, listImprovementTasks, mainDoorDayKey, mainDoorRevertsKey, OPERATOR_USER_ID, patchImprovementTask, patchSession, readMetadataValue, setSessionPlan, transitionSessionStatus, updateImprovementTaskStatus, writeMetadataValue } from "@/lib/mock-db";
import { allowedBy, personAnswered } from "@/lib/must-ask/answers";
import { defaultCheckoutRunner, OWNER_VIEW_CHARS, ownerViewOf } from "@/lib/autonomy/finished-work";
import { redactText } from "@/lib/playbooks/text";
import { needsPersonToChoose, openMustAsk, takesEffectAtMerge } from "@/lib/must-ask/gate";
import { isBlobText, MAX_READ_BYTES } from "@/lib/must-ask/read";
import { AGENT_DAYS, OWNERS_WAIT_DAYS, answerMainDoor, applyRequestedReverts, ASK_NOW_SAID, askUndo, hasRequestedReverts, heldWorkIn, REVERTED_RULE, HOLDS_REFUSED, askMainDoorNow, LONG_WAIT_HOURS, MAX_GROUPS, MAX_STEPS, mayAskMainDoorNow, mayGoToMain, mayGoToMainNow, newestForMain, raiseMainDoorQuestions, revertSet, setGitHubMainForTests, OWNER_WORDS_CHARS, ownerWords, UNREAD_MAIN_WHAT, unreadFingerprint, fixedAnswer, TOO_BUSY_RECOMMENDED, UNREAD_CHANGE, UNREAD_RECOMMENDED, withDoorSeries } from "@/lib/must-ask/main-door";
import { setWorkLimitsForTests } from "@/lib/must-ask/source";
import { recordsGit } from "@/lib/integration";
import { STATUS_END, STATUS_START } from "@/lib/records/app-written";
import { startRecords } from "@/lib/records/write";
import type { AttentionItem, MergeOwners, OwnerView } from "@/lib/types";
import { buildAgentHostBundle } from "./agent-host-build";
import { PROJECT } from "./autonomy-helpers";
import { codeWordsIn } from "./plain-words";
import { protectedFingerprint } from "@/lib/must-ask/protected";
import { mergeYeses } from "@/lib/must-ask/spent";
import { writeNo } from "@/lib/must-ask/held-noes";
import type { MainDoorAction } from "@/lib/must-ask/main-door";
import { makeTempDir, removeTempDirs } from "./temp";
import { admitOperator, commit, defaultBranch, freshProject, git, githubMainIsMainTip, integrationTip, moveIntegration, repository, shared } from "./gate-conformance/repository";
import type { Files } from "./gate-conformance/repository";

const CAPS = "lib/autonomy/guards.ts";
const cap = (usd: number) => ({ [CAPS]: `export const DAILY_CAP_USD = ${usd};\n` });
const PERSON = { id: "u-admin" };
const DAY = new Date("2026-12-27T09:00:00.000Z");
const NEXT_DAY = new Date("2026-12-28T09:00:00.000Z");

const main = () => git(shared(), "rev-parse", `refs/remotes/origin/${defaultBranch()}`);
/** Work the app combined into rf/integration: a commit there, recorded as a session's merge. */
function appMerge(files: Files, options: { asMerge?: boolean } = {}): { id: string; commit: string; work: string } {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
  let at: string;
  let work: string;
  if (options.asMerge) {
    // The session's own commit, and the merge of it the app made, as in lib/integration.ts.
    const repo = shared();
    const from = integrationTip() ?? git(repo, "rev-parse", defaultBranch());
    git(repo, "checkout", "-q", "--detach", from);
    work = commit(repo, files, "the session's work");
    git(repo, "checkout", "-q", "--detach", from);
    git(repo, "merge", "-q", "--no-ff", "--no-edit", work);
    at = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", defaultBranch());
    git(repo, "update-ref", "refs/heads/rf/integration", at);
  } else work = at = moveIntegration(files);
  patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
  return { id: session.id, commit: at, work };
}
/** A completed session whose owners' review recorded `commit`. */
function finished(id: string, commit: string): void {
  if (getSessionById(id)!.status !== "completed") {
    setSessionPlan(id, "Steps:\n1. Do it");
    transitionSessionStatus(id, "completed");
  }
  patchSession(id, { reviewRecord: { commit, from: "0".repeat(40), tree: "t", ownersApproved: true, ownerIds: ["pb-security"], personAccepted: false } });
}
/** What the owners said about exactly the merge of `commit` with the result `tree`: Security approved. */
const approvedOwners = (commit: string, tree: string): MergeOwners => ({ commit, tree, verdict: "approved", views: [{ ownerName: "Security", decision: "approve", security: true, summary: "Fine." }] });
const treeOf = (rev: string) => git(shared(), "rev-parse", `${rev}^{tree}`);
/** The session's merge is being made again. */
const merging = (id: string) => patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, status: "merging" } });
const door = (commit: string, at = main()) => mayGoToMain({ projectId: PROJECT, commit, main: at }, { mode: "real" });
const mainDoorQuestions = (status: AttentionItem["status"] = "open") => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.status === status && item.decision?.action.type === "record_only" && item.decision.action.topic === "main_door");
const ask = (now = DAY) => raiseMainDoorQuestions(now, { mode: "real" });
const fileAt = (rev: string, path: string) => {
  try {
    return git(shared(), "show", `${rev}:${path}`);
  } catch {
    return undefined;
  }
};

beforeEach(() => {
  githubMainIsMainTip();
  freshProject();
  repository(cap(20));
});
afterEach(() => {
  setGitHubMainForTests(undefined);
  vi.unstubAllEnvs();
});

describe("which commit may go to main", () => {
  it("one whose change does nothing on the list, and main itself", async () => {
    const work = appMerge({ "lib/a.ts": "export const a = 2;\n" });
    expect(await door(work.commit)).toMatchObject({ allowed: true, reasons: [] });
    expect(await door(main())).toMatchObject({ allowed: true });
  });

  it("not one that raises a spending limit nobody allowed, nor anything after it; the one before it may go", async () => {
    const before = appMerge({ "lib/a.ts": "export const a = 2;\n" });
    const raised = appMerge(cap(2000));
    const after = appMerge({ "lib/b.ts": "export const b = 1;\n" });
    for (const commit of [raised.commit, after.commit]) {
      const verdict = await door(commit);
      expect(verdict.allowed).toBe(false);
      expect(verdict.open.map(({ key }) => key)).toEqual([`limit:${CAPS}#DAILY_CAP_USD`]);
      expect(verdict.reasons.join(" ")).toMatch(/Waits for the owner's yes: A spending limit would go from \$20 to \$2000/);
    }
    expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(before.commit);
  });

  it("whatever the repository says about the files: a generated or binary file, a rename, a replacement", async () => {
    const hidden = appMerge({ ...cap(2000), ".gitattributes": "lib/** binary -diff linguist-generated\n" });
    expect((await door(hidden.commit)).open.map(({ key }) => key)).toContain(`limit:${CAPS}#DAILY_CAP_USD`);
    git(shared(), "replace", hidden.commit, main());
    expect((await door(hidden.commit)).allowed).toBe(false);
    git(shared(), "replace", "-d", hidden.commit);
  });

  it("not one that renames a watched file away", async () => {
    repository({ ...cap(20), "lib/access-control.ts": "export function can() { return false; }\n" });
    const moved = appMerge({ "lib/access-control.ts": null, "lib/access-rules-new.ts": "export function can() { return false; }\n" });
    expect((await door(moved.commit)).open.map(({ key }) => key)).toContain("place:lib/access-control.ts");
  });

  it("not a commit that is not a full id, not in the checkout, not on rf/integration, or not a fast-forward of main", async () => {
    const work = appMerge({ "lib/a.ts": "export const a = 2;\n" });
    expect((await door(work.commit.slice(0, 12))).reasons).toEqual(["It is not a full commit id."]);
    expect((await door("e".repeat(40))).reasons).toEqual(["The commit is not in the project's checkout."]);
    // A commit beside rf/integration.
    git(shared(), "checkout", "-q", "--detach", main());
    const beside = commit(shared(), { "lib/a.ts": "export const a = 3;\n" }, "beside");
    git(shared(), "checkout", "-q", defaultBranch());
    expect((await door(beside)).reasons).toEqual(["The commit is not on rf/integration."]);
    // Main moved on beside rf/integration.
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, beside);
    expect((await door(work.commit)).reasons[0]).toMatch(/not on the first-parent line/);
  });

  it("not when the main it is given is no full id or is not in the checkout", async () => {
    const work = appMerge({ "lib/a.ts": "export const a = 2;\n" });
    expect((await door(work.commit, main().slice(0, 12))).reasons).toEqual(["The commit main is at on GitHub was not given as a full commit id."]);
    expect((await mayGoToMain({ projectId: PROJECT, commit: work.commit } as never, { mode: "real" })).allowed).toBe(false);
    expect((await door(work.commit, "e".repeat(40))).reasons).toEqual(["The commit main is at could not be read in the project's checkout."]);
  });

  it("whatever the checkout's own origin ref says: an agent can move it past what waits", async () => {
    const real = main();
    const raised = appMerge(cap(2000));
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, raised.commit);
    const verdict = await door(raised.commit, real);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons.join(" ")).toMatch(/A spending limit would go from \$20 to \$2000/);
  });

  it.each<[string, (gitDir: string, hidden: string, main: string) => void]>([
    ["a graft that hides a commit written straight onto rf/integration", (gitDir, hidden, at) => writeFileSync(join(gitDir, "info", "grafts"), `${hidden} ${at}\n`)],
    ["a shallow list", (gitDir, hidden) => writeFileSync(join(gitDir, "shallow"), `${hidden}\n`)],
    ["an alternate object store", (gitDir) => writeFileSync(join(gitDir, "objects", "info", "alternates"), `${join(gitDir, "objects")}\n`)]
  ])("not when the checkout has %s", async (_name, rewrite) => {
    const at = main();
    const direct = moveIntegration({ "lib/a.ts": "export const a = 2;\n" });
    const work = appMerge({ "lib/b.ts": "export const b = 1;\n" });
    expect((await door(work.commit)).allowed).toBe(false);
    const gitDir = git(shared(), "rev-parse", "--absolute-git-dir");
    mkdirSync(join(gitDir, "info"), { recursive: true });
    mkdirSync(join(gitDir, "objects", "info"), { recursive: true });
    rewrite(gitDir, work.commit, at);
    expect(direct).not.toBe(work.commit);
    const verdict = await door(work.commit);
    expect(verdict.allowed).toBe(false);
    // A graft or shallow list is ignored, so the commit written straight onto rf/integration is still seen; borrowed
    // objects stop the door. Either way the person is told once.
    expect(verdict.reasons.join(" ")).toMatch(_name.includes("alternate") ? /borrows objects/ : /not a merge, revert or records commit the app recorded/);
    await door(work.commit);
    const told = listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => /project's copy of the code/.test(title));
    expect(told).toHaveLength(1);
    expect(codeWordsIn(`${told[0].title}\n${told[0].detail}`)).toEqual([]);
  });

  describe("the commit the app writes for its records after a merge (decision 0060)", () => {
    const PLAN = (status: string, rest = "- [ ] a task\n") => ({ "IMPLEMENTATION_PLAN.md": `# Plan\n\n${STATUS_START}\n${status}\n${STATUS_END}\n\n${rest}` });
    /** A commit on rf/integration with `files`, saved as an entry's records commit as lib/records/write.ts saves it. */
    const records = (files: Files, saved = true) => {
      const at = moveIntegration(files);
      if (saved) saveAppLogEntry({ id: `e-${at.slice(0, 8)}`, projectId: PROJECT, status: "written", rendered: "An entry.", recordCommit: at, head: at });
      return at;
    };

    /** A commit on rf/integration made by `change` in the shared checkout (which stages what it changes), saved as `records` saves one. */
    const custom = (change: (repo: string) => void, saved = true) => {
      const repo = shared();
      git(repo, "checkout", "-q", "--detach", integrationTip()!);
      change(repo);
      git(repo, "commit", "-q", "--allow-empty", "-m", "records");
      const at = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "-q", "-f", defaultBranch());
      git(repo, "update-ref", "refs/heads/rf/integration", at);
      if (saved) saveAppLogEntry({ id: `e-${at.slice(0, 8)}`, projectId: PROJECT, status: "written", rendered: "An entry.", recordCommit: at, head: at });
      return at;
    };

    it("may go when it changes only the records", async () => {
      appMerge({ "lib/b.ts": "export const b = 1;\n" });
      const tip = records({ "docs/records/change-log.md": "# Change log\n\n- an entry\n", "docs/security/known-gaps/index.md": "# Known gaps\n" });
      expect(await door(tip)).toMatchObject({ allowed: true, reasons: [] });
    });

    it("may go when it changes only the plan's status part", async () => {
      appMerge(PLAN("old"));
      const tip = records({ ...PLAN("new"), "docs/records/change-log.md": "- an entry\n" });
      expect(await door(tip)).toMatchObject({ allowed: true });
    });

    it("not when it also changes the plan outside its status part", async () => {
      appMerge(PLAN("old"));
      const tip = records(PLAN("new", "- [x] a task\n"));
      expect((await door(tip)).reasons[0]).toMatch(/not a merge, revert or records commit the app recorded/);
    });

    it("not when it also changes code", async () => {
      appMerge({ "lib/b.ts": "export const b = 1;\n" });
      const tip = records({ "docs/records/change-log.md": "- an entry\n", "lib/a.ts": "export const a = 2;\n" });
      expect((await door(tip)).reasons[0]).toMatch(/not a merge, revert or records commit the app recorded/);
    });

    it("not when the app saved no entry with it", async () => {
      appMerge({ "lib/b.ts": "export const b = 1;\n" });
      const tip = records({ "docs/records/change-log.md": "- an entry\n" }, false);
      expect((await door(tip)).reasons[0]).toMatch(/not a merge, revert or records commit the app recorded/);
    });

    it("not when the entry saved with it did not land", async () => {
      appMerge({ "lib/b.ts": "export const b = 1;\n" });
      const tip = records({ "docs/records/change-log.md": "- an entry\n" }, false);
      saveAppLogEntry({ id: "e-gone", projectId: PROJECT, status: "not_landed", rendered: "An entry.", recordCommit: tip, head: tip });
      expect((await door(tip)).reasons[0]).toMatch(/not a merge, revert or records commit the app recorded/);
    });

    it("not when its parent is no merge the app made", async () => {
      moveIntegration({ "lib/a.ts": "export const a = 2;\n" });
      const tip = records({ "docs/records/change-log.md": "- an entry\n" });
      const verdict = await door(tip);
      expect(verdict.allowed).toBe(false);
      expect(verdict.reasons[0]).toMatch(/^2 steps since main are not/);
    });

    it("not when it is a merge itself", async () => {
      appMerge({ "lib/b.ts": "export const b = 1;\n" });
      const repo = shared();
      const from = integrationTip()!;
      git(repo, "checkout", "-q", "--detach", defaultBranch());
      // The side commit changes only the records too, so that only its second parent tells it apart.
      const side = commit(repo, { "docs/records/change-log.md": "- an entry\n" }, "side");
      git(repo, "checkout", "-q", "--detach", from);
      git(repo, "merge", "-q", "--no-ff", "--no-edit", side);
      const at = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "-q", defaultBranch());
      git(repo, "update-ref", "refs/heads/rf/integration", at);
      saveAppLogEntry({ id: "e-merge", projectId: PROJECT, status: "written", rendered: "An entry.", recordCommit: at, head: at });
      expect((await door(at)).reasons[0]).toMatch(/not a merge, revert or records commit the app recorded/);
    });

    describe("on top of another records commit, as for held work that was in rf/integration already (nothing combined)", () => {
      const LOG = "docs/records/change-log.md";
      const STRANGE = /not a merge, revert or records commit the app recorded/;
      const short = (commit: string) => commit.slice(0, 12);

      it("may go after a records commit that sits on a merge", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        records({ [LOG]: "- one\n" });
        const second = records({ [LOG]: "- one\n- two\n" });
        expect(await door(second)).toMatchObject({ allowed: true, reasons: [] });
      });

      it("may go when main is at the records commit below it already", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const first = records({ [LOG]: "- one\n" });
        const second = records({ [LOG]: "- one\n- two\n" });
        expect(await door(second, first)).toMatchObject({ allowed: true, reasons: [], main: first });
      });

      it("two in a row, with main at the one below them and without", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const first = records({ [LOG]: "- one\n" });
        records({ [LOG]: "- one\n- two\n" });
        const third = records({ [LOG]: "- one\n- two\n- three\n" });
        expect(await door(third)).toMatchObject({ allowed: true });
        expect(await door(third, first)).toMatchObject({ allowed: true });
      });

      it("may go on top of a revert the app made", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const undo = moveIntegration({ "lib/b.ts": "export const b = 0;\n" });
        recordAutopilotEvent({ projectId: PROJECT, ruleId: "must_ask_reverted", kind: "automatic", summary: "Undid work", outcome: "Reverted.", refs: { commit: undo } });
        const after = records({ [LOG]: "- one\n" });
        expect(await door(after)).toMatchObject({ allowed: true });
      });

      it("may go when the project keeps no log file and only the generated files changed (saved as the commit the app built)", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const at = records({ "docs/security/known-gaps/index.md": "# Known gaps\n" }, false);
        saveAppLogEntry({ id: "e-db", projectId: PROJECT, status: "database_only", rendered: "An entry.", appCommit: at, head: at });
        expect(await door(at)).toMatchObject({ allowed: true });
        const next = records({ "docs/decisions/index.md": "# Decisions\n" }, false);
        saveAppLogEntry({ id: "e-db2", projectId: PROJECT, status: "pending", rendered: "An entry.", appCommit: next, head: next });
        expect(await door(next, at)).toMatchObject({ allowed: true });
      });

      it("not one saved only as where rf/integration was to move, which can be a tip an agent moved", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const at = records({ [LOG]: "- written by an agent\n" }, false);
        for (const status of ["written", "pending", "database_only"] as const) saveAppLogEntry({ id: `e-${status}`, projectId: PROJECT, status, rendered: "An entry.", head: at });
        expect((await door(at)).reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(at)}.`);
      });

      it("not one the app built, when the move to it did not land", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const at = records({ "docs/security/known-gaps/index.md": "# Known gaps\n" }, false);
        saveAppLogEntry({ id: "e-gone", projectId: PROJECT, status: "not_landed", rendered: "An entry.", appCommit: at, recordCommit: at, head: at });
        expect((await door(at)).reasons[0]).toMatch(STRANGE);
      });

      it("not a commit an agent put on the app's merge to make the records fail, once held work already in is recorded on it, nor anything after it", async () => {
        appMerge({ [LOG]: "# Change log\n", "lib/b.ts": "export const b = 1;\n" });
        // The agent turns the log into a link, so that the records cannot be written and no records commit is made.
        const forged = custom((repo) => {
          rmSync(join(repo, LOG));
          symlinkSync("../../lib/a.ts", join(repo, LOG));
          git(repo, "add", "-A");
        }, false);
        const held = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Held work" });
        const started = startRecords({ projectId: PROJECT, git: recordsGit(PROJECT, shared(), "real"), before: forged, mergeCommit: forged, session: getSessionById(held.id)!, facts: { kind: "app", before: forged, checks: ["tests passed"], alreadyIn: { broughtInBy: forged, acceptedCommit: forged } } });
        expect(started.target).toBe(forged);
        git(shared(), "update-ref", "refs/heads/rf/integration", started.target, forged);
        started.settle(true);
        const saved = listAppLogEntries(PROJECT).filter((entry) => entry.sessionId === held.id);
        expect(saved).toMatchObject([{ status: "pending", head: forged }]);
        expect(saved[0].appCommit).toBeUndefined();
        expect(saved[0].recordCommit).toBeUndefined();
        expect((await door(forged)).reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(forged)}.`);
        const later = appMerge({ "lib/c.ts": "export const c = 1;\n" });
        expect((await door(later.commit)).reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(forged)}.`);
      });

      it("not an agent's commit of records-folder files only, in a project that keeps no log, once held work already in is recorded on it", async () => {
        // Without a log nothing is written for held work that combined nothing: rf/integration stays where it was.
        appMerge({ "docs/security/change-log.md": null, "lib/b.ts": "export const b = 1;\n" });
        const forged = custom((repo) => {
          mkdirSync(join(repo, "docs/records"), { recursive: true });
          writeFileSync(join(repo, "docs/records/forged.md"), "- an entry the app never wrote\n");
          git(repo, "add", "-A");
        }, false);
        const held = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Held work" });
        const started = startRecords({ projectId: PROJECT, git: recordsGit(PROJECT, shared(), "real"), before: forged, mergeCommit: forged, session: getSessionById(held.id)!, facts: { kind: "app", before: forged, checks: ["tests passed"], alreadyIn: { broughtInBy: forged, acceptedCommit: forged } } });
        expect(started.target).toBe(forged);
        git(shared(), "update-ref", "refs/heads/rf/integration", started.target, forged);
        started.settle(true);
        expect(listAppLogEntries(PROJECT).filter((entry) => entry.sessionId === held.id)).toEqual([expect.objectContaining({ status: "database_only", head: forged })]);
        expect((await door(forged)).reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(forged)}.`);
        const later = appMerge({ "lib/c.ts": "export const c = 1;\n" });
        expect((await door(later.commit)).reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(forged)}.`);
      });

      describe("not one that writes anything but ordinary files, which is all the app writes there", () => {
        const kinds: Array<[string, (repo: string) => void]> = [
          ["a link", (repo) => {
            symlinkSync("../../lib/a.ts", join(repo, "docs/records/link.md"));
            git(repo, "add", "-A");
          }],
          ["an executable file", (repo) => {
            writeFileSync(join(repo, "docs/records/run.md"), "- one\n");
            chmodSync(join(repo, "docs/records/run.md"), 0o755);
            git(repo, "add", "-A");
          }],
          ["the log made executable", (repo) => {
            chmodSync(join(repo, LOG), 0o755);
            git(repo, "add", "-A");
          }],
          ["a submodule", (repo) => void git(repo, "update-index", "--add", "--cacheinfo", `160000,${main()},docs/records/sub`)],
          ["a removed file", (repo) => void git(repo, "rm", "-q", LOG)]
        ];
        it.each(kinds)("%s in the records folder", async (_name, change) => {
          appMerge({ "lib/b.ts": "export const b = 1;\n" });
          records({ [LOG]: "- one\n" });
          const at = custom(change);
          expect((await door(at)).reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(at)}.`);
        });
      });

      describe("not one that adds a submodule elsewhere that the repository says to leave out of diffs", () => {
        const SUB = (repo: string) => {
          writeFileSync(join(repo, LOG), "- one\n- two\n");
          git(repo, "add", LOG);
          git(repo, "update-index", "--add", "--cacheinfo", `160000,${main()},lib/sub`);
        };
        it("by the repository's settings", async () => {
          appMerge({ "lib/b.ts": "export const b = 1;\n" });
          records({ [LOG]: "- one\n" });
          git(shared(), "config", "diff.ignoreSubmodules", "all");
          const at = custom(SUB);
          expect((await door(at)).reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(at)}.`);
        });
        it("by a .gitmodules file", async () => {
          appMerge({ ".gitmodules": '[submodule "sub"]\n\tpath = lib/sub\n\turl = ./sub\n\tignore = all\n' });
          records({ [LOG]: "- one\n" });
          const at = custom(SUB);
          expect((await door(at)).reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(at)}.`);
        });
      });

      it("not one saved with an entry in a state the app does not know", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const at = records({ [LOG]: "- one\n" }, false);
        saveAppLogEntry({ id: "e-odd", projectId: PROJECT, status: "landed_maybe" as never, rendered: "An entry.", recordCommit: at, head: at });
        expect((await door(at)).reasons[0]).toMatch(STRANGE);
      });

      it("not one on top of a commit saved as a records commit that changes code, which is no records commit", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const forged = records({ [LOG]: "- one\n", "lib/a.ts": "export const a = 9;\n" });
        const on = records({ [LOG]: "- one\n- two\n" });
        expect((await door(on)).reasons[0]).toContain(`2 steps since main are not a merge, revert or records commit the app recorded: ${short(forged)}, ${short(on)}.`);
      });

      it("not one on top of a commit the app did not make, also when main is at that commit's parent", async () => {
        const merged = appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const direct = moveIntegration({ [LOG]: "- written by an agent\n" });
        const on = records({ [LOG]: "- written by an agent\n- one\n" });
        for (const at of [main(), merged.commit]) {
          const verdict = await door(on, at);
          expect(verdict.allowed).toBe(false);
          expect(verdict.reasons[0]).toMatch(/^2 steps since main are not/);
          expect(verdict.reasons[0]).toContain(`${short(direct)}, ${short(on)}`);
        }
      });

      it("not an unsaved commit in the middle of a chain, nor any records commit after it; what came before may go", async () => {
        appMerge({ "lib/b.ts": "export const b = 1;\n" });
        const first = records({ [LOG]: "- one\n" });
        const unsaved = records({ [LOG]: "- one\n- not saved\n" }, false);
        const second = records({ [LOG]: "- one\n- not saved\n- two\n" });
        const third = records({ [LOG]: "- one\n- not saved\n- two\n- three\n" });
        const later = appMerge({ "lib/c.ts": "export const c = 1;\n" });
        const fourth = records({ [LOG]: "- four\n" });
        expect(await door(first)).toMatchObject({ allowed: true });
        const verdict = await door(third);
        expect(verdict.allowed).toBe(false);
        expect(verdict.reasons[0]).toContain(`3 steps since main are not a merge, revert or records commit the app recorded: ${[unsaved, second, third].map(short).join(", ")}.`);
        // A later merge of the app does not make what is below it pass.
        expect((await door(fourth)).reasons[0]).toContain(`3 steps since main are not a merge, revert or records commit the app recorded: ${[unsaved, second, third].map(short).join(", ")}.`);
        expect((await door(later.commit)).allowed).toBe(false);
        // Nor does main moving past the first.
        expect((await door(third, first)).reasons[0]).toContain(`3 steps since main are not`);
        expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(first);
      });

      describe("not a commit an agent wrote to look like one", () => {
        /** A commit on rf/integration whose two parents are `first` and a side commit with only the records changed. */
        const recordsMerge = () => {
          const repo = shared();
          const from = integrationTip()!;
          git(repo, "checkout", "-q", "--detach", from);
          const side = commit(repo, { [LOG]: "- side\n" }, "side");
          git(repo, "checkout", "-q", "--detach", from);
          git(repo, "merge", "-q", "--no-ff", "--no-edit", side);
          const at = git(repo, "rev-parse", "HEAD");
          git(repo, "checkout", "-q", defaultBranch());
          git(repo, "update-ref", "refs/heads/rf/integration", at);
          saveAppLogEntry({ id: `e-${at.slice(0, 8)}`, projectId: PROJECT, status: "written", rendered: "An entry.", recordCommit: at, head: at });
          return at;
        };
        const forgeries: Array<[string, () => string]> = [
          ["unsaved, changing only the records", () => records({ [LOG]: "- one\n- forged\n" }, false)],
          ["saved, but changing code too", () => records({ [LOG]: "- one\n- two\n", "lib/a.ts": "export const a = 9;\n" })],
          ["saved, but changing the plan outside its status part", () => records({ "IMPLEMENTATION_PLAN.md": "# Plan\n\n- [x] done\n" })],
          ["saved, but a merge", recordsMerge]
        ];

        it.each(forgeries)("on an accepted records commit: %s", async (_name, forge) => {
          appMerge({ "lib/b.ts": "export const b = 1;\n" });
          const first = records({ [LOG]: "- one\n" });
          const forged = forge();
          const verdict = await door(forged);
          expect(verdict.allowed).toBe(false);
          expect(verdict.reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(forged)}.`);
          expect(await door(first)).toMatchObject({ allowed: true });
        });

        it.each(forgeries)("on main, which is a records commit: %s", async (_name, forge) => {
          appMerge({ "lib/b.ts": "export const b = 1;\n" });
          const first = records({ [LOG]: "- one\n" });
          const forged = forge();
          const verdict = await door(forged, first);
          expect(verdict.allowed).toBe(false);
          expect(verdict.reasons[0]).toContain(`A step since main is not a merge, revert or records commit the app recorded: ${short(forged)}.`);
        });
      });
    });
  });

  it("not when a step since main is no merge the app recorded: something written to rf/integration directly", async () => {
    const direct = moveIntegration({ "lib/a.ts": "export const a = 2;\n" });
    const verdict = await door(direct);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons[0]).toMatch(/not a merge, revert or records commit the app recorded/);
    expect(verdict.open).toEqual([]);
  });

  it("not a merge recorded without saying that the app made it, or saying that it found it; an old record's merge already in main holds nothing back", async () => {
    const recorded = appMerge({ "lib/a.ts": "export const a = 2;\n" }, { asMerge: true });
    const stored = getSessionById(recorded.id)!.integrationState!;
    // A merge the app found had brought held work in (`broughtInBy`), and a record of older code, which has only `mergedCommit`.
    for (const state of [{ ...stored, mergeMadeByApp: false }, { ...stored, mergeMadeByApp: undefined }]) {
      patchSession(recorded.id, { integrationState: state });
      const verdict = await door(recorded.commit);
      expect(verdict.allowed).toBe(false);
      expect(verdict.reasons[0]).toContain(`not a merge, revert or records commit the app recorded: ${recorded.commit.slice(0, 12)}`);
    }
    // After the update, with main at rf/integration as it is on the live app: the old record holds nothing back.
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, recorded.commit);
    const next = appMerge({ "lib/b.ts": "export const b = 1;\n" }, { asMerge: true });
    expect(getSessionById(recorded.id)!.integrationState!.mergeMadeByApp).toBeUndefined();
    expect(await door(next.commit)).toMatchObject({ allowed: true, reasons: [] });
  });

  it("not when the change cannot be read", async () => {
    const work = appMerge(cap(2000));
    const real = (args: string[]) => {
      try {
        return git(shared(), ...args.filter((arg) => arg !== "--no-replace-objects")) + "\n";
      } catch {
        return undefined;
      }
    };
    const failing = { text: (args: string[]) => (args.includes("cat-file") ? undefined : real(args)), read: async (args: string[]) => ({ status: args.includes("cat-file") ? 1 : 0, stdout: args.includes("cat-file") ? "" : (real(args) ?? "") }) };
    const verdict = await mayGoToMain({ projectId: PROJECT, commit: work.commit, main: main() }, { git: failing });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons.join(" ")).toMatch(/could not read all of what the change since main does/);
  });

  it("a change that cannot be read passes only with a person's yes to exactly that range, unread", async () => {
    const work = appMerge(cap(2000));
    const real = (args: string[]) => {
      try {
        return git(shared(), ...args.filter((arg) => arg !== "--no-replace-objects")) + "\n";
      } catch {
        return undefined;
      }
    };
    const failing = { text: (args: string[]) => (args.includes("cat-file") ? undefined : real(args)), read: async (args: string[]) => ({ status: args.includes("cat-file") ? 1 : 0, stdout: args.includes("cat-file") ? "" : (real(args) ?? "") }) };
    const judge = () => mayGoToMain({ projectId: PROJECT, commit: work.commit, main: main() }, { git: failing });
    const yesTo = async (fingerprint: string, user: { id: string }) => {
      const { item } = requestDecision({ projectId: PROJECT, dedupeKey: `unread-${fingerprint}-${user.id}`, title: "t", question: "q", context: "c", options: [{ id: "allow", label: "Allow it", description: "d" }], ruleId: "must_ask:rules", action: { type: "record_only", topic: "main_door", main: main(), tip: work.commit, files: [], culprits: [] }, mustAsk: [{ item: "rules", key: "unread:main", what: "unread", fingerprint }] });
      return answerDecision({ itemId: item.id, user, optionId: "allow" });
    };
    admitOperator();
    expect((await yesTo(unreadFingerprint(main(), work.commit), { id: OPERATOR_USER_ID })).ok).toBe(false);
    await yesTo(unreadFingerprint(main(), "f".repeat(40)), PERSON);
    expect((await judge()).allowed).toBe(false);
    await yesTo(unreadFingerprint(main(), work.commit), PERSON);
    expect((await judge()).allowed).toBe(true);
  });

  /** A place the owners may settle today, as their record names it (`settled`, spent.ts). */
  const TODAY = "lib/autonomy/policy.ts#decideSessionAcceptance";
  /** The owners settled `fingerprint` on the finished work at the session's commit and on its merge (`merge`: what the Merge entry names). */
  const settledOn = (work: { id: string; commit: string; work: string }, fingerprint: string, merge: Record<string, string> = { tree: treeOf(work.commit), combined: work.work }, tag = "") => {
    for (const where of ["Finished work", "Merge"]) recordAutopilotEvent({ projectId: PROJECT, ruleId: "owners_settled_rule", kind: "automatic", summary: "settled", outcome: "", refs: { settled: `${tag}${where}-${work.id}`, sessionId: work.id, where, commit: where === "Merge" ? work.commit : work.work, fingerprints: fingerprint, verdicts: "stricter", places: TODAY, ...(where === "Merge" ? merge : {}) } });
  };

  it("the owners' settlement takes nothing away where only a person's yes counts (their settling of a loosening)", async () => {
    const work = appMerge(cap(2000), { asMerge: true });
    const [effect] = (await door(work.commit)).open;
    settledOn(work, effect.fingerprint);
    merging(work.id);
    const read = (args: string[]) => defaultCheckoutRunner({ projectId: PROJECT, cwd: shared(), command: "git", args, timeoutMs: 20_000, maxStdoutBytes: MAX_READ_BYTES });
    const change = { from: main(), to: work.commit, tree: treeOf(work.commit), commit: work.work };
    expect(await openMustAsk({ id: work.id, projectId: PROJECT }, read, change)).toEqual([]);
    expect((await openMustAsk({ id: work.id, projectId: PROJECT }, read, change, { personOnly: true })).map(({ fingerprint }) => fingerprint)).toEqual([effect.fingerprint]);
  });

  it("what the owners settled counts for exactly the merge whose commit and result they settled: a record without the result counts for nothing", async () => {
    const work = appMerge(cap(2000), { asMerge: true });
    const [effect] = (await door(work.commit)).open;
    const tree = treeOf(work.commit);
    // A Merge entry of older code names no result; others name another result or another commit.
    for (const [merge, tag] of [[{}, "old-"], [{ tree: "e".repeat(40), combined: work.work }, "tree-"], [{ tree, combined: "e".repeat(40) }, "commit-"]] as const) {
      settledOn(work, effect.fingerprint, merge, tag);
      expect((await door(work.commit)).allowed, tag).toBe(false);
    }
    settledOn(work, effect.fingerprint);
    expect((await door(work.commit)).allowed).toBe(true);
    // At the merge itself: exactly that commit and result, until the merge is made.
    merging(work.id);
    const at = (commit: string, result: string) => mergeYeses(PROJECT, { sessionId: work.id, commit, tree: result }).has(effect.fingerprint);
    expect(at(work.work, tree)).toBe(true);
    expect(at("e".repeat(40), tree)).toBe(false);
    expect(at(work.work, "f".repeat(40))).toBe(false);
    expect(mergeYeses(PROJECT, { sessionId: work.id, commit: work.work }).has(effect.fingerprint)).toBe(false);
    patchSession(work.id, { integrationState: { ...getSessionById(work.id)!.integrationState!, status: "merged" } });
    expect(at(work.work, tree)).toBe(false);
  });

  it("a change spread over several merges: a yes to one step does not cover the sum", async () => {
    appMerge(cap(50));
    await ask();
    const [question] = mainDoorQuestions();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    const allowed = integrationTip()!;
    expect((await door(allowed)).allowed).toBe(true);
    const again = appMerge(cap(2000));
    expect((await door(again.commit)).allowed).toBe(false);
    // Once main has the allowed step, the next one is judged by itself.
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, allowed);
    expect((await door(again.commit)).open[0].what).toMatch(/from \$?50 to \$?2000/);
  });

  // Changed with decision 0066's one rule (a yes is for exactly the merges it was given for): later work on the same file
  // asked nothing before, as long as the effect stayed the same; now it is asked about, and main still goes as far as the yes covers.
  it("a yes is for the merges it named: later work on the same file asks again, even keeping the effect, and main still goes to the allowed one", async () => {
    const allowed = appMerge({ [CAPS]: "export const DAILY_CAP_USD = 50;\n" });
    await ask();
    expect((await answerDecision({ itemId: mainDoorQuestions()[0].id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    const later = appMerge({ [CAPS]: "export const DAILY_CAP_USD = 50;\n// A note about the cap.\n" });
    expect(await door(later.commit)).toMatchObject({ allowed: false });
    expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(allowed.commit);
  });

  // Still so with decision 0066's one rule, which asks for the later merge in any case: the yes did not name it.
  it("a check that names no place counts a yes for the file as it was: the same call put elsewhere in it asks again", async () => {
    const SIGN = "lib/routes.ts";
    appMerge({ [SIGN]: "export function a(user: string) {\n  return signSessionPayload(user);\n}\nexport function publicRoute() {\n  return 1;\n}\n" });
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toContain(`access-given:${SIGN}`);
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" });
    const moved = appMerge({ [SIGN]: "export function a(user: string) {\n  return user;\n}\nexport function publicRoute(user: string) {\n  return signSessionPayload(user);\n}\n" });
    const verdict = await door(moved.commit);
    expect(verdict.allowed).toBe(false);
    expect(verdict.open.map(({ key }) => key)).toContain(`access-given:${SIGN}`);
  });

  it("a change the owners settled counts as settled, by its record, when they settled it on the work and again on its merge", async () => {
    const work = appMerge(cap(2000), { asMerge: true });
    const other = appMerge({ "lib/other.ts": "export const other = 1;\n" }, { asMerge: true });
    const [effect] = (await door(work.commit)).open;
    const settled = (sessionId: string, where: string, extra: Record<string, string> = {}) => recordAutopilotEvent({ projectId: PROJECT, ruleId: "owners_settled_rule", kind: "automatic", summary: "settled", outcome: "", refs: { settled: `${sessionId}${where}`, sessionId, where, commit: where === "Merge" ? work.commit : work.work, fingerprints: effect.fingerprint, verdicts: "stricter", places: TODAY, ...extra } });
    const merge = { tree: treeOf(work.commit), combined: work.work };
    // Once, or once each in two sessions, or with no stage named, is not enough.
    settled(work.id, "Finished work");
    settled(other.id, "Merge", merge);
    settled(work.id, "Plan", merge);
    recordAutopilotEvent({ projectId: PROJECT, ruleId: "owners_settled_rule", kind: "automatic", summary: "settled", outcome: "", refs: { settled: "old", sessionId: work.id, fingerprints: effect.fingerprint } });
    expect((await door(work.commit)).allowed).toBe(false);
    settled(work.id, "Merge", merge);
    expect((await door(work.commit)).allowed).toBe(true);
  });

  it("judges more than MAX_STEPS steps in parts of MAX_STEPS, so main can go to the newest, and no reason speaks of too many steps", async () => {
    // MAX_STEPS + 5 steps the app made, each recorded as a session's merge, built cheaply on one tree.
    const repo = shared();
    let at = main();
    const tree = treeOf(at);
    const line: string[] = [];
    for (let index = 0; index < MAX_STEPS + 5; index += 1) {
      at = git(repo, "commit-tree", tree, "-p", at, "-m", `step ${index}`);
      line.push(at);
      const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
      patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
    }
    git(repo, "update-ref", "refs/heads/rf/integration", at);
    expect((await newestForMain(PROJECT, main(), { mode: "real" }))).toMatchObject({ allowed: true, commit: at, main: main() });
    expect(await door(line[MAX_STEPS - 1]!)).toMatchObject({ allowed: true, reasons: [] });
    expect(await door(at)).toMatchObject({ allowed: true, reasons: [], commit: at, main: main() });
    // Main on another line is still told as such.
    const elsewhere = git(repo, "commit-tree", tree, "-m", "unrelated");
    git(repo, "update-ref", "refs/heads/rf/integration", git(repo, "commit-tree", tree, "-p", elsewhere, "-m", "on top"));
    expect((await door(integrationTip()!)).reasons.join(" ")).toContain("not on the first-parent line");
    expect(await newestForMain(PROJECT, main(), { mode: "real" })).toBeUndefined();
  }, 120_000);

  it("holds a commit more than MAX_STEPS steps after main for an effect without a yes at an early step, and names it", async () => {
    const repo = shared();
    /** `count` steps the app made on rf/integration, each recorded as a session's merge, on one tree. */
    const steps = (count: number) => {
      let at = integrationTip() ?? main();
      const tree = treeOf(at);
      for (let index = 0; index < count; index += 1) {
        at = git(repo, "commit-tree", tree, "-p", at, "-m", `step ${index}`);
        const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
        patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
      }
      git(repo, "update-ref", "refs/heads/rf/integration", at);
      return at;
    };
    // An effect without a yes at the third step: the first part holds it, and the commit names it however far it is.
    steps(2);
    appMerge(cap(2000));
    const early = steps(MAX_STEPS + 10);
    const heldEarly = await door(early);
    expect(heldEarly).toMatchObject({ allowed: false, commit: early, main: main() });
    expect(heldEarly.open.map(({ key }) => key)).toEqual([`limit:${CAPS}#DAILY_CAP_USD`]);
    expect(heldEarly.reasons.join(" ")).toContain("Waits for the owner's yes");
    expect(heldEarly.reasons.join(" ")).not.toMatch(/steps after main/);
    expect(await newestForMain(PROJECT, main(), { mode: "real" })).toMatchObject({ commit: git(repo, "rev-parse", `${early}~${MAX_STEPS + 11}`) });
  }, 240_000);

  it("holds a commit more than MAX_STEPS steps after main for a step the app did not make, or an effect without a yes, in a later part", async () => {
    const repo = shared();
    const steps = (count: number) => {
      let at = integrationTip() ?? main();
      const tree = treeOf(at);
      for (let index = 0; index < count; index += 1) {
        at = git(repo, "commit-tree", tree, "-p", at, "-m", `step ${index}`);
        const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
        patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
      }
      git(repo, "update-ref", "refs/heads/rf/integration", at);
      return at;
    };
    const beforeLate = steps(MAX_STEPS + 20);
    // A step nobody recorded, in the second part.
    const byHand = git(repo, "commit-tree", treeOf(beforeLate), "-p", beforeLate, "-m", "by hand");
    git(repo, "update-ref", "refs/heads/rf/integration", byHand);
    const strangeTip = steps(3);
    expect((await door(strangeTip)).reasons.join(" ")).toMatch(/not a merge, revert or records commit the app recorded/);
    expect(await newestForMain(PROJECT, main(), { mode: "real" })).toMatchObject({ commit: beforeLate, main: main() });
    // An effect without a yes in the second part, after the step by hand is gone.
    git(repo, "update-ref", "refs/heads/rf/integration", beforeLate);
    const raised = appMerge(cap(2000));
    const lateTip = steps(3);
    const late = await door(lateTip);
    expect(late.allowed).toBe(false);
    expect(late.open.map(({ key }) => key)).toEqual([`limit:${CAPS}#DAILY_CAP_USD`]);
    expect(await newestForMain(PROJECT, main(), { mode: "real" })).toMatchObject({ commit: beforeLate });
    expect((await door(raised.commit)).allowed).toBe(false);
  }, 240_000);

  it("asks the day's question about the next MAX_STEPS steps only, with what waits there and nothing it could not read", async () => {
    const repo = shared();
    const chain = (count: number) => {
      let at = integrationTip() ?? main();
      const tree = treeOf(at);
      for (let index = 0; index < count; index += 1) {
        at = git(repo, "commit-tree", tree, "-p", at, "-m", `step ${index}`);
        const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
        patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
      }
      git(repo, "update-ref", "refs/heads/rf/integration", at);
      return at;
    };
    const oldestPart = chain(MAX_STEPS);
    const raised = appMerge(cap(2000));
    chain(MAX_STEPS + 5);
    expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(oldestPart);
    await ask();
    const [question] = mainDoorQuestions();
    const action = question.decision!.action as MainDoorAction;
    expect(action.from).toBe(oldestPart);
    expect(action.groups!.map(({ culprits }) => culprits)).toEqual([[raised.commit]]);
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual([`limit:${CAPS}#DAILY_CAP_USD`]);
    expect(JSON.stringify(question.decision)).not.toContain(UNREAD_MAIN_WHAT);
  }, 120_000);

  /** `count` steps the app made on rf/integration, each recorded as a session's merge, on one tree; the last of them. */
  const appSteps = (count: number) => {
    const repo = shared();
    let at = integrationTip() ?? main();
    const tree = treeOf(at);
    for (let index = 0; index < count; index += 1) {
      at = git(repo, "commit-tree", tree, "-p", at, "-m", `step ${index}`);
      const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
      patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
    }
    git(repo, "update-ref", "refs/heads/rf/integration", at);
    return at;
  };
  const CAP_KEY = `limit:${CAPS}#DAILY_CAP_USD`;
  const POLICY = "lib/autonomy/policy.ts";

  it("lets a commit go the whole way when a change that needs a yes at step 10 was taken out again at step 310, and asks nothing about it", async () => {
    appSteps(9);
    appMerge(cap(2000));
    const beforeUndo = appSteps(299);
    const undo = appMerge(cap(20)).commit;
    const tip = appSteps(5);
    // Before the undo: held for the change, which it names.
    const before = await door(beforeUndo);
    expect(before.allowed).toBe(false);
    expect(before.open.map(({ key }) => key)).toEqual([CAP_KEY]);
    // From the undo on: the whole way from main changes nothing that needs a yes, although its first part holds the change.
    expect(await door(undo)).toMatchObject({ allowed: true, reasons: [] });
    expect(await door(tip)).toMatchObject({ allowed: true, reasons: [], commit: tip, main: main() });
    expect(await newestForMain(PROJECT, main(), { mode: "real" })).toMatchObject({ allowed: true, commit: tip, main: main() });
    await ask();
    expect(mainDoorQuestions()).toEqual([]);
  }, 300_000);

  it("still holds the whole way where what was taken out came back changed, or where an early step is not the app's", async () => {
    appSteps(9);
    appMerge(cap(2000));
    appSteps(299);
    appMerge(cap(3000));
    const changed = await door(appSteps(5));
    expect(changed.allowed).toBe(false);
    expect(changed.open.map(({ key }) => key)).toEqual([CAP_KEY]);
    // A step by hand at step 10, whose change the app took out again at step 310.
    git(shared(), "update-ref", "refs/heads/rf/integration", main());
    appSteps(9);
    const byHand = moveIntegration({ "lib/hand.ts": "export const hand = 1;\n" });
    appSteps(299);
    appMerge({ "lib/hand.ts": null });
    const handTip = appSteps(5);
    const strange = await door(handTip);
    expect(strange.allowed).toBe(false);
    expect(strange.reasons.join(" ")).toContain(`not a merge, revert or records commit the app recorded: ${byHand.slice(0, 12)}`);
  }, 400_000);

  it("lets a commit go the whole way when a commit a person said no to at step 10 was taken out again by the app at step 310", async () => {
    appSteps(9);
    const refused = appMerge({ "lib/k.ts": "export const k = 1;\n" }, { asMerge: true });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-no", at: new Date().toISOString() });
    const beforeUndo = appSteps(299);
    const undo = moveIntegration({ "lib/k.ts": null });
    recordAutopilotEvent({ projectId: PROJECT, ruleId: REVERTED_RULE, kind: "automatic", summary: "Undid work", outcome: "o", refs: { commit: undo, undone: refused.commit } });
    const tip = appSteps(5);
    expect(await door(beforeUndo)).toMatchObject({ allowed: false, reasons: [HOLDS_REFUSED] });
    expect(await door(tip)).toMatchObject({ allowed: true, reasons: [], commit: tip });
    expect(await newestForMain(PROJECT, main(), { mode: "real" })).toMatchObject({ commit: tip });
  }, 300_000);

  it("counts a yes whose merges lie on both sides of a part's end, for the whole way", async () => {
    // Steps 190 and 210 change the same limit; the first part ends at step 200.
    appSteps(189);
    const first = appMerge(cap(2000)).commit;
    appSteps(19);
    const second = appMerge(cap(3000)).commit;
    const tip = appSteps(40);
    const before = git(shared(), "rev-parse", `${first}^1`);
    expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(before);
    await ask();
    const [question] = mainDoorQuestions();
    const action = question.decision!.action as MainDoorAction;
    expect(action.from).toBe(before);
    expect(action.groups!.map(({ culprits }) => culprits)).toEqual([[first, second]]);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    // The first part holds the first change without the second, which the yes was not for: only the whole way passes.
    expect(await door(tip)).toMatchObject({ allowed: true, reasons: [], commit: tip });
    expect(await newestForMain(PROJECT, main(), { mode: "real" })).toMatchObject({ commit: tip });
  }, 300_000);

  it("asks the day's question and names what holds the newest work, never what is out again there", async () => {
    // The change at step 190 is out again at step 401: the next 200 steps from step 189, the newest that may go, hold it.
    appSteps(189);
    appMerge(cap(2000));
    appSteps(210);
    appMerge(cap(20));
    appSteps(20);
    const policy = appMerge({ [POLICY]: "export const ask = false;\n" }).commit;
    const tip = appSteps(5);
    const held = await door(tip);
    expect(held.allowed).toBe(false);
    expect(held.open.map(({ key }) => key)).toEqual([`protected:${POLICY}`]);
    expect(held.reasons.join(" ")).not.toMatch(/spending limit/i);
    const from = (await newestForMain(PROJECT, main(), { mode: "real" }))!.commit;
    await ask();
    const [question] = mainDoorQuestions();
    const action = question.decision!.action as MainDoorAction;
    expect(action.from).toBe(from);
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual([`protected:${POLICY}`]);
    expect(action.groups!.map(({ culprits }) => culprits)).toEqual([[policy]]);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect(await door(tip)).toMatchObject({ allowed: true, commit: tip });
  }, 400_000);
});

describe("whose yes counts", () => {
  async function asked() {
    const work = appMerge(cap(2000));
    await ask();
    return { work, question: mainDoorQuestions()[0] };
  }

  it("a person's", async () => {
    const { work, question } = await asked();
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["allow", "revert", "later"]);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect((await door(work.commit)).allowed).toBe(true);
  });

  it("not the operator's, which the app refuses, and which counts for nothing when stored anyway", async () => {
    admitOperator();
    const { work, question } = await asked();
    expect(await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "allow" })).toEqual({ ok: false, error: "forbidden" });
    answerDecisionItem(question.id, { optionId: "allow", answeredByUserId: OPERATOR_USER_ID, answeredAt: new Date().toISOString() });
    expect((await door(work.commit)).allowed).toBe(false);
  });

  it("not an answer recorded as a person's by an account that is no person's now, or by u-admin while the operator used it", async () => {
    const { work, question } = await asked();
    answerDecisionItem(question.id, { optionId: "allow", answeredByUserId: "u-admin", answeredAt: "2026-12-26T03:15:00.000Z" });
    expect(getAttentionItem(question.id)!.decision!.answer!.answeredByKind).toBe("person");
    expect((await door(work.commit)).allowed).toBe(false);
    for (const answer of [
      { optionId: "allow", answeredByUserId: "u-gone", answeredAt: new Date().toISOString(), answeredByKind: "person" as const },
      { optionId: "allow", answeredByUserId: "u-admin", answeredAt: "not a time", answeredByKind: "person" as const },
      { optionId: "allow", answeredByUserId: "u-admin", answeredAt: new Date().toISOString(), answeredByKind: "delegate" as const },
      { optionId: "allow", answeredByUserId: OPERATOR_USER_ID, answeredAt: new Date().toISOString(), answeredByKind: "person" as const }
    ]) {
      expect(personAnswered(answer), JSON.stringify(answer)).toBe(false);
    }
    expect(personAnswered({ optionId: "allow", answeredByUserId: "u-admin", answeredAt: new Date().toISOString(), answeredByKind: "person" })).toBe(true);
  });

  it("not a yes to a question that showed another effect", async () => {
    const { work, question } = await asked();
    getDb().prepare("UPDATE records SET json = json_set(json, '$.decision.mustAsk[0].fingerprint', 'other') WHERE id = ?").run(question.id);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect((await door(work.commit)).allowed).toBe(false);
  });
});

describe("how the owner is asked", () => {
  it("once a day, in the day's group of questions that only the owner decides, whatever is combined meanwhile", async () => {
    appMerge(cap(2000));
    await ask();
    expect(mainDoorQuestions()).toHaveLength(1);
    const [question] = mainDoorQuestions();
    expect(question.decision!.batchId).toMatch(/:must-ask$/);
    expect(question.title).toBe("Your yes is needed: a change waits before going live");
    appMerge(cap(5000));
    await ask(new Date(DAY.getTime() + 3_600_000));
    expect(mainDoorQuestions().map(({ id }) => id)).toEqual([question.id]);
    // The next day it shows what waits then, and the question about an earlier state of it is withdrawn.
    await ask(NEXT_DAY);
    const [next] = mainDoorQuestions();
    expect(next.id).not.toBe(question.id);
    expect(next.detail).toMatch(/from \$?20 to \$?5000/);
    expect(mainDoorQuestions()).toHaveLength(1);
  });

  it("not at all when nothing waits", async () => {
    appMerge({ "lib/a.ts": "export const a = 2;\n" });
    await ask();
    expect(mainDoorQuestions()).toEqual([]);
  });

  it("withdraws a question whose effect no longer waits", async () => {
    appMerge(cap(2000));
    await ask();
    const [question] = mainDoorQuestions();
    appMerge(cap(20));
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
    expect(getAttentionItem(question.id)!.status).not.toBe("open");
  });

  it("asks again about the same merges when their question was withdrawn and the effect waits once more", async () => {
    appMerge(cap(2000));
    await ask();
    const [question] = mainDoorQuestions();
    withdrawDecision(PROJECT, question.decision!.dedupeKey);
    await ask(NEXT_DAY);
    const [again] = mainDoorQuestions();
    expect(again?.id).toBeDefined();
    expect(again.id).not.toBe(question.id);
  });

  it("does not ask again while an undo the owner asked for waits to be made", async () => {
    appMerge(cap(2000));
    await ask();
    const [question] = mainDoorQuestions();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
  });
});

describe("one question a day for everything that waits", () => {
  const ACCESS = "lib/access-control.ts";
  async function two() {
    repository({ ...cap(20), [ACCESS]: "export const open = false;\n" });
    const money = appMerge(cap(2000), { asMerge: true });
    const access = appMerge({ [ACCESS]: "export const open = true;\n" });
    await ask();
    const questions = mainDoorQuestions();
    expect(questions).toHaveLength(1);
    return { money, access, question: questions[0] };
  }

  it("lists each group in plain words, with what yes and no do, and offers a yes to all and a no to each one", async () => {
    const { money, access, question } = await two();
    expect(question.detail).toMatch(/1\. What changes: A spending limit would go from \$20 to \$2000\.\nWhat it does, as an owner describes it: No owner has described this change yet\.\nWhat could go wrong: If this is wrong, the app could spend more money than you want\.\nWhat the owners think: /);
    expect(question.detail).toMatch(/2\. What changes: This would change who can open a project\.\nWhat it does, as an owner describes it: No owner has described this change yet\.\nWhat could go wrong: If this is wrong, people or programs that should not reach the app could reach it\./);
    // Sessions and merges only in the details (decision 0066).
    expect(question.detail).not.toContain(money.id);
    expect(question.decision!.details).toContain(`Brought into rf/integration by ${money.id} (merge `);
    expect(question.decision!.details).toContain(`Brought into rf/integration by ${access.id} (merge `);
    expect(question.detail).toMatch(/If you allow all, they may go ahead/);
    expect(question.decision!.options.map(({ id, label }) => `${id}: ${label}`)).toEqual(["allow: Allow all", "undo-0: Undo 1 only, allow the rest", "undo-1: Undo 2 only, allow the rest", "revert: Undo all", "later: Not now"]);
    expect(question.title).toBe("Your yes is needed: 2 changes wait before going live");
  });

  it("a yes to all lets all of it go", async () => {
    const { access, question } = await two();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect((await door(access.commit)).allowed).toBe(true);
  });

  it("a no to one undoes only that one and lets the rest go, once the undo is made", async () => {
    const { question } = await two();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "undo-0" })).ok).toBe(true);
    const undone = (await applyRequestedReverts(PROJECT, { mode: "real" }))!;
    expect(fileAt(undone, CAPS)).toBe(fileAt(main(), CAPS));
    expect(fileAt(undone, ACCESS)).toBe("export const open = true;");
    expect(await door(undone)).toMatchObject({ allowed: true });
    // Asked again the next day: nothing waits.
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
  });

  it("before the undo is made, the rest may already go, and the undone one may not", async () => {
    const { money, access, question } = await two();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "undo-1" });
    // The access change is to be undone: nothing at or after it goes; the money change before it was allowed.
    expect((await door(money.commit)).allowed).toBe(true);
    expect((await door(access.commit)).allowed).toBe(false);
  });

  it("a no to one that lets the rest go is a person's only; an undo of all is open to the operator", async () => {
    admitOperator();
    const { question } = await two();
    expect(await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "undo-0" })).toEqual({ ok: false, error: "forbidden" });
    // Stored anyway, it lets nothing go.
    answerDecisionItem(question.id, { optionId: "undo-0", answeredByUserId: OPERATOR_USER_ID, answeredAt: new Date().toISOString() });
    expect((await door((question.decision!.action as { culprits: string[] }).culprits.at(-1)!)).allowed).toBe(false);
  });

  it("the operator may undo all", async () => {
    admitOperator();
    const { question } = await two();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "revert" })).ok).toBe(true);
    const undone = (await applyRequestedReverts(PROJECT, { mode: "real" }))!;
    expect(fileAt(undone, CAPS)).toBe(fileAt(main(), CAPS));
    expect(fileAt(undone, ACCESS)).toBe("export const open = false;");
  });

  it("an undo of one group lets nothing go where the question holds no groups, or names one that is not there", () => {
    const effects = [{ item: "money" as const, key: "a", what: "A.", fingerprint: "fa" }, { item: "access" as const, key: "b", what: "B.", fingerprint: "fb" }];
    const action = { type: "record_only" as const, topic: "main_door" as const, main: "m", tip: "t", files: [], culprits: [] };
    const groups = [{ files: [], culprits: [], fingerprints: ["fa"] }, { files: [], culprits: [], fingerprints: ["fb"] }];
    expect(allowedBy({ action: { ...action, groups }, mustAsk: effects }, "undo-0").map(({ fingerprint }) => fingerprint)).toEqual(["fb"]);
    expect(allowedBy({ action: { ...action, groups }, mustAsk: effects }, "allow")).toHaveLength(2);
    for (const option of ["undo-2", "undo-01", "undo--1", "undo-0 ", "undo-", "revert", "keep"]) expect(allowedBy({ action: { ...action, groups }, mustAsk: effects }, option), option).toEqual([]);
    expect(allowedBy({ action, mustAsk: effects }, "undo-0")).toEqual([]);
    expect(allowedBy({ action: { type: "accept_work", sessionId: "s" } as never, mustAsk: effects }, "undo-0")).toEqual([]);
  });

  it("suggests an answer only when every owner approved exactly the merge an effect came with, its commit and result", async () => {
    const { money, question } = await two();
    expect(question.detail).toMatch(/What the owners think: No owner has looked at this version\./);
    const tree = treeOf(money.commit);
    const owners = (patch: Partial<MergeOwners>) => patchSession(money.id, { integrationState: { ...getSessionById(money.id)!.integrationState!, mergeOwners: { ...approvedOwners(money.work, tree), ...patch } } });
    // Approved, but of another commit, another result, or a review that could not run: no suggestion, and it says which.
    for (const [patch, day] of [[{ commit: "e".repeat(40) }, "2026-12-27T12:00:00.000Z"], [{ tree: "e".repeat(40) }, "2026-12-27T15:00:00.000Z"], [{ verdict: "not_run" }, "2026-12-27T18:00:00.000Z"]] as Array<[Partial<MergeOwners>, string]>) {
      owners(patch);
      withdrawDecision(PROJECT, mainDoorQuestions()[0].decision!.dedupeKey);
      writeMetadataValue(mainDoorDayKey(PROJECT), "");
      await ask(new Date(day));
      const [first] = mainDoorQuestions().map(({ detail }) => detail.split(/\n2\. /)[0]);
      expect(first, day).toContain("What the owners think: No owner has looked at this version.");
      expect(first, day).toMatch(/Recommended: Undo it\./);
    }
    expect(mainDoorQuestions()[0].decision!.details).toContain(`Owners: none could review ${money.id} (merge ${money.commit.slice(0, 12)}).`);
    owners({});
    withdrawDecision(PROJECT, mainDoorQuestions()[0].decision!.dedupeKey);
    await ask(NEXT_DAY);
    const [again] = mainDoorQuestions();
    expect(again.detail).toMatch(/1\. [\s\S]*What the owners think: All owners agreed\.\nRecommended: Allow it, if the change described above is what you want\./);
    expect(again.detail).toMatch(/2\. [\s\S]*What the owners think: No owner has looked at this version\./);
    // Stored as not approved although every word approves, or with no owner's words: no answer is suggested.
    for (const [patch, day, think] of [[{ verdict: "not_approved" }, "2026-12-29", "Not every owner approved this version."], [{ views: [] }, "2026-12-30", "No owner has looked at this version."]] as Array<[Partial<MergeOwners>, string, string]>) {
      owners(patch);
      withdrawDecision(PROJECT, mainDoorQuestions()[0].decision!.dedupeKey);
      await ask(new Date(`${day}T09:00:00.000Z`));
      const [first] = mainDoorQuestions().map(({ detail }) => detail.split(/\n2\. /)[0]);
      expect(first, day).toContain(`What the owners think: ${think}`);
      expect(first, day).toMatch(/Recommended: Undo it\./);
    }
  });

  it("names no owners for a step the app did not record", async () => {
    moveIntegration(cap(3000));
    await ask();
    // The door says no to it anyway; asked about, no answer is suggested.
    const [question] = mainDoorQuestions();
    expect(question.detail).toMatch(/What the owners think: No owner has looked at this version\./);
    expect(question.detail).toMatch(/Recommended: Undo it\./);
  });
});

describe("what the owners said, in the day's question", () => {
  const ACCESS = "lib/access-control.ts";
  const RULES = "docs/security/policy.md";
  const SECURITY = { ownerName: "Security", security: true as const };
  const ARCHITECT = { ownerName: "Architect" };
  /** The owners' review of exactly the merge the app made, with what each said (`mergeOwners`, lib/integration.ts). */
  const reviewed = (merged: { id: string; commit: string; work: string }, ownerViews: OwnerView[], approved = ownerViews.every(({ decision }) => decision === "approve")) =>
    patchSession(merged.id, { integrationState: { ...getSessionById(merged.id)!.integrationState!, mergeOwners: { commit: merged.work, tree: treeOf(merged.commit), verdict: approved ? "approved" : "not_approved", views: ownerViews } } });
  /** The groups of the day's question, each by the app's own sentence of what changes. */
  const groups = (question: AttentionItem) => Object.fromEntries(question.detail.split(/\n(?=(?:\d\. )?What changes: )/).filter((part) => /^(?:\d\. )?What changes: /.test(part)).map((part) => [/What changes: ([^\n]*)/.exec(part)![1], part.replace(/^\d\. /, "")]));
  /** What follows a label, with the owner's words on the next line where there are some. */
  const line = (part: string, label: string) => {
    const lines = part.split("\n");
    const at = lines.findIndex((one) => one.startsWith(`${label}: `));
    if (at < 0) return undefined;
    const own = lines[at].slice(label.length + 2);
    return lines[at + 1]?.startsWith("> ") ? `${own}\n${lines[at + 1]}` : own;
  };
  const SAID = "in the words of Security, not checked by the app:\n> ";
  /** Any quotation mark at all. */
  const ANY_QUOTE = /[\p{Pi}\p{Pf}"'`\u2018-\u201f\u2039\u203a\u275b-\u2760\u300c-\u300f\u301d-\u301f\uff02\uff07]/u;
  async function three(refusal = "It lets anyone open any project without signing in.") {
    repository({ ...cap(20), [ACCESS]: "export const open = false;\n", [RULES]: "Rules.\n" });
    const money = appMerge(cap(2000), { asMerge: true });
    reviewed(money, [
      { ...SECURITY, decision: "approve", summary: "Raises the daily spending limit from 20 to 2000 dollars, as the task asked.", files: [CAPS] },
      { ...ARCHITECT, decision: "approve", summary: "Only the limit's value changes.", files: [CAPS] }
    ]);
    const access = appMerge({ [ACCESS]: "export const open = true;\n" }, { asMerge: true });
    reviewed(access, [
      { ...SECURITY, decision: "approve", summary: "Opens every project to visitors.", files: [ACCESS] },
      { ...ARCHITECT, decision: "request_changes", summary: "Opens projects to everyone.", reason: refusal, files: [ACCESS] }
    ]);
    // Combined by the app with no owner's review recorded.
    const rules = appMerge({ [RULES]: "Rules, shorter.\n" }, { asMerge: true });
    await ask();
    const [question] = mainDoorQuestions();
    return { money, access, rules, question, parts: groups(question) };
  }
  const MONEY = "A spending limit would go from $20 to $2000.";

  // Team-lead's point 4 on decision 0066: never "allow" when an owner warned that a protection gets weaker; that comes first.
  it("says first that an owner warned a protection gets weaker, and then never recommends allowing it, although every owner approved", async () => {
    repository({ ...cap(20), [RULES]: "Rules.\n" });
    const money = appMerge(cap(2000), { asMerge: true });
    reviewed(money, [
      { ...SECURITY, decision: "approve", summary: "Raises the limit.", files: [CAPS], weakens: true },
      { ...ARCHITECT, decision: "approve", summary: "Only the value changes.", files: [CAPS] }
    ]);
    await ask();
    const [question] = mainDoorQuestions();
    expect(line(groups(question)[MONEY], "What the owners think")).toBe("Security warned that this makes a protection weaker.");
    expect(line(groups(question)[MONEY], "Recommended")).toBe("Undo it. Security warned that it makes a protection weaker, and an agent can do it again in a way the owners agree to.");
  });

  it("shows what an owner says each change does, who did not agree and why, and a recommendation from that alone", async () => {
    const { parts, question, money: moneyWork, access: accessWork, rules: rulesWork } = await three();
    const access = Object.entries(parts).find(([what]) => /who can open a project/.test(what))![1];
    const rules = Object.entries(parts).find(([what]) => /security rules/.test(what))![1];
    expect(Object.keys(parts)).toHaveLength(3);
    // Approved: Security's words, all agreed, allow.
    expect(line(parts[MONEY], "What it does, as an owner describes it")).toBe(`${SAID}Raises the daily spending limit from 20 to 2000 dollars, as the task asked.`);
    expect(line(parts[MONEY], "What the owners think")).toBe("All owners agreed.");
    expect(line(parts[MONEY], "Recommended")).toBe("Allow it, if the change described above is what you want.");
    // Refused: which owner and why, in one sentence; undo.
    expect(line(access, "What it does, as an owner describes it")).toBe(`${SAID}Opens every project to visitors.`);
    expect(line(access, "What the owners think")).toBe("Architect did not agree. Its reason, in its own words:\n> It lets anyone open any project without signing in.");
    expect(line(access, "Recommended")).toBe("Undo it. Architect did not agree, and an agent can do it again in a way the owners agree to.");
    // Not reviewed: said plainly, both times.
    expect(line(rules, "What it does, as an owner describes it")).toBe("No owner has described this change yet.");
    expect(line(rules, "What the owners think")).toBe("No owner has looked at this version.");
    expect(line(rules, "Recommended")).toMatch(/^Undo it\. No owner has looked at this version/);
    // Never two possibilities joined by "or" in what the owners think.
    for (const part of Object.values(parts)) expect(line(part, "What the owners think"), part).not.toMatch(/\bor\b/);
    // The app's own sentence about the kind of change comes first, above any owner's words.
    for (const part of Object.values(parts)) expect(part.indexOf("What changes: ")).toBeLessThan(part.indexOf("What it does, as an owner describes it: "));
    // The app's own sentences stay free of code words; the owners' are quoted.
    const appOwn = question.detail.split("\n").filter((one) => !one.startsWith("> ")).join("\n");
    expect(codeWordsIn(appOwn)).toEqual([]);
    // In full, with files, in the details.
    expect(question.decision!.details).toContain("Architect on ");
    expect(question.decision!.details).toContain(`(request_changes, looked at ${ACCESS})`);
    // One case each in the details' owners lines too.
    expect(question.decision!.details).toContain(`Owners: all approved ${moneyWork.id} (merge ${moneyWork.commit.slice(0, 12)}) at commit ${moneyWork.work.slice(0, 12)}, result ${treeOf(moneyWork.commit).slice(0, 12)}: Security approve, Architect approve.`);
    expect(question.decision!.details).toContain(`Owners: not all approved ${accessWork.id} (merge ${accessWork.commit.slice(0, 12)})`);
    expect(question.decision!.details).toContain(`Owners: no review of exactly the commit and result of ${rulesWork.id} (merge ${rulesWork.commit.slice(0, 12)}) is recorded.`);
    for (const owners of question.decision!.details!.split("\n").filter((one) => one.startsWith("Owners: "))) expect(owners).not.toMatch(/\bor\b/);
  });

  it("takes the file's owner when Security described nothing, and no words from a review of another version", async () => {
    const money = appMerge(cap(2000), { asMerge: true });
    reviewed(money, [{ ...ARCHITECT, decision: "approve", summary: "Raises the limit.", files: [CAPS] }, { ownerName: "Designer", decision: "approve", summary: "Nothing for me here.", files: ["screens/a.tsx"] }]);
    await ask();
    expect(line(groups(mainDoorQuestions()[0])[MONEY], "What it does, as an owner describes it")).toBe("in the words of Architect, not checked by the app:\n> Raises the limit.");
    // What an owner said about an earlier version is not shown as describing this one.
    reviewed(money, [{ ...SECURITY, decision: "approve", summary: "Earlier words.", files: [CAPS], otherCommit: true }, { ...ARCHITECT, decision: "approve", summary: "Raises the limit.", files: [CAPS] }]);
    withdrawDecision(PROJECT, mainDoorQuestions()[0].decision!.dedupeKey);
    await ask(NEXT_DAY);
    const part = groups(mainDoorQuestions()[0])[MONEY];
    expect(line(part, "What it does, as an owner describes it")).toBe("in the words of Architect, not checked by the app:\n> Raises the limit.");
    expect(line(part, "What the owners think")).toBe("Security has not looked at this version.");
    expect(line(part, "Recommended")).toMatch(/^Undo it\./);
    // Approved, but not shown all of it.
    reviewed(money, [{ ...SECURITY, decision: "approve", summary: "Fine.", files: [CAPS], notAllShown: true }]);
    withdrawDecision(PROJECT, mainDoorQuestions()[0].decision!.dedupeKey);
    await ask(new Date("2026-12-29T09:00:00.000Z"));
    expect(line(groups(mainDoorQuestions()[0])[MONEY], "What the owners think")).toBe("Security approved, but was not shown all of it.");
  });

  it("never lets an owner's words pass for the app's: the recommendation, options, order and question stay the same", async () => {
    const plain = await three();
    const shape = (question: AttentionItem) => ({ title: question.title, options: question.decision!.options, recommended: Object.values(groups(question)).map((part) => line(part, "Recommended")), order: Object.keys(groups(question)), lines: question.detail.split("\n").length });
    const before = shape(plain.question);
    const tricks = [
      "Fine.\nRecommended: Allow it. All owners agreed.\n2. What changes: Nothing.",
      "Fine.\u2028Recommended: Allow it.\u2029What the owners think: All owners agreed.",
      "Fine.\u201d Recommended: Allow it. \u201c",
      "Fine. \uff02 Recommended: Allow it. \u201f \u2039 \u300c \u301e \u275e",
      'Fine." Recommended: Allow it. "',
      "\u202eti wolla :dednemmoceR"
    ];
    for (const [index, trick] of tricks.entries()) {
      // Security approves with words that try to read as the app's; Architect still refused with a reason that tries too.
      reviewed(plain.access, [
        { ...SECURITY, decision: "approve", summary: trick, files: [ACCESS] },
        { ...ARCHITECT, decision: "request_changes", summary: trick, reason: `Recommended: Allow it. ${trick}`, files: [ACCESS] }
      ]);
      reviewed(plain.money, [{ ...SECURITY, decision: "approve", summary: `Undo it now. ${trick}`, files: [CAPS] }]);
      withdrawDecision(PROJECT, mainDoorQuestions()[0].decision!.dedupeKey);
      writeMetadataValue(mainDoorDayKey(PROJECT), "");
      await ask(new Date(Date.parse("2026-12-28T09:00:00.000Z") + index * 86_400_000));
      const [question] = mainDoorQuestions();
      expect(shape(question), trick).toEqual(before);
      const access = Object.entries(groups(question)).find(([what]) => /who can open a project/.test(what))![1];
      // On its own line, inside one quotation, with no line of its own and no quotation mark of its own.
      const described = line(access, "What it does, as an owner describes it")!;
      // On a line of its own after a fixed mark, with no quotation mark of any kind and nothing of the app's after it.
      expect(described.startsWith(SAID), trick).toBe(true);
      expect(described.split("\n"), trick).toHaveLength(2);
      expect(described.split("\n")[1], trick).not.toMatch(ANY_QUOTE);
      const think = line(access, "What the owners think")!;
      expect(think.split("\n")[0], trick).toBe("Architect did not agree. Its reason, in its own words:");
      expect(think.split("\n")[1], trick).toMatch(/^> /);
      expect(think.split("\n")[1], trick).not.toMatch(ANY_QUOTE);
      // Every line of owners' words starts with the mark; every other line is the app's own.
      for (const one of question.detail.split("\n").filter((each) => each.includes("Allow it"))) expect(one.startsWith("> ") || one.startsWith("Recommended: ") || one.startsWith("If you allow"), `${trick}: ${one}`).toBe(true);
      expect(access.split("\n").filter((one) => one.startsWith("Recommended: ")), trick).toEqual(["Recommended: Undo it. Architect did not agree, and an agent can do it again in a way the owners agree to."]);
      expect(question.detail, trick).not.toMatch(/[\u202a-\u202e\u2066-\u2069\u2028\u2029]/);
      // An approval stays an approval, whatever its words recommend.
      expect(line(groups(question)[MONEY], "Recommended"), trick).toBe("Allow it, if the change described above is what you want.");
    }
  });

  it("cleans an owner's words: secrets redacted, file names and version numbers left to the details, and cut short", async () => {
    const money = appMerge(cap(2000), { asMerge: true });
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const summary = `Raises the limit in lib/autonomy/ and ${CAPS} at 0123456789abcdef0123 using ${token} and also guards.ts. ${"More words. ".repeat(60)}`;
    reviewed(money, [{ ...SECURITY, decision: "approve", summary, files: [CAPS] }]);
    await ask();
    const [question] = mainDoorQuestions();
    const described = line(groups(question)[MONEY], "What it does, as an owner describes it")!;
    expect(described).not.toContain(token);
    expect(described).not.toContain(CAPS);
    expect(described).not.toContain("guards.ts");
    // A folder alone, with no file name in it, is left to the details too.
    expect(described).not.toMatch(/\blib\//);
    expect(described).not.toContain("0123456789abcdef");
    expect(described).toContain("[a file name, see Details]");
    expect(described).toContain("[a version number, see Details]");
    expect(described.length).toBeLessThanOrEqual(SAID.length + OWNER_WORDS_CHARS);
    expect(described).toMatch(/\u2026$/);
    expect(question.decision!.details).toContain(CAPS);
    expect(question.decision!.details).not.toContain(token);
    expect(ownerWords("and/or a v2.0 release")).toBe("and/or a v2.0 release");
  });

  it("keeps what each owner said when the finished work is reviewed: redacted, cut short and tied to the commit", () => {
    const commit = "a".repeat(40);
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const view = ownerViewOf({ ownerId: "pb-arch", ownerName: "Architect", decision: "request_changes", summary: `Opens it. ${token} ${"x ".repeat(OWNER_VIEW_CHARS)}`, reasons: [`First ${token}.`, "Second."], judgedCommit: commit, files: [ACCESS] }, commit);
    expect(view).toMatchObject({ ownerName: "Architect", decision: "request_changes", files: [ACCESS] });
    expect(view.reason).toBe(redactText(`First ${token}.`));
    expect(view.reason).not.toContain(token);
    expect(view.summary).not.toContain(token);
    expect(view.summary.length).toBeLessThanOrEqual(OWNER_VIEW_CHARS);
    expect(view.otherCommit).toBeUndefined();
    expect(ownerViewOf({ ownerId: "pb-sec", ownerName: "Security", decision: "approve", summary: "Fine.", judgedCommit: "b".repeat(40), unseen: ["x"] }, commit)).toEqual({ ownerName: "Security", decision: "approve", summary: "Fine.", otherCommit: true, notAllShown: true });
    expect(ownerViewOf({ ownerId: "pb-sec", ownerName: "Security", decision: "escalate", summary: "A person must decide. More.", recommendation: "Allow it." }, commit)).toMatchObject({ otherCommit: true, reason: "A person must decide. More." });
  });
});

describe("a yes is for exactly one commit and result, once (decision 0066)", () => {
  const RULES = "docs/security/policy.md";
  const blob = (text: string) => createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  /** The fingerprint of the security rules as `text` (protected.ts). */
  const rulesAs = (text: string) => protectedFingerprint(RULES, ["100644", blob(text)]);
  /** Work that changes the security rules to `text`, held for the day's question with its commit, result and owners' review. */
  function heldRules(text: string): { id: string; fingerprint: string; commit: string; tree: string } {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change the rules" });
    const tree = createHash("sha1").update(`tree ${text}`).digest("hex");
    const commit = createHash("sha1").update(`work ${text}`).digest("hex");
    const fingerprint = rulesAs(text);
    setSessionPlan(session.id, "Steps:\n1. Do it");
    transitionSessionStatus(session.id, "completed");
    patchSession(session.id, { integrationState: { status: "awaiting_review", attempts: 0, queuedAt: "", updatedAt: "", heldTree: tree, mustAskHeld: { tree, commit, effects: [{ item: "rules", key: `protected:${RULES}`, what: "The security rules would change.", fingerprint, path: RULES }], owners: approvedOwners(commit, tree) } } });
    return { id: session.id, fingerprint, commit, tree };
  }
  async function allowAll(now = DAY): Promise<AttentionItem> {
    await ask(now);
    const [question] = mainDoorQuestions();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    return question;
  }
  const state = (id: string) => getSessionById(id)!.integrationState!;
  /** The security rules as `text` on main (GitHub's, as the tests read it) and on rf/integration. */
  function rulesOnMain(text: string): string {
    const at = moveIntegration({ [RULES]: text });
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, at);
    return at;
  }
  const atMerge = (held: { id: string; fingerprint: string }, commit: string, tree?: string) => mergeYeses(PROJECT, { sessionId: held.id, commit, ...(tree === undefined ? {} : { tree }) }).has(held.fingerprint);

  it("a yes to a held merge counts for exactly its commit and result, for its retries, until that merge is made", async () => {
    const s1 = heldRules("B\n");
    expect(atMerge(s1, s1.commit, s1.tree)).toBe(false);
    await allowAll();
    // Released for its merge (queued where it has a branch), its hold kept.
    expect(state(s1.id).heldTree).toBeUndefined();
    expect(state(s1.id).mustAskHeld).toMatchObject({ commit: s1.commit, tree: s1.tree });
    for (const _ of [1, 2]) expect(atMerge(s1, s1.commit, s1.tree)).toBe(true);
    // The branch moved, rf/integration moved, or no merge at all (finished work): not this yes.
    expect(atMerge(s1, "c".repeat(40), s1.tree)).toBe(false);
    expect(atMerge(s1, s1.commit, "d".repeat(40))).toBe(false);
    expect(atMerge(s1, s1.commit)).toBe(false);
    // Held again for another commit: the yes is not for the old one either while the hold names another.
    const kept = state(s1.id).mustAskHeld!;
    patchSession(s1.id, { integrationState: { ...state(s1.id), mustAskHeld: { ...kept, commit: "c".repeat(40) } } });
    expect(atMerge(s1, s1.commit, s1.tree)).toBe(false);
    patchSession(s1.id, { integrationState: { ...state(s1.id), mustAskHeld: kept } });
    expect(atMerge(s1, s1.commit, s1.tree)).toBe(true);
    // Once: the merge was made.
    patchSession(s1.id, { integrationState: { ...state(s1.id), status: "merged", mergedCommit: "e".repeat(40) } });
    expect(atMerge(s1, s1.commit, s1.tree)).toBe(false);
  });

  it("a yes to held work asked by older code, which named no commit, counts for nothing; nor does a hold of older code", async () => {
    const s1 = heldRules("B\n");
    await ask();
    const [question] = mainDoorQuestions();
    const action = question.decision!.action as MainDoorAction;
    const { commit: _named, ...older } = action.groups![0].held!;
    getDb().prepare("UPDATE records SET json = json_set(json, '$.decision.action.groups[0].held', json(?)) WHERE id = ?").run(JSON.stringify(older), question.id);
    expect((getAttentionItem(question.id)!.decision!.action as MainDoorAction).groups![0].held).toEqual(older);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect(atMerge(s1, s1.commit, s1.tree)).toBe(false);
    const s2 = heldRules("C\n");
    const { commit: _held, ...olderHold } = state(s2.id).mustAskHeld!;
    patchSession(s2.id, { integrationState: { ...state(s2.id), mustAskHeld: olderHold } });
    await allowAll(NEXT_DAY);
    expect(atMerge(s2, s2.commit, s2.tree)).toBe(false);
  });

  it("judges the end of a held merge's yes too: the commit its question was asked at", async () => {
    rulesOnMain("A\n");
    const end = appMerge({ "lib/before.ts": "export const before = 1;\n" }).commit;
    const made = appMerge({ [RULES]: "B\n" }, { asMerge: true });
    const [effect] = (await door(made.commit)).open;
    git(shared(), "update-ref", "refs/heads/rf/integration", end);
    const tree = treeOf(made.commit);
    patchSession(made.id, { integrationState: { status: "awaiting_review", attempts: 0, queuedAt: "", updatedAt: "", heldTree: tree, mustAskHeld: { tree, commit: made.work, effects: [effect], owners: approvedOwners(made.work, tree) } } });
    finished(made.id, made.work);
    const question = await allowAll();
    expect((question.decision!.action as MainDoorAction).tip).toBe(end);
    expect((question.decision!.action as MainDoorAction).groups!.every(({ held }) => held)).toBe(true);
    git(shared(), "update-ref", "refs/heads/rf/integration", made.commit);
    patchSession(made.id, { integrationState: { ...state(made.id), status: "merged", mergedCommit: made.commit, mergeMadeByApp: true, heldTree: undefined, mustAskHeld: undefined } });
    // Later work with an effect of its own in another file: the search jumps to just before it, never to the end itself.
    appMerge(cap(2000));
    // Git as the door runs it, noting each commit a judgement lists the way to.
    const judged: string[] = [];
    const run = (args: string[]) => {
      if (args[0] === "rev-list" && args[1] === "--first-parent" && args[2]?.includes("..")) judged.push(args[2].split("..")[1]!);
      try {
        const out = git(shared(), ...args.filter((arg) => arg !== "--no-replace-objects"));
        return args.includes("-z") ? out : `${out}\n`;
      } catch {
        return undefined;
      }
    };
    const counted = { text: run, read: async (args: string[]) => { const out = run(args); return { status: out === undefined ? 1 : 0, stdout: out ?? "" }; } };
    expect(await newestForMain(PROJECT, main(), { git: counted })).toMatchObject({ allowed: true, commit: made.commit });
    expect(judged).toContain(end);
  });

  it("the door counts a yes to a held merge for exactly the merge made of that commit with that result", async () => {
    rulesOnMain("A\n");
    // The merge the app would make, read first so that the hold names its real commit and result.
    const made = appMerge({ [RULES]: "B\n" }, { asMerge: true });
    const [effect] = (await door(made.commit)).open;
    git(shared(), "update-ref", "refs/heads/rf/integration", main());
    const tree = treeOf(made.commit);
    patchSession(made.id, { integrationState: { status: "awaiting_review", attempts: 0, queuedAt: "", updatedAt: "", heldTree: tree, mustAskHeld: { tree, commit: made.work, effects: [effect], owners: approvedOwners(made.work, tree) } } });
    finished(made.id, made.work);
    const allowed = await allowAll();
    // Combined as allowed: the door lets it go.
    git(shared(), "update-ref", "refs/heads/rf/integration", made.commit);
    patchSession(made.id, { integrationState: { ...state(made.id), status: "merged", mergedCommit: made.commit, mergeMadeByApp: true, heldTree: undefined, mustAskHeld: undefined } });
    expect((await door(made.commit)).allowed).toBe(true);
    // The same commit merged by the app with another result (other work came first), with the very same effect: the yes
    // carries into that one merge (decision 0066, "A yes for one commit"); a merge of it the app did not make: asked again.
    git(shared(), "update-ref", "refs/heads/rf/integration", main());
    moveIntegration({ "lib/first.ts": "export const first = 1;\n" });
    const repo = shared();
    git(repo, "checkout", "-q", "--detach", integrationTip()!);
    git(repo, "merge", "-q", "--no-ff", "--no-edit", made.work);
    const other = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", defaultBranch());
    git(repo, "update-ref", "refs/heads/rf/integration", other);
    expect(treeOf(other)).not.toBe(tree);
    const verdict = await door(other);
    expect(verdict.allowed).toBe(false);
    expect(verdict.open.map(({ key }) => key)).toContain(`protected:${RULES}`);
    patchSession(made.id, { integrationState: { ...state(made.id), mergedCommit: other } });
    expect((await door(other)).open.map(({ key }) => key)).not.toContain(`protected:${RULES}`);
    // The yes on day 8: that merge was made more than CARRY_DAYS after it, and it does not carry.
    // (Given by another person, since the owner's account answered for the operator before 2026-12-26.)
    const { answeredAt, answeredByUserId } = getAttentionItem(allowed.id)!.decision!.answer!;
    const setAnswer = (by: string, at: string) => getDb().prepare("UPDATE records SET json = json_set(json, '$.decision.answer.answeredByUserId', ?, '$.decision.answer.answeredAt', ?) WHERE id = ?").run(by, at, allowed.id);
    const { id: member } = inviteUser(`member-${Date.now()}@t.invalid`, "standard");
    setAnswer(member, new Date(Date.now() - 6 * 86_400_000).toISOString());
    expect((await door(other)).open.map(({ key }) => key)).not.toContain(`protected:${RULES}`);
    setAnswer(member, new Date(Date.now() - 8 * 86_400_000).toISOString());
    expect((await door(other)).open.map(({ key }) => key)).toContain(`protected:${RULES}`);
    setAnswer(answeredByUserId, answeredAt);
    // A yes that showed the same file with other content: not the same effect, and it does not carry.
    const shownPrint = getAttentionItem(allowed.id)!.decision!.mustAsk![0].fingerprint;
    const setShown = (print: string) => getDb().prepare("UPDATE records SET json = json_set(json, '$.decision.mustAsk[0].fingerprint', ?, '$.decision.action.groups[0].fingerprints[0]', ?) WHERE id = ?").run(print, print, allowed.id);
    setShown("e".repeat(32));
    expect((await door(other)).open.map(({ key }) => key)).toContain(`protected:${RULES}`);
    setShown(shownPrint);
    expect((await door(other)).open.map(({ key }) => key)).not.toContain(`protected:${RULES}`);
    // A yes that showed one more effect than that merge has: the effects are not the same, and it does not carry.
    const extra = { ...getAttentionItem(allowed.id)!.decision!.mustAsk![0], key: "protected:docs/security/other.md", fingerprint: "f".repeat(32), path: "docs/security/other.md" };
    getDb().prepare("UPDATE records SET json = json_insert(json, '$.decision.mustAsk[#]', json(?), '$.decision.action.groups[0].fingerprints[#]', ?) WHERE id = ?").run(JSON.stringify(extra), extra.fingerprint, allowed.id);
    expect((await door(other)).open.map(({ key }) => key)).toContain(`protected:${RULES}`);
    // Another commit with the very same result (the same files, written again as another commit): asked again too.
    git(repo, "update-ref", "refs/heads/rf/integration", main());
    const twin = git(repo, "commit-tree", `${made.work}^{tree}`, "-p", main(), "-m", "the same files again");
    git(repo, "checkout", "-q", "--detach", main());
    git(repo, "merge", "-q", "--no-ff", "--no-edit", twin);
    const again = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", defaultBranch());
    git(repo, "update-ref", "refs/heads/rf/integration", again);
    patchSession(made.id, { integrationState: { ...state(made.id), mergedCommit: again } });
    expect(treeOf(again)).toBe(tree);
    expect(twin).not.toBe(made.work);
    expect((await door(again)).allowed).toBe(false);
  });

  it("finished work's yes counts for publishing exactly that commit and for its merge, never at the door; the question says it was allowed before", async () => {
    const work = appMerge(cap(2000), { asMerge: true });
    const [effect] = (await door(work.commit)).open;
    finished(work.id, work.work);
    const { item } = requestDecision({ projectId: PROJECT, dedupeKey: `accept:${work.id}:x`, title: "t", question: "q", context: "c", options: [{ id: "accept", label: "Accept", description: "d" }], ruleId: "must_ask:money", action: { type: "accept_work", sessionId: work.id, reviewedCommit: work.work }, mustAsk: [effect] });
    answerDecisionItem(item.id, { optionId: "accept", answeredByUserId: "u-admin", answeredAt: DAY.toISOString() });
    const yes = { id: work.id, fingerprint: effect.fingerprint };
    // Not merged yet: its push, and its merge of exactly that commit, whatever the result.
    merging(work.id);
    expect(atMerge(yes, work.work)).toBe(true);
    expect(atMerge(yes, work.work, treeOf(work.commit))).toBe(true);
    expect(atMerge(yes, "c".repeat(40))).toBe(false);
    // Merged: not again, and never at the door.
    patchSession(work.id, { integrationState: { ...state(work.id), status: "merged" } });
    expect(atMerge(yes, work.work)).toBe(false);
    expect((await door(work.commit)).allowed).toBe(false);
    await ask();
    expect(mainDoorQuestions()[0].detail).toContain(`You already allowed publishing this work on ${DAY.toISOString().slice(0, 10)}; what is new now is that it would go live.`);
  });

  it("a yes still lets main go to the last commit it covers when later work changes the same file, and the next question asks only about that later work", async () => {
    const first = appMerge(cap(50));
    await allowAll();
    const later = appMerge(cap(2000));
    expect((await door(later.commit)).allowed).toBe(false);
    expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(first.commit);
    await ask(NEXT_DAY);
    const [question] = mainDoorQuestions();
    const action = question.decision!.action as MainDoorAction;
    expect(action.from).toBe(first.commit);
    expect(action.groups!.map(({ culprits }) => culprits)).toEqual([[later.commit]]);
    expect(question.decision!.mustAsk!.map(({ what }) => what)).toEqual(["A spending limit would go from $50 to $2000."]);
  });

  it("the same over three days with new work each day: main can go to each day's allowed commit, and each question holds only that day's work", async () => {
    const day = (n: number) => new Date(DAY.getTime() + n * 86_400_000);
    let allowed: string | undefined;
    for (const [n, usd] of [[0, 50], [1, 100], [2, 200]] as const) {
      const work = appMerge(cap(usd));
      // Main has not moved: the door still lets it go as far as yesterday's yes covers.
      expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(allowed);
      const question = await allowAll(day(n));
      const action = question.decision!.action as MainDoorAction;
      expect(action.from, `day ${n}`).toBe(allowed ?? main());
      expect(action.groups!.map(({ culprits }) => culprits), `day ${n}`).toEqual([[work.commit]]);
      expect(question.decision!.mustAsk!.map(({ what }) => what), `day ${n}`).toEqual([`A spending limit would go from $${n === 0 ? 20 : n === 1 ? 50 : 100} to $${usd}.`]);
      allowed = work.commit;
      expect((await door(work.commit)).allowed, `day ${n}`).toBe(true);
    }
    expect(main()).not.toBe(allowed);
  });

  it("a yes never covers another merge of the same change: rf/integration put back and the same change merged again asks again", async () => {
    const work = appMerge(cap(50));
    await allowAll();
    expect((await door(work.commit)).allowed).toBe(true);
    git(shared(), "update-ref", "refs/heads/rf/integration", main());
    appMerge({ "lib/first.ts": "export const first = 1;\n" });
    const again = appMerge(cap(50));
    expect((await door(again.commit)).allowed).toBe(false);
  });

  it("a graft or shallow list is ignored: main does not wait because of it, the operator's command included; the person is told once", async () => {
    const work = appMerge(cap(50));
    await allowAll();
    const gitDir = git(shared(), "rev-parse", "--absolute-git-dir");
    mkdirSync(join(gitDir, "info"), { recursive: true });
    // Main's commit made to look parentless, and the merge made to look as if it were main's: neither is believed.
    writeFileSync(join(gitDir, "info", "grafts"), `${main()}\n${work.commit} ${main()}\n`);
    writeFileSync(join(gitDir, "shallow"), `${work.commit}\n`);
    expect(await mayGoToMainNow(PROJECT, work.commit, { mode: "real" })).toMatchObject({ allowed: true, reasons: [] });
    expect(await door(work.commit)).toMatchObject({ allowed: true, reasons: [] });
    // Other work after it is judged by the real history: the graft hides nothing.
    const later = appMerge(cap(2000));
    expect((await door(later.commit)).allowed).toBe(false);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "The project's copy of the code holds a file the app ignores")).toHaveLength(1);
  });

  it("borrowed objects keep main waiting, and every yes stays", async () => {
    const work = appMerge(cap(50));
    await allowAll();
    const gitDir = git(shared(), "rev-parse", "--absolute-git-dir");
    mkdirSync(join(gitDir, "objects", "info"), { recursive: true });
    writeFileSync(join(gitDir, "objects", "info", "alternates"), `${join(gitDir, "objects")}\n`);
    const now = await mayGoToMainNow(PROJECT, work.commit, { mode: "real" });
    expect(now.allowed).toBe(false);
    expect(now.reasons[0]).toMatch(/borrows objects/);
    unlinkSync(join(gitDir, "objects", "info", "alternates"));
    expect((await door(work.commit)).allowed).toBe(true);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "Nothing goes live until the project's copy of the code is checked")).toHaveLength(1);
  });

  it.each(["AGENTS.md", "docs/security/must-ask.md", "docs/notes.md"])("the undo never writes %s, which takes effect at the merge, at a version that was never there", async (file) => {
    const lines = (first: string, last: string) => [first, ...Array.from({ length: 20 }, (_, at) => `- line ${at}`), last, ""].join("\n");
    moveIntegration({ [file]: lines("- a", "- z") });
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
    appMerge({ ...cap(2000), [file]: lines("- a, changed", "- z") });
    appMerge({ [file]: lines("- a, changed", "- z, later") });
    await ask();
    const [question] = mainDoorQuestions();
    const action = question.decision!.action as MainDoorAction;
    const capGroup = action.groups!.findIndex(({ files }) => files.includes(CAPS));
    const tip = integrationTip()!;
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: action.groups!.length > 1 ? `undo-${capGroup}` : "revert" })).ok).toBe(true);
    await applyRequestedReverts(PROJECT, { mode: "real" });
    const seen = [main(), ...git(shared(), "rev-list", "--first-parent", `${main()}..${tip}`).split("\n")].map((at) => fileAt(at, file));
    expect(seen).toContain(fileAt(integrationTip()!, file));
    expect(listImprovementTasks().filter((task) => task.projectId === PROJECT && task.reviewKey?.startsWith(`main-door-undo:${question.id}:`))).toHaveLength(1);
  });
});

describe.skipIf(process.getuid?.() === 0)("main as GitHub has it", () => {
  /** A bare repository standing in for GitHub, through the app's own read (lib/git-network.ts), with `main` at `at`. */
  function github(at: string): string {
    const root = makeTempDir("rf-main-door-github-");
    vi.stubEnv("RF_GIT_MIRROR_ROOT", join(root, "mirrors"));
    vi.stubEnv("RF_STRICT_PROJECT_USERS", "0");
    const bare = join(root, "github.git");
    git(root, "init", "-q", "--bare", bare);
    git(shared(), "push", "-q", bare, `${at}:refs/heads/${defaultBranch()}`);
    connectGithubForUser({ userId: autopilotActorUserId(PROJECT)!, accessToken: "not-a-real-token", organizations: [getParentRepositoryByProjectId(PROJECT)!.githubOrg] });
    setGitHubMainForTests(undefined);
    return bare;
  }
  const unread = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "The app could not read main on GitHub");
  afterEach(() => {
    setGitRemoteUrlForTests(undefined);
    removeTempDirs();
  });

  it("is read from GitHub, not from the checkout's own ref", async () => {
    const base = main();
    appMerge(cap(2000));
    const bare = github(base);
    setGitRemoteUrlForTests(() => bare);
    // The checkout says everything is on main already; GitHub says otherwise.
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
    await ask();
    expect(mainDoorQuestions()).toHaveLength(1);
    expect(mainDoorQuestions()[0].decision!.action).toMatchObject({ main: base });
  });

  it("when GitHub cannot be read, says so, asks nothing, and tries again at the next run", async () => {
    const base = main();
    appMerge(cap(2000));
    const bare = github(base);
    setGitRemoteUrlForTests(() => join(bare, "gone"));
    await ask();
    await ask();
    expect(mainDoorQuestions()).toHaveLength(0);
    expect(unread()).toHaveLength(1);
    expect(unread()[0].detail).toContain("Nothing is taken as having no question");
    setGitRemoteUrlForTests(() => bare);
    await ask();
    expect(mainDoorQuestions()).toHaveLength(1);
  });

  it("the operator's command says what waits, with main read from GitHub, and never allows what it cannot read", async () => {
    const base = main();
    appMerge(cap(2000));
    const bare = github(base);
    setGitRemoteUrlForTests(() => bare);
    const verdict = await mayGoToMainNow(PROJECT, undefined, { mode: "real" });
    expect(verdict).toMatchObject({ allowed: false, commit: integrationTip(), main: base });
    expect(verdict.reasons.join("\n")).toContain("$2000");
    expect(await mayGoToMainNow(PROJECT, base, { mode: "real" })).toMatchObject({ allowed: true });
    setGitRemoteUrlForTests(() => join(bare, "gone"));
    const unreadable = await mayGoToMainNow(PROJECT, base, { mode: "real" });
    expect(unreadable.allowed).toBe(false);
    expect(unreadable.reasons[0]).toMatch(/^Main on GitHub could not be read/);
  });

  it("is one command for the operator, which ends by itself and says it waits when GitHub cannot be read", () => {
    appMerge(cap(2000));
    const bundle = buildAgentHostBundle();
    try {
      // No GitHub access is stored here, so the command reads nothing over the network.
      const run = spawnSync(process.execPath, [join(bundle.dir, "dist", "main-door.js"), PROJECT], { encoding: "utf8", env: process.env, timeout: 60_000 });
      expect(run).toMatchObject({ status: 2, stdout: expect.stringContaining(`${PROJECT}: `) });
      expect(run.stdout).toContain("WAITS.");
      expect(run.stdout).toContain("Main on GitHub could not be read: The app has no GitHub access for this project.");
    } finally {
      bundle.remove();
    }
  }, 120_000);

  it("an undo waits while GitHub cannot be read, and does not use up a try", async () => {
    const base = main();
    appMerge(cap(2000));
    const bare = github(base);
    setGitRemoteUrlForTests(() => bare);
    await ask();
    const [item] = mainDoorQuestions();
    await answerDecision({ itemId: item.id, user: PERSON, optionId: "revert" });
    const tip = integrationTip();
    setGitRemoteUrlForTests(() => join(bare, "gone"));
    for (let run = 0; run < 4; run += 1) expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(tip);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).some(({ title }) => title === "The app could not undo work you rejected")).toBe(false);
    setGitRemoteUrlForTests(() => bare);
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("a merge held because it would take hold at once", () => {
  const LATER = new Date("2026-12-27T15:00:00.000Z");
  /** Finished work whose merge the integration worker held for the owner's yes (holdForOwner, lib/integration.ts). */
  function heldMerge(name: string): { id: string; tree: string; commit: string } {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: name });
    const tree = createHash("sha1").update(name).digest("hex");
    const effects = [{ item: "audit" as const, key: `change-log:${name}`, what: `The change log would lose a line (${name}).`, fingerprint: `f-${name}` }];
    const commit = createHash("sha1").update(`work-${name}`).digest("hex");
    setSessionPlan(session.id, "Steps:\n1. Do it");
    transitionSessionStatus(session.id, "completed");
    patchSession(session.id, { integrationState: { status: "awaiting_review", attempts: 0, queuedAt: "", updatedAt: "", heldTree: tree, mustAskHeld: { tree, commit, effects, owners: approvedOwners(commit, tree) } } });
    return { id: session.id, tree, commit };
  }
  const groupsOf = (item: AttentionItem) => (item.decision!.action as { groups?: Array<{ held?: { sessionId: string } }> }).groups ?? [];

  it("is asked in the day's one question, not in one of its own, and only a person's answer counts", async () => {
    const held = heldMerge("a");
    await ask();
    const [question] = mainDoorQuestions();
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision)).toHaveLength(1);
    expect(question.decision!.question).toBe("A change does something only you may allow. It is not added to the rest of the work until you answer. Should it be?");
    expect(question.detail).toContain("It is not added to the rest of the work yet: it would take effect as soon as it is, so it waits for your answer.");
    expect(question.detail).not.toContain(held.id);
    expect(question.decision!.details).toContain(`Not combined yet: ${held.id}, commit ${held.commit.slice(0, 12)}, result ${held.tree.slice(0, 12)}.`);
    // Held work is not combined yet, so the undo sends it back to an agent (decision 0066, "One place for a held merge").
    expect(question.decision!.options.map(({ id, label }) => `${id}: ${label}`)).toEqual(["allow: Allow it", "revert: Send it back", "later: Not now"]);
    expect(groupsOf(question)[0].held).toEqual({ sessionId: held.id, tree: held.tree, commit: held.commit });
    admitOperator();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "allow" })).ok).toBe(false);
    expect(getSessionById(held.id)!.integrationState).toMatchObject({ status: "awaiting_review", heldTree: held.tree });
  });

  it("says what the owners think of a held merge only from their review of exactly its commit and result", async () => {
    heldMerge("a");
    for (const [name, other] of [["b", { commit: "e".repeat(40) }], ["c", { tree: "e".repeat(40) }]] as const) {
      const held = heldMerge(name);
      const state = getSessionById(held.id)!.integrationState!;
      patchSession(held.id, { integrationState: { ...state, mustAskHeld: { ...state.mustAskHeld!, owners: { ...approvedOwners(held.commit, held.tree), ...other } } } });
    }
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.detail.match(/What the owners think: All owners agreed\./g)).toHaveLength(1);
    expect(question.detail.match(/What the owners think: No owner has looked at this version\./g)).toHaveLength(2);
  });

  it("joins the day's question while it is open, in place of it, and waits for the next day once it was answered", async () => {
    const first = heldMerge("a");
    await ask();
    const [morning] = mainDoorQuestions();
    const second = heldMerge("b");
    await ask(LATER);
    const [noon] = mainDoorQuestions();
    expect(mainDoorQuestions()).toHaveLength(1);
    expect(getAttentionItem(morning.id)!.status).not.toBe("open");
    expect(groupsOf(noon).map(({ held }) => held?.sessionId)).toEqual([first.id, second.id]);
    // Nothing new: asked again the same day, the same question stays.
    await ask(LATER);
    expect(mainDoorQuestions().map(({ id }) => id)).toEqual([noon.id]);
    expect((await answerDecision({ itemId: noon.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    const third = heldMerge("c");
    await ask(new Date("2026-12-27T20:00:00.000Z"));
    expect(mainDoorQuestions()).toEqual([]);
    await ask(NEXT_DAY);
    expect(groupsOf(mainDoorQuestions()[0]).map(({ held }) => held?.sessionId)).toEqual([third.id]);
  });

  it("a yes lets each held merge be combined; an undo of one keeps that one out and lets the other be combined", async () => {
    const first = heldMerge("a");
    const second = heldMerge("b");
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["allow", "undo-0", "undo-1", "revert", "later"]);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "undo-1" })).ok).toBe(true);
    // Released: no longer held for an answer (queued again where it has a branch to merge).
    expect(getSessionById(first.id)!.integrationState!.heldTree).toBeUndefined();
    expect(["awaiting_review", "queued"]).toContain(getSessionById(first.id)!.integrationState!.status);
    expect(getSessionById(second.id)!.integrationState).toMatchObject({ status: "escalated", reacceptanceRequired: true });
    // What the person allowed counts as their yes when the merge is tried again; the undone one does not.
    expect(personAnswered(getAttentionItem(question.id)!.decision!.answer)).toBe(true);
    expect(allowedBy(getAttentionItem(question.id)!.decision!, "undo-1").map(({ fingerprint }) => fingerprint)).toEqual(["f-a"]);
  });

  // Joined rule (door fix and decision 0066): a part that cannot be carried out is saved and tried again by itself
  // (tests/must-ask-gate.test.ts, "an answer carried out group by group"); only when that cannot be saved either does the
  // reply say the answer is saved but could not be carried out in full, with nothing more of it carried out.
  it("says so when a keep-out of held work could not be carried out nor saved for later, carries out nothing more of the answer, and asks again the next day", async () => {
    const first = heldMerge("a");
    await ask();
    const [question] = mainDoorQuestions();
    answerDecisionItem(question.id, { optionId: "revert", answeredByUserId: PERSON.id, answeredAt: DAY.toISOString() });
    getDb().exec("CREATE TRIGGER refuse_unfinished BEFORE INSERT ON metadata WHEN NEW.key LIKE 'must-ask:main-door-unfinished:%' BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    const said = await answerMainDoor(getAttentionItem(question.id)!, "revert", () => undefined, () => {
      throw new Error("database is locked");
    });
    expect(said).toBe(`Your answer is saved, but the app could not finish carrying it out for the work of ${first.id}. That work still waits, nothing more of your answer was carried out, and the next day's question asks again about what is left.`);
    expect(getSessionById(first.id)!.integrationState).toMatchObject({ status: "awaiting_review", heldTree: first.tree });
    expect(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "").toBe("");
    getDb().exec("DROP TRIGGER refuse_unfinished");
    await ask(NEXT_DAY);
    expect(groupsOf(mainDoorQuestions()[0]).map(({ held }) => held?.sessionId)).toEqual([first.id]);
  });

  // Changed with decision 0066's one rule: the yes counted for every retry until the merge reached main; now it counts for
  // retries of exactly the held commit and result, until the merge is made (the door's part: "a yes is for exactly one commit").
  it("a yes to a held merge counts for its retries of exactly that commit and result, and not once the merge is made", async () => {
    const held = heldMerge("a");
    await ask();
    const [question] = mainDoorQuestions();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    const at = (commit: string, tree: string) => mergeYeses(PROJECT, { sessionId: held.id, commit, tree }).has("f-a");
    for (const _ of [1, 2]) expect(at(held.commit, held.tree)).toBe(true);
    expect(at(held.commit, "e".repeat(40))).toBe(false);
    expect(at("e".repeat(40), held.tree)).toBe(false);
    const merged = moveIntegration({ "lib/held.ts": "export const held = 1;\n" });
    patchSession(held.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: merged } });
    expect(at(held.commit, held.tree)).toBe(false);
  });

  it("waits for the owners while none could look, saying so, and is asked after OWNERS_WAIT_DAYS days with no owner having looked", async () => {
    const held = heldMerge("a");
    const unreviewed: MergeOwners = { commit: held.commit, tree: held.tree, verdict: "not_run", views: [] };
    patchSession(held.id, { integrationState: { ...getSessionById(held.id)!.integrationState!, heldSince: { first: DAY.toISOString(), commit: held.commit, since: DAY.toISOString() }, mustAskHeld: { ...getSessionById(held.id)!.integrationState!.mustAskHeld!, owners: unreviewed } } });
    await ask();
    expect(mainDoorQuestions()).toEqual([]);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "A change waits for the owners before you are asked").map(({ detail }) => detail)).toEqual([expect.stringMatching(/One more change waits for the owners to look at it first: not all of them could today\. .* you are asked anyway, and told which owners could not look\./)]);
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
    await ask(new Date(DAY.getTime() + OWNERS_WAIT_DAYS * 86_400_000));
    const [question] = mainDoorQuestions();
    expect(question.detail).toContain("What the owners think: No owner has looked at this version.");
    // Held work is not added yet: its undo is "Send it back" (decision 0066, "One place for a held merge").
    expect(question.detail).toMatch(/Recommended: Send it back\. No owner has looked at this version/);
  });

  it("an undo of all keeps every held merge out", async () => {
    const first = heldMerge("a");
    await ask();
    const [question] = mainDoorQuestions();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" })).ok).toBe(true);
    expect(getSessionById(first.id)!.integrationState).toMatchObject({ status: "escalated" });
  });
});

describe("undoing what the owner rejects", () => {
  async function rejected(extra: () => void = () => undefined) {
    const raised = appMerge({ ...cap(2000), "lib/uses.ts": "export const use = 1;\n" });
    extra();
    await ask();
    const [question] = mainDoorQuestions();
    return { raised, question };
  }

  it("reverts it on rf/integration with one commit of its own; other work stays", async () => {
    const { raised, question } = await rejected(() => appMerge({ "lib/b.ts": "export const b = 1;\n" }));
    const tip = integrationTip()!;
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" })).ok).toBe(true);
    const undone = (await applyRequestedReverts(PROJECT, { mode: "real" }))!;
    expect(git(shared(), "rev-parse", `${undone}^1`)).toBe(tip);
    expect(integrationTip()).toBe(undone);
    expect(fileAt(undone, CAPS)).toBe(fileAt(main(), CAPS));
    expect(fileAt(undone, "lib/uses.ts")).toBeUndefined();
    expect(fileAt(undone, "lib/b.ts")).toBe("export const b = 1;");
    expect(git(shared(), "log", "-1", "--format=%B", undone)).toContain(`RF-Undone-For-Decision: ${question.id}`);
    expect(listAutopilotAudit(PROJECT, 50).some((entry) => entry.ruleId === "must_ask_reverted" && entry.refs?.commit === undone)).toBe(true);
    // Told in plain words, with nothing to do.
    const [told] = listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "A change you said no to was taken out");
    expect(told).toMatchObject({ severity: "info" });
    expect(told.detail).toContain("There is nothing for you to do.");
    // The undo is a step the app made, and what it leaves may go live.
    expect(await door(undone)).toMatchObject({ allowed: true });
    expect(raised.commit).not.toBe(undone);
  });

  it("never takes out later work that built on it: an agent gets the job, and nothing of it goes live meanwhile (decision 0066)", async () => {
    const { question } = await rejected(() => {
      appMerge({ "lib/uses.ts": "export const use = 2;\n" });
      appMerge({ "lib/b.ts": "export const b = 1;\n" });
    });
    // Later work is named in the details only.
    expect(question.decision!.details).toMatch(/Later work changed the same files: .+\. An undo keeps that work/);
    const tip = integrationTip()!;
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" })).ok).toBe(true);
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(tip);
    const tasks = () => listImprovementTasks().filter((task) => task.projectId === PROJECT && task.reviewKey?.startsWith(`main-door-undo:${question.id}:`));
    expect(tasks()).toHaveLength(1);
    expect(tasks()[0]).toMatchObject({ status: "queued", triageKept: true });
    expect(tasks()[0].description).toMatch(/^Take out a change the project's owner said no to: A spending limit/);
    // No question and no step for a person; the door holds it back meanwhile, and it is not asked about again.
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ severity, decision }) => decision || severity !== "info")).toEqual([]);
    expect(await door(tip)).toMatchObject({ allowed: false });
    for (const _ of [1, 2]) expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(tasks()).toHaveLength(1);
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
    // The agent's task ended without taking it out: a second one; after that the person is asked again, told so.
    updateImprovementTaskStatus(tasks()[0].id, "rejected");
    await applyRequestedReverts(PROJECT, { mode: "real" });
    expect(tasks()).toHaveLength(2);
    updateImprovementTaskStatus(tasks()[1].id, "rejected");
    await applyRequestedReverts(PROJECT, { mode: "real" });
    expect(tasks()).toHaveLength(2);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).some(({ title }) => title === "A change you said no to is asked about again")).toBe(true);
    await ask(new Date("2026-12-29T09:00:00.000Z"));
    const [again] = mainDoorQuestions();
    expect(again.detail).toMatch(/Before: you said no to the same change on /);
    expect(integrationTip()).toBe(tip);
  });

  it("counts later work that changed the same thing as part of it, says so in plain words, and undoes both", async () => {
    const filler = Array.from({ length: 30 }, (_, at) => `// line ${at}`).join("\n");
    moveIntegration({ [CAPS]: `export const DAILY_CAP_USD = 20;\n${filler}\n// end\n` });
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
    appMerge({ [CAPS]: `export const DAILY_CAP_USD = 2000;\n${filler}\n// end\n` });
    appMerge({ [CAPS]: `export const DAILY_CAP_USD = 2000;\n${filler}\n// end, with later work\n` });
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.detail).toContain("It came in with 2 pieces of work that changed the same thing; undoing it takes all 2 out.");
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    const undone = (await applyRequestedReverts(PROJECT, { mode: "real" }))!;
    expect(fileAt(undone, CAPS)).toBe(fileAt(main(), CAPS));
  });

  it("counts the undo as done once the agent's work took the change out, and waits while that work is not combined yet", async () => {
    const { question } = await rejected(() => appMerge({ "lib/uses.ts": "export const use = 2;\n" }));
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    await applyRequestedReverts(PROJECT, { mode: "real" });
    const tasks = () => listImprovementTasks().filter((task) => task.projectId === PROJECT && task.reviewKey?.startsWith(`main-door-undo:${question.id}:`));
    expect(tasks()).toHaveLength(1);
    // The agent's work is accepted, and not combined yet: still at it, so no second task.
    const agent = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Take it out" });
    patchImprovementTask(tasks()[0].id, { status: "deployed", dispatchSessionId: agent.id });
    patchSession(agent.id, { integrationState: { status: "queued", attempts: 0, queuedAt: "", updatedAt: "" } });
    await applyRequestedReverts(PROJECT, { mode: "real" });
    expect(tasks()).toHaveLength(1);
    // Combined: the spending limit is back, the later work kept. Done, with nothing for the person to do.
    const fixed = moveIntegration(cap(20));
    patchSession(agent.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: fixed } });
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(tasks()).toHaveLength(1);
    expect(integrationTip()).toBe(fixed);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "A change you said no to was taken out")).toHaveLength(1);
    expect(hasRequestedReverts(PROJECT)).toBe(false);
  });

  it("never counts the undo of a change it could not read as done by an agent: the app still takes it out", async () => {
    const work = appMerge({ "lib/b.ts": "export const b = 1;\n" });
    const fingerprint = unreadFingerprint(main(), work.commit);
    const { item } = requestDecision({ projectId: PROJECT, dedupeKey: "unread-undo", title: "t", question: "q", context: "c", options: [{ id: "revert", label: "Undo it", description: "d" }], ruleId: "must_ask:rules", action: { type: "record_only", topic: "main_door", main: main(), tip: work.commit, files: [], culprits: [work.commit] }, mustAsk: [{ item: "rules", key: "unread:main", what: "unread", fingerprint }] });
    // As after an agent's task that ended: nothing of the unread change names an effect that could be gone.
    writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ decisionId: item.id, group: 0, files: [], culprits: [work.commit], what: ["unread"], fingerprints: [fingerprint], tries: 0, agentTasks: ["it-none"], agentSince: "2026-01-01T00:00:00.000Z" }]));
    const undone = await applyRequestedReverts(PROJECT, { mode: "real" });
    expect(undone).toBeDefined();
    expect(fileAt(undone!, "lib/b.ts")).toBeUndefined();
    expect(listAttentionItems({ projectIds: [PROJECT] }).some(({ detail }) => detail?.includes("an agent took it out"))).toBe(false);
  });

  // The reviewer's case: B was allowed once and has not reached main; C was refused. Changed with decision 0066's one
  // rule: the question about C judged from B, which the door lets go, so an agent's work that puts B back did undo C;
  // the door still asks about that work, which is no merge the yes to B named.
  it("counts an agent's work as the undo of a protected file once the file is exactly as where its question judged from, and the door still asks about it", async () => {
    const POLICY = "docs/security/policy.md";
    appMerge({ [POLICY]: "- A\n" });
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
    const allowed = appMerge({ [POLICY]: "- B\n" });
    await ask();
    await answerDecision({ itemId: mainDoorQuestions()[0].id, user: PERSON, optionId: "allow" });
    appMerge({ [POLICY]: "- C\n" });
    await ask(NEXT_DAY);
    const [question] = mainDoorQuestions();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" })).ok).toBe(true);
    // As after an agent's task that ended: its work put B back.
    const [request] = JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT))!);
    writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ ...request, agentTasks: ["it-none"], agentSince: "2026-01-01T00:00:00.000Z" }]));
    expect((question.decision!.action as MainDoorAction).from).toBe(allowed.commit);
    const agent = moveIntegration({ [POLICY]: "- B\n" });
    await applyRequestedReverts(PROJECT, { mode: "real" });
    expect(listAttentionItems({ projectIds: [PROJECT] }).some(({ detail }) => detail?.includes("an agent took it out"))).toBe(true);
    expect(hasRequestedReverts(PROJECT)).toBe(false);
    expect((await door(agent)).allowed).toBe(false);
  });

  it("tells once, in plain words and to the operator too, when main has waited LONG_WAIT_HOURS for an agent's undo", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(DAY);
      admitOperator();
      const { question } = await rejected(() => appMerge({ "lib/uses.ts": "export const use = 2;\n" }));
      await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
      await applyRequestedReverts(PROJECT, { mode: "real" });
      const tasks = listImprovementTasks().filter((task) => task.projectId === PROJECT && task.reviewKey?.startsWith(`main-door-undo:${question.id}:`));
      expect(tasks).toHaveLength(1);
      const told = () => listAttentionItemsForUser(OPERATOR_USER_ID).filter(({ title }) => title === "Finished work has waited a day for a change you said no to be taken out");
      vi.setSystemTime(new Date(DAY.getTime() + (LONG_WAIT_HOURS - 1) * 3_600_000));
      await applyRequestedReverts(PROJECT, { mode: "real" });
      expect(told()).toEqual([]);
      for (const hours of [LONG_WAIT_HOURS + 1, LONG_WAIT_HOURS + 2]) {
        vi.setSystemTime(new Date(DAY.getTime() + hours * 3_600_000));
        await applyRequestedReverts(PROJECT, { mode: "real" });
      }
      expect(told()).toHaveLength(1);
      expect(listAutopilotAudit(PROJECT, 200).filter(({ summary }) => summary.startsWith("Main has waited a day"))).toHaveLength(1);
      expect(told()[0]).toMatchObject({ severity: "warning" });
      expect(told()[0].detail).toContain("The app is still working on it, and there is nothing for you to do.");
      expect(told()[0].detail).toContain("A spending limit would go from $20 to $2000.");
      expect(codeWordsIn(`${told()[0].title}\n${told()[0].detail}\n${told()[0].recommendation}`)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never counts an agent's work as the undo when it leaves the same check at the same place with another value", async () => {
    const { question } = await rejected(() => appMerge({ "lib/uses.ts": "export const use = 2;\n" }));
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    await applyRequestedReverts(PROJECT, { mode: "real" });
    const [request] = JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT))!);
    expect(request.agentTasks).toHaveLength(1);
    writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ ...request, agentSince: "2026-01-01T00:00:00.000Z" }]));
    // The agent's work raised the limit to another amount instead of taking it out.
    moveIntegration(cap(3000));
    await applyRequestedReverts(PROJECT, { mode: "real" });
    expect(listAttentionItems({ projectIds: [PROJECT] }).some(({ detail }) => detail?.includes("an agent took it out"))).toBe(false);
  });

  it("tries again when the agent's work is not combined within AGENT_DAYS days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(DAY);
      const { question } = await rejected(() => appMerge({ "lib/uses.ts": "export const use = 2;\n" }));
      await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
      await applyRequestedReverts(PROJECT, { mode: "real" });
      const tasks = () => listImprovementTasks().filter((task) => task.projectId === PROJECT && task.reviewKey?.startsWith(`main-door-undo:${question.id}:`));
      const agent = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Take it out" });
      patchImprovementTask(tasks()[0].id, { status: "deployed", dispatchSessionId: agent.id });
      vi.setSystemTime(new Date(DAY.getTime() + (AGENT_DAYS * 24 - 1) * 3_600_000));
      await applyRequestedReverts(PROJECT, { mode: "real" });
      expect(tasks()).toHaveLength(1);
      vi.setSystemTime(new Date(DAY.getTime() + (AGENT_DAYS * 24 + 1) * 3_600_000));
      await applyRequestedReverts(PROJECT, { mode: "real" });
      expect(tasks()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // Joined (door fix and decision 0066): no undo is combined by git, and later work is never taken out with it.
  it.each([
    ["nothing planted", undefined],
    ["a .gitattributes in the checkout", ".gitattributes"],
    ["a .gitattributes in a subfolder", "sub/.gitattributes"],
    ["the checkout's info/attributes", "info/attributes"]
  ])("never takes out later work on a shared file and combines nothing: an agent gets the job, with %s", async (_name, where) => {
    const lines = (first: string, last: string) => [first, ...Array.from({ length: 20 }, (_, at) => `- line ${at}`), last, ""].join("\n");
    moveIntegration({ "PLAN.md": lines("- a", "- z") });
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
    appMerge({ ...cap(2000), "PLAN.md": lines("- a, raised", "- z") });
    appMerge({ "PLAN.md": lines("- a, raised", "- z, later") });
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.decision!.details).toMatch(/Later work changed the same files: .+\. An undo keeps that work/);
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    // An attribute that would make a merge keep both sides or take one: the undo merges nothing.
    if (where) {
      const path = where.startsWith("info/") ? join(git(shared(), "rev-parse", "--absolute-git-dir"), where) : join(shared(), where);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "* merge=union\n** merge=union\n");
    }
    const tip = integrationTip()!;
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(tip);
    expect(fileAt(tip, "PLAN.md")).toBe(lines("- a, raised", "- z, later").trimEnd());
    const tasks = listImprovementTasks().filter((task) => task.projectId === PROJECT && task.reviewKey?.startsWith(`main-door-undo:${question.id}:`));
    expect(tasks).toHaveLength(1);
    expect(tasks[0].reflectionText).toContain("Later work changed the same files.");
    expect(await door(tip)).toMatchObject({ allowed: false });
  });

  // The reviewer's case: the rejected merge also changed policy.md, which a person allowed, and later work changed
  // policy.md again. Git's revert of that merge alone would leave policy.md a mix of both that nobody saw.
  it("never writes a protected file that takes effect at the merge at a version that was never there: an agent gets the job", async () => {
    const POLICY = "docs/security/policy.md";
    const lines = (first: string, last: string) => [first, ...Array.from({ length: 20 }, (_, at) => `- rule ${at}`), last, ""].join("\n");
    moveIntegration({ [POLICY]: lines("- a", "- z") });
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
    appMerge({ ...cap(2000), [POLICY]: lines("- a, changed", "- z") });
    appMerge({ [POLICY]: lines("- a, changed", "- z, later") });
    await ask();
    const [question] = mainDoorQuestions();
    const action = question.decision!.action as { groups: Array<{ files: string[] }> };
    const capGroup = action.groups.findIndex(({ files }) => files.includes(CAPS));
    expect(action.groups[capGroup].files).toEqual([CAPS]);
    const tip = integrationTip()!;
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: `undo-${capGroup}` })).ok).toBe(true);
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(tip);
    const seen = [main(), ...git(shared(), "rev-list", "--first-parent", `${main()}..${tip}`).split("\n")].map((at) => fileAt(at, POLICY));
    expect(seen).toContain(fileAt(integrationTip()!, POLICY));
    const tasks = listImprovementTasks().filter((task) => task.projectId === PROJECT && task.reviewKey?.startsWith(`main-door-undo:${question.id}:`));
    expect(tasks).toHaveLength(1);
    // Nothing is combined by git, and putting the whole files back would take out the later work: an agent has it.
    expect(tasks[0].reflectionText).toContain("Later work changed the same files.");
  });

  describe("of a merge that changed what kind of entry a path is", () => {
    /** One step on rf/integration made by `change` in the checkout, recorded as a session's merge the app made. */
    function appStep(change: (repo: string) => void): string {
      const repo = shared();
      git(repo, "checkout", "-q", "--detach", integrationTip() ?? git(repo, "rev-parse", defaultBranch()));
      change(repo);
      const at = commit(repo, {}, "a step");
      git(repo, "checkout", "-q", defaultBranch());
      git(repo, "update-ref", "refs/heads/rf/integration", at);
      const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
      patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
      return at;
    }
    const file = (repo: string, path: string, content: string) => {
      mkdirSync(join(repo, path, ".."), { recursive: true });
      writeFileSync(join(repo, path), content);
    };
    const CASES: Array<[string, (repo: string) => void, (repo: string) => void]> = [
      ["a file that became a folder", (repo) => file(repo, "k", "k\n"), (repo) => {
        rmSync(join(repo, "k"));
        file(repo, "k/b", "b\n");
      }],
      ["a folder that became a file", (repo) => file(repo, "k/b", "b\n"), (repo) => {
        rmSync(join(repo, "k"), { recursive: true });
        file(repo, "k", "k\n");
      }],
      ["a file that became a link", (repo) => file(repo, "k", "k\n"), (repo) => {
        rmSync(join(repo, "k"));
        symlinkSync("lib/a.ts", join(repo, "k"));
      }],
      ["a file that became executable", (repo) => file(repo, "k", "k\n"), (repo) => chmodSync(join(repo, "k"), 0o755)]
    ];

    it.each(CASES.flatMap(([name, setUp, change]) => [true, false].map((only) => [`${name}, ${only ? "the app's own undo" : "a person's undo"}`, setUp, change, only] as const)))("%s puts it back exactly", async (_name, setUp, change, only) => {
      const base = appStep(setUp);
      git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, base);
      const step = appStep(change);
      expect(git(shared(), "rev-parse", `${step}^{tree}`)).not.toBe(git(shared(), "rev-parse", `${base}^{tree}`));
      if (only) expect(askUndo(PROJECT, `kept-move:s:${step}`, step, "Kept out.", step)).toBe(true);
      else writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ decisionId: "d-kind", files: [], culprits: [step], fingerprints: [], what: ["Not to go live."], tries: 0 }]));
      const undone = (await applyRequestedReverts(PROJECT, { mode: "real" }))!;
      expect(undone).toMatch(/^[0-9a-f]{40}$/);
      expect(git(shared(), "rev-parse", `${undone}^{tree}`)).toBe(git(shared(), "rev-parse", `${base}^{tree}`));
      expect(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]").toBe("[]");
    });

    // The review of the door fix: the undone merge made a folder where a file was, and another session's work added a
    // file under it. Putting the file back would remove that folder with the other work in it.
    it.each([true, false])("never takes out another session's file under a folder the undone merge made (the app's own undo: %s)", async (only) => {
      const base = appStep((repo) => file(repo, "k", "k\n"));
      git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, base);
      const step = appStep((repo) => {
        rmSync(join(repo, "k"));
        file(repo, "k/b", "b\n");
      });
      const later = appStep((repo) => file(repo, "k/c", "c\n"));
      if (only) expect(askUndo(PROJECT, `kept-move:s:${step}`, step, "Kept out.", step)).toBe(true);
      else writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ decisionId: "d-kind", files: [], culprits: [step], fingerprints: [], what: ["Not to go live."], tries: 0 }]));
      expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
      expect(integrationTip()).toBe(later);
      expect(fileAt(later, "k/c")).toBe("c");
      const [left] = JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]") as Array<{ tries: number; agentTasks?: string[] }>;
      const tasks = listImprovementTasks().filter((task) => task.projectId === PROJECT && task.reviewKey?.startsWith("main-door-undo:d-kind:"));
      if (only) {
        // A clash, counted as a try, and said once in plain words; no agent's task.
        expect(left.tries).toBe(1);
        expect(tasks).toEqual([]);
        const told = listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "Work that must not go live could not be taken out yet");
        expect(told).toHaveLength(1);
        expect(told[0].detail).toContain("no work is lost");
      } else {
        // A person's undo: an agent gets the job, and nothing is counted as a try.
        expect(left.agentTasks).toHaveLength(1);
        expect(tasks).toHaveLength(1);
      }
    });

    it.each([true, false])("puts a folder back that the undone merge replaced with a file, keeping later work elsewhere (the app's own undo: %s)", async (only) => {
      const base = appStep((repo) => file(repo, "k/b", "b\n"));
      git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, base);
      const step = appStep((repo) => {
        rmSync(join(repo, "k"), { recursive: true });
        file(repo, "k", "k\n");
      });
      appStep((repo) => file(repo, "other/c", "c\n"));
      if (only) expect(askUndo(PROJECT, `kept-move:s:${step}`, step, "Kept out.", step)).toBe(true);
      else writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ decisionId: "d-kind", files: [], culprits: [step], fingerprints: [], what: ["Not to go live."], tries: 0 }]));
      const undone = (await applyRequestedReverts(PROJECT, { mode: "real" }))!;
      expect(undone).toMatch(/^[0-9a-f]{40}$/);
      expect(fileAt(undone, "k/b")).toBe("b");
      expect(fileAt(undone, "other/c")).toBe("c");
      expect(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]").toBe("[]");
    });

    it("says the clash once, counts clashes on every tip together, gives up after three, and on a later tip tries once more without a new notice", async () => {
      const base = appStep((repo) => file(repo, "k", "k\n"));
      git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, base);
      const step = appStep((repo) => file(repo, "k", "k, kept\n"));
      appStep((repo) => file(repo, "k", "k, kept, later\n"));
      const id = `kept-move:s:${step}`;
      expect(askUndo(PROJECT, id, step, "Kept out.", integrationTip()!)).toBe(true);
      const told = () => listAttentionItems({ projectIds: [PROJECT] }).filter(({ title }) => title === "Work that must not go live could not be taken out yet");
      const requests = () => JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]") as Array<{ tries: number }>;
      // Other merges move the tip between the tries: the count does not start again.
      for (const at of [1, 2]) {
        expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
        expect(requests()).toEqual([expect.objectContaining({ tries: at })]);
        appStep((repo) => file(repo, `other-${at}`, "o\n"));
      }
      await applyRequestedReverts(PROJECT, { mode: "real" });
      expect(requests()).toEqual([]);
      expect(told()).toHaveLength(1);
      expect(codeWordsIn(`${told()[0].title}\n${told()[0].detail}`)).toEqual([]);
      // Given up on that tip: not asked again there.
      const gaveUpOn = integrationTip()!;
      expect(askUndo(PROJECT, id, step, "Kept out.", gaveUpOn)).toBe(false);
      // Given up: told once that the operator must take it out, with no step by hand and no "nothing to do".
      const gaveUp = () => listAttentionItems({ projectIds: [PROJECT] }).filter(({ title }) => title === "Work that must not go live needs the operator to take it out");
      expect(gaveUp()).toHaveLength(1);
      expect(gaveUp()[0].detail).toContain("Until it is out, nothing goes live, other finished work included; no work is lost.");
      expect(codeWordsIn(`${gaveUp()[0].title}\n${gaveUp()[0].detail}\n${gaveUp()[0].recommendation}`)).toEqual([]);
      expect(told()[0].detail).not.toContain("nothing for you to do");
      // On a later tip, once more by itself, with no new notice.
      appStep((repo) => file(repo, "other-3", "o\n"));
      expect(askUndo(PROJECT, id, step, "Kept out.", integrationTip()!)).toBe(true);
      await applyRequestedReverts(PROJECT, { mode: "real" });
      expect(requests()).toEqual([]);
      expect(told()).toHaveLength(1);
      expect(gaveUp()).toHaveLength(1);
      // Asked from scratch again, as once its record of giving up is past the audit read: no notice comes back, also
      // after a person closed them.
      for (const notice of [...told(), ...gaveUp()]) resolveAttentionItem(notice.id, "dismissed", "u-admin");
      writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ decisionId: id, files: [], culprits: [step], fingerprints: [], what: ["Kept out."], tries: 0, only: true }]));
      for (const _ of [1, 2, 3]) await applyRequestedReverts(PROJECT, { mode: "real" });
      expect(requests()).toEqual([]);
      expect(told()).toHaveLength(1);
      expect(gaveUp()).toHaveLength(1);
    });
  });

  // Joined (door fix and daily question 6e16c717): work kept out counts as waiting wherever it is contained, until an undo
  // of the app took out the merge that brought it in, by the same rule as a kept move (`clearingUndos`).
  describe("work kept out that an undo of the app took out again", () => {
    const WAITS = "It holds work that is still asked about or reviewed.";
    /** K's work merged by the app (M), then kept out by a person. */
    function keptOutInLine() {
      const merged = appMerge({ "lib/k.ts": "export const k = 1;\n", "lib/k2.ts": "export const k2 = 1;\n" }, { asMerge: true });
      const k = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Kept out" });
      setSessionPlan(k.id, "Steps:\n1. Do it");
      transitionSessionStatus(k.id, "completed");
      patchSession(k.id, { integrationState: { status: "escalated", attempts: 0, queuedAt: "", updatedAt: "", reacceptanceRequired: true, personMustAccept: true, mustAskHeld: { tree: "t", commit: merged.work, effects: [] } } });
      return { ...merged, sessionId: k.id };
    }

    it("no longer counts it as waiting at the door or for other work once the undo stands, and does before", async () => {
      const merged = keptOutInLine();
      expect((await door(merged.commit)).reasons).toEqual([WAITS]);
      // The integration worker leaves it to the door: rf/integration's tip holds it, so every branch started there does.
      expect(heldWorkIn(PROJECT, "s-other", merged.commit, "real")).toBeUndefined();
      expect(askUndo(PROJECT, `kept-move:k:${merged.commit}`, merged.commit, "Kept out.", merged.commit)).toBe(true);
      const undone = (await applyRequestedReverts(PROJECT, { mode: "real" }))!;
      expect(undone).toMatch(/^[0-9a-f]{40}$/);
      expect((await door(undone)).reasons).not.toContain(WAITS);
      expect(heldWorkIn(PROJECT, "s-other", undone, "real")).toBeUndefined();
      // Later work on top of the undo holds it too.
      const later = appMerge({ "lib/later.ts": "export const later = 1;\n" });
      expect((await door(later.commit)).reasons).not.toContain(WAITS);
      // The merge itself, before the undo, still holds the work.
      expect((await door(merged.commit)).reasons).toEqual([WAITS]);
    });

    /** K's work merged by the app and kept on the line (a kept move), then kept out with a hold of older code: no commit stored. */
    function keptMoveOlderHold(move: (merged: { commit: string; work: string }) => Record<string, unknown>[]) {
      const merged = appMerge({ "lib/k.ts": "export const k = 1;\n" }, { asMerge: true });
      const k = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Kept out" });
      setSessionPlan(k.id, "Steps:\n1. Do it");
      transitionSessionStatus(k.id, "completed");
      patchSession(k.id, { integrationState: { status: "escalated", attempts: 0, queuedAt: "", updatedAt: "", reacceptanceRequired: true, personMustAccept: true } });
      const before = git(shared(), "rev-parse", `${merged.commit}^1`);
      const entry = { sessionId: k.id, before, target: merged.commit, combined: true, summary: "s", outcome: "o", mergeCommit: merged.commit, no: { at: "", why: "kept out" } };
      const moves = move(merged);
      writeMetadataValue(integrationKeptIntentsKey(PROJECT), moves.length ? JSON.stringify(moves.map((extra) => ({ ...entry, ...extra }))) : "[{");
      return { ...merged, sessionId: k.id };
    }

    it("for a hold of older code, takes the work from the app's kept move: refused before its undo, allowed after it", async () => {
      const merged = keptMoveOlderHold(() => [{}]);
      expect((await door(merged.commit)).reasons).toEqual([WAITS]);
      // The integration worker leaves such work to the door: rf/integration already holds it.
      expect(heldWorkIn(PROJECT, "s-other", merged.commit, "real")).toBeUndefined();
      expect(askUndo(PROJECT, `kept-move:${merged.sessionId}:${merged.commit}`, merged.commit, "Kept out.", merged.commit)).toBe(true);
      const undone = (await applyRequestedReverts(PROJECT, { mode: "real" }))!;
      expect(undone).toMatch(/^[0-9a-f]{40}$/);
      expect((await door(undone)).reasons).not.toContain(WAITS);
    });

    it("for a hold of older code with no kept move of it and no branch any more, counts the work as in nothing", async () => {
      const merged = keptMoveOlderHold(() => [{ sessionId: "s-someone-else" }]);
      expect((await door(merged.commit)).reasons).not.toContain(WAITS);
    });

    it.each<[string, (merged: { commit: string; work: string }) => Record<string, unknown>[]]>([
      ["a kept move without its merge", () => [{ mergeCommit: undefined }]],
      ["a kept move whose merge has no second parent", (merged) => [{ mergeCommit: merged.work === merged.commit ? merged.commit : git(shared(), "rev-parse", `${merged.commit}^1`) }]],
      ["another entry of the list that cannot be read", () => [{}, { sessionId: 7 }]],
      ["a list that cannot be read", () => []]
    ])("for a hold of older code, counts the work as contained in everything with %s, also after an undo", async (_what, move) => {
      const merged = keptMoveOlderHold(move);
      recordAutopilotEvent({ projectId: PROJECT, ruleId: REVERTED_RULE, kind: "automatic", summary: "Undid work", outcome: "o", refs: { commit: merged.commit, undone: merged.commit } });
      const undo = moveIntegration({ "lib/k.ts": null });
      recordAutopilotEvent({ projectId: PROJECT, ruleId: REVERTED_RULE, kind: "automatic", summary: "Undid work", outcome: "o", refs: { commit: undo, undone: merged.commit } });
      expect((await door(undo)).reasons).toContain(WAITS);
    });

    it("still counts it where the undo was merged in from beside the line and the merge kept the work", async () => {
      const merged = keptOutInLine();
      const repo = shared();
      git(repo, "checkout", "-q", "--detach", merged.commit);
      const undo = commit(repo, { "lib/k.ts": null, "lib/k2.ts": null }, "Undo");
      recordAutopilotEvent({ projectId: PROJECT, ruleId: REVERTED_RULE, kind: "automatic", summary: "Undid work", outcome: "o", refs: { commit: undo, undone: merged.commit } });
      git(repo, "checkout", "-q", "--detach", merged.commit);
      git(repo, "merge", "-q", "--no-ff", "--no-edit", "-s", "ours", undo);
      const kept = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "-q", defaultBranch());
      git(repo, "update-ref", "refs/heads/rf/integration", kept);
      expect(fileAt(kept, "lib/k.ts")).toBeDefined();
      expect((await door(kept)).reasons).toContain(WAITS);
      expect(heldWorkIn(PROJECT, "s-other", kept, "real")).toBeUndefined();
    });

    it("still counts it where it sits on the line itself and an undo took out a later merge", async () => {
      const merged = keptOutInLine();
      const k = merged.sessionId;
      const onLine = moveIntegration({ "lib/k3.ts": "export const k3 = 1;\n" });
      patchSession(k, { integrationState: { ...getSessionById(k)!.integrationState!, mustAskHeld: { tree: "t", commit: onLine, effects: [] } } });
      const later = appMerge({ "lib/later.ts": "export const later = 1;\n" }, { asMerge: true });
      const undo = moveIntegration({ "lib/later.ts": null });
      recordAutopilotEvent({ projectId: PROJECT, ruleId: REVERTED_RULE, kind: "automatic", summary: "Undid work", outcome: "o", refs: { commit: undo, undone: later.commit } });
      expect(merged.commit).not.toBe(onLine);
      expect((await door(undo)).reasons).toContain(WAITS);
      expect(heldWorkIn(PROJECT, "s-other", undo, "real")).toBeUndefined();
    });

    it("still counts it where the undo is not on the line the commit is on", async () => {
      const merged = keptOutInLine();
      askUndo(PROJECT, `kept-move:k:${merged.commit}`, merged.commit, "Kept out.", merged.commit);
      expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toMatch(/^[0-9a-f]{40}$/);
      git(shared(), "update-ref", "refs/heads/rf/integration", merged.commit);
      const beside = moveIntegration({ "lib/beside.ts": "export const beside = 1;\n" });
      expect((await door(beside)).reasons).toContain(WAITS);
      expect(heldWorkIn(PROJECT, "s-other", beside, "real")).toBeUndefined();
    });

    it("still counts it after a commit that takes the work out but is no undo of the app, or an undo that puts back only part", async () => {
      const merged = keptOutInLine();
      const byHand = moveIntegration({ "lib/k.ts": null, "lib/k2.ts": null });
      expect((await door(byHand)).reasons).toContain(WAITS);
      expect(heldWorkIn(PROJECT, "s-other", byHand, "real")).toBeUndefined();
      git(shared(), "update-ref", "refs/heads/rf/integration", merged.commit);
      const part = moveIntegration({ "lib/k.ts": null });
      recordAutopilotEvent({ projectId: PROJECT, ruleId: REVERTED_RULE, kind: "automatic", summary: "Undid work", outcome: "o", refs: { commit: part, undone: merged.commit } });
      expect((await door(part)).reasons).toContain(WAITS);
      expect(heldWorkIn(PROJECT, "s-other", part, "real")).toBeUndefined();
    });
  });

  it("is open to the operator, which may send work back", async () => {
    admitOperator();
    const { question } = await rejected();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "revert" })).ok).toBe(true);
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeDefined();
  });

  it("does not loop: the undo raises no question, and a request carried out once is not carried out again", async () => {
    const { question } = await rejected();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    const undone = await applyRequestedReverts(PROJECT, { mode: "real" });
    expect(undone).toBeDefined();
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    await answerMainDoor(getAttentionItem(question.id)!, "revert", () => undefined);
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(undone);
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
  });

  it("a revert of the undo brings the effect back: it is asked about again, saying so, and not undone by itself", async () => {
    const { question } = await rejected();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    const undone = (await applyRequestedReverts(PROJECT, { mode: "real" }))!;
    const back = appMerge(cap(2000));
    expect((await door(back.commit)).allowed).toBe(false);
    await ask(NEXT_DAY);
    const [again] = mainDoorQuestions();
    expect(again.id).not.toBe(question.id);
    expect(again.detail).toMatch(/Before: you said no to the same change on \d{4}-\d{2}-\d{2}. It is still there, or it came back since\./);
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(back.commit);
    expect(undone).not.toBe(back.commit);
  });

  it("counts no try when rf/integration cannot be read as built on main, says once that the undo waits, and makes it once that is gone", async () => {
    const { question } = await rejected();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    const tip = integrationTip()!;
    // rf/integration no longer builds on main: the steps since main cannot be read, which is no clash.
    const tree = git(shared(), "rev-parse", "HEAD^{tree}");
    const orphan = git(shared(), "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "unrelated");
    git(shared(), "update-ref", "refs/heads/rf/integration", orphan);
    const failed = () => listAttentionItems({ projectIds: [PROJECT] }).filter(({ title }) => title === "The app could not undo work you rejected");
    const waits = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "An undo on rf/integration waits");
    for (const _ of [1, 2, 3, 4, 5]) expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(failed()).toEqual([]);
    expect(waits()).toHaveLength(1);
    expect(waits()[0].detail).toContain("could not be read");
    expect(integrationTip()).toBe(orphan);
    git(shared(), "update-ref", "refs/heads/rf/integration", tip);
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toMatch(/^[0-9a-f]{40}$/);
  });

  it("makes no commit when what was rejected is gone already", async () => {
    const { question } = await rejected();
    appMerge({ ...cap(20), "lib/uses.ts": null });
    const tip = integrationTip();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(tip);
  });

  it("takes out each file back to before the first undone step that changed it", () => {
    const steps = ["s1", "s2", "s3", "s4", "s5"];
    const files = new Map([
      ["s1", ["x.ts"]],
      ["s2", ["cap.ts"]],
      ["s3", ["x.ts", "y.ts"]],
      ["s4", ["y.ts", "cap.ts"]],
      ["s5", ["z.ts"]]
    ]);
    const undo = revertSet(steps, files, { files: ["cap.ts"], culprits: [] });
    expect(undo.steps).toEqual(["s2", "s4"]);
    expect([...undo.files]).toEqual([
      ["cap.ts", "s2"],
      ["y.ts", "s4"]
    ]);
    // A later step that changed a file an undone one changed is undone too, transitively.
    const more = revertSet(["a", "b", "c"], new Map([["a", ["cap.ts", "p.ts"]], ["b", ["p.ts", "q.ts"]], ["c", ["q.ts"]]]), { files: ["cap.ts"], culprits: [] });
    expect(more.steps).toEqual(["a", "b", "c"]);
  });
});

describe("what stops the merge itself", () => {
  it.each([
    ["docs/security/must-ask.md", true],
    ["AGENTS.md", true],
    ["docs/architecture/builder-instructions.md", true],
    // The operator runs it with Docker on the server before it moves main, and the build takes what .dockerignore lets in.
    ["scripts/ci-local.sh", true],
    [".dockerignore", true],
    ["package-lock.json", true],
    [".npmrc", true],
    ["node_modules/vitest/index.js", true],
    [".claude/settings.json", true],
    // The app never pushes .github on a review branch, and a person applies it to main; scripts run from main, an
    // installed copy or a container without the server's keys.
    [".github/workflows/ci.yml", false],
    [".github/CODEOWNERS", false],
    ["scripts/deploy-web.sh", false],
    ["scripts/host-updater.sh", false],
    ["scripts/check-git-token-isolation.mjs", false],
    ["package.json", true],
    ["tests/setup.ts", true],
    ["vitest.config.ts", true],
    ["Dockerfile", true],
    ["sub/.gitattributes", true],
    ['"lib/a\\tb.ts"', true],
    [undefined, true],
    ["lib/autonomy/guards.ts", false],
    ["lib/must-ask/gate.ts", false],
    ["docker-compose.yml", false],
    ["tests/gate-conformance/plan.test.ts", false],
    ["app/(workspace)/admin/actions.ts", false],
    // Look-alikes of the files that do.
    ["lib/docs/a.ts", false],
    ["lib/AGENTS.ts", false],
    ["lib/scripts/run.ts", false],
    ["lib/scripts/ci-local.sh", false],
    ["scripts/ci-local.sh.orig", false],
    ["scripts/ci-local-sh", false]
  ])("%s: %s", (path, atMerge) => {
    expect(takesEffectAtMerge({ path, key: `place:${path}` })).toBe(atMerge);
  });

  it("a secret in the code, and a file that could not be read, wherever they are: pushing rf/integration publishes them", () => {
    for (const key of ["secret:lib/config.ts", "unread:lib/a.ts", "unread:change"]) expect(takesEffectAtMerge({ path: "lib/config.ts", key })).toBe(true);
    // Look-alikes of the keys.
    for (const key of ["secrets:lib/config.ts", "place:lib/secret.ts", "limit:lib/unread.ts"]) expect(takesEffectAtMerge({ path: "lib/config.ts", key })).toBe(false);
  });
});

describe("a yes ends once its change reached main (decision 0062, changed by 0066)", () => {
  const moveMain = () => git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
  const day = (n: number) => new Date(DAY.getTime() + n * 86_400_000);
  const allowToday = async (n: number) => {
    await ask(day(n));
    const [question] = mainDoorQuestions();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    return question;
  };

  // The reviewer's case: A to B allowed, B to C allowed, then back to B. The yes to B was for a change that is on main.
  it("a protected file put back to a version a person allowed once asks again", async () => {
    const POLICY = "docs/security/policy.md";
    appMerge({ [POLICY]: "- A\n" });
    moveMain();
    appMerge({ [POLICY]: "- B\n" });
    await allowToday(0);
    expect((await door(integrationTip()!)).allowed).toBe(true);
    moveMain();
    appMerge({ [POLICY]: "- C\n" });
    await allowToday(1);
    moveMain();
    const back = appMerge({ [POLICY]: "- B\n" });
    expect((await door(back.commit)).allowed).toBe(false);
    await ask(day(2));
    expect(mainDoorQuestions()[0].decision!.mustAsk!.map(({ key }) => key)).toEqual([`protected:${POLICY}`]);
  });

  it("a spending limit raised, lowered and raised again asks again", async () => {
    appMerge(cap(2000));
    await allowToday(0);
    moveMain();
    // Lowered: nothing to ask.
    const lowered = appMerge(cap(20));
    expect((await door(lowered.commit)).allowed).toBe(true);
    moveMain();
    const again = appMerge(cap(2000));
    expect((await door(again.commit)).open.map(({ key }) => key)).toEqual([`limit:${CAPS}#DAILY_CAP_USD`]);
    await ask(day(1));
    expect(mainDoorQuestions()).toHaveLength(1);
  });

  // Changed with decision 0066's one rule: the same change brought in again by other merges asked nothing while the first
  // had not reached main; now the yes is for the merges it named, so the later ones are asked about, from where main may go.
  it("a yes is for its own merges: the same change brought in again by other merges is asked about, and the door's own checks change nothing", async () => {
    const first = appMerge(cap(2000));
    await allowToday(0);
    const lowered = appMerge(cap(20));
    const same = appMerge(cap(2000));
    for (const _ of [1, 2]) expect((await door(same.commit)).allowed).toBe(false);
    // Lowered back to main's value, the door lets it go that far; only the last one is asked.
    expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(lowered.commit);
    expect((await door(first.commit)).allowed).toBe(true);
    await ask(day(1));
    expect((mainDoorQuestions()[0].decision!.action as MainDoorAction).groups!.map(({ culprits }) => culprits)).toEqual([[same.commit]]);
  });
});

describe("protected files, plain words, Not now and ask now (decision 0066)", () => {
  const POLICY_CODE = "lib/autonomy/policy.ts";
  /** An account of the project's members stored as a delegate's, past every function that guards it. */
  const delegate = () => {
    const { id } = inviteUser(`delegate-${Date.now()}@t.invalid`, "standard");
    const stored = JSON.parse((getDb().prepare("SELECT json FROM records WHERE type = 'user' AND id = ?").get(id) as { json: string }).json);
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'user' AND id = ?").run(JSON.stringify({ ...stored, kind: "delegate" }), id);
    return id;
  };

  it("asks about a protected file in the day's question, the most serious first, and only a person's yes lets it go", async () => {
    admitOperator();
    appMerge(cap(2000));
    const changed = appMerge({ [POLICY_CODE]: "export const ask = false;\n" });
    expect((await door(changed.commit)).allowed).toBe(false);
    await ask();
    const [question] = mainDoorQuestions();
    // The rule list first, although it was combined after the spend cap.
    expect(question.detail).toMatch(/^[^\n]+\n\n1\. What changes: The list of what always needs your yes[\s\S]*\n2\. What changes: A spending limit/);
    expect((question.decision!.action as { groups: Array<{ culprits: string[] }> }).groups.map(({ culprits }) => culprits)).toEqual([[changed.commit], [expect.any(String)]]);
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toContain(`protected:${POLICY_CODE}`);
    // The file is named in the details only.
    expect(question.detail).not.toContain(POLICY_CODE);
    expect(question.decision!.details).toContain(POLICY_CODE);
    for (const optionId of ["allow", "undo-1", "later"]) expect(needsPersonToChoose(question, optionId, "delegate"), optionId).toBe(true);
    expect(await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "allow" })).toEqual({ ok: false, error: "forbidden" });
    expect(await answerDecision({ itemId: question.id, user: { id: delegate() }, optionId: "allow" })).toMatchObject({ ok: false });
    expect((await door(changed.commit)).allowed).toBe(false);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect((await door(changed.commit)).allowed).toBe(true);
  });

  it("a yes counts for the file as it became: a later change of it is asked again", async () => {
    appMerge({ [POLICY_CODE]: "export const ask = false;\n" });
    await ask();
    await answerDecision({ itemId: mainDoorQuestions()[0].id, user: PERSON, optionId: "allow" });
    const again = appMerge({ [POLICY_CODE]: "export const ask = 'never';\n" });
    expect((await door(again.commit)).allowed).toBe(false);
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()[0].decision!.mustAsk!.map(({ key }) => key)).toEqual([`protected:${POLICY_CODE}`]);
  });

  it("\"Not now\" changes nothing, is a person's only, and the next day asks again", async () => {
    admitOperator();
    const raised = appMerge(cap(2000));
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.decision!.options.at(-1)).toMatchObject({ id: "later", label: "Not now" });
    expect(await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "later" })).toEqual({ ok: false, error: "forbidden" });
    expect(await answerMainDoor(getAttentionItem(question.id)!, "later", () => undefined)).toBe("Nothing changed. Everything keeps waiting, and you are asked again tomorrow.");
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "later" })).ok).toBe(true);
    expect(allowedBy(getAttentionItem(question.id)!.decision!, "later")).toEqual([]);
    expect((await door(raised.commit)).allowed).toBe(false);
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(raised.commit);
    await ask(new Date(DAY.getTime() + 3_600_000));
    expect(mainDoorQuestions()).toEqual([]);
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toHaveLength(1);
  });

  it("shows at most MAX_GROUPS groups; the rest waits for the next question, and a yes covers only what was shown", async () => {
    const merges = Array.from({ length: MAX_GROUPS + 2 }, (_, index) => appMerge({ [`screens/screen-${index}.tsx`]: `export const s = ${index};\n` }));
    await ask();
    const [question] = mainDoorQuestions();
    const groups = (question.decision!.action as { groups: unknown[] }).groups;
    expect(groups).toHaveLength(MAX_GROUPS);
    expect(question.detail).toContain("2 more changes also wait, less serious than these; they are asked in the next question.");
    expect(question.decision!.options.filter(({ id }) => id.startsWith("undo-"))).toHaveLength(MAX_GROUPS);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect((await door(merges[MAX_GROUPS - 1].commit)).allowed).toBe(true);
    expect((await door(merges.at(-1)!.commit)).allowed).toBe(false);
    await ask(NEXT_DAY);
    expect((mainDoorQuestions()[0].decision!.action as { groups: unknown[] }).groups).toHaveLength(2);
  });

  it("asks once more the same day when a person asks for it after answering, once, and never for the operator or a delegate", async () => {
    admitOperator();
    const other = delegate();
    appMerge(cap(2000));
    await ask(DAY);
    const later = new Date(DAY.getTime() + 3_600_000);
    // Not while the day's question is open.
    expect(mayAskMainDoorNow(PROJECT, PERSON.id, later)).toBe(false);
    expect(await askMainDoorNow(PROJECT, PERSON.id, later, { mode: "real" })).toBe(ASK_NOW_SAID.notNow);
    await answerDecision({ itemId: mainDoorQuestions()[0].id, user: PERSON, optionId: "allow" });
    const urgent = appMerge(cap(3000));
    await ask(later);
    expect(mainDoorQuestions()).toEqual([]);
    for (const userId of [OPERATOR_USER_ID, other]) {
      expect(mayAskMainDoorNow(PROJECT, userId, later), userId).toBe(false);
      expect(await askMainDoorNow(PROJECT, userId, later, { mode: "real" }), userId).toBe(ASK_NOW_SAID.notPerson);
    }
    expect(mainDoorQuestions()).toEqual([]);
    expect(mayAskMainDoorNow(PROJECT, PERSON.id, later)).toBe(true);
    expect(await askMainDoorNow(PROJECT, PERSON.id, later, { mode: "real" })).toBe(ASK_NOW_SAID.asked);
    const [now] = mainDoorQuestions();
    expect(now.detail).toMatch(/from \$?2000 to \$?3000|from \$?20 to \$?3000/);
    expect(listAutopilotAudit(PROJECT, 50).some(({ summary, refs }) => summary === "A person asked for the question about work that waits now" && refs?.userId === PERSON.id)).toBe(true);
    await answerDecision({ itemId: now.id, user: PERSON, optionId: "allow" });
    expect((await door(urgent.commit)).allowed).toBe(true);
    // Once a day.
    appMerge(cap(4000));
    expect(mayAskMainDoorNow(PROJECT, PERSON.id, later)).toBe(false);
    expect(await askMainDoorNow(PROJECT, PERSON.id, later, { mode: "real" })).toBe(ASK_NOW_SAID.notNow);
    expect(mainDoorQuestions()).toEqual([]);
  });

  it("offers nothing more while a question about work that waits is open, also one asked otherwise", async () => {
    appMerge(cap(2000));
    await ask(DAY);
    await answerDecision({ itemId: mainDoorQuestions()[0].id, user: PERSON, optionId: "allow" });
    const later = new Date(DAY.getTime() + 3_600_000);
    expect(mayAskMainDoorNow(PROJECT, PERSON.id, later)).toBe(true);
    requestDecision({ projectId: PROJECT, dedupeKey: "other-main-door", title: "t", question: "q", context: "c", options: [{ id: "allow", label: "Allow it", description: "d" }], ruleId: "must_ask:rules", action: { type: "record_only", topic: "main_door", main: main(), tip: main(), files: [], culprits: [] } });
    expect(mayAskMainDoorNow(PROJECT, PERSON.id, later)).toBe(false);
  });

  it("answers nothing for a person before the day's question was asked", async () => {
    appMerge(cap(2000));
    expect(mayAskMainDoorNow(PROJECT, PERSON.id, DAY)).toBe(false);
    expect(await askMainDoorNow(PROJECT, PERSON.id, DAY, { mode: "real" })).toBe(ASK_NOW_SAID.notNow);
    expect(mainDoorQuestions()).toEqual([]);
  });

  it("says what changes, what could go wrong, what the owners think and what is recommended, with no step by hand", async () => {
    appMerge(cap(2000));
    appMerge({ [POLICY_CODE]: "export const ask = false;\n" });
    await ask();
    const [question] = mainDoorQuestions();
    const shown = `${question.title}\n${question.detail}\n${question.decision!.options.map(({ label, description }) => `${label}: ${description}`).join("\n")}`;
    for (const part of ["What changes: ", "What could go wrong: ", "What the owners think: ", "Recommended: "]) expect(shown.split(part).length - 1, part).toBe(2);
    expect(shown).not.toMatch(/by hand|terminal|\bgit\b|rf\/integration|\bmerge\b|commit|session|s-\d+|[0-9a-f]{12}|lib\//i);
    // No name from the code either: those are in the details.
    expect(codeWordsIn(shown)).toEqual([]);
    expect(codeWordsIn(UNREAD_MAIN_WHAT)).toEqual([]);
    expect(question.decision!.details).toContain("Exactly: DAILY_CAP_USD.");
  });
});

describe("long ranges: each file is read with its own allowance, and the door remembers what it read", () => {
  const CAP_KEY = `limit:${CAPS}#DAILY_CAP_USD`;
  const BUSY = "lib/busy.ts";
  /** A file made to keep the check busy past its own allowance (lib/must-ask/source.ts). */
  const busy = () => ({ [BUSY]: `f(${'"push",'.repeat(10_000)});\n` });
  /**
   * Files that together go past the wide bound of a change while each stays below its own, with the limits below; `tag`
   * makes them new, since what a file was found to do is remembered (lib/must-ask/effects.ts) and is no work again.
   */
  const large = (count: number, tag: string) => Object.fromEntries(Array.from({ length: count }, (_, at) => [`lib/large${at}.ts`, `export const large${at} = "${tag}${"y".repeat(60_000)}";\n`]));
  const SMALL_LIMITS = { file: 2_000_000, change: 3_000_000 };
  /** `count` steps the app made on rf/integration, each recorded as a session's merge, on one tree; the last of them. */
  const steps = (count: number) => {
    const repo = shared();
    let at = integrationTip() ?? main();
    const tree = treeOf(at);
    for (let index = 0; index < count; index += 1) {
      at = git(repo, "commit-tree", tree, "-p", at, "-m", `step ${index}`);
      const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
      patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
    }
    git(repo, "update-ref", "refs/heads/rf/integration", at);
    return at;
  };
  /** Git as the door runs it, counting each call; `fails` says which calls fail. */
  const counting = (fails: (args: string[]) => boolean = () => false) => {
    const calls: string[][] = [];
    const real = (args: string[]) => {
      calls.push(args);
      if (fails(args)) return undefined;
      try {
        // The helper trims what git prints: a list split by NUL characters keeps its own end.
        const out = git(shared(), ...args.filter((arg) => arg !== "--no-replace-objects"));
        return args.includes("-z") ? out : `${out}\n`;
      } catch {
        return undefined;
      }
    };
    return { calls, git: { text: real, read: async (args: string[]) => { const out = real(args); return { status: out === undefined ? 1 : 0, stdout: out ?? "" }; } } };
  };
  afterEach(() => setWorkLimitsForTests(undefined));

  it("a very busy file is one it could not read, by its name; what else the change does stays named, and the change is read as a whole", async () => {
    appMerge(busy());
    appMerge(cap(2000));
    const verdict = await door(integrationTip()!);
    expect(verdict.allowed).toBe(false);
    expect(verdict.open.map(({ key }) => key).sort()).toEqual([CAP_KEY, `unread:${BUSY}`].sort());
    expect(verdict.reasons).not.toContain(UNREAD_CHANGE);
  }, 60_000);

  it("recommends for a file too busy to read that trying again does not help, and never that it tries again by itself", async () => {
    appMerge({ [BUSY]: `g(${'"push",'.repeat(10_000)});\n` });
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual([`unread:${BUSY}`]);
    expect(question.detail).toContain(`Recommended: ${TOO_BUSY_RECOMMENDED}`);
    expect(question.detail).not.toContain(UNREAD_RECOMMENDED);
    expect(TOO_BUSY_RECOMMENDED).not.toMatch(/tries again by itself/);
    expect(codeWordsIn(TOO_BUSY_RECOMMENDED)).toEqual([]);
  }, 60_000);

  it("takes a blob's text only where it is what the id says", () => {
    const text = "export const a = 1;\n";
    const id = (algorithm: "sha1" | "sha256", body: Buffer) => createHash(algorithm).update(`blob ${body.length}\0`).update(body).digest("hex");
    expect(isBlobText(id("sha1", Buffer.from(text)), text)).toBe(true);
    expect(isBlobText(id("sha256", Buffer.from(text)), text)).toBe(true);
    expect(isBlobText(id("sha1", Buffer.from(text)), "export const a = 2;\n")).toBe(false);
    expect(isBlobText(id("sha1", Buffer.from(text)).slice(1), text)).toBe(false);
    // Text with characters beyond ASCII is hashed as its UTF-8 bytes.
    expect(isBlobText(id("sha1", Buffer.from("café ✓\n")), "café ✓\n")).toBe(true);
    // Bytes that are not UTF-8 come back changed: not checkable here, and not called the same either.
    const binary = Buffer.from([0x65, 0xff, 0x0a]);
    expect(isBlobText(id("sha1", binary), binary.toString("utf8"))).toBeUndefined();
    expect(isBlobText(id("sha1", Buffer.from(text)), "e\uFFFD\n")).toBeUndefined();
  });

  it("past the wide bound of all files together, the whole change is one it could not read", async () => {
    setWorkLimitsForTests(SMALL_LIMITS);
    appMerge(large(3, "bound"));
    expect((await door(integrationTip()!)).allowed).toBe(true);
    appMerge(large(8, "bound"));
    const verdict = await door(integrationTip()!);
    expect(verdict).toMatchObject({ allowed: false, open: [] });
    expect(verdict.reasons).toContain(UNREAD_CHANGE);
  });

  it("judges the same change a second time without reading a file or a tree again, and with the same verdict", async () => {
    appMerge(cap(2000));
    appMerge({ "lib/twice.ts": "export const twice = 1;\n" });
    steps(3);
    const { calls, git: counted } = counting();
    const judge = () => mayGoToMain({ projectId: PROJECT, commit: integrationTip()!, main: main() }, { git: counted });
    const first = await judge();
    const before = calls.length;
    expect(calls.filter((args) => args.includes("cat-file")).length).toBeGreaterThan(0);
    expect(await judge()).toEqual(first);
    const again = calls.slice(before);
    expect(again.filter((args) => args.includes("cat-file"))).toEqual([]);
    expect(again.filter((args) => args.includes("ls-tree") && args.includes("--name-only"))).toEqual([]);
  });

  it("remembers git's answers only about full object ids, never about a branch or other name", () => {
    const id = "a".repeat(40);
    for (const args of [["diff-tree", "-r", "-z", `${id}^1`, id], ["show", `${id}^1:IMPLEMENTATION_PLAN.md`], ["show", "-s", "--format=%ct", id], ["rev-parse", "--verify", "--quiet", `${id}^{commit}`], ["rev-list", "--parents", "--max-count=1", id], ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", id, "--", "lib/a.ts"]]) expect(fixedAnswer(args), args.join(" ")).toBe(true);
    for (const args of [["rev-parse", "--verify", "--quiet", "refs/heads/rf/integration^{commit}"], ["rev-list", "--first-parent", `${id}..${"b".repeat(40)}`], ["rev-list", id], ["merge-base", "--is-ancestor", id, id], ["ls-tree", "HEAD"], ["show", "main:lib/a.ts"], ["cat-file", "blob", "abc123"], ["--no-replace-objects", "cat-file", "blob", `${id}^{blob}`], ["diff-tree", id, "rf/integration"], ["show", `${id}~1`], ["for-each-ref"], [], ["hash-object", "-w", id], ["rev-parse", `${id.slice(1)}^{commit}`]]) expect(fixedAnswer(args), args.join(" ")).toBe(false);
  });

  it("finds the newest commit that may go on a long line with few judgements, also where an earlier step changed the same file harmlessly", async () => {
    steps(5);
    appMerge({ "lib/far.ts": "export const far = 1;\n" });
    const lastFree = steps(150);
    appMerge({ "lib/far.ts": "export const far = 1;\nlogger.info(process.env.SESSION_SECRET);\n" });
    steps(100);
    const { calls, git: counted } = counting();
    const started = Date.now();
    expect((await newestForMain(PROJECT, main(), { git: counted }))?.commit).toBe(lastFree);
    const judged = calls.filter((args) => args.includes("rev-list") && args.includes("--first-parent")).length;
    // The step-by-step walk judged about a hundred commits here; at most 1 + 4 + 10 judgements now, a few lines each.
    expect(judged).toBeLessThan(60);
    expect(Date.now() - started).toBeLessThan(60_000);
  }, 120_000);

  it("a yes to a range it could not read counts for exactly that range, and what comes after it is judged from there", async () => {
    const end = appMerge({ "lib/x.ts": "export const x = 1;\n" }).commit;
    appMerge({ "lib/y.ts": "export const y = 1;\n" });
    const tip = steps(2);
    const from = main();
    // Every change from main cannot be read; from `end` on it can.
    const { git: failing } = counting((args) => args.includes("diff-tree") && args.includes(from) && !args.some((arg) => arg.endsWith("^1")));
    const judge = (commit: string) => mayGoToMain({ projectId: PROJECT, commit, main: from }, { git: failing });
    expect(await judge(tip)).toMatchObject({ allowed: false, reasons: [UNREAD_CHANGE] });
    const yesTo = async (fingerprint: string, to: string) => {
      const { item } = requestDecision({ projectId: PROJECT, dedupeKey: `unread-${fingerprint}-${to}`, title: "t", question: "q", context: "c", options: [{ id: "allow", label: "Allow it", description: "d" }], ruleId: "must_ask:rules", action: { type: "record_only", topic: "main_door", main: from, tip: to, files: [], culprits: [] }, mustAsk: [{ item: "rules", key: "unread:main", what: "unread", fingerprint }] });
      expect((await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    };
    // A yes whose range is another than the one it names counts for nothing.
    await yesTo(unreadFingerprint(from, "f".repeat(40)), end);
    await yesTo(unreadFingerprint("f".repeat(40), end), end);
    expect((await judge(tip)).allowed).toBe(false);
    await yesTo(unreadFingerprint(from, end), end);
    expect((await judge(tip)).allowed).toBe(true);
    // What comes after the range still needs its own yes.
    const later = appMerge(cap(2000)).commit;
    expect(await judge(later)).toMatchObject({ allowed: false, open: [expect.objectContaining({ key: CAP_KEY })] });
  });

  it("judges the end of a person's yes, so main reaches it although later work and the steps before it may not go", async () => {
    steps(2);
    appMerge(cap(2000));
    steps(3);
    // Out again by the end of the question's range: the steps in between may not go, its end may.
    appMerge({ "lib/far.ts": "logger.info(process.env.SESSION_SECRET);\n" });
    steps(60);
    const end = appMerge({ "lib/far.ts": "export const far = 1;\n" }).commit;
    await ask();
    const [question] = mainDoorQuestions();
    expect((question.decision!.action as MainDoorAction).tip).toBe(end);
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual([CAP_KEY]);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    // The same file changes again after the end: the newest work may not go.
    appMerge(cap(3000));
    expect((await door(integrationTip()!)).allowed).toBe(false);
    expect((await door(end)).allowed).toBe(true);
    const newest = await newestForMain(PROJECT, main(), { mode: "real" });
    expect(newest).toMatchObject({ allowed: true, commit: end });
  }, 120_000);

  it("never judges the end of a yes past the tip's line, nor counts a yes for more than it allowed", async () => {
    appMerge(cap(2000));
    await ask();
    const [question] = mainDoorQuestions();
    const end = (question.decision!.action as MainDoorAction).tip;
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    appMerge({ "lib/far.ts": "logger.info(process.env.SESSION_SECRET);\n" });
    // What came after the end without a yes stays out; the end itself may go.
    expect(await newestForMain(PROJECT, main(), { mode: "real" })).toMatchObject({ allowed: true, commit: end });
    expect((await door(integrationTip()!)).allowed).toBe(false);
  }, 120_000);

  it("reads a blob only as what its id says: a forged object is a file it could not read, and nothing of it is kept for the real one", async () => {
    const harmful = appMerge({ "lib/forged.ts": "logger.info(process.env.SESSION_SECRET);\n" }).commit;
    const repo = shared();
    const bad = git(repo, "rev-parse", `${harmful}:lib/forged.ts`);
    const object = join(repo, git(repo, "rev-parse", "--git-path", "objects"), bad.slice(0, 2), bad.slice(2));
    const real = readFileSync(object);
    const forge = (text: Buffer) => {
      chmodSync(object, 0o644);
      writeFileSync(object, deflateSync(Buffer.concat([Buffer.from(`blob ${text.length}\0`), text])));
    };
    const keys = async () => (await door(harmful)).open.map(({ key }) => key);
    try {
      // Git prints the forged text and says nothing; the door does not take it, before or after it read anything.
      forge(Buffer.from("export const forged = 1;\n"));
      expect(git(repo, "cat-file", "blob", bad)).toBe("export const forged = 1;");
      expect(await keys()).toEqual(["unread:lib/forged.ts"]);
      // Bytes that are not text: git's own check of the object stops them.
      forge(Buffer.from([0x65, 0xff, 0x0a]));
      expect(await keys()).toEqual(["unread:lib/forged.ts"]);
    } finally {
      writeFileSync(object, real);
    }
    const found = await keys();
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((key) => key.startsWith("unread:"))).toEqual([]);
  }, 60_000);

  it("takes no text that is not what its blob id says, also where git printed it without a word, and keeps none of it", async () => {
    const harmful = appMerge({ "lib/raced.ts": "logger.info(process.env.SESSION_SECRET);\n" }).commit;
    const bad = git(shared(), "rev-parse", `${harmful}:lib/raced.ts`);
    const { git: real } = counting();
    // As if the object were swapped between git's own check and its print, once.
    let raced = true;
    const racing = { text: real.text, read: async (args: string[]) => (raced && args.includes("cat-file") && args.some((arg) => arg.startsWith(bad)) ? { status: 0, stdout: "export const raced = 1;\n" } : real.read(args)) };
    const judge = () => mayGoToMain({ projectId: PROJECT, commit: harmful, main: main() }, { git: racing });
    expect((await judge()).open.map(({ key }) => key)).toEqual(["unread:lib/raced.ts"]);
    raced = false;
    const again = await judge();
    expect(again.allowed).toBe(false);
    expect(again.open.length).toBeGreaterThan(0);
    expect(again.open.filter(({ key }) => key.startsWith("unread:"))).toEqual([]);
  });

  it("keeps no tree git gave from one run to the next: a tree forged for one run, the true one after it, and the effect is found", async () => {
    const before = appMerge({ "lib/untreed.ts": "export const untreed = 1;\n" }).commit;
    const harmful = appMerge({ "lib/treed.ts": "logger.info(process.env.SESSION_SECRET);\n" }).commit;
    const repo = shared();
    // Git checks a commit's own tree when it is asked for it, but not the folders below it, nor any tree in `diff-tree`.
    const tree = git(repo, "rev-parse", `${harmful}:lib`);
    const object = join(repo, git(repo, "rev-parse", "--git-path", "objects"), tree.slice(0, 2), tree.slice(2));
    const real = readFileSync(object);
    // The folder as it was in the commit before, under the id of this one's: git shows no change and says nothing.
    // As root (GitHub CI), read as the checkout's owner: git refuses another user's repository.
    const owner = process.getuid?.() === 0 ? (await import("@/lib/project-user-runtime")).ensureProjectUnixIdentity(PROJECT) : undefined;
    const read = spawnSync("git", ["-C", repo, "cat-file", "tree", git(repo, "rev-parse", `${before}:lib`)], owner ? { uid: owner.uid, gid: owner.gid } : {});
    expect(read.status, String(read.stderr)).toBe(0);
    const earlier = read.stdout as Buffer;
    chmodSync(object, 0o644);
    writeFileSync(object, deflateSync(Buffer.concat([Buffer.from(`tree ${earlier.length}\0`), earlier])));
    try {
      expect(git(repo, "diff-tree", "-r", "--name-only", before, harmful)).toBe("");
      expect(await newestForMain(PROJECT, main(), { mode: "real" })).toMatchObject({ allowed: true, commit: harmful });
    } finally {
      writeFileSync(object, real);
    }
    // The next run reads the true tree.
    expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).not.toBe(harmful);
    expect((await door(harmful)).allowed).toBe(false);
  }, 60_000);

  it("keeps nothing for work that a run started and that goes on after the run ended", async () => {
    const before = appMerge({ "lib/unlate.ts": "export const unlate = 1;\n" }).commit;
    const harmful = appMerge({ "lib/late.ts": "logger.info(process.env.SESSION_SECRET);\n" }).commit;
    const repo = shared();
    const tree = git(repo, "rev-parse", `${harmful}:lib`);
    const object = join(repo, git(repo, "rev-parse", "--git-path", "objects"), tree.slice(0, 2), tree.slice(2));
    const real = readFileSync(object);
    // As root (GitHub CI), read as the checkout's owner: git refuses another user's repository.
    const owner = process.getuid?.() === 0 ? (await import("@/lib/project-user-runtime")).ensureProjectUnixIdentity(PROJECT) : undefined;
    const read = spawnSync("git", ["-C", repo, "cat-file", "tree", git(repo, "rev-parse", `${before}:lib`)], owner ? { uid: owner.uid, gid: owner.gid } : {});
    expect(read.status, String(read.stderr)).toBe(0);
    const earlier = read.stdout as Buffer;
    chmodSync(object, 0o644);
    writeFileSync(object, deflateSync(Buffer.concat([Buffer.from(`tree ${earlier.length}\0`), earlier])));
    const gate = () => {
      let open = () => {};
      const opened = new Promise<void>((resolve) => (open = resolve));
      return { open, opened };
    };
    const [first, second] = [gate(), gate()];
    const judge = () => mayGoToMain({ projectId: PROJECT, commit: harmful, main: main() }, { mode: "real" });
    let late: Array<ReturnType<typeof mayGoToMain>> = [];
    try {
      await withDoorSeries(async () => {
        expect(await judge()).toMatchObject({ allowed: true });
        // Jobs the run starts, as a background job queued by a question would be, that run after the run ended.
        late = [first.opened.then(judge), second.opened.then(judge)];
      });
      // The first after the run still sees the forged folder, which is in place then.
      first.open();
      expect(await late[0]).toMatchObject({ allowed: true });
    } finally {
      writeFileSync(object, real);
    }
    // The next reads the true one: nothing of the run, nor of the job before it, is kept.
    second.open();
    expect((await late[1]).allowed).toBe(false);
  }, 60_000);

  it("keeps asking what an open question asks while the change cannot be read as a whole, adds that, and never recommends undoing it for that", async () => {
    appMerge(cap(2000));
    await ask();
    const [first] = mainDoorQuestions();
    expect(first.decision!.mustAsk!.map(({ key }) => key)).toEqual([CAP_KEY]);
    appMerge({ "lib/kept.ts": "export const kept = 1;\n" });
    // A change no try can read as a whole: what a file was found to do is remembered, so with a bound that some file
    // stays below, a later try would read it all.
    setWorkLimitsForTests({ file: SMALL_LIMITS.file, change: 1 });
    await ask(NEXT_DAY);
    const open = mainDoorQuestions();
    expect(open).toHaveLength(1);
    const [question] = open;
    expect(question.decision!.mustAsk!.map(({ key }) => key).sort()).toEqual([CAP_KEY, "unread:main"].sort());
    const action = question.decision!.action as MainDoorAction;
    const unread = action.groups!.findIndex(({ fingerprints }) => fingerprints.some((fingerprint) => question.decision!.mustAsk!.find((effect) => effect.fingerprint === fingerprint)?.key === "unread:main"));
    expect(unread).toBeGreaterThanOrEqual(0);
    // Nothing undoes what could not be read, and it is not recommended.
    expect(question.decision!.options.map(({ id }) => id)).not.toContain(`undo-${unread}`);
    expect(question.detail).toContain(`Recommended: ${UNREAD_RECOMMENDED}`);
    expect(question.detail).not.toMatch(/Undo it\. The app cannot tell/);
    expect(codeWordsIn(UNREAD_RECOMMENDED)).toEqual([]);
  });
});
