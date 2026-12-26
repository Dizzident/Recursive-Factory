import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { createDocumentationTask, getImprovementTask, listImprovementTasks, updateImprovementTaskStatus, listSessionsForProject, saveInterventionPolicy, getInterventionPolicy, createSession, recordAgentTurn, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import type { ImprovementTask, PolicyOverrides, PolicyPreset } from "@/lib/types";
import { getDb } from "@/lib/db/connection";

export const PROJECT = "p-recursive-core";

export function setPolicy(preset: PolicyPreset, overrides: PolicyOverrides = {}, projectId = PROJECT) {
  saveInterventionPolicy({ ...getInterventionPolicy(projectId)!, preset, overrides });
}

export function executingSession(options: { prompt?: string; idle?: boolean; lastText?: string; projectId?: string } = {}) {
  const session = createSession({
    projectId: options.projectId ?? PROJECT,
    userId: "u-admin",
    initialPrompt: options.prompt ?? "Add a settings toggle"
  });
  setSessionPlan(session.id, "Steps:\n1. Add the toggle");
  transitionSessionStatus(session.id, "executing");
  if (options.idle !== false) {
    recordAgentTurn(session.id, { state: "idle", endedAt: new Date().toISOString(), subtype: "success", lastText: options.lastText ?? "All done. Tests pass." });
  }
  return session;
}

/** The commit the fake checkout is at, and what a faked change that the owners judged reports for it. */
export const FAKE_COMMIT = "a".repeat(40);
export const JUDGED = { commit: FAKE_COMMIT, tree: "c".repeat(40), from: "d".repeat(40) };

/** A short diff for every file without one in `given`: an owner's approval counts only when it was shown every file. */
export const shownDiffs = (files: readonly string[], given: Record<string, string> = {}): Record<string, string> => ({ ...Object.fromEntries(files.map((file) => [file, "@@ -0,0 +1,1 @@\n+changed\n"])), ...given });

export interface CheckoutState {
  branch?: string;
  ahead?: number;
  dirty?: string;
  typecheck?: number;
  tests?: number;
  lint?: number;
  lintOutput?: string;
  lintTimesOut?: boolean;
  typecheckTimesOut?: boolean;
  testsTimeOut?: boolean;
  /** Answer of `git rev-parse HEAD`, where a test needs a full commit id. */
  head?: string;
  /** The commit the checkout is at when the inspection begins (`HEAD^{commit}`); `FAKE_COMMIT` by default, `null` for none. */
  commit?: string | null;
  throwOn?: string;
  /** Exit status of `git merge-base --is-ancestor rf/integration HEAD` (0: the branch contains the integration branch). */
  containsIntegration?: number;
  /** Output of `git diff --name-only <base>...HEAD`. */
  changedFiles?: string;
}

/** A checkout runner that answers git and npm like a real checkout in the given state, recording what it ran. */
export function fakeRunner(state: CheckoutState = {}): { runner: CheckoutRunner; calls: string[] } {
  const calls: string[] = [];
  const runner: CheckoutRunner = async ({ command, args }) => {
    const line = `${command} ${args.join(" ")}`;
    calls.push(line);
    if (state.throwOn && line.startsWith(state.throwOn)) {
      throw new Error("boom");
    }
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "", timedOut: false });
    if (line.startsWith("git rev-parse --path-format")) return ok("/repo/.git\n");
    if (line === "git rev-parse --is-shallow-repository") return ok("false\n");
    if (line.includes(" ls-files ")) return ok();
    if (line === "git --no-replace-objects rev-parse --verify HEAD^{commit}") return ok(state.commit === null ? "" : `${state.commit ?? FAKE_COMMIT}\n`);
    if (line === "git rev-parse HEAD" && state.head) return ok(`${state.head}\n`);
    if (line.startsWith("git rev-parse")) return ok(`${state.branch ?? "rf/session-x"}\n`);
    // A change the app can read: from one commit to the next, with no file in it unless a test answers more.
    if (/^git --no-replace-objects merge-base (?!--is-ancestor)/.test(line)) return ok(`${JUDGED.from}\n`);
    if (/^git --no-replace-objects rev-parse --verify \S+\^\{tree\}$/.test(line)) return ok(`${JUDGED.tree}\n`);
    if (line.startsWith("git rev-list")) return ok(`${state.ahead ?? 2}\n`);
    if (line.startsWith("git status")) return ok(state.dirty ?? "");
    if (line.startsWith("git diff --name-only")) return ok(state.changedFiles ?? "");
    if (line.includes("merge-base --is-ancestor")) return { status: state.containsIntegration ?? 0, stdout: "", stderr: "", timedOut: false };
    const stopped = { status: null, stdout: "partial output", stderr: "", timedOut: true };
    if (line === "npm run typecheck") return state.typecheckTimesOut ? stopped : { status: state.typecheck ?? 0, stdout: "src/a.ts(1,1): error TS2322", stderr: "", timedOut: false };
    if (line === "npm test") return state.testsTimeOut ? stopped : { status: state.tests ?? 0, stdout: "1 failed", stderr: "", timedOut: false };
    if (line === "npm run lint") {
      return { status: state.lintTimesOut ? null : (state.lint ?? 0), stdout: state.lintOutput ?? "a.ts 1:1 error no-undef", stderr: "", timedOut: state.lintTimesOut ?? false };
    }
    return ok();
  };
  return { runner, calls };
}

/** The demo data has sessions in `executing`; finish them so a test starts from an idle project. */
export function clearBusyProject(projectId = PROJECT) {
  for (const session of listSessionsForProject(projectId)) {
    if (session.status === "executing") {
      transitionSessionStatus(session.id, "completed");
    }
  }
}

/** The demo data has queued improvement tasks; reject them so a test only sees the tasks it creates. */
export function clearQueuedTasks() {
  for (const task of listImprovementTasks("queued")) {
    updateImprovementTaskStatus(task.id, "rejected");
  }
}

/**
 * A documentation task as an older version filed it, before a change to a file only the app writes was turned into a
 * note at filing (decision 0060): such tasks can still be queued when the new version starts.
 */
export function legacyDocumentationTask(input: Parameters<typeof createDocumentationTask>[0]): ImprovementTask {
  const placeholder = { ...input, docChange: { ...input.docChange, files: input.docChange.files.map((file, index) => ({ ...file, path: `docs/legacy-placeholder-${index}.md` })) } };
  const task = createDocumentationTask(placeholder)!;
  getDb().prepare("UPDATE records SET json = ? WHERE type = 'improvement_task' AND id = ?").run(JSON.stringify({ ...task, docChange: input.docChange }), task.id);
  return getImprovementTask(task.id)!;
}
