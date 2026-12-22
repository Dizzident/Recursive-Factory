import { describe, expect, it } from "vitest";

import { createPlaybookProposal, createPlaybookRun, listPlaybookRuns, updatePlaybookProposal, updatePlaybookRun } from "@/lib/mock-db";
import { runCollectors } from "@/lib/playbooks/collectors";
import { collectPlaybookReview, REVIEW_RUNS_PER_PLAYBOOK } from "@/lib/playbooks/collectors/playbook-review";
import { computeRunSignals, describeSignals } from "@/lib/playbooks/signals";
import type { Playbook } from "@/lib/types";
import { makePlaybook } from "./playbooks-helpers";

const CAP = 24_000;
const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
// A secret every few words, so wherever a cut falls there is one next to it.
const LONG = `Check the thing carefully. token=${SECRET} then ${SECRET} again. `.repeat(80);

function finishedRun(playbook: Playbook, index: number) {
  const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
  return updatePlaybookRun(run.id, {
    status: "completed",
    startedAt: "2026-12-21T07:00:00.000Z",
    finishedAt: "2026-12-21T07:05:00.000Z",
    turnsUsed: index + 1,
    costUsd: 0.1,
    report: {
      summary: `${"x".repeat(470)} ${SECRET} ${"y".repeat(200)}`,
      health: "ok",
      findings: Array.from({ length: 6 }, (_, at) => ({ kind: "info" as const, severity: "info" as const, title: `Finding ${at} of run ${index} ${"z".repeat(90)}`, detail: "d", recommendation: "r" }))
    }
  })!;
}

function propose(playbook: Playbook, sourceRunId: string) {
  return createPlaybookProposal({
    playbookId: playbook.id,
    sourceRunId,
    change: { field: "model", value: "haiku" },
    rationale: "r",
    grade: { impact: 3, evidence: 3, risk: 1, effort: 1, priority: 3 },
    description: "d",
    proposedChange: "p"
  })!.proposal;
}

const context = (reviewer: Playbook) => ({ project: { id: reviewer.projectId } as never, playbook: reviewer, now: new Date() });

describe("playbook review data under the cap", () => {
  it("keeps every ungraded run with its signals, and pending and rejected proposals, for 10 playbooks", async () => {
    const reviewer = makePlaybook({ name: "Reviewer", category: "meta", collectors: ["playbook_review"], instructions: LONG, promptTemplate: LONG });
    const playbooks = [reviewer, ...Array.from({ length: 9 }, (_, at) => makePlaybook({ name: `Playbook ${at}`, instructions: LONG, promptTemplate: LONG }))];
    for (const playbook of playbooks) {
      for (let index = 0; index < REVIEW_RUNS_PER_PLAYBOOK + 1; index += 1) finishedRun(playbook, index);
    }
    const [, withPending, withRejected] = playbooks;
    const pending = propose(withPending, listPlaybookRuns(withPending.id)[0].id);
    const rejected = propose(withRejected, listPlaybookRuns(withRejected.id)[0].id);
    updatePlaybookProposal(rejected.id, { status: "rejected", rejectionReason: "Too costly for what it gives." });

    const output = (await runCollectors(["playbook_review"], context(reviewer))).playbook_review;

    expect(output.length).toBeLessThanOrEqual(CAP);
    expect(output).toContain("Reviewing 10 playbook(s)");
    expect(output).not.toContain("playbook_review data truncated");
    for (const playbook of playbooks) {
      for (const run of listPlaybookRuns(playbook.id).slice(0, REVIEW_RUNS_PER_PLAYBOOK)) {
        const line = output.split("\n").find((candidate) => candidate.startsWith(`- run ${run.id} `));
        expect(line, run.id).toContain(`${describeSignals(computeRunSignals(run, playbook))}; UNGRADED`);
      }
    }
    expect(output).toContain(`PENDING proposal ${pending.id}`);
    expect(output).toContain("reason: Too costly for what it gives.");
    expect(output).toMatch(/instructions \((TRUNCATED|OMITTED)[^)]*do not propose a full replacement of it\)/);
    expect(output).toMatch(/prompt template \((TRUNCATED|OMITTED)[^)]*do not propose a full replacement of it\)/);
    expect(output).not.toContain("ghp_");
  });

  it("gives the space short sections do not need to the longer ones", () => {
    const reviewer = makePlaybook({ name: "Reviewer", collectors: ["playbook_review"] });
    for (let at = 0; at < 8; at += 1) makePlaybook({ name: `Short ${at}` });
    const long = makePlaybook({ name: "Long", instructions: "Look closely. ".repeat(200) });
    finishedRun(long, 0);

    const output = collectPlaybookReview(context(reviewer));

    // An even split gives each of the ten about 2,300 characters, less than these instructions alone.
    expect(output).toContain(`instructions:\n${long.instructions}`);
    expect(output).not.toContain("truncated");
  });

  it("shows only an excerpt of the config text when a playbook has nothing to grade", () => {
    const reviewer = makePlaybook({ name: "Reviewer", collectors: ["playbook_review"], instructions: "Look closely. ".repeat(200) });

    const output = collectPlaybookReview(context(reviewer));

    expect(output).toContain("instructions (TRUNCATED to 300 of");
    expect(output).toContain("do not propose a full replacement of it");
    expect(output).toContain("prompt template:\n");
  });

  it("stays within the cap and labels the config text when even the essentials do not fit", async () => {
    const reviewer = makePlaybook({ name: "Reviewer", collectors: ["playbook_review"], instructions: LONG });
    const many = Array.from({ length: 30 }, (_, at) => makePlaybook({ name: `Many ${at}`, instructions: LONG }));
    for (const playbook of many) {
      for (let index = 0; index < REVIEW_RUNS_PER_PLAYBOOK; index += 1) finishedRun(playbook, index);
    }

    const output = (await runCollectors(["playbook_review"], context(reviewer))).playbook_review;

    expect(output.length).toBeLessThanOrEqual(CAP);
    expect(output).not.toContain("playbook_review data truncated");
    for (const playbook of many) {
      expect(output).toContain(`id ${playbook.id},`);
    }
    expect(output.match(/instructions \(OMITTED/g)?.length).toBeGreaterThanOrEqual(30);
    expect(output).not.toContain("ghp_");
  });
});
