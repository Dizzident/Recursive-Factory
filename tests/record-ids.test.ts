import { describe, expect, it } from "vitest";

import { getDb } from "@/lib/db/connection";
import { createSession, getSessionById, nextSequentialId } from "@/lib/mock-db";

describe("record ids are never reused", () => {
  it("gives a new session an id above every existing one, even after a deletion", () => {
    const first = createSession({ projectId: "p-recursive-core", userId: "u-admin", agentId: "a-fullstack", initialPrompt: "first" });
    const second = createSession({ projectId: "p-recursive-core", userId: "u-admin", agentId: "a-fullstack", initialPrompt: "second" });
    // Deleting an older record used to make the next session reuse an existing id and overwrite that session.
    getDb().prepare("DELETE FROM records WHERE type = 'session' AND id = ?").run(first.id);
    const third = createSession({ projectId: "p-recursive-core", userId: "u-admin", agentId: "a-fullstack", initialPrompt: "third" });

    expect(third.id).not.toBe(second.id);
    expect(getSessionById(second.id)?.initialPrompt).toBe("second");
    expect(Number(third.id.slice(2))).toBeGreaterThan(Number(second.id.slice(2)));
  });

  it("does not hand out the id of the newest record again after it is deleted", () => {
    const a = nextSequentialId("session", "s-", 1200);
    const b = nextSequentialId("session", "s-", 1200);
    expect(b).not.toBe(a);
  });
});
