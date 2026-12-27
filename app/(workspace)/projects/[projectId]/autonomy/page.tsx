import Link from "next/link";
import { notFound } from "next/navigation";

import { AutopilotActivity } from "@/components/autopilot-activity";
import { DelegateTrial } from "@/components/delegate-trial";
import { ListFilters, type RawParams } from "@/components/list-filters";
import { ListPager } from "@/components/list-pager";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { ProjectSubNav } from "@/components/project-sub-nav";
import { requireProjectAccess } from "@/lib/access-control";
import {
  HARD_STOPS,
  POLICY_PRESETS,
  PRESET_DESCRIPTIONS,
  previewAsked,
  presetRules,
  TASK_DISPATCH_TYPES
} from "@/lib/autonomy/policy";
import { canChangePolicy, isPolicyPreset, loadPolicy } from "@/lib/autonomy/policy-store";
import { isDelegateTrialOn } from "@/lib/delegate/trial";
import { getDispatchPause, getNewTaskHold } from "@/lib/dispatch/pause";
import { LIST_SPECS, parseListParams } from "@/lib/list-query";
import { memberScope } from "@/lib/list-scope";
import { getProjectById, getProjectMaxParallelSessions, getSystemSettings, listUsers, pageAuditEntries } from "@/lib/mock-db";
import { PARALLEL_SESSIONS_NOTE } from "@/lib/parallel/limits";
import { ASK_NOW_SAID, mayAskMainDoorNow } from "@/lib/must-ask/main-door";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import { askMainDoorNowAction, markTrialQuestionAction, savePolicyAction, saveParallelSessionsAction, setDelegateTrialAction, setDispatchPauseAction } from "./actions";

const SELECT = "rf-input";
const TRIAL_ERRORS: Record<string, string> = {
  trial_forbidden: "Only an administrator or power user of this project can stop the assistant trial, and only one who is a person can start it.",
  trial_not_isolated: "The assistant trial was not started: this version of the app cannot keep its calls apart from files the project's agents can write. Update the app, then try again.",
  trial_mark: "The question was not changed. Only a person who is an administrator or power user of this project can mark one, and only after it was answered.",
  invalid_trial: "The assistant trial was not changed. Reload the page and try again."
};

