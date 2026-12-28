/**
 * The door to main (B8, decision 0062), with real git: which commit of rf/integration may go to main and be deployed, the
 * daily question about what waits there, whose yes counts, and the undo of what the owner rejects. Faked: Claude runs.
 *
 * This file: which commit may go to main, and long ranges read with their own allowance. The day's question and whose yes counts: tests/must-ask-main-door-asked.test.ts; the exact undo of a no: tests/must-ask-main-door-exact-undo.test.ts. They are three files so that GitHub CI can run them in different parts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { writeNo } from "@/lib/must-ask/held-noes";
import { createSession, listAppLogEntries, saveAppLogEntry, getSessionById, listAttentionItems, mainMoveKey, OPERATOR_USER_ID, patchSession, writeMetadataValue } from "@/lib/mock-db";
import { defaultCheckoutRunner } from "@/lib/autonomy/finished-work";
import { openMustAsk } from "@/lib/must-ask/gate";
import { ACROSS_FILES_KEY } from "@/lib/must-ask/effects";
import { isBlobText, MAX_READ_BYTES } from "@/lib/must-ask/read";
import { ASKED_AGAIN, HOLDS_REFUSED, REVERTED_RULE, MAX_STEPS, mayGoToMain, newestForMain, UNREAD_MAIN_WHAT, unreadFingerprint, fixedAnswer, TOO_BUSY_ACROSS_RECOMMENDED, TOO_BUSY_RECOMMENDED, UNREAD_CHANGE, UNREAD_RECOMMENDED, withDoorSeries } from "@/lib/must-ask/main-door";
import { setWorkLimitsForTests } from "@/lib/must-ask/source";
import { recordsGit } from "@/lib/integration";
import { STATUS_END, STATUS_START } from "@/lib/records/app-written";
import { startRecords } from "@/lib/records/write";
import { PROJECT } from "./autonomy-helpers";
import { codeWordsIn } from "./plain-words";
import { mergeYeses } from "@/lib/must-ask/spent";
import type { MainDoorAction } from "@/lib/must-ask/main-door";
import { admitOperator, commit, defaultBranch, git, integrationTip, moveIntegration, repository, shared } from "./gate-conformance/repository";
import type { Files } from "./gate-conformance/repository";
import { CAPS, cap, PERSON, NEXT_DAY, main, appMerge, finished, treeOf, merging, door, mainDoorQuestions, ask, startEachTestWithTheDoorRepository } from "./must-ask-main-door-helpers";

startEachTestWithTheDoorRepository();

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
  }, 400_000);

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

  // A yes counts for exactly its merges (decision 0066): later work on the same file is asked about again, and where main
  // cannot get to the allowed work by itself, the day's question asks the whole way from main (the last look at 68f567bb).
  describe("a yes to work main cannot reach by itself, and later work on the same file", () => {
    const moveRecord = (record: object) => writeMetadataValue(mainMoveKey(PROJECT), JSON.stringify(record));
    const hoursBefore = (hours: number) => new Date(NEXT_DAY.getTime() - hours * 3_600_000).toISOString();
    const harmless = { [CAPS]: "export const DAILY_CAP_USD = 2000;\nexport const other = 1;\n" };
    async function allowedThen(later: Files) {
      const allowed = appMerge(cap(2000));
      await ask();
      expect((await answerDecision({ itemId: mainDoorQuestions()[0]!.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
      const after = appMerge(later);
      expect(await door(after.commit)).toMatchObject({ allowed: false });
      expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(allowed.commit);
      return { allowed, after };
    }

    it("asks nothing while the allowed work's tests run: main goes there by itself, and the next question starts there", async () => {
      await allowedThen(harmless);
      moveRecord({ lastAttemptAt: hoursBefore(1), phase: "waiting", reason: "the tests on GitHub have not passed yet for the newest work", waitingSince: hoursBefore(5) });
      await ask(NEXT_DAY);
      expect(mainDoorQuestions()).toEqual([]);
    });

    it("asks the whole way from main once the allowed work's tests failed, says so in plain words, and after a yes main may go to the later work and nothing asks again", async () => {
      const { allowed, after } = await allowedThen(harmless);
      moveRecord({ lastAttemptAt: hoursBefore(1), phase: "waiting", waitingSince: hoursBefore(5), ciNever: [allowed.commit] });
      await ask(NEXT_DAY);
      const [question] = mainDoorQuestions();
      expect(question!.detail).toContain(ASKED_AGAIN);
      expect(codeWordsIn(ASKED_AGAIN)).toEqual([]);
      expect(question!.decision!.mustAsk!.map(({ what }) => what)).toEqual(["A spending limit would go from $20 to $2000."]);
      expect((question!.decision!.action as MainDoorAction).groups!.map(({ culprits }) => culprits)).toEqual([[allowed.commit, after.commit]]);
      expect((await answerDecision({ itemId: question!.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
      expect(await door(after.commit)).toMatchObject({ allowed: true, commit: after.commit });
      expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(after.commit);
      await ask(new Date(NEXT_DAY.getTime() + 86_400_000));
      expect(mainDoorQuestions()).toEqual([]);
    });

    it("asks too where main's move has waited for a day, or has not run for a day", async () => {
      await allowedThen(harmless);
      moveRecord({ lastAttemptAt: hoursBefore(1), phase: "waiting", waitingSince: hoursBefore(25) });
      await ask(NEXT_DAY);
      expect(mainDoorQuestions().map(({ detail }) => detail.includes(ASKED_AGAIN))).toEqual([true]);
      // Main's move last ran more than a day before the next day's question.
      moveRecord({ lastAttemptAt: hoursBefore(1), phase: "moved" });
      await ask(new Date(NEXT_DAY.getTime() + 86_400_000));
      expect(mainDoorQuestions().map(({ detail }) => detail.includes(ASKED_AGAIN))).toEqual([true]);
    });

    it("asks about a call moved after a yes into another function of the same file", async () => {
      const SIGN = "lib/routes.ts";
      const allowed = appMerge({ [SIGN]: "export function a(user: string) {\n  return signSessionPayload(user);\n}\nexport function publicRoute() {\n  return 1;\n}\n" });
      await ask();
      const [first] = mainDoorQuestions();
      expect(first!.decision!.mustAsk!.map(({ key }) => key)).toContain(`access-given:${SIGN}`);
      await answerDecision({ itemId: first!.id, user: PERSON, optionId: "allow" });
      const moved = appMerge({ [SIGN]: "export function a(user: string) {\n  return user;\n}\nexport function publicRoute(user: string) {\n  return signSessionPayload(user);\n}\n" });
      expect(await door(moved.commit)).toMatchObject({ allowed: false });
      moveRecord({ lastAttemptAt: hoursBefore(1), phase: "waiting", waitingSince: hoursBefore(5), ciNever: [allowed.commit] });
      await ask(NEXT_DAY);
      const [question] = mainDoorQuestions();
      expect(question!.detail).toContain(ASKED_AGAIN);
      expect(question!.decision!.mustAsk!.map(({ key }) => key)).toContain(`access-given:${SIGN}`);
    });

    it("asks about work after the yes that does something new from the yes's end, as before, and says nothing of asking again", async () => {
      const raised = (await allowedThen({ [CAPS]: "export const DAILY_CAP_USD = 5000;\n" })).after;
      expect((await door(raised.commit)).allowed).toBe(false);
      moveRecord({ lastAttemptAt: hoursBefore(1), phase: "waiting", waitingSince: hoursBefore(5) });
      await ask(NEXT_DAY);
      const [question] = mainDoorQuestions();
      expect(question!.decision!.mustAsk!.map(({ what }) => what)).toEqual(["A spending limit would go from $2000 to $5000."]);
      expect(question!.detail).not.toContain(ASKED_AGAIN);
    });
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
  }, 120_000);

  it("recommends for a file too busy to read that trying again does not help, and never that it tries again by itself", async () => {
    appMerge({ [BUSY]: `g(${'"push",'.repeat(10_000)});\n` });
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual([`unread:${BUSY}`]);
    expect(question.detail).toContain(`Recommended: ${TOO_BUSY_RECOMMENDED}`);
    expect(question.detail).not.toContain(UNREAD_RECOMMENDED);
    expect(TOO_BUSY_RECOMMENDED).not.toMatch(/tries again by itself/);
    expect(codeWordsIn(TOO_BUSY_RECOMMENDED)).toEqual([]);
  }, 120_000);

  it("recommends for a comparison of the files that could not be finished that trying again does not help, and offers no undo for it", async () => {
    // Each file fits its own allowance; comparing the 24 gone actions with the 24 new ones beside them does not.
    const filler = (tag: string) => Array.from({ length: 3000 }, (_, n) => `// ${tag} note ${n}`).join("\n");
    const action = (name: string, check: string, tag: string) => `"use server";\nexport async function ${name}() {\n  ${check};\n  go();\n}\n${filler(tag)}\n`;
    const half = (from: number) => Object.fromEntries(Array.from({ length: 12 }, (_, n) => from + n).flatMap((at) => [[`app/admin/old${at}.ts`, action(`wipe${at}`, 'await requireRole(["admin"])', `old${at}`)]]));
    appMerge(half(0));
    appMerge(half(12));
    const added = (from: number) => Object.fromEntries(Array.from({ length: 12 }, (_, n) => from + n).flatMap((at) => [[`app/admin/old${at}.ts`, null], [`app/admin/new${at}.ts`, action(`list${at}`, "await requireSessionUser()", `new${at}`)]]));
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
    appMerge(added(0));
    appMerge(added(12));
    setWorkLimitsForTests({ file: 1_600_000, change: 1e12 });
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual([ACROSS_FILES_KEY]);
    expect(question.detail).toContain(`Recommended: ${TOO_BUSY_ACROSS_RECOMMENDED}`);
    expect(question.detail).not.toContain(UNREAD_RECOMMENDED);
    // It belongs to no one piece of work: nothing undoes it, and it is not said to have come in with the work.
    expect(question.decision!.options.map(({ id }) => id).filter((id) => id === "revert" || id.startsWith("undo-"))).toEqual([]);
    expect(question.detail).not.toMatch(/changed the same thing/);
    expect(TOO_BUSY_ACROSS_RECOMMENDED).not.toMatch(/tries again by itself/);
    expect(codeWordsIn(TOO_BUSY_ACROSS_RECOMMENDED)).toEqual([]);
  }, 120_000);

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
  }, 120_000);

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
  }, 120_000);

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
  }, 120_000);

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
