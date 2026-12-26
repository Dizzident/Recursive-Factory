import { titleOfBatch } from "@/lib/autonomy/dispatcher";
import { requestDecision } from "@/lib/autonomy/decisions";
import { formatPlanText } from "@/lib/claude/session-plan";
import { getDb } from "@/lib/db/connection";
import { createImprovementTaskFromPlaybook, createPlaybookRun, getImprovementTask, getSessionById, patchSession, setSessionPlan, updatePlaybookRun } from "@/lib/mock-db";
import type { AttentionItem, OwnerVerdict } from "@/lib/types";
import { executingSession, PROJECT } from "./autonomy-helpers";
import { makePlaybook } from "./playbooks-helpers";

export const PLAN = formatPlanText({
  summary: "Sort the task list by age",
  steps: ["Sort the rows by age in the list component", "Add a test for the order"],
  newRepositories: [],
  changedPaths: ["components/task-list.tsx", "tests/task-list.test.tsx"],
  assumptions: ["The list already has the age of each row"]
} as unknown as Parameters<typeof formatPlanText>[0]);

let made = 0;
/** A queued task. Its title is what questions show; the detail and the proposed change they leave out. */
export function task(parts: { title?: string; detail?: string; change?: string } = {}) {
  made += 1;
  const { title = `Sort the task list ${made}`, detail = "The task list is hard to scan because its rows have no order.", change = "Sort the rows by age, oldest first." } = parts;
  return createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "pr-x", title, detail, recommendation: change })!;
}

type Draft = Parameters<typeof requestDecision>[0];

/** The question queue triage asks (lib/autonomy/queue-triage.ts). */
export function askToClose(over: Partial<Draft> = {}, queued = task(), fix = task({ detail: "Rows are now in order." })): AttentionItem {
  return requestDecision({
    projectId: PROJECT,
    dedupeKey: `close_task:${queued.id}:${fix.id}`,
    title: `Already fixed? ${queued.description}`.slice(0, 120),
    question: "A queued improvement looks like one that was already fixed. Close it?",
    context: `Queued ${queued.id}: ${queued.description}\nDeployed ${fix.id}: ${fix.description}\n\nClose drops the queued task. Keep leaves it in the queue and does not ask again.`,
    options: [
      { id: "close", label: "Close", description: "It is already fixed: do not work on it." },
      { id: "keep", label: "Keep", description: "It still needs doing." }
    ],
    ruleId: "task_dispatch",
    action: { type: "close_task", taskId: queued.id, fixedByTaskId: fix.id },
    ...over
  }).item;
}

/** The dispatcher's question about a batch (lib/autonomy/dispatcher.ts). */
export function askToStart(over: Partial<Draft> = {}, tasks = [task()]): AttentionItem {
  return requestDecision({
    projectId: PROJECT,
    dedupeKey: `dispatch:${tasks.map((entry) => entry.id).join(",")}`,
    title: `Start work on queued improvements: ${titleOfBatch(tasks)}`,
    question: "There are queued improvements the app could start working on. Should it?",
    context: `Your policy asks you before this kind of task is turned into work.\n\n${tasks.map((entry) => `- ${entry.id}: ${entry.description}`).join("\n")}\n\nApproving makes a plan and starts the work (a plan approval may follow). Rejecting leaves these tasks alone.`,
    options: [
      { id: "approve", label: "Start the work", description: "Plan these improvements and start a session." },
      { id: "reject", label: "Not these", description: "Never ask about these tasks again." }
    ],
    ruleId: "task_dispatch",
    action: { type: "dispatch_tasks", taskIds: tasks.map((entry) => entry.id) },
    ...over
  }).item;
}

/** A session the app dispatched for one task, with a plan; `idle` with its last turn ended. */
export function dispatchedSession(options: { plan?: string; lastText?: string; idle?: boolean } = {}) {
  const queued = task();
  const session = executingSession({ idle: options.idle, lastText: options.lastText });
  setSessionPlan(session.id, options.plan ?? PLAN);
  patchSession(session.id, { dispatchedTaskIds: [queued.id] });
  return getSessionById(session.id)!;
}

