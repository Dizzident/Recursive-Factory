/**
 * The owners' joint review: every installed owner reviews the application, they answer each other once (twice when an
 * objection is open), and the chair ranks the result. Each call is saved as it finishes, so a restart never pays for it
 * again. Step summaries and the thread carry counts only; the text is in the members-only owners' chat.
 */
import { getLogger } from "@/lib/logging/logger";
import { listImprovementTasks } from "@/lib/mock-db";
import { postOwnersChat } from "@/lib/owners-chat";
import type { ChatPost } from "@/lib/owners-chat";
import { listConsultableOwners } from "@/lib/playbooks/consult";
import { JOINT_BUDGET_USD } from "@/lib/playbooks/joint-review";
import type { JointChairOutput, JointKind, JointReplyOutput, JointResponse } from "@/lib/playbooks/joint-review";
import { createOwnerRun, executeOwnerRun, guardOwnerRun } from "@/lib/playbooks/owner-run";
import { truncateAtSentence } from "@/lib/playbooks/text";
import type { Playbook } from "@/lib/types";
import { runCostUsd } from "@/lib/workflows/engine";
import type { StepContext, StepHandler } from "@/lib/workflows/engine";
import { workflowOwner } from "@/lib/workflows/owner";
import { appliedText, applyEntries, askAboutDisputes, resolveList } from "@/lib/workflows/owners-review/apply";
import {
  discussData,
  MIN_PARTICIPANTS,
  prioritiseData,
  reviewData,
  reviewOutput,
  stepData,
  tookPart
} from "@/lib/workflows/owners-review/data";
import type { Discussion, OwnerResult, ReviewItem, ReviewOutcome } from "@/lib/workflows/owners-review/data";
import { collectReviewInputs, queueLines } from "@/lib/workflows/owners-review/inputs";
import { getRun } from "@/lib/workflows/store";
import { ACTIVE_RUN } from "@/lib/workflows/types";

const logger = getLogger("workflows.owners-review");

type Bucket = "reviews" | "replies1" | "replies2" | "chair";

interface Call {
  owner: Playbook;
  question: string;
  material: string;
}

interface CallState {
  pending?: Record<string, string>;
  runIds?: string[];
}

const active = (runId: string) => ACTIVE_RUN.includes(getRun(runId)!.status);

/** Calls each owner once, in parallel. A call that does not happen or does not answer means "did not take part". */
async function callOwners(context: StepContext, bucket: Bucket, kind: JointKind, calls: readonly Call[]): Promise<Record<string, OwnerResult>> {
  const { run, step, deps, remember } = context;
  const saved = stepData<CallState & Partial<Record<Bucket, Record<string, OwnerResult>>>>(getRun(run.id)!, step.id);
  const results: Record<string, OwnerResult> = { ...saved[bucket] };
  const pending = { ...saved.pending };
  const runIds = [...(saved.runIds ?? [])];
  const save = () => remember({ data: { [bucket]: { ...results }, pending: { ...pending }, runIds: [...runIds] } });
  const cap = JOINT_BUDGET_USD[kind];
  let reserved = 0;

  await Promise.all(
    calls.map(async ({ owner, question, material }) => {
      if (results[owner.id]) return;
      const key = `${bucket}:${owner.id}`;
      const skip = (status: OwnerResult["status"]) => {
        results[owner.id] = { status, runId: pending[key] };
        save();
        logger.warn("owner did not take part", { projectId: run.projectId, runId: run.id, playbookId: owner.id, call: bucket, status });
      };
      // A call that was under way when the app stopped is not paid for a second time.
      if (pending[key]) return skip("interrupted");
      if (!active(run.id)) return;
      if (runCostUsd(getRun(run.id)!) + reserved + cap > run.budgetUsd) return skip("budget");
      if (guardOwnerRun({ ...owner, budget: { ...owner.budget, maxBudgetUsd: reserved + cap } })) return skip("refused");
      const record = createOwnerRun({ playbookId: owner.id, record: { kind, asker: { type: "system" }, question }, material });
      if (!record) return skip("failed");
      reserved += cap;
      pending[key] = record.id;
      runIds.push(record.id);
      save();
      const outcome = await executeOwnerRun(record.id, deps.owner);
      results[owner.id] = outcome.ok && outcome.joint ? { status: "ok", runId: record.id, output: outcome.joint } : { status: "failed", runId: record.id };
      save();
    })
  );
  return results;
}

