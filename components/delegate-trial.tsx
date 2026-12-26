import { PendingSubmitButton } from "@/components/pending-submit-button";
import { agreementOf, settledProposals } from "@/lib/delegate/agreement";
import type { SettledProposal } from "@/lib/delegate/agreement";
import { isolationMissing } from "@/lib/delegate/isolation";
import { DELEGATE_DAY_MAX_CALLS } from "@/lib/delegate/shadow";
import type { ActorKind, DelegateQuestionKind } from "@/lib/types";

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
const SHOWN = 20;

const share = (part: number, whole: number) => (whole ? `${part} of ${whole} (${Math.round((part / whole) * 100)}%)` : "none yet");
const day = (iso: string) => iso.slice(0, 16).replace("T", " ");

function Verdict({ entry }: { entry: SettledProposal }) {
  const { status } = entry.proposal;
  if (status === "ask_person") return <span className="text-muted">Left to a person</span>;
  if (status === "failed") return <span className="text-muted">No usable proposal</span>;
  return entry.agreed ? <span className="text-success">Agreed</span> : <span className="text-warning">Differed</span>;
}

/** The trial of the assistant on a project's Autonomy page. It shows a proposal only after its question was answered. */
export function DelegateTrial({ projectId, on, mayStart, mayStop, action }: { projectId: string; on: boolean; mayStart: boolean; mayStop: boolean; action: (form: FormData) => Promise<void> }) {
  const blocked = isolationMissing().length > 0;
  const settled = settledProposals(projectId);
  const figures = agreementOf(settled);
  const offered = settled.filter((entry) => entry.proposal.status !== "not_offered");
  const held = Object.entries(figures.notOffered).sort(([, a], [, b]) => b - a);
  return (
    <section className="rf-panel space-y-3 p-5" id="assistant-trial">
      <h2 className="text-lg uppercase tracking-wider text-accent">Assistant trial</h2>
      <p className="max-w-3xl text-sm text-muted">
        An AI in the app says how it would answer routine questions. It only proposes: it answers nothing, and no setting lets it. Its proposal is shown here after the question was answered. Each proposal is a paid Claude call. The app makes at most {DELEGATE_DAY_MAX_CALLS} a day for a project, one at a time, and none while the project&apos;s budget is nearly used up or no second background slot is free.
      </p>
      <p className="text-sm">The trial is {on ? "on" : "off"}.</p>
      {blocked ? <p className="text-xs text-warning">It cannot make a call: this version of the app cannot keep its calls apart from files the project&apos;s agents can write.</p> : null}
      {(on ? mayStop : mayStart && !blocked) ? (
        <form action={action}>
          <input type="hidden" name="projectId" value={projectId} />
          <input type="hidden" name="intent" value={on ? "off" : "on"} />
          <PendingSubmitButton pendingLabel="Saving..." className={on ? "rf-button-secondary" : "rf-button-primary"}>
            {on ? "Stop the trial" : "Start the trial"}
          </PendingSubmitButton>
        </form>
      ) : null}
      {(on ? mayStop : mayStart) ? null : (
        <p className="text-xs text-warning">Only an administrator or power user of this project can {on ? "stop it" : "start it, and only one who is a person"}.</p>
      )}
      {settled.length ? (
        <>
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
              Answers from {day(figures.from)} to {day(figures.to)} UTC. Only the chosen option is compared, not the wording of a note.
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
          {offered.length ? (
            <ul className="space-y-2 text-sm">
              {offered.slice(0, SHOWN).map((entry) => (
                <li key={entry.proposal.id} className="border-b border-neutral-900 px-2 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[10px] font-bold uppercase tracking-wider">
                      <Verdict entry={entry} />
                    </span>
                    <span>{entry.title}</span>
                    <span className="ml-auto text-[10px] uppercase text-muted">{day(entry.answer.at)}</span>
                  </div>
                  <p className="mt-1 text-xs text-muted">
                    Answer by {ANSWERED_BY[entry.answer.byKind ?? "unknown"]}: {entry.answer.label}.{entry.proposedLabel ? ` The assistant's proposal: ${entry.proposedLabel}.` : ""}
                  </p>
                  {entry.proposal.proposal ? <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted">Its reason: {entry.proposal.proposal.reason}</p> : null}
                  {entry.proposal.proposal?.note ? <p className="mt-1 whitespace-pre-wrap break-words text-xs text-muted">Its note: {entry.proposal.proposal.note}</p> : null}
                </li>
              ))}
            </ul>
          ) : null}
          {offered.length > SHOWN ? <p className="text-xs text-muted">The newest {SHOWN} of {offered.length} are listed.</p> : null}
        </>
      ) : (
        <p className="text-sm text-muted">No question with a proposal has been answered yet.</p>
      )}
    </section>
  );
}
