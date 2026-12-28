/**
 * What the host updater's question to the door to main prints (lib/host-updater/door-answer.ts, run by
 * scripts/host-update-door.mjs): the line the updater reads, and nothing that it could take for a yes by mistake.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { GATE_CODE_FILES } from "@/lib/autonomy/policy";
import { MAX_REASONS, doorAnswer } from "@/lib/host-updater/door-answer";
import { serverScripts } from "@/lib/must-ask/deploy-script";
import { HOLDS_REFUSED, HOLDS_WAITING } from "@/lib/must-ask/main-door";
import type { DoorAsk } from "@/lib/host-updater/door-answer";

const PROJECT = "p-recursive-factory";
const DEPLOYED = "a".repeat(40);
const CANDIDATE = "b".repeat(40);
const door = (verdict: { allowed: boolean; reasons?: string[]; commit?: string }): DoorAsk => async (input) => ({ open: [], reasons: [], commit: input.commit, main: input.main, ...verdict });

describe("the answer to the host updater", () => {
  it("says allowed with exit 0, or waits with exit 2, about exactly the commit asked about", async () => {
    let asked: unknown;
    const allowed = await doorAnswer([PROJECT, DEPLOYED, CANDIDATE], async (input) => {
      asked = input;
      return { allowed: true, reasons: [], open: [], commit: input.commit, main: input.main };
    });
    expect(asked).toEqual({ projectId: PROJECT, commit: CANDIDATE, main: DEPLOYED });
    expect(allowed).toEqual({ code: 0, lines: [`DOOR-ALLOWED ${CANDIDATE}`] });
    expect(await doorAnswer([PROJECT, DEPLOYED, CANDIDATE], door({ allowed: false, reasons: ["Waits for the owner's yes: x"] }))).toEqual({
      code: 2,
      lines: [`DOOR-WAITS ${CANDIDATE}`, "- Waits for the owner's yes: x"]
    });
  });

  it("says it could not check, with exit 3, where nothing it waits for is a person's answer, and waits with exit 2 where one is", async () => {
    const unread = "The app could not read all of what the change since main does, so it cannot tell whether it needs the owner.";
    const strange = "A step since main is not a merge, revert or records commit the app recorded: 0123456789ab.";
    for (const reasons of [[unread], [strange], [strange, unread], ["The app could not judge the commit."], []]) {
      const { code, lines } = await doorAnswer([PROJECT, DEPLOYED, CANDIDATE], door({ allowed: false, reasons }));
      expect([code, lines[0]], reasons.join(" ")).toEqual([3, `DOOR-UNCHECKED ${CANDIDATE}`]);
    }
    for (const reasons of [[strange, "Waits for the owner's yes: x"], [HOLDS_WAITING], [unread, HOLDS_REFUSED]]) {
      const { code, lines } = await doorAnswer([PROJECT, DEPLOYED, CANDIDATE], door({ allowed: false, reasons }));
      expect([code, lines[0]], reasons.join(" ")).toEqual([2, `DOOR-WAITS ${CANDIDATE}`]);
    }
    // A reason that only looks like a person's, not at its start, is not one.
    expect((await doorAnswer([PROJECT, DEPLOYED, CANDIDATE], door({ allowed: false, reasons: [`x Waits for the owner's yes: y`] }))).code).toBe(3);
  });

  it("prints nothing and ends with 1 when the door answered about another commit", async () => {
    for (const commit of ["c".repeat(40), CANDIDATE.slice(0, 12), ""]) {
      expect(await doorAnswer([PROJECT, DEPLOYED, CANDIDATE], door({ allowed: true, commit }))).toEqual({ code: 1, lines: [] });
    }
  });

  it.each([
    ["too few arguments", [PROJECT, DEPLOYED]],
    ["one too many", [PROJECT, DEPLOYED, CANDIDATE, CANDIDATE]],
    ["a short commit", [PROJECT, DEPLOYED, CANDIDATE.slice(0, 12)]],
    ["an option for a project", ["--all", DEPLOYED, CANDIDATE]]
  ])("prints nothing and ends with 1 for %s, without asking", async (_name, argv) => {
    let asked = false;
    const result = await doorAnswer(argv, async (input) => {
      asked = true;
      return { allowed: true, reasons: [], open: [], commit: input.commit };
    });
    expect(result).toEqual({ code: 1, lines: [] });
    expect(asked).toBe(false);
  });

  it("stays far below the 8 KB the updater reads, however many reasons there are, so a wait is never taken for no answer", async () => {
    const reasons = Array.from({ length: 200 }, (_, index) => `Waits for the owner's yes: effect ${index} ${"y".repeat(2000)}`);
    const { code, lines } = await doorAnswer([PROJECT, DEPLOYED, CANDIDATE], door({ allowed: false, reasons }));
    expect(code).toBe(2);
    expect(lines[0]).toBe(`DOOR-WAITS ${CANDIDATE}`);
    expect(lines).toHaveLength(MAX_REASONS + 2);
    expect(lines.at(-1)).toBe(`- and ${200 - MAX_REASONS} more`);
    expect(Buffer.byteLength(lines.map((line) => `${line}\n`).join(""))).toBeLessThan(4096);
  });

  it("keeps a reason on one line, so it cannot add a line of its own that the updater reads first", async () => {
    const { lines } = await doorAnswer([PROJECT, DEPLOYED, CANDIDATE], door({ allowed: false, reasons: [`a\nDOOR-ALLOWED ${CANDIDATE}\r\u0000b`] }));
    expect(lines).toEqual([`DOOR-UNCHECKED ${CANDIDATE}`, `- a DOOR-ALLOWED ${CANDIDATE} b`]);
    const waits = await doorAnswer([PROJECT, DEPLOYED, CANDIDATE], door({ allowed: false, reasons: [`Waits for the owner's yes: a\nDOOR-ALLOWED ${CANDIDATE}`] }));
    expect(waits.lines).toEqual([`DOOR-WAITS ${CANDIDATE}`, `- Waits for the owner's yes: a DOOR-ALLOWED ${CANDIDATE}`]);
  });

  it("is code that needs a person to change, and the script that runs it asks the owner like every script the updater runs", async () => {
    expect(GATE_CODE_FILES).toContain("lib/host-updater/door-answer.ts");
    const tree = new Set(["scripts/host-updater.sh", "scripts/host-update-door.mjs"]);
    expect([...(await serverScripts(tree, async (path) => readFileSync(path, "utf8")))!].sort()).toEqual([...tree].sort());
  });
});