export default async function AutonomyPage({
  params,
  searchParams
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<{
    preview?: string;
    saved?: string;
    requested?: string;
    error?: string;
    parallelSaved?: string;
    pauseSaved?: string;
    trialSaved?: string;
    askedNow?: string;
    audit_type?: string;
    audit_from?: string;
    audit_to?: string;
    audit_q?: string;
    audit_cursor?: string;
  }>;
}) {
  const { projectId } = await params;
  const user = await requireProjectAccess(projectId);
  const query = await searchParams;
  const project = getProjectById(projectId);
  if (!project) {
    notFound();
  }

  const policy = loadPolicy(projectId);
  const mayChange = canChangePolicy(user, projectId);
  const previewPreset = isPolicyPreset(query.preview) ? query.preview : undefined;
  const shownRules = previewPreset ? presetRules(previewPreset) : policy.rules;
  const rules = policy.rules;
  const rawQuery: RawParams = query;
  const auditRequest = parseListParams("audit", rawQuery, "audit_");
  const audit = pageAuditEntries(memberScope(user), projectId, auditRequest.filters, auditRequest.page);
  const userNames = new Map(listUsers().map((entry) => [entry.id, entry.username]));
  const pause = getDispatchPause(projectId);
  const hold = getNewTaskHold(projectId);
  const currentLabel = policy.label === "custom" ? "Custom" : PRESET_DESCRIPTIONS[policy.label].name;

  return (
    <section className="space-y-6">
      <div className="text-xs uppercase tracking-wider text-muted">
        <Link href="/dashboard">Dashboard</Link> / <Link href="/projects">Projects</Link> / <Link href={`/projects/${projectId}`}>{project.name}</Link> / Autonomy
      </div>
      <ProjectSubNav projectId={projectId} active="autonomy" />

      {query.saved ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Autonomy settings saved.</p> : null}
      {query.requested ? (
        <p className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
          Changing this is something only an administrator can approve. Your request was sent to them as a decision.
        </p>
      ) : null}
      {query.parallelSaved ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Parallel sessions saved.</p> : null}
      {/* The message follows the stored state, so an old address cannot claim a pause that has ended. */}
      {query.pauseSaved === "pause" && pause ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">New work is paused.</p> : null}
      {query.pauseSaved === "resume" && !pause ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">New work has resumed.</p> : null}
      {query.pauseSaved === "hold" && hold ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">New tasks are on hold.</p> : null}
      {query.pauseSaved === "release" && !hold ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">New tasks are no longer on hold.</p> : null}
      {query.trialSaved ? <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Assistant trial saved.</p> : null}
      {query.error && Object.hasOwn(TRIAL_ERRORS, query.error) ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">{TRIAL_ERRORS[query.error]}</p>
      ) : query.error === "pause_forbidden" || query.error === "invalid_pause" ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">
          {query.error === "pause_forbidden" ? "Only an administrator of this project can pause, resume, hold or release." : "Nothing was changed. Reload the page and try again."}
        </p>
      ) : query.error === "parallel_forbidden" ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">Only an administrator or power user of this project can change parallel sessions.</p>
      ) : query.error ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">That setting was not valid. Parallel sessions must be a whole number from 1 to 32.</p>
      ) : null}

      <div className="rf-panel p-6">
        <h1 className="text-3xl font-bold uppercase tracking-wider">Autonomy</h1>
        <p className="mt-2 max-w-3xl text-sm text-muted">
          Choose how much {project.name} does on its own. The app handles everything it can and only asks you when it truly cannot proceed. Right now: <strong className="text-accent">{currentLabel}</strong>
          {policy.label === "custom" ? ` (based on ${PRESET_DESCRIPTIONS[policy.basePreset].name})` : ""}.
        </p>
        {!mayChange ? (
          <p className="mt-3 text-xs text-warning">You can look at these settings. Changing them is sent to an administrator for approval.</p>
        ) : null}
      </div>

      {mayAskMainDoorNow(projectId, user.id) || query.askedNow ? (
        <form action={askMainDoorNowAction} className="rf-panel space-y-3 p-5" id="ask-now">
          <input type="hidden" name="projectId" value={projectId} />
          <h2 className="text-lg uppercase tracking-wider text-accent">Something urgent?</h2>
          {query.askedNow ? <p role="status" className="text-sm text-text">{(Object.values(ASK_NOW_SAID) as string[]).includes(query.askedNow) ? query.askedNow : "Done."}</p> : null}
          {mayAskMainDoorNow(projectId, user.id) ? (
            <>
              <p className="max-w-3xl text-sm text-muted">
                You answered today&apos;s question about changes that wait for your yes. If something new is urgent, the app can ask you about it now instead of tomorrow. You can do this once a day.
              </p>
              <PendingSubmitButton pendingLabel="Asking…" className="rf-button-secondary">
                Ask me now
              </PendingSubmitButton>
            </>
          ) : null}
        </form>
      ) : null}

      <form action={setDispatchPauseAction} className="rf-panel space-y-3 p-5" id="pause">
        <input type="hidden" name="projectId" value={projectId} />
        <input type="hidden" name="intent" value={pause ? "resume" : "pause"} />
        <h2 className="text-lg uppercase tracking-wider text-accent">New work</h2>
        {pause ? (
          <p role="status" className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
            New work is paused{pause.since ? ` since ${new Date(pause.since).toLocaleString()}` : ""}
            {pause.byUserId ? ` by ${userNames.get(pause.byUserId) ?? "a removed user"}` : ""}. {pause.reason}
          </p>
        ) : (
          <p className="text-sm text-muted">New work is not paused.</p>
        )}
        <p className="max-w-3xl text-sm text-muted">
          While paused, the app plans no queued tasks and starts no approved session on its own. Work already under way carries on, and playbooks still run.
        </p>
        {user.role === "admin" ? (
          <PendingSubmitButton pendingLabel="Saving…" className={pause ? "rf-button-primary" : "rf-button-secondary"}>
            {pause ? "Resume" : "Pause new work"}
          </PendingSubmitButton>
        ) : (
          <p className="text-xs text-warning">Only an administrator of this project can change this.</p>
        )}
      </form>

      <form action={setDispatchPauseAction} className="rf-panel space-y-3 p-5" id="hold-tasks">
        <input type="hidden" name="projectId" value={projectId} />
        <input type="hidden" name="intent" value={hold ? "release" : "hold"} />
        <h2 className="text-lg uppercase tracking-wider text-accent">New tasks</h2>
        {hold ? (
          <p role="status" className="border border-warning bg-warning/10 px-3 py-2 text-sm text-warning">
            New tasks are on hold{hold.since ? ` since ${new Date(hold.since).toLocaleString()}` : ""}
            {hold.byUserId ? ` by ${userNames.get(hold.byUserId) ?? "a removed user"}` : ""}. {hold.reason}
          </p>
        ) : (
          <p className="text-sm text-muted">New tasks are not on hold.</p>
        )}
        <p className="max-w-3xl text-sm text-muted">
          While on hold, no queued task is started, also one that is added later or that somebody approved. Approved sessions still start unless new work is paused above, and work already under way carries on.
        </p>
        {user.role === "admin" ? (
          <PendingSubmitButton pendingLabel="Saving…" className={hold ? "rf-button-primary" : "rf-button-secondary"}>
            {hold ? "Release new tasks" : "Hold new tasks"}
          </PendingSubmitButton>
        ) : (
          <p className="text-xs text-warning">Only an administrator of this project can change this.</p>
        )}
      </form>

      <form action={saveParallelSessionsAction} className="rf-panel space-y-3 p-5" id="parallel-sessions">
        <input type="hidden" name="projectId" value={projectId} />
        <h2 className="text-lg uppercase tracking-wider text-accent">Parallel sessions</h2>
        <p className="max-w-3xl text-sm text-muted">{PARALLEL_SESSIONS_NOTE}</p>
        <label className="block max-w-xs text-xs uppercase tracking-wider text-accent">
          Sessions of this project at once
          <input
            name="maxParallelSessions"
            type="number"
            min="1"
            max="32"
            step="1"
            defaultValue={getProjectMaxParallelSessions(projectId)}
            disabled={!mayChange}
            className="rf-input mt-2"
          />
        </label>
        <p className="text-xs text-muted">
          All projects together never run more than {getSystemSettings().globalMaxParallelSessions} (set by an administrator); this project's number is held to that.
        </p>
        {mayChange ? (
          <button type="submit" className="rf-button-primary">
            Save
          </button>
        ) : (
          <p className="text-xs text-warning">Only an administrator or power user of this project can change this.</p>
        )}
      </form>

      <DelegateTrial projectId={projectId} on={isDelegateTrialOn(projectId)} mayStop={mayChange} mayStart={mayChange && user.kind === "person"} action={setDelegateTrialAction} markAction={markTrialQuestionAction} />

      {/* Read-only: the commands are fixed in `inspectCheckout` (finished work) and `mergeReviewAndCheck` (combining). */}
      <article className="rf-panel space-y-3 p-5" id="check-commands">
        <h2 className="text-lg uppercase tracking-wider text-accent">Check commands</h2>
        <p className="max-w-3xl text-sm text-muted">
          When an agent reports that it has finished and all its work is committed, the app runs these commands, in this order, to check the work.
        </p>
        <dl className="grid gap-3 text-sm md:grid-cols-3">
          <div>
            <dt className="text-xs uppercase tracking-wider text-muted">Type check</dt>
            <dd className="mt-1">
              <code>npm run typecheck</code>
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wider text-muted">Tests</dt>
            <dd className="mt-1">
              <code>npm test</code>
            </dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wider text-muted">Lint, if the project has it</dt>
            <dd className="mt-1">
              <code>npm run lint</code>
            </dd>
          </div>
        </dl>
        <ul className="max-w-3xl list-disc space-y-1 pl-5 text-sm text-muted">
          <li>If the type check or test script is missing, the app does not accept the work on its own: a person is asked. Add the missing script to the project's package.json so that the app can run it.</li>
          <li>When the app combines accepted work, it runs the same commands on the result and skips any whose script is missing.</li>
          <li>The commands are the same for every project, and there is no setting to change them. What each script does is up to the project.</li>
        </ul>
      </article>

      <div className="grid gap-4 lg:grid-cols-3">
        {POLICY_PRESETS.map((preset) => {
          const description = PRESET_DESCRIPTIONS[preset];
          const active = policy.label === preset;
          return (
            <article key={preset} className={`rf-panel p-5 ${active ? "border-accent" : ""}`}>
              <div className="flex items-center justify-between">
                <h2 className="text-lg uppercase tracking-wider text-accent">{description.name}</h2>
                {active ? <span className="bg-success px-2 py-1 text-[10px] font-bold uppercase text-black">Current</span> : null}
              </div>
              <p className="mt-2 text-sm text-muted">{description.tagline}</p>
              <p className="mt-4 text-[10px] uppercase tracking-wider text-muted">You will be asked about</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm">
                {description.askedAbout.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <p className="mt-4 text-[10px] uppercase tracking-wider text-muted">The app handles</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted">
                {description.handledForYou.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <div className="mt-5 flex flex-wrap gap-2">
                <form action={savePolicyAction}>
                  <input type="hidden" name="projectId" value={projectId} />
                  <input type="hidden" name="preset" value={preset} />
                  <input type="hidden" name="mode" value="preset" />
                  <button type="submit" className="rf-button-primary" disabled={active}>
                    {active ? "In use" : `Use ${description.name}`}
                  </button>
                </form>
                <Link href={`/projects/${projectId}/autonomy?preview=${preset}`} className="rf-button-secondary">
                  Preview
                </Link>
              </div>
            </article>
          );
        })}
      </div>

      <article className="rf-panel p-5" id="preview">
        <h2 className="text-lg uppercase tracking-wider text-accent">
          What you will be asked about{previewPreset ? ` with ${PRESET_DESCRIPTIONS[previewPreset].name}` : ` now (${currentLabel})`}
        </h2>
        <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
          {previewAsked(shownRules).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        {previewPreset ? (
          <Link href={`/projects/${projectId}/autonomy`} className="mt-3 inline-block text-xs uppercase tracking-wider text-muted hover:text-accent">
            Back to current settings
          </Link>
        ) : null}
      </article>

      <form action={savePolicyAction} className="rf-panel space-y-5 p-5">
        <input type="hidden" name="projectId" value={projectId} />
        <input type="hidden" name="preset" value={policy.basePreset} />
        <input type="hidden" name="mode" value="custom" />
        <div>
          <h2 className="text-lg uppercase tracking-wider text-accent">Rule table</h2>
          <p className="text-sm text-muted">Fine-tune single rules. Anything different from {PRESET_DESCRIPTIONS[policy.basePreset].name} makes this project Custom.</p>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm [&_td:last-child]:pr-1">
            <thead className="text-[10px] uppercase tracking-wider text-muted">
              <tr>
                <th className="py-2 pr-4">Rule</th>
                <th className="py-2 pr-4">Setting</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-neutral-900">
              <tr>
                <td className="py-2 pr-4">Approving a plan</td>
                <td className="py-2">
                  <select name="planApproval" defaultValue={rules.planApproval} className={SELECT} disabled={false}>
                    <option value="ask">Ask me every time</option>
                    <option value="ask_when_risky">Ask me only when it looks risky</option>
                    <option value="auto">Approve automatically</option>
                  </select>
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4">Accepting finished work</td>
                <td className="py-2">
                  <select name="sessionAcceptance" defaultValue={rules.sessionAcceptance} className={SELECT}>
                    <option value="ask">Ask me every time</option>
                    <option value="auto">Accept when it is saved, clean and the checks pass</option>
                  </select>
                </td>
              </tr>
              {TASK_DISPATCH_TYPES.map((type) => (
                <tr key={type}>
                  <td className="py-2 pr-4">Starting work from {type.replace("_", " ")} tasks</td>
                  <td className="py-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <select name={`dispatch_${type}_mode`} defaultValue={rules.taskDispatch[type].mode} className={SELECT}>
                        <option value="ask">Ask me</option>
                        <option value="auto">Automatically</option>
                      </select>
                      <label className="text-xs text-muted">
                        only at priority ≥{" "}
                        <input name={`dispatch_${type}_min`} type="number" min={0} max={100} defaultValue={rules.taskDispatch[type].minPriority} className="rf-input w-20" />
                      </label>
                    </div>
                  </td>
                </tr>
              ))}
              <tr>
                <td className="py-2 pr-4">Applying playbook improvements</td>
                <td className="py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <select name="proposalMode" defaultValue={rules.playbookProposalApply.mode} className={SELECT}>
                      <option value="ask">Ask me</option>
                      <option value="auto">Automatically</option>
                    </select>
                    <label className="text-xs text-muted">
                      only at grade ≥{" "}
                      <input name="proposalMinGrade" type="number" min={0} max={100} defaultValue={rules.playbookProposalApply.minGrade} className="rf-input w-20" />
                    </label>
                    <span className="text-xs text-muted">Never automatic when it raises a budget or schedule.</span>
                  </div>
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4">Merging to the main branch</td>
                <td className="py-2">
                  <select name="mergeToDefaultBranch" defaultValue={rules.mergeToDefaultBranch} className={SELECT}>
                    <option value="ask">Ask me</option>
                    <option value="auto">Automatically</option>
                  </select>
                  <span className="ml-2 text-xs text-muted">
                    Automatically: about once an hour the app puts finished work on the main branch by itself, once it passed the app&apos;s checks, its tests on GitHub and the check for questions only you decide.
                  </span>
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4">Deploying</td>
                <td className="py-2">
                  <select name="deploy" defaultValue={rules.deploy} className={SELECT}>
                    <option value="ask">Ask me</option>
                    <option value="auto">Automatically</option>
                  </select>
                  <span className="ml-2 text-xs text-muted">
                    {projectId === TEMPLATE_PROJECT_ID
                      ? "Automatically: the live app is updated by itself to the newest finished and tested version, once the server's updater is set up; no running work is cut off, and a failed update is undone. Ask me stops it."
                      : "Saved only: the app updates only its own live version, not this project's."}
                  </span>
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4">Claude budget (USD)</td>
                <td className="py-2">
                  <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
                    <label>
                      per day <input name="dailyUsd" type="number" min={0} step="1" defaultValue={rules.spend.dailyUsd} className="rf-input w-24" />
                    </label>
                    <label>
                      per month <input name="monthlyUsd" type="number" min={0} step="1" defaultValue={rules.spend.monthlyUsd} className="rf-input w-24" />
                    </label>
                    <span>Anything that would go over asks you.</span>
                  </div>
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4">Stop retrying after</td>
                <td className="py-2">
                  <label className="text-xs text-muted">
                    <input name="maxFailures" type="number" min={1} max={20} defaultValue={rules.escalation.maxFailures} className="rf-input w-20" /> failures in a row
                  </label>
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4">A plan counts as large from</td>
                <td className="py-2">
                  <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
                    <label>
                      <input name="maxFiles" type="number" min={1} defaultValue={rules.risk.maxFiles} className="rf-input w-24" /> files
                    </label>
                  </div>
                </td>
              </tr>
              <tr>
                <td className="py-2 pr-4">How questions reach you</td>
                <td className="py-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <select name="delivery" defaultValue={rules.notifications.delivery} className={SELECT}>
                      <option value="digest">Grouped (one batch per day)</option>
                      <option value="immediate">Each one on its own</option>
                    </select>
                    <label className="text-xs text-muted">
                      <input name="feedbackCheckins" type="checkbox" defaultChecked={rules.notifications.feedbackCheckins} /> Show feedback check-ins
                    </label>
                    <span className="text-xs text-muted">In the app for now.</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div>
          <p className="text-[10px] uppercase tracking-wider text-muted">Always asks you, whatever you choose</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted">
            {Object.values(HARD_STOPS).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>

        <button type="submit" className="rf-button-primary">
          {mayChange ? "Save rules" : "Ask an administrator to save these rules"}
        </button>
      </form>

      <AutopilotActivity entries={audit.items} users={userNames} countLabel="shown">
        {{
          filters: (
            <div className="mt-3">
              <ListFilters action={`/projects/${projectId}/autonomy`} params={rawQuery} prefix="audit_" selects={[{ name: "type", label: "Type", options: LIST_SPECS.audit.types }]} />
            </div>
          ),
          pager: <ListPager path={`/projects/${projectId}/autonomy`} params={rawQuery} page={audit} prefix="audit_" hash="#autopilot" />
        }}
      </AutopilotActivity>
    </section>
  );
}
