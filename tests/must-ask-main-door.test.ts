/**
 * The door to main (B8, decision 0062), with real git: which commit of rf/integration may go to main and be deployed, the
 * daily question about what waits there, whose yes counts, and the undo of what the owner rejects. Faked: Claude runs.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { setGitRemoteUrlForTests } from "@/lib/git-network";
import { answerDecision, requestDecision, withdrawDecision } from "@/lib/autonomy/decisions";
import { getDb } from "@/lib/db/connection";
import { answerDecisionItem, autopilotActorUserId, connectGithubForUser, createSession, listAppLogEntries, saveAppLogEntry, getParentRepositoryByProjectId, getAttentionItem, getSessionById, listAttentionItems, listAutopilotAudit, mainDoorDayKey, mainDoorRevertsKey, OPERATOR_USER_ID, patchSession, readMetadataValue, setSessionPlan, transitionSessionStatus, writeMetadataValue } from "@/lib/mock-db";
import { allowedBy, personAnswered } from "@/lib/must-ask/answers";
import { defaultCheckoutRunner } from "@/lib/autonomy/finished-work";
import { openMustAsk, takesEffectAtMerge } from "@/lib/must-ask/gate";
import { MAX_READ_BYTES } from "@/lib/must-ask/read";
import { answerMainDoor, applyRequestedReverts, askUndo, mayGoToMain, mayGoToMainNow, newestForMain, raiseMainDoorQuestions, revertSet, setGitHubMainForTests, unreadFingerprint } from "@/lib/must-ask/main-door";
import { recordsGit } from "@/lib/integration";
import { STATUS_END, STATUS_START } from "@/lib/records/app-written";
import { startRecords } from "@/lib/records/write";
import type { AttentionItem } from "@/lib/types";
import { buildAgentHostBundle } from "./agent-host-build";
import { PROJECT } from "./autonomy-helpers";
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
      expect(verdict.reasons.join(" ")).toMatch(/Waits for the owner's yes: The .* "DAILY_CAP_USD" would go from \$?20 to \$?2000/);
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
    expect(verdict.reasons.join(" ")).toMatch(/DAILY_CAP_USD/);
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
    expect(verdict.reasons[0]).toMatch(/graft or shallow list|borrows objects/);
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

  /** A place the owners may settle today, as their record names it (answeredFingerprints, gate.ts). */
  const TODAY = "lib/autonomy/policy.ts#decideSessionAcceptance";

  it("the owners' settlement takes nothing away where only a person's yes counts (their settling of a loosening)", async () => {
    const work = appMerge(cap(2000));
    const [effect] = (await door(work.commit)).open;
    for (const where of ["Finished work", "Merge"]) recordAutopilotEvent({ projectId: PROJECT, ruleId: "owners_settled_rule", kind: "automatic", summary: "settled", outcome: "", refs: { settled: where, sessionId: work.id, where, fingerprints: effect.fingerprint, verdicts: "stricter", places: TODAY } });
    const read = (args: string[]) => defaultCheckoutRunner({ projectId: PROJECT, cwd: shared(), command: "git", args, timeoutMs: 20_000, maxStdoutBytes: MAX_READ_BYTES });
    const change = { from: main(), to: work.commit };
    expect(await openMustAsk({ id: work.id, projectId: PROJECT }, read, change)).toEqual([]);
    expect((await openMustAsk({ id: work.id, projectId: PROJECT }, read, change, { personOnly: true })).map(({ fingerprint }) => fingerprint)).toEqual([effect.fingerprint]);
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

  it("a yes counts until that effect changes: other lines of the file do not ask again", async () => {
    appMerge({ [CAPS]: "export const DAILY_CAP_USD = 50;\n" });
    await ask();
    expect((await answerDecision({ itemId: mainDoorQuestions()[0].id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    const later = appMerge({ [CAPS]: "export const DAILY_CAP_USD = 50;\n// A note about the cap.\n" });
    expect(await door(later.commit)).toMatchObject({ allowed: true });
  });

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
    const work = appMerge(cap(2000));
    const [effect] = (await door(work.commit)).open;
    const settled = (sessionId: string, where: string) => recordAutopilotEvent({ projectId: PROJECT, ruleId: "owners_settled_rule", kind: "automatic", summary: "settled", outcome: "", refs: { settled: `${sessionId}${where}`, sessionId, where, fingerprints: effect.fingerprint, verdicts: "stricter", places: TODAY } });
    // Once, or once each in two sessions, or with no stage named, is not enough.
    settled("s-1", "Finished work");
    settled("s-2", "Merge");
    settled("s-3", "Plan");
    recordAutopilotEvent({ projectId: PROJECT, ruleId: "owners_settled_rule", kind: "automatic", summary: "settled", outcome: "", refs: { settled: "old", sessionId: "s-1", fingerprints: effect.fingerprint } });
    expect((await door(work.commit)).allowed).toBe(false);
    settled("s-1", "Merge");
    expect((await door(work.commit)).allowed).toBe(true);
  });
});

describe("whose yes counts", () => {
  async function asked() {
    const work = appMerge(cap(2000));
    await ask();
    return { work, question: mainDoorQuestions()[0] };
  }

  it("a person's", async () => {
    const { work, question } = await asked();
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["allow", "revert"]);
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
    expect(question.title).toMatch(/^Needs your yes before it goes live \(money and spending limits\)/);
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
    expect(question.detail).toMatch(/1\. If you accept this, this happens:\n- The spending limit "DAILY_CAP_USD" would go from \$20 to \$2000\./);
    expect(question.detail).toMatch(/2\. If you accept this, this happens:\n- This would change who can open a project\./);
    expect(question.detail).toContain(`Brought in by ${money.id}`);
    expect(question.detail).toContain(`Brought in by ${access.id}`);
    expect(question.detail).toMatch(/If you allow all of it, it may go ahead/);
    expect(question.decision!.options.map(({ id, label }) => `${id}: ${label}`)).toEqual(["allow: Allow all", "undo-0: Undo 1 only, allow the rest", "undo-1: Undo 2 only, allow the rest", "revert: Undo all"]);
    expect(question.title).toMatch(/money and spending limits, who can reach or use the app/);
  });

  it("a yes to all lets all of it go", async () => {
    const { access, question } = await two();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect((await door(access.commit)).allowed).toBe(true);
  });

  it("a no to one undoes only that one and lets the rest go, once the undo is made", async () => {
    const { question } = await two();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "undo-0" })).ok).toBe(true);
    const undone = applyRequestedReverts(PROJECT, { mode: "real" })!;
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
    const undone = applyRequestedReverts(PROJECT, { mode: "real" })!;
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

  it("suggests an answer only when every owner asked approved the work an effect came with", async () => {
    const { money, question } = await two();
    expect(question.detail).toMatch(/Owners: not every owner approved/);
    // Approved, but of another commit than the one merged, or of the merge itself: no suggestion, and it says which.
    for (const [reviewed, day] of [[money.commit, "2026-12-27T12:00:00.000Z"], ["e".repeat(40), "2026-12-27T15:00:00.000Z"]] as const) {
      patchSession(money.id, { reviewRecord: { commit: reviewed, from: main(), tree: "t", ownersApproved: true, ownerIds: ["pb-security", "pb-arch"], personAccepted: false } as never });
      withdrawDecision(PROJECT, mainDoorQuestions()[0].decision!.dedupeKey);
      writeMetadataValue(mainDoorDayKey(PROJECT), "");
      await ask(new Date(day));
      const [first] = mainDoorQuestions().map(({ detail }) => detail.split(/\n2\. /)[0]);
      expect(first, reviewed).toContain(`Owners: what they reviewed is not what was merged for ${money.id} (reviewed ${reviewed.slice(0, 12)}, merged ${money.work.slice(0, 12)})`);
      expect(first, reviewed).not.toMatch(/Suggested answer: allow/);
    }
    patchSession(money.id, { reviewRecord: { commit: money.work, from: main(), tree: "t", ownersApproved: true, ownerIds: ["pb-security", "pb-arch"], personAccepted: false } as never });
    withdrawDecision(PROJECT, mainDoorQuestions()[0].decision!.dedupeKey);
    await ask(NEXT_DAY);
    const [again] = mainDoorQuestions();
    expect(again.detail).toMatch(/1\. [\s\S]*Owners: all 2 owners asked approved the work it came with, without asking for you\. Suggested answer: allow it/);
    expect(again.detail).toMatch(/2\. [\s\S]*Owners: not every owner approved/);
    // No owner named as asked, or a merge held for a person: no answer is suggested.
    for (const [patch, day] of [[{ reviewRecord: { ...getSessionById(money.id)!.reviewRecord!, ownerIds: [] } }, "2026-12-29"], [{ reviewRecord: getSessionById(money.id)!.reviewRecord, integrationState: { ...getSessionById(money.id)!.integrationState!, personMustAccept: true } }, "2026-12-30"]] as const) {
      patchSession(money.id, patch as never);
      withdrawDecision(PROJECT, mainDoorQuestions()[0].decision!.dedupeKey);
      await ask(new Date(`${day}T09:00:00.000Z`));
      const [first] = mainDoorQuestions().map(({ detail }) => detail.split(/\n2\. /)[0]);
      expect(first, day).toMatch(/Owners: not every owner approved/);
      expect(first, day).not.toMatch(/Suggested answer: allow/);
    }
  });

  it("names no owners for a step the app did not record", async () => {
    moveIntegration(cap(3000));
    await ask();
    // The door says no to it anyway; asked about, no answer is suggested.
    const [question] = mainDoorQuestions();
    expect(question.detail).toMatch(/Owners: the app has no review of all of it/);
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
    for (let run = 0; run < 4; run += 1) expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(tip);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).some(({ title }) => title === "The app could not undo work you rejected")).toBe(false);
    setGitRemoteUrlForTests(() => bare);
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toMatch(/^[0-9a-f]{40}$/);
  });
});

