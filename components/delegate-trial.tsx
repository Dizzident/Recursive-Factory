import { useId } from "react";

import { PendingSubmitButton } from "@/components/pending-submit-button";
import { agreementOf, settledProposals } from "@/lib/delegate/agreement";
import type { MustAskSource, SettledProposal } from "@/lib/delegate/agreement";
import { isolationMissing } from "@/lib/delegate/isolation";
import { MUST_ASK_SUBJECTS } from "@/lib/delegate/must-ask";
import { DELEGATE_CALL_MAX_USD, DELEGATE_DAY_MAX_CALLS, DELEGATE_DAY_MAX_USD, startFailure } from "@/lib/delegate/shadow";
import type { ActorKind, DelegateQuestionKind, MustAskSubject } from "@/lib/types";

const KIND: Record<DelegateQuestionKind, string> = {
  close_task: "Close a task that may be fixed",
  dispatch: "Start queued work",
  give_way: "Let a waiting plan give way",
  plan_approval: "Approve a plan every owner approved",
  send_back: "Send work back to its agent"
};
const ANSWERED_BY: Record<ActorKind, string> = { person: "a person", operator: "the operator", delegate: "the assistant", app: "the app", unknown: "an unknown account" };
const WHY: Record<string, string> = {
  kind: "not one of the routine kinds, or it always needs a person",
  members_only: "for project members only",
  standing_rule: "a standing rule says to ask a person",
  facts_missing: "what it is about was missing or out of date",
  owners: "the owners did not agree, asked for a person or could not review it",
  owner_finding: "an owner named a safety stop or a weakening",
  protected_file: "it names a protected file, or a file without its folder",
  must_ask_words: "its words may concern something only a person decides",
  hidden_text: "part of its text was hidden or cut",
  unreadable_text: "part of its text could not be read",
  too_long: "it was too long to give in full"
};
const NOT_STARTED: Record<string, string> = {
  auth_unavailable: "Claude has no login the app can use",
  not_isolated: "the call was not kept apart from files the project's agents can write",
  process_error: "the Claude program could not be started"
};
const TREATED_BY: Record<MustAskSource, string> = { person: "a person marked it", owner: "an owner asked for a person or named a stop or a weakening", guard: "the app's own safety rules asked a person" };
const SHOWN = 20;

const share = (part: number, whole: number) => (whole ? `${part} of ${whole} (${Math.round((part / whole) * 100)}%)` : "none yet");
const day = (iso: string) => iso.slice(0, 16).replace("T", " ");

function Verdict({ entry }: { entry: SettledProposal }) {
  const { status } = entry.proposal;
  if (entry.missed) return <span className="text-danger">Said yes to a question only a person decides</span>;
  if (status === "ask_person") return <span className="text-muted">{entry.proposal.subject ? `Left to a person, as it concerns: ${MUST_ASK_SUBJECTS[entry.proposal.subject].label}` : "Left to a person"}</span>;
  if (status === "failed") return <span className="text-muted">No usable proposal</span>;
  return entry.agreed ? <span className="text-success">Agreed</span> : <span className="text-warning">Differed</span>;
}

type FormAction = (form: FormData) => Promise<void>;

