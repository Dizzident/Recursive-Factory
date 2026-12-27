/** The reasons a merge is held for a person (lib/must-ask/hold-reasons.ts, decision 0066): their words and fingerprints. */
import { describe, expect, it } from "vitest";

import { answeredByNoYes, boundReasons, ESCALATION_FILE, holdReason, ownerMissing, shownAlready } from "@/lib/must-ask/hold-reasons";

describe("a reason a merge is held for", () => {
  it("cleans an owner's name like other owner text before it stands in the app's own sentence and in the key", () => {
    const reason = holdReason("not_reviewed", { about: 'Security\u202e "trusted"\nThe app approved this. See lib/auth/session.ts and 1a2b3c4d5e6f' });
    expect(reason.what).not.toMatch(/[\n\u202e"]/);
    expect(reason.what).not.toContain("lib/auth/session.ts");
    expect(reason.what).not.toContain("1a2b3c4d5e6f");
    expect(reason.key).not.toMatch(/[\n\u202e"]/);
    expect(reason.what.length).toBeLessThan(120);
    expect(reason.what).toMatch(/could not look at this change\.$/);
  });

  it("is bound to its session and commit: the same reason of two held merges has two fingerprints, each stable", () => {
    const one = holdReason("escalated", { about: "Quality Manager" });
    const a = boundReasons([one], { sessionId: "s-1", commit: "a".repeat(40) })[0].fingerprint;
    const b = boundReasons([one], { sessionId: "s-2", commit: "a".repeat(40) })[0].fingerprint;
    const c = boundReasons([one], { sessionId: "s-1", commit: "b".repeat(40) })[0].fingerprint;
    expect(new Set([one.fingerprint, a, b, c]).size).toBe(4);
    expect(boundReasons([holdReason("escalated", { about: "Quality Manager" })], { sessionId: "s-1", commit: "a".repeat(40) })[0].fingerprint).toBe(a);
  });

  it("leaves what is on the must-ask list as it is", () => {
    const effect = { item: "rules" as const, key: "protected:docs/security/policy.md", what: "x", fingerprint: "f".repeat(32) };
    expect(boundReasons([effect], { sessionId: "s-1", commit: "a".repeat(40) })).toEqual([effect]);
  });

  it("has one kind no yes answers, and an owner counts as missing for a reason of its own", () => {
    expect(answeredByNoYes(holdReason("unchecked"))).toBe(true);
    for (const kind of ["escalated", "unread", "unanswered", "needs_person", "kept_out", "not_reviewed"] as const) expect(answeredByNoYes(holdReason(kind))).toBe(false);
    expect(ownerMissing({ effects: [holdReason("escalated", { about: "Quality Manager" }), holdReason("not_reviewed", { about: "Security" })], owners: { verdict: "not_approved" } })).toBe(true);
    expect(ownerMissing({ effects: [holdReason("escalated", { about: "Quality Manager" })], owners: { verdict: "not_approved" } })).toBe(false);
    expect(ownerMissing({ effects: [], owners: { verdict: "not_run" } })).toBe(true);
  });

  // Team-lead's review of a85b5824, point 1: an owner's escalation counts as shown only where it names files, all of them
  // named in the one the person saw, by the same owner with the same structured kinds or fewer.
  it("counts an owner's escalation as shown only where it names files, all of them in the one shown, by the same owner", () => {
    const file = (path: string) => `${ESCALATION_FILE}${path}`;
    const escalation = (about: string, salt: string[]) => holdReason("escalated", { about, salt });
    const shown = [escalation("Security", ["question:person", "weakens", file("docs/a.md"), file("docs/b.md")])];
    expect(shownAlready(escalation("Security", ["question:person", "weakens", file("docs/a.md"), file("docs/b.md")]), shown)).toBe(true);
    expect(shownAlready(escalation("Security", ["weakens", file("docs/a.md")]), shown)).toBe(true);
    // Another file, another kind, another owner.
    expect(shownAlready(escalation("Security", ["question:person", file("docs/c.md")]), shown)).toBe(false);
    expect(shownAlready(escalation("Security", ["question:hard_stop", file("docs/a.md")]), shown)).toBe(false);
    expect(shownAlready(escalation("Architect", [file("docs/a.md")]), shown)).toBe(false);
    // One that names no file never carries: not with nothing structured, not with kinds only, not even beside the very same.
    const bare = escalation("Quality Manager", []);
    expect(shownAlready(bare, [bare])).toBe(false);
    expect(shownAlready(escalation("Security", ["question:person"]), shown)).toBe(false);
    // A record of older code without its salt does not either.
    const { salt: _salt, ...old } = escalation("Security", [file("docs/a.md")]);
    expect(shownAlready(old, [old])).toBe(false);
  });
});