/** The dispatcher's give-way question. */
export function askToGiveWay(over: Partial<Draft> = {}, session = dispatchedSession({ idle: false })): AttentionItem {
  const waiting = task({ title: `Load the page faster ${made}`, detail: "The page is slow.", change: "Load fewer rows." });
  const title = titleOfBatch([getImprovementTask(session.dispatchedTaskIds![0])!]);
  return requestDecision({
    projectId: PROJECT,
    dedupeKey: `give_way:${session.id}`,
    title: `Let it give way? ${title}`,
    question: "A plan that has not started is holding back more urgent work. Should it give way?",
    context: [
      `The plan "${title}" (${session.id}) has waited 7 hours to start.`,
      `It holds back more urgent work: "${titleOfBatch([waiting])}" (${waiting.id}).`,
      "No person approved this plan.",
      "",
      `"Close Plan and Requeue" closes this plan and puts its tasks back in the queue for 120 minutes; they are planned again after the urgent work. "Keep Waiting" leaves the plan as it is, and you are not asked again.`
    ].join("\n"),
    options: [
      { id: "release", label: "Close Plan and Requeue", description: "The urgent work can start; this work is planned again later." },
      { id: "keep", label: "Keep Waiting", description: "The plan stays queued and the urgent work waits for it." }
    ],
    ruleId: "give_way",
    action: { type: "release_plan", sessionId: session.id },
    ...over
  }).item;
}

/** A finished review by an owner called `name`; without a verdict, one that failed. */
export function review(sessionId: string, kind: "review" | "plan_review", name: string, verdict: OwnerVerdict | undefined, files = ["components/task-list.tsx"], playbook = makePlaybook({ name })) {
  const run = createPlaybookRun({ playbookId: playbook.id, trigger: "event", owner: { kind, sessionId, files, asker: { type: "system" } } })!;
  updatePlaybookRun(run.id, verdict ? { status: "completed", owner: { ...run.owner!, verdict } } : { status: "failed", error: "no verdict" });
  return { run, playbook };
}

export const APPROVES: OwnerVerdict = { decision: "approve", summary: "The plan does what the task asks." };
export const WANTS_CHANGES: OwnerVerdict = { decision: "request_changes", summary: "The order is wrong.", reasons: ["The rows are sorted newest first in components/task-list.tsx:12; the task asks for oldest first."] };

const said = (name: string, verdict: OwnerVerdict) =>
  `- ${name} (${verdict.decision.replace("_", " ")}): ${verdict.summary}${verdict.decision === "request_changes" ? ` Concerns: ${verdict.reasons.join("; ")}` : ""}`;

/** The plan question of a policy that asks about every plan, after the owners reviewed it. */
export function askToApprovePlan(options: { plan?: string; verdicts?: Array<[string, OwnerVerdict]>; over?: Partial<Draft> } = {}): AttentionItem {
  const session = dispatchedSession({ plan: options.plan, idle: false });
  const verdicts = options.verdicts ?? [["Architect", APPROVES], ["Security", APPROVES]];
  for (const [name, verdict] of verdicts) review(session.id, "plan_review", name, verdict);
  return requestDecision({
    projectId: PROJECT,
    dedupeKey: `plan:${session.id}`,
    title: "Approve a plan: Sort the task list",
    question: "The app prepared a plan for these improvements. Should it go ahead?",
    context: `Your policy asks you to approve every plan.\n\nWhat the owners said:\n${verdicts.map(([name, verdict]) => said(name, verdict)).join("\n")}\n\nPlan:\n${session.plan}\n\nApproving starts the work in the background. Rejecting puts the tasks back in the queue.`,
    options: [
      { id: "approve", label: "Approve the plan", description: "Start the agent on this plan." },
      { id: "reject", label: "Reject", description: "Do not do this work now; the tasks go back in the queue." }
    ],
    ruleId: "plan_approval",
    action: { type: "approve_plan", sessionId: session.id },
    ...options.over
  }).item;
}

