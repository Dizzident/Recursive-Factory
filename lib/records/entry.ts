/**
 * One entry of the app's change log, built from the app's records alone (decision 0060): the session, its commits, its
 * plan and who approved it, what its final report says was built and loosened, every owner review of it in the owner's own
 * words, who accepted it and what kind of account that was, the app's notes and the checks. The structure, the labels and
 * the kind of each account come from the app; everything a person, an owner or an agent wrote is a quoted value
 * (lib/records/format.ts). Text is redacted; long text is cut visibly, the record keeps all of it.
 */

import { getPlaybook, getUserById, listAttentionItems, listPlaybookRunsForProject } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import { declaredLoosenings } from "@/lib/records/loosenings";
import type { Field, FieldValue, LogEntry } from "@/lib/records/format";
import { isPlain } from "@/lib/records/format";
import type { ActorKind, AttentionItem, PlaybookRun, Session } from "@/lib/types";

const MAX_TEXT = 6000;
const MAX_BRIEF = 1000;
const MAX_REVIEWS = 40;
const SHA = /^[0-9a-f]{40,64}$/;

/** Redacted, and cut with a visible mark; the record keeps the whole text. */
function text(value: string | undefined, max = MAX_TEXT): FieldValue {
  const redacted = redactText(value ?? "");
  return { text: redacted.length > max ? `${redacted.slice(0, max)} …[cut here: ${redacted.length - max} more characters are in the app's records]` : redacted };
}

/** An id or another app value: as it is when it is plain, else quoted. */
function value(raw: string): FieldValue {
  return isPlain(raw) && raw.length <= 200 ? { plain: raw } : text(raw, 300);
}

const sha = (raw: string | undefined): FieldValue => (raw && SHA.test(raw) ? { plain: raw } : { plain: "not known" });
const list = (items: readonly string[] | undefined, missing: string, max = 1000): FieldValue => (items === undefined ? { plain: missing } : items.length ? { list: items.map((item) => ({ value: text(item, max) })) } : { plain: "none" });

/** What kind of account answered, in the app's words; the kind is set by the store from the account, never by the caller. */
export function kindWords(kind: ActorKind | undefined): string {
  switch (kind) {
    case "person":
      return "a person (a person's account)";
    case "operator":
      return "the operator (an AI that runs the app for the project owner), not a person";
    case "delegate":
      return "the app's delegate (an AI), not a person";
    case "app":
      return "the app itself";
    case "unknown":
      return "an id that no account has";
    default:
      return "not recorded (answers from before kinds were recorded may be the operator's)";
  }
}

function answerFields(item: AttentionItem): Field[] {
  const answer = item.decision!.answer!;
  const user = getUserById(answer.answeredByUserId);
  return [
    { label: "Question", value: value(item.id) },
    { label: "Asked because", value: value(item.decision!.ruleId) },
    { label: "Answer", value: value(answer.optionId) },
    { label: "By account", value: user ? text(user.username, 200) : value(answer.answeredByUserId) },
    { label: "Kind of account", value: { plain: kindWords(answer.answeredByKind) } },
    { label: "At", value: value(answer.answeredAt) },
    ...(answer.text?.trim() ? [{ label: "Their note", value: text(answer.text) }] : []),
    ...(answer.textCut ? [{ label: "Note cut when stored", value: { plain: "yes" } }] : [])
  ];
}

function answered(session: Session, types: readonly string[]): AttentionItem[] {
  return listAttentionItems({ projectIds: [session.projectId] })
    .filter((item) => item.kind === "decision" && item.decision?.answer && types.includes(item.decision.action.type) && "sessionId" in item.decision.action && item.decision.action.sessionId === session.id)
    .sort((a, b) => a.decision!.answer!.answeredAt.localeCompare(b.decision!.answer!.answeredAt));
}