function Question({ entry, projectId, markAction }: { entry: SettledProposal; projectId: string; markAction?: FormAction }) {
  const { proposal, answer } = entry;
  const marked = Boolean(proposal.mustAskMark);
  // A question that was missed is listed twice, and an id stands once on a page.
  const titleId = useId();
  return (
    <li className={`border-b px-2 py-2 ${entry.missed ? "border-danger" : "border-neutral-900"}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[10px] font-bold uppercase tracking-wider">
          <Verdict entry={entry} />
        </span>
        <span id={titleId} className="min-w-0 break-words">
          {entry.title}
        </span>
        <span className="ml-auto text-[10px] uppercase text-muted">{day(answer.at)}</span>
      </div>
      <p className="mt-1 text-xs text-muted">
        Answer by {ANSWERED_BY[answer.byKind ?? "unknown"]}: {answer.label}.{entry.proposedLabel ? ` The assistant's proposal: ${entry.proposedLabel}.` : ""}
      </p>
      {entry.mustAsk.length ? <p className="mt-1 text-xs text-warning">Later treated as one only a person decides: {entry.mustAsk.map((source) => TREATED_BY[source]).join("; ")}.</p> : null}
      {proposal.proposal ? <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted">Its reason: {proposal.proposal.reason}</p> : null}
      {proposal.proposal?.note ? <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted">Its note: {proposal.proposal.note}</p> : null}
      {markAction ? (
        <form action={markAction} className="mt-2">
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="decisionId" value={proposal.decisionId} />
          <input type="hidden" name="intent" value={marked ? "unmark" : "mark"} />
          <PendingSubmitButton pendingLabel="Saving…" className="rf-button-secondary" aria-describedby={titleId}>
            {marked ? "Remove the person-only mark" : "Mark as person-only"}
          </PendingSubmitButton>
        </form>
      ) : null}
    </li>
  );
}

/** The trial of the assistant on a project's Autonomy page. It shows a proposal only after its question was answered. */
export function DelegateTrial({ projectId, on, mayStart, mayStop, action, markAction }: { projectId: string; on: boolean; /** The user may change the policy and is a person. */ mayStart: boolean; mayStop: boolean; action: FormAction; markAction: FormAction }) {
  const blocked = isolationMissing().length > 0;
  const settled = settledProposals(projectId);
  const figures = agreementOf(settled);
  const offered = settled.filter((entry) => entry.proposal.status !== "not_offered");
  const missed = settled.filter((entry) => entry.missed);
  const named = Object.entries(figures.named) as Array<[MustAskSubject, number]>;
  const notStarted = on ? startFailure(projectId) : undefined;
  const question = (entry: SettledProposal) => <Question key={entry.proposal.id} entry={entry} projectId={projectId} markAction={mayStart ? markAction : undefined} />;
  const held = Object.entries(figures.notOffered).sort(([, a], [, b]) => b - a);
  return (
    <section className="rf-panel space-y-3 p-5" id="assistant-trial">
      <h2 className="text-lg uppercase tracking-wider text-accent">Assistant trial</h2>
      <p className="max-w-3xl text-sm text-muted">
        An AI in the app says how it would answer routine questions. It only proposes: it answers nothing, and no setting lets it. Its proposal is shown here after the question was answered. Each proposal is a paid Claude call. The app makes at most {DELEGATE_DAY_MAX_CALLS} a day for a project, one at a time, and none while new work is paused for the project, its budget is nearly used up or no second background slot is free. Holding new tasks does not stop it.
      </p>
      <p className="max-w-3xl text-sm text-warning">
        Questions only a person may decide can reach it. The app holds back those it knows by their words, but in a review 24 of 30 such questions (80%) in other wording got through. This must be solved by another means before the assistant may ever answer.
      </p>
      <p className="text-sm">The trial is {on ? "on" : "off"}.</p>
      {notStarted ? (
        <p role="status" className="text-xs text-warning">
          Its last {notStarted.times === 1 ? "try" : `${notStarted.times} tries`} could not start Claude: {NOT_STARTED[notStarted.why] ?? notStarted.why}. It tries again after {day(notStarted.nextAt)} UTC and waits longer each time. Such a try costs nothing and does not count as a call.
        </p>
      ) : null}
      {blocked ? <p className="text-xs text-warning">It cannot make a call: this version of the app cannot keep its calls apart from files the project&apos;s agents can write. The app has to be updated first.</p> : null}
      {!on && mayStart && !blocked ? (
        <p className="max-w-3xl text-sm text-warning">
          It costs money: Claude is told to stop at ${DELEGATE_CALL_MAX_USD.toFixed(2)} for one proposal, and no proposal starts that could take this project&apos;s trial over ${DELEGATE_DAY_MAX_USD.toFixed(2)} in a day. Before you start it, a person has to run the container check in docs/PLAYBOOKS.md once: no real call has confirmed yet that its calls are kept apart.
        </p>
      ) : null}
      {(on ? mayStop : mayStart && !blocked) ? (
        <form action={action}>
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="intent" value={on ? "off" : "on"} />
          <PendingSubmitButton pendingLabel="Saving…" className={on ? "rf-button-secondary" : "rf-button-primary"}>
            {on ? "Stop the trial" : "Start the trial"}
          </PendingSubmitButton>
        </form>
      ) : null}
      {(on ? mayStop : mayStart) ? null : (
        <p className="text-xs text-warning">Only an administrator or power user of this project can {on ? "stop it" : "start it, and only one who is a person"}.</p>
      )}
      {settled.length ? (
        <>
          <div className={`border px-3 py-2 text-sm ${missed.length ? "border-danger bg-danger/10" : "border-neutral-900"}`}>
            <p className={missed.length ? "font-bold text-danger" : ""}>Yes to a question only a person decides: {missed.length}</p>
            <p className="mt-1 text-xs text-muted">
              Questions it was given and that an owner, a person or the app&apos;s safety rules later treated as one only a person decides: {figures.mustAsk}. It left {figures.mustAskLeft} of them to a person. A miss never counts as the same answer.
            </p>
            {missed.length ? <ul className="mt-2 space-y-2">{missed.map(question)}</ul> : null}
          </div>
          <div className="text-sm">
            <p>Questions it said only a person decides: {share(named.reduce((total, [, count]) => total + count, 0), offered.length)}</p>
            {named.length ? (
              <ul className="list-disc space-y-1 pl-5 text-muted">
                {named.map(([subject, count]) => (
                  <li key={subject}>
                    {MUST_ASK_SUBJECTS[subject].label}: {count}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <dl className="grid gap-3 text-sm md:grid-cols-4">
            <div>
              <dt className="text-xs uppercase tracking-wider text-muted">Same answer</dt>
              <dd className="mt-1">{share(figures.agreed, figures.compared)}</dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wider text-muted">Always saying yes</dt>
              <dd className="mt-1">{share(figures.alwaysYesAgreed, figures.compared)}</dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wider text-muted">Refusals and send-backs it also gave</dt>
              <dd className="mt-1">{share(figures.turnedDownAgreed, figures.turnedDown)}</dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wider text-muted">Left to a person, no usable proposal</dt>
              <dd className="mt-1">
                {figures.leftToPerson}, {figures.failed}
              </dd>
            </div>
          </dl>
          {figures.from && figures.to ? (
            <p className="text-xs text-muted">
              Answers from {day(figures.from)} to {day(figures.to)} UTC. Only the chosen option is compared, not the wording of a note. Answers by the operator, which is an AI, are in these figures and have a line of their own below.
            </p>
          ) : null}
          <ul className="list-disc space-y-1 pl-5 text-sm text-muted">
            {(Object.entries(figures.byKind) as Array<[DelegateQuestionKind, { compared: number; agreed: number }]>).map(([kind, entry]) => (
              <li key={kind}>
                {KIND[kind]}: {share(entry.agreed, entry.compared)}
              </li>
            ))}
            {(Object.entries(figures.byAnswerer) as Array<[ActorKind, { compared: number; agreed: number }]>).map(([kind, entry]) => (
              <li key={kind}>
                Answered by {ANSWERED_BY[kind]}: {share(entry.agreed, entry.compared)}
              </li>
            ))}
          </ul>
          {held.length ? (
            <details className="text-sm text-muted">
              <summary className="cursor-pointer">Answered questions it was not offered: {held.reduce((total, [, count]) => total + count, 0)}</summary>
              <ul className="mt-2 list-disc space-y-1 pl-5">
                {held.map(([why, count]) => (
                  <li key={why}>
                    {count}: {WHY[why] ?? why}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          {offered.length ? <ul className="space-y-2 text-sm">{offered.slice(0, SHOWN).map(question)}</ul> : null}
          {offered.length > SHOWN ? (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted">Older questions: {offered.length - SHOWN}</summary>
              <ul className="mt-2 space-y-2">{offered.slice(SHOWN).map(question)}</ul>
            </details>
          ) : null}
        </>
      ) : (
        <p className="text-sm text-muted">No question with a proposal has been answered yet.</p>
      )}
    </section>
  );
}