/** Posts to the chat, unless the run has been cancelled. */
function post(context: StepContext, message: Omit<ChatPost, "projectId" | "runId" | "runKind" | "personInfluenced">): void {
  const { run } = context;
  if (!active(run.id)) return;
  postOwnersChat({ ...message, projectId: run.projectId, runId: run.id, runKind: "workflow", personInfluenced: Boolean(reviewData(getRun(run.id)!).personInfluenced) });
}

const fromOwner = (owner: Playbook) => ({ authorType: "owner" as const, authorName: owner.name, playbookId: owner.id });
const fromApp = { authorType: "app" as const, authorName: "Recursive Factory" };

function ownersOf(context: StepContext): Playbook[] {
  const installed = listConsultableOwners(context.run.projectId);
  const chosen = reviewData(getRun(context.run.id)!).owners;
  return chosen ? installed.filter((owner) => chosen.some((entry) => entry.id === owner.id)) : installed;
}

/** Every item gets a share of the room, so a long one cannot push a later one out of what is read. */
const itemLines = (items: readonly ReviewItem[], owners: readonly Playbook[], room: number) =>
  items.map((item) => truncateAtSentence(describeItem(item, owners), Math.max(200, Math.floor(room / Math.max(1, items.length)))));

function describeItem(item: ReviewItem, owners: readonly Playbook[]): string {
  const author = owners.find((owner) => owner.id === item.ownerId)?.name ?? item.ownerId;
  if (item.finding) {
    const { title, why, evidence, priority, size } = item.finding;
    return `${item.ref} (${author}, new, priority ${priority}, ${size}): ${title}. ${why}${evidence.length ? ` [${evidence.join(", ")}]` : ""}`;
  }
  const { action, taskId, reason, priority, duplicateOf } = item.comment!;
  return `${item.ref} (${author}): ${action} ${taskId}${priority !== undefined ? ` to ${priority}` : ""}${duplicateOf ? ` (duplicate of ${duplicateOf})` : ""}. ${reason}`;
}

export const review: StepHandler = async (context) => {
  const { run, step, deps, remember } = context;
  const owners = ownersOf(context);
  if (!owners.length) return { status: "done", outcome: "failed", summary: "This project has no owner to review it." };

  const inputs = collectReviewInputs(run, deps);
  const before = reviewData(getRun(run.id)!);
  // Recorded before any call: once a person's message has reached an owner, the run stays person-influenced.
  remember({
    data: {
      owners: owners.map(({ id, name, templateKey }) => ({ id, name, templateKey })),
      personInfluenced: Boolean(before.personInfluenced) || inputs.personInfluenced,
      head: before.head ?? inputs.head,
      slice: before.slice ?? inputs.slice
    }
  });
  const slice = reviewData(getRun(run.id)!).slice!;
  const results = await callOwners(
    context,
    "reviews",
    "joint_review",
    owners.map((owner) => ({ owner, question: `Review the whole application from your area (${owner.name}).`, material: inputs.material }))
  );

  let findings = 0;
  let comments = 0;
  const items: ReviewItem[] = [];
  for (const owner of owners) {
    const output = reviewOutput(reviewData(getRun(run.id)!), owner.id);
    for (const finding of output?.findings ?? []) items.push({ ref: `F${++findings}`, ownerId: owner.id, finding });
    for (const comment of output?.comments ?? []) items.push({ ref: `C${++comments}`, ownerId: owner.id, comment });
  }
  remember({ data: { items } });

  for (const owner of owners) {
    if (!tookPart(results, owner.id)) {
      post(context, { ...fromApp, key: `absent-${owner.id}`, text: `${owner.name} did not take part (${results[owner.id]?.status ?? "not asked"}).` });
      continue;
    }
    const summary = reviewOutput(reviewData(getRun(run.id)!), owner.id)!.summary;
    post(context, { ...fromOwner(owner), key: `review-${owner.id}`, text: `Reviewed part ${slice.index + 1} of ${slice.total}. ${summary}` });
    for (const item of items.filter((entry) => entry.ownerId === owner.id)) {
      post(context, { ...fromOwner(owner), key: item.ref, text: describeItem(item, owners), taskIds: item.comment ? [item.comment.taskId] : undefined });
    }
  }

  const count = owners.filter((owner) => tookPart(results, owner.id)).length;
  return {
    status: "done",
    outcome: count ? "pass" : "failed",
    summary: `${count} of ${owners.length} owners reviewed part ${slice.index + 1} of ${slice.total}: ${findings} findings, ${comments} comments on queued tasks. The text is in the owners' chat.`
  };
};

const responsesOf = (results: Record<string, OwnerResult> | undefined, ownerId: string): JointResponse[] =>
  (results?.[ownerId]?.output as JointReplyOutput | undefined)?.responses ?? [];