/** Every owner review of the session, oldest first, in the owner's own words as the app parsed them. */
function reviewFields(session: Session): Field[] {
  const all = listPlaybookRunsForProject(session.projectId).filter(
    (run): run is PlaybookRun & { owner: NonNullable<PlaybookRun["owner"]> } => run.owner?.sessionId === session.id && (run.owner.kind === "review" || run.owner.kind === "plan_review")
  );
  const runs = all.slice(0, MAX_REVIEWS).reverse();
  // Said, not dropped quietly: the earlier ones stay in the app's records.
  const left = all.length - runs.length;
  const leftOut: Field[] = left > 0 ? [{ label: "Earlier reviews not quoted here", value: { plain: `${left}, kept as owner runs in the app's records` } }] : [];
  return [...leftOut, ...runs.map((run) => {
    const owner = getPlaybook(run.playbookId);
    const verdict = run.owner.verdict;
    const fields: Field[] = [
      { label: "Owner", value: owner ? text(owner.name, 200) : value(run.playbookId) },
      { label: "Of", value: { plain: run.owner.kind === "plan_review" ? "the plan" : "the finished work or its merge" } },
      { label: "Run", value: value(run.id) },
      { label: "At", value: value(run.finishedAt ?? run.createdAt) }
    ];
    if (!verdict) fields.push({ label: "Verdict", value: { plain: `none (the run ended ${isPlain(run.status) ? run.status : "without one"})` } });
    else {
      fields.push({ label: "Verdict", value: value(verdict.decision) }, { label: "In its own words", value: text(verdict.summary) });
      if (verdict.decision === "request_changes") fields.push({ label: "Requests", value: list([...verdict.reasons, ...(verdict.moreReasons ?? [])], "none") });
      if (verdict.decision === "escalate") fields.push({ label: "Recommendation", value: text(verdict.recommendation) });
      if (verdict.weakeningVerdicts?.length) {
        fields.push({ label: "Weakening verdicts", value: list(verdict.weakeningVerdicts.map((entry) => `${entry.file}: ${entry.verdict}${entry.changeLog ? ` (${entry.changeLog}${entry.acceptedDecision ? `, ${entry.acceptedDecision}` : ""})` : ""}: ${entry.reason}`), "none") });
      }
      if (verdict.unnamedLoosenings) fields.push({ label: "Unnamed loosenings it found", value: list(verdict.unnamedLoosenings.map((entry) => `${entry.what} (exploitable: ${entry.exploitable})`), "none") });
      if (verdict.hardStops?.length) fields.push({ label: "Hard stops", value: list(verdict.hardStops.map((entry) => `${entry.category}: ${entry.finding}: ${entry.reason}`), "none") });
    }
    return { label: "Review", value: { list: fields } };
  })];
}

/** What the accept question saved about Security's reviews, for the person who answered it. */
function securityFacts(items: readonly AttentionItem[]): Field[] {
  const facts = items.flatMap((item) => (item.decision!.action.type === "accept_work" && item.decision!.answer!.optionId === "accept" ? (item.decision!.action.securityReview ?? []) : []));
  return facts.map((fact) => ({
    label: "Security at acceptance",
    value: {
      list: [
        { label: "Its own answer", value: value(fact.ownAnswer ?? "not recorded") },
        { label: "Result after the app's checks", value: value(fact.decision) },
        { label: "Shown all of the change", value: { plain: fact.notShown ? "no" : "yes" } },
        { label: "Files it looked at", value: { plain: String(fact.files.length) } },
        { label: "Files left flagged as weakening", value: list(fact.weakened, "none", 300) },
        ...(fact.reviewMissing ? [{ label: "A review step did not run", value: { plain: "yes" } }] : [])
      ]
    }
  }));
}

export interface MergeFacts {
  /** `earlier`: a merge the session's own record names, made by an earlier version of the app that wrote no entry. */
  kind: "app" | "outside" | "earlier";
  mergeCommit?: string;
  before?: string;
  branchTip?: string;
  /** The app's checks of this merge, in its words; absent for a merge made outside the app. */
  checks?: string[];
  keptBoth?: string[];
  /** The record of the app's review of the merge. */
  mergeReview?: string;
  /** What the merge changed, as git lists it ("M path"); undefined when it could not be read. */
  changed?: string[];
  /** Nothing was combined: the work was in rf/integration already (held work a person accepted, brought in by another commit). */
  alreadyIn?: { broughtInBy?: string; acceptedCommit?: string; workCommit?: string };
}

const MAX_CHANGED = 300;