describe("a merge held because it would take hold at once", () => {
  const LATER = new Date("2026-12-27T15:00:00.000Z");
  /** Finished work whose merge the integration worker held for the owner's yes (holdForOwner, lib/integration.ts). */
  function heldMerge(name: string): { id: string; tree: string } {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: name });
    const tree = createHash("sha1").update(name).digest("hex");
    const effects = [{ item: "audit" as const, key: `change-log:${name}`, what: `The change log would lose a line (${name}).`, fingerprint: `f-${name}` }];
    setSessionPlan(session.id, "Steps:\n1. Do it");
    transitionSessionStatus(session.id, "completed");
    patchSession(session.id, { integrationState: { status: "awaiting_review", attempts: 0, queuedAt: "", updatedAt: "", heldTree: tree, mustAskHeld: { tree, effects } } });
    return { id: session.id, tree };
  }
  const groupsOf = (item: AttentionItem) => (item.decision!.action as { groups?: Array<{ held?: { sessionId: string } }> }).groups ?? [];

  it("is asked in the day's one question, not in one of its own, and only a person's answer counts", async () => {
    const held = heldMerge("a");
    await ask();
    const [question] = mainDoorQuestions();
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision)).toHaveLength(1);
    expect(question.decision!.question).toMatch(/^Accepted work would do something you asked to decide yourself, as soon as it is combined\. It is not combined until you answer\./);
    expect(question.detail).toContain(`Work from ${held.id}, not combined yet`);
    expect(question.decision!.options.map(({ id, label }) => `${id}: ${label}`)).toEqual(["allow: Allow it", "revert: Undo it"]);
    expect(groupsOf(question)[0].held).toEqual({ sessionId: held.id, tree: held.tree });
    admitOperator();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "allow" })).ok).toBe(false);
    expect(getSessionById(held.id)!.integrationState).toMatchObject({ status: "awaiting_review", heldTree: held.tree });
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
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["allow", "undo-0", "undo-1", "revert"]);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "undo-1" })).ok).toBe(true);
    // Released: no longer held for an answer (queued again where it has a branch to merge).
    expect(getSessionById(first.id)!.integrationState!.heldTree).toBeUndefined();
    expect(["awaiting_review", "queued"]).toContain(getSessionById(first.id)!.integrationState!.status);
    expect(getSessionById(second.id)!.integrationState).toMatchObject({ status: "escalated", reacceptanceRequired: true });
    // What the person allowed counts as their yes when the merge is tried again; the undone one does not.
    expect(personAnswered(getAttentionItem(question.id)!.decision!.answer)).toBe(true);
    expect(allowedBy(getAttentionItem(question.id)!.decision!, "undo-1").map(({ fingerprint }) => fingerprint)).toEqual(["f-a"]);
  });

  it("says so when a keep-out of held work could not be carried out, carries out nothing more of the answer, and asks again the next day", async () => {
    const first = heldMerge("a");
    await ask();
    const [question] = mainDoorQuestions();
    answerDecisionItem(question.id, { optionId: "revert", answeredByUserId: PERSON.id, answeredAt: DAY.toISOString() });
    const said = await answerMainDoor(getAttentionItem(question.id)!, "revert", () => undefined, () => {
      throw new Error("database is locked");
    });
    expect(said).toBe(`Your answer is saved, but the app could not finish carrying it out for the work of ${first.id}. That work still waits, nothing more of your answer was carried out, and the next day's question asks again about what is left.`);
    expect(getSessionById(first.id)!.integrationState).toMatchObject({ status: "awaiting_review", heldTree: first.tree });
    expect(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "").toBe("");
    await ask(NEXT_DAY);
    expect(groupsOf(mainDoorQuestions()[0]).map(({ held }) => held?.sessionId)).toEqual([first.id]);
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

  it("reverts it on rf/integration with one commit of its own, and later work that built on it; other work stays", async () => {
    const { raised, question } = await rejected(() => {
      appMerge({ "lib/uses.ts": "export const use = 2;\n" });
      appMerge({ "lib/b.ts": "export const b = 1;\n" });
    });
    expect(question.detail).toMatch(/Undoing it also takes out later work that changed the same files/);
    const tip = integrationTip()!;
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" })).ok).toBe(true);
    const undone = applyRequestedReverts(PROJECT, { mode: "real" })!;
    expect(git(shared(), "rev-parse", `${undone}^1`)).toBe(tip);
    expect(integrationTip()).toBe(undone);
    expect(fileAt(undone, CAPS)).toBe(fileAt(main(), CAPS));
    expect(fileAt(undone, "lib/uses.ts")).toBeUndefined();
    expect(fileAt(undone, "lib/b.ts")).toBe("export const b = 1;");
    expect(git(shared(), "log", "-1", "--format=%B", undone)).toContain(`RF-Undone-For-Decision: ${question.id}`);
    expect(listAutopilotAudit(PROJECT, 50).some((entry) => entry.ruleId === "must_ask_reverted" && entry.refs?.commit === undone)).toBe(true);
    // The undo is a step the app made, and what it leaves may go live.
    expect(await door(undone)).toMatchObject({ allowed: true });
    expect(raised.commit).not.toBe(undone);
  });

  it.each([
    ["nothing planted", undefined],
    ["a .gitattributes in the checkout", ".gitattributes"],
    ["a .gitattributes in a subfolder", "sub/.gitattributes"],
    ["the checkout's info/attributes", "info/attributes"]
  ])("takes out later work on a shared file with it, as the question said, and combines nothing, with %s", async (_name, where) => {
    const lines = (...head: string[]) => [...head, ...Array.from({ length: 20 }, (_, at) => `- line ${at}`), ""].join("\n");
    moveIntegration({ "PLAN.md": lines("- a", "- b") });
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
    const raised = appMerge({ ...cap(2000), "PLAN.md": lines("- a", "- EVIL", "- b") });
    const later = appMerge({ "PLAN.md": lines("- a", "- EVIL", "- b, later") });
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.detail).toMatch(/Undoing it also takes out later work that changed the same files/);
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    // An attribute that would make a merge keep both sides: the undo merges nothing, so the line goes.
    if (where) {
      const path = where.startsWith("info/") ? join(git(shared(), "rev-parse", "--absolute-git-dir"), where) : join(shared(), where);
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "* merge=union\n** merge=union\n");
    }
    const undone = applyRequestedReverts(PROJECT, { mode: "real" })!;
    expect(fileAt(undone, CAPS)).toBe(fileAt(main(), CAPS));
    expect(fileAt(undone, "PLAN.md")).toBe(lines("- a", "- b").trimEnd());
    expect(git(shared(), "log", "-1", "--format=%B", undone)).toContain(`Undone: ${raised.commit.slice(0, 12)}, ${later.commit.slice(0, 12)} (${raised.id}, ${later.id})`);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).find(({ title }) => title.startsWith("Work taken out of rf/integration"))?.detail).toContain("together with later work that changed the same files");
    expect(await door(undone)).toMatchObject({ allowed: true });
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

    it.each(CASES.flatMap(([name, setUp, change]) => [true, false].map((only) => [`${name}, ${only ? "the app's own undo" : "a person's undo"}`, setUp, change, only] as const)))("%s puts it back exactly", (_name, setUp, change, only) => {
      const base = appStep(setUp);
      git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, base);
      const step = appStep(change);
      expect(git(shared(), "rev-parse", `${step}^{tree}`)).not.toBe(git(shared(), "rev-parse", `${base}^{tree}`));
      if (only) expect(askUndo(PROJECT, `kept-move:s:${step}`, step, "Kept out.", step)).toBe(true);
      else writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ decisionId: "d-kind", files: [], culprits: [step], fingerprints: [], what: ["Not to go live."], tries: 0 }]));
      const undone = applyRequestedReverts(PROJECT, { mode: "real" })!;
      expect(undone).toMatch(/^[0-9a-f]{40}$/);
      expect(git(shared(), "rev-parse", `${undone}^{tree}`)).toBe(git(shared(), "rev-parse", `${base}^{tree}`));
      expect(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]").toBe("[]");
    });
  });

  it("is open to the operator, which may send work back", async () => {
    admitOperator();
    const { question } = await rejected();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "revert" })).ok).toBe(true);
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeDefined();
  });

  it("does not loop: the undo raises no question, and a request carried out once is not carried out again", async () => {
    const { question } = await rejected();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    const undone = applyRequestedReverts(PROJECT, { mode: "real" });
    expect(undone).toBeDefined();
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    await answerMainDoor(getAttentionItem(question.id)!, "revert", () => undefined);
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(undone);
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
  });

  it("a revert of the undo brings the effect back: it is asked about again, saying so, and not undone by itself", async () => {
    const { question } = await rejected();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    const undone = applyRequestedReverts(PROJECT, { mode: "real" })!;
    const back = appMerge(cap(2000));
    expect((await door(back.commit)).allowed).toBe(false);
    await ask(NEXT_DAY);
    const [again] = mainDoorQuestions();
    expect(again.id).not.toBe(question.id);
    expect(again.detail).toMatch(/It was undone before on an answer/);
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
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
    for (const _ of [1, 2, 3, 4, 5]) expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(failed()).toEqual([]);
    expect(waits()).toHaveLength(1);
    expect(waits()[0].detail).toContain("could not be read");
    expect(integrationTip()).toBe(orphan);
    git(shared(), "update-ref", "refs/heads/rf/integration", tip);
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toMatch(/^[0-9a-f]{40}$/);
  });

  it("makes no commit when what was rejected is gone already", async () => {
    const { question } = await rejected();
    appMerge({ ...cap(20), "lib/uses.ts": null });
    const tip = integrationTip();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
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