function postResponses(context: StepContext, round: 1 | 2, owners: readonly Playbook[], results: Record<string, OwnerResult>): void {
  for (const owner of owners) {
    for (const response of responsesOf(results, owner.id)) {
      post(context, {
        ...fromOwner(owner),
        key: `p${round}-${owner.id}-${response.ref}`,
        text: `${response.ref}: ${response.stance}${response.mergeWith ? ` with ${response.mergeWith}` : ""}. ${response.reason}`
      });
    }
  }
}

export const discuss: StepHandler = async (context) => {
  const { run, remember } = context;
  const data = reviewData(getRun(run.id)!);
  const items = data.items ?? [];
  const owners = ownersOf(context).filter((owner) => tookPart(data.reviews, owner.id));
  if (owners.length < MIN_PARTICIPANTS) return { status: "done", outcome: "pass", summary: "Fewer than two owners reviewed, so there is nothing to discuss." };
  const byRef = new Map(items.map((item) => [item.ref, item]));
  const material = (title: string, lines: string[]) => `### ${title}\n${lines.join("\n") || "(none)"}`;

  const othersOf = (owner: Playbook) => items.filter((item) => item.ownerId !== owner.id);
  const toAsk = owners.filter((owner) => othersOf(owner).length);
  // With nothing from the others there is nothing to answer: that owner has taken part.
  const idle = Object.fromEntries(owners.filter((owner) => !othersOf(owner).length).map((owner) => [owner.id, { status: "ok" as const }]));
  remember({ data: { replies1: { ...idle, ...discussData(getRun(run.id)!).replies1 } } });
  const first = await callOwners(
    context,
    "replies1",
    "joint_reply",
    toAsk.map((owner) => ({
      owner,
      question: `Reply once, as ${owner.name}, to the other owners' items.`,
      material: material("The other owners' items (data)", itemLines(othersOf(owner), owners, 36_000))
    }))
  );
  postResponses(context, 1, owners, first);

  // An objection to a ref that does not exist cannot be weighed, so that owner's reply does not count.
  const lost = owners.filter((owner) => responsesOf(first, owner.id).some((response) => response.stance === "object" && !byRef.has(response.ref)));
  if (lost.length) {
    for (const owner of lost) first[owner.id] = { status: "failed", runId: first[owner.id]!.runId };
    remember({ data: { replies1: { ...first } } });
  }

  const remarks: Discussion["remarks"] = [];
  let objections: Discussion["objections"] = [];
  for (const owner of owners) {
    for (const response of responsesOf(first, owner.id)) {
      const item = byRef.get(response.ref);
      if (!item || item.ownerId === owner.id) continue;
      if (response.stance === "object") objections.push({ ref: response.ref, ownerId: owner.id, reason: response.reason });
      else if (response.stance !== "agree") remarks.push({ ref: response.ref, ownerId: owner.id, stance: response.stance, reason: response.reason, mergeWith: response.mergeWith });
    }
  }

  const conceded: string[] = [];
  if (objections.length) {
    // At most one more round, for the owners an open objection involves.
    const involved = owners.filter((owner) => objections.some((objection) => objection.ownerId === owner.id || byRef.get(objection.ref)!.ownerId === owner.id));
    const open = [...new Set(objections.map((objection) => objection.ref))].map((ref) =>
      [describeItem(byRef.get(ref)!, owners), ...objections.filter((objection) => objection.ref === ref).map((objection) => `  objection by ${owners.find((owner) => owner.id === objection.ownerId)!.name}: ${objection.reason}`)].join("\n")
    );
    const second = await callOwners(
      context,
      "replies2",
      "joint_reply",
      involved.map((owner) => ({
        owner,
        question: `Open objections involve you, ${owner.name}. Answer "agree" to withdraw your objection, or to give up your own item; otherwise "object".`,
        material: material("Items with an open objection (data)", open)
      }))
    );
    postResponses(context, 2, owners, second);
    // Only an answer that says nothing but "agree" about the item gives way.
    const agreed = (ownerId: string, ref: string) => {
      const answers = responsesOf(second, ownerId).filter((response) => response.ref === ref);
      return answers.length > 0 && answers.every((response) => response.stance === "agree");
    };
    // What stays open carries the objector's latest words.
    objections = objections
      .filter((objection) => !agreed(objection.ownerId, objection.ref))
      .map((objection) => ({ ...objection, reason: responsesOf(second, objection.ownerId).find((response) => response.ref === objection.ref)?.reason || objection.reason }));
    for (const ref of new Set(objections.map((objection) => objection.ref))) {
      if (agreed(byRef.get(ref)!.ownerId, ref)) conceded.push(ref);
    }
  }
  remember({ data: { discussion: { objections, conceded, remarks } satisfies Discussion } });
  const replied = owners.filter((owner) => tookPart(first, owner.id)).length;
  return { status: "done", outcome: "pass", summary: `${replied} of ${owners.length} owners replied; ${objections.length} objection(s) stayed open.` };
};