/** The fields of a merged session's entry. */
export function sessionFields(session: Session, facts: MergeFacts, notes: readonly string[]): Field[] {
  const declared = declaredLoosenings(session);
  const plans = answered(session, ["approve_plan"]);
  const accepts = answered(session, ["accept_work", "integration_review"]);
  const record = session.reviewRecord;
  const accepted: FieldValue = accepts.length
    ? { list: accepts.map((item) => ({ label: "Answer", value: { list: answerFields(item) } })) }
    : { plain: "no one answered a question about this work: the app accepted it under the project's rules" };
  return [
    {
      label: "What",
      value: {
        plain: facts.alreadyIn
          ? "ended as merged by the app with nothing combined: its work was in rf/integration already"
          : facts.kind === "app"
            ? "merged by the app into rf/integration"
            : facts.kind === "earlier"
              ? "merged by an earlier version of the app, which wrote no entry for it: this entry was written later, from the app's records of the session"
              : // Also true after the app's data was put back to an earlier copy, which forgets merges the app made later.
                "combined into rf/integration outside the app's merges as its data records them: the app has no review or check of this merge on record"
      }
    },
    { label: "Session", value: value(session.id) },
    { label: "Task brief", value: text(session.initialPrompt, MAX_BRIEF) },
    { label: "Tasks", value: session.dispatchedTaskIds?.length ? { list: session.dispatchedTaskIds.map((id) => ({ value: value(id) })) } : { plain: "none" } },
    ...(facts.alreadyIn
      ? [
          { label: "Brought in by", value: sha(facts.alreadyIn.broughtInBy) },
          { label: "Commit a person accepted", value: sha(facts.alreadyIn.acceptedCommit) },
          ...(facts.alreadyIn.workCommit && facts.alreadyIn.workCommit !== facts.alreadyIn.acceptedCommit ? [{ label: "Work asked about before", value: sha(facts.alreadyIn.workCommit) }] : [])
        ]
      : [{ label: "Merge commit", value: sha(facts.mergeCommit) }]),
    { label: "rf/integration before", value: sha(facts.before) },
    { label: "Session branch at", value: sha(facts.branchTip) },
    { label: "Checks", value: facts.checks ? { list: facts.checks.map((check) => ({ value: value(check) })) } : { plain: facts.kind === "earlier" ? "not recorded by the version of the app that made this merge" : "not run by the app on this merge" } },
    {
      label: facts.changed ? `Files changed (${facts.changed.length})` : "Files changed",
      value: facts.changed
        ? facts.changed.length
          ? { list: [...facts.changed.slice(0, MAX_CHANGED).map((line) => ({ value: text(line, 400) })), ...(facts.changed.length > MAX_CHANGED ? [{ value: { plain: `and ${facts.changed.length - MAX_CHANGED} more` } }] : [])] }
          : { plain: "none" }
        : { plain: facts.kind === "app" ? "could not be read" : facts.kind === "earlier" ? "not listed for a merge an earlier version of the app made" : "not listed for a merge the app's data does not record" }
    },
    ...(facts.keptBoth?.length ? [{ label: "Kept both sides' additions in", value: list(facts.keptBoth, "none", 300) }] : []),
    ...(facts.mergeReview ? [{ label: "Review of the merge", value: value(facts.mergeReview) }] : []),
    { label: "Plan", value: session.plan?.trim() ? text(session.plan) : { plain: "none recorded" } },
    { label: "Plan approved", value: plans.length ? { list: plans.map((item) => ({ label: "Answer", value: { list: answerFields(item) } })) } : { plain: "no one answered a plan question: approved under the project's rules, or the session had no plan question" } },
    { label: "Loosenings named in the plan", value: list(declared.plan, "not stated (the plan was made before plans listed them)") },
    { label: "Built, says the final report", value: list(declared.report?.built, "not stated") },
    { label: "Loosenings named in the final report", value: list(declared.report?.loosenings, "not stated") },
    { label: "Owner reviews", value: { list: reviewFields(session) } },
    {
      label: "Owners' approval on record",
      value: { plain: record ? `${record.ownersApproved ? "every owner asked approved" : "not every owner approved"} commit ${SHA.test(record.commit) ? record.commit : "not known"}${record.personAccepted ? ", and a person's account accepted that commit" : ""}` : "none" }
    },
    { label: "Accepted", value: accepted },
    ...securityFacts(accepts),
    ...(notes.length ? [{ label: "Notes from the app", value: list(notes, "none", MAX_TEXT) }] : [])
  ];
}

const idPart = (raw: string) => raw.toLowerCase().replace(/[^0-9a-z-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "x";

/** A new entry id: when, what about, and a short random part so two entries never share one. */
export function entryId(at: Date, about: string, random: string): string {
  return `r-${at.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").toLowerCase()}-${idPart(about)}-${idPart(random).slice(0, 8)}`;
}

export function buildEntry(id: string, at: Date, fields: Field[], previous?: string): LogEntry {
  return { id, fields: [{ label: "When", value: { plain: at.toISOString() } }, ...fields, { label: "Previous entry", value: { plain: previous ?? "none (the first entry of this log)" } }] };
}