/** The finished-work question after the owners asked for changes too often (lib/autonomy/finished-work.ts). */
export function askAboutSendBack(options: { verdicts?: Array<[string, OwnerVerdict | undefined]>; files?: string[]; lastText?: string; over?: Partial<Draft>; more?: string } = {}): AttentionItem {
  const session = dispatchedSession({ lastText: options.lastText });
  const verdicts = options.verdicts ?? [["Architect", WANTS_CHANGES], ["Security", APPROVES]];
  for (const [name, verdict] of verdicts) review(session.id, "review", name, verdict, options.files);
  return requestDecision({
    projectId: PROJECT,
    dedupeKey: `accept:${session.id}:${session.agentTurn!.endedAt}`,
    title: "Review finished work: Sort the task list",
    question: "The agent says it has finished. Do you want to accept its work?",
    context: `The owners asked for changes 3 times and the work is not there yet, or the agent could not be restarted.\n\nBranch: rf/session-${session.id}\nSaved changes (commits) ahead of main: 2\nUnsaved changes: none\nType check: passed\nTests: passed\nLint: passed\n\nWhat the owners said:\n${verdicts.map(([name, verdict]) => (verdict ? said(name, verdict) : `- ${name} (unavailable): no verdict`)).join("\n")}${options.more ?? ""}`,
    options: [
      { id: "accept", label: "Accept the work", description: "Mark the session completed and publish its branch for review. Nothing is merged." },
      { id: "keep_going", label: "Ask the agent to keep going", description: "Send your note to the agent so it carries on.", needsText: true },
      { id: "stop", label: "Stop this work", description: "Mark the session as failed. Nothing is published." }
    ],
    ruleId: "owner_review",
    action: { type: "accept_work", sessionId: session.id },
    ...options.over
  }).item;
}

/** The question about a held merge (lib/integration.ts). */
export function askAboutHeldMerge(options: { verdicts?: Array<[string, OwnerVerdict]>; files?: string[]; over?: Partial<Draft> } = {}): AttentionItem {
  const session = dispatchedSession();
  const tree = "c".repeat(40);
  for (const [name, verdict] of options.verdicts ?? [["Architect", WANTS_CHANGES]]) review(session.id, "review", name, verdict, options.files);
  patchSession(session.id, { integrationState: { status: "awaiting_review", heldTree: tree } as NonNullable<ReturnType<typeof getSessionById>>["integrationState"] });
  return requestDecision({
    projectId: PROJECT,
    dedupeKey: `integration_review:${session.id}:${tree}`,
    title: `Work from ${session.id} is waiting to be combined`,
    question: `The accepted work of ${session.id} was not combined into rf/integration: the review of the merged result needs you. What should happen?`,
    context: `Architect: The order is wrong.\n\nSending it back asks the agent to fix this and merge rf/integration; you then decide about the finished work again. Accepting it does not combine it by itself: the merge is reviewed again. If it changes a protected file by then, the app does not combine it, and a person has to have its branch merged into rf/integration by hand. Keeping it out combines nothing.`,
    options: [
      { id: "send_back", label: "Send it back", description: "The agent fixes the points and merges the integration branch." },
      { id: "keep_out", label: "Keep it out", description: "Do not combine this work." }
    ],
    ruleId: "owner_review",
    action: { type: "integration_review", sessionId: session.id, tree },
    ...options.over
  }).item;
}

/** Every stored row except the delegate's proposals and the cost ledger, to show that nothing else changed. */
export const otherRows = () =>
  JSON.stringify([
    getDb().prepare("SELECT type, id, json FROM records WHERE type NOT IN ('delegate_proposal', 'claude_usage') ORDER BY type, id").all(),
    getDb().prepare("SELECT key, value FROM metadata ORDER BY key").all()
  ]);