export const prioritise: StepHandler = async (context) => {
  const { run } = context;
  const data = reviewData(getRun(run.id)!);
  const items = data.items ?? [];
  const owners = ownersOf(context);
  const participants = owners.filter((owner) => tookPart(data.reviews, owner.id) && tookPart(discussData(getRun(run.id)!).replies1, owner.id));
  const nothing = (summary: string, outcome: "pass" | "failed" = "pass") => {
    post(context, { ...fromApp, key: "applied", text: `${summary} Nothing in the queue was changed.` });
    return { status: "done" as const, outcome, summary: `${summary} Nothing in the queue was changed.`, data: { outcome: { created: [], changed: [] } satisfies ReviewOutcome } };
  };
  if (participants.length < MIN_PARTICIPANTS) return nothing("Fewer than two owners took part, so only their findings were posted.");
  if (!items.length) return nothing("The owners had no findings or comments.");
  const chair = workflowOwner(run.projectId, run.templateKey);
  if (!chair) return nothing("No owner can chair the review.", "failed");

  const discussion = discussData(getRun(run.id)!).discussion ?? { objections: [], conceded: [], remarks: [] };
  const named = (id: string) => owners.find((owner) => owner.id === id)?.name ?? id;
  const material = [
    `### Items (data)\n${itemLines(items, owners, 24_000).join("\n")}`,
    `### Open objections (data)\n${discussion.objections.map((entry) => `${entry.ref}, ${named(entry.ownerId)}: ${entry.reason}`).join("\n") || "(none)"}`,
    `### Other remarks (data)\n${discussion.remarks.map((entry) => `${entry.ref}, ${named(entry.ownerId)}, ${entry.stance}${entry.mergeWith ? ` ${entry.mergeWith}` : ""}: ${entry.reason}`).join("\n") || "(none)"}`,
    `### The open queue (data)\n${queueLines(run.projectId).slice(0, 60).join("\n") || "(empty)"}`
  ].join("\n\n");
  const results = await callOwners(context, "chair", "joint_chair", [{ owner: chair, question: `Rank the owners' items, as chair (${chair.name}).`, material }]);
  if (!tookPart(results, chair.id)) return nothing("The chair could not rank the items.", "failed");

  const output = results[chair.id]!.output as JointChairOutput;
  const entries = resolveList(items, discussion, output.ranked, owners);
  const list = entries.map(
    (entry, index) =>
      `${index + 1}. ${entry.ref} ${entry.disputed ? "disputed" : entry.action}${entry.taskId ? ` ${entry.taskId}` : ""}${entry.priority !== undefined ? ` p${entry.priority}` : ""}: ${entry.title}${entry.dissent.length ? ` (dissent: ${entry.dissent.join(", ")})` : ""}`
  );
  post(context, { ...fromOwner(chair), key: "list", text: `${output.summary}\n${list.join("\n")}` });

  const applied = applyEntries({ run: getRun(run.id)!, owners }, entries);
  const disputed = entries.filter((entry) => entry.disputed);
  let decisionId = prioritiseData(getRun(run.id)!).decisionId;
  if (disputed.length && active(run.id)) {
    context.remember({ data: { disputed } });
    decisionId = askAboutDisputes(run, disputed, owners);
  }
  // Read back from what is stored, so a restart reports everything the run did.
  const outcome: ReviewOutcome = {
    created: listImprovementTasks("all").filter((task) => task.reviewKey?.startsWith(`${run.id}:`)).map((task) => task.id),
    changed: prioritiseData(getRun(run.id)!).changed ?? [],
    ...(data.personInfluenced ? {} : { list: list.slice(0, 30) })
  };
  post(context, {
    ...fromApp,
    key: "applied",
    text: `${appliedText({ ...applied, created: outcome.created, changed: outcome.changed })}${decisionId ? "\nA disagreement about a safety topic waits for a person." : ""}`,
    taskIds: [...outcome.created, ...outcome.changed.map((change) => change.taskId)]
  });
  return {
    status: "done",
    outcome: "pass",
    summary: `${outcome.created.length} task(s) created, ${outcome.changed.length} priority change(s)${decisionId ? ", one disagreement waits for a person" : ""}.`,
    ref: decisionId ? { decisionId } : undefined,
    data: { outcome, decisionId }
  };
};
