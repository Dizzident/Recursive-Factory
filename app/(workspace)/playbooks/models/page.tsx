import Link from "next/link";

import { EmptyState } from "@/components/empty-state";
import { ModelFields } from "@/components/model-fields";
import { PendingSubmitButton } from "@/components/pending-submit-button";
import { requireRole } from "@/lib/auth";
import { describeEffort, describeModel, modelName } from "@/lib/claude/models";
import { reflectionModel } from "@/lib/claude/session-reflection";
import { errorSentences } from "@/lib/error-messages";
import { listAllProjects, listPlaybooks, listProjectsForUser } from "@/lib/mock-db";
import { getRoleModel, modelsPageFor, ROLE_LABELS, roleModelHold } from "@/lib/role-models";
import { MODEL_ROLES } from "@/lib/types";
import type { ModelRole } from "@/lib/types";
import { saveRoleModelAction } from "./actions";

const message = "border px-3 py-2 text-sm";
const heading = "text-lg font-semibold uppercase tracking-wider text-accent";

const ROLE_HELP: Record<ModelRole, string> = {
  planner: "Reads the code and writes the plan of every session, and revises it when owners or you ask for changes. A change applies from the next plan.",
  builder:
    "Carries out approved plans. A change applies when a session's Claude process starts: new sessions, and sessions that are resumed or sent back after their process ended. A session that is running or paused keeps what it started with."
};

export default async function ModelsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireRole(["power_user", "admin"]);
  const params = await searchParams;
  const errors = errorSentences(params.error);
  const projects = user.role === "admin" ? listAllProjects() : listProjectsForUser(user.id);
  const requested = typeof params.projectId === "string" ? params.projectId : undefined;
  const project = requested ? projects.find((entry) => entry.id === requested) : projects[0];
  const saved = MODEL_ROLES.find((role) => role === params.saved);
  const playbooks = project ? listPlaybooks({ projectIds: [project.id] }) : [];

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold uppercase tracking-wider">Models and Effort</h1>
          <p className="text-sm text-muted">Which Claude model each role runs on, and how hard it thinks. A stronger model or more effort costs more, so only a person can change them.</p>
        </div>
        <Link href="/playbooks" className="rf-button-secondary">
          Back to Playbooks
        </Link>
      </div>

      {projects.length ? (
        <nav aria-label="Projects" className="flex flex-wrap gap-2">
          {projects.map((entry) => (
            <Link
              key={entry.id}
              href={modelsPageFor(entry.id)}
              aria-current={entry.id === project?.id ? "page" : undefined}
              className={entry.id === project?.id ? "border border-accent bg-accent px-3 py-1.5 text-xs uppercase text-black" : "rf-button-secondary"}
            >
              {entry.name}
            </Link>
          ))}
        </nav>
      ) : null}

      {saved && !errors.length ? (
        <p role="status" className={`${message} border-success bg-success/10 text-success`}>
          {ROLE_LABELS[saved]} saved. Runs that start from now on use it.
        </p>
      ) : null}
      {errors.length ? (
        <div role="alert" className={`${message} border-danger bg-danger/10 text-danger`}>
          {errors.map((sentence) => (
            <p key={sentence}>{sentence}</p>
          ))}
          <p>Nothing was saved.</p>
        </div>
      ) : null}

      {!project ? (
        requested ? (
          <p role="alert" className={`${message} border-danger bg-danger/10 text-danger`}>
            You do not have access to that project, or it no longer exists. Choose a project above, or ask an administrator.
          </p>
        ) : (
          <EmptyState title="No projects" description="Models are set per project. Create a project, or ask to be added to one." />
        )
      ) : (
        <>
          <div className="grid gap-4 lg:grid-cols-2">
            {MODEL_ROLES.map((role) => {
              const choice = getRoleModel(project.id, role);
              const held = roleModelHold(project.id, role);
              return (
                <div key={role} id={role} className="rf-panel space-y-3 p-4">
                  <h2 className={heading}>{ROLE_LABELS[role]}</h2>
                  <p className="text-sm">
                    Now: {describeModel(choice)}, effort: {describeEffort(choice)}
                  </p>
                  <p className="text-xs text-muted">{ROLE_HELP[role]}</p>
                  {held ? (
                    <p role="alert" className={`${message} border-danger bg-danger/10 text-danger`}>
                      {held} The {role} waits until you save. Saving the same model tries it once more.
                    </p>
                  ) : null}
                  <form key={`${project.id}:${choice.model}:${choice.effort}`} action={saveRoleModelAction} className="space-y-4">
                    <input type="hidden" name="projectId" value={project.id} />
                    <input type="hidden" name="role" value={role} />
                    <ModelFields value={choice} />
                    <PendingSubmitButton pendingLabel="Saving…" className="rf-button-primary">
                      Save {ROLE_LABELS[role]}
                    </PendingSubmitButton>
                  </form>
                </div>
              );
            })}
          </div>

          <div className="rf-panel space-y-3 p-4">
            <h2 className={heading}>Playbooks</h2>
            <p className="text-xs text-muted">Owners such as the Architect and Security, and the scheduled checks. Each one has its own setting on its page, under Edit playbook.</p>
            {playbooks.length ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs uppercase tracking-wider text-muted">
                    <tr>
                      <th className="px-2 py-2">Role</th>
                      <th className="px-2 py-2">Model</th>
                      <th className="px-2 py-2">Effort</th>
                      <th className="px-2 py-2">Enabled</th>
                    </tr>
                  </thead>
                  <tbody>
                    {playbooks.map((playbook) => (
                      <tr key={playbook.id} className="border-t border-neutral-900 align-top">
                        <td className="px-2 py-3">
                          <Link href={`/playbooks/${playbook.id}#edit`} className="font-semibold text-text hover:text-accent">
                            {playbook.name}
                          </Link>
                        </td>
                        <td className="px-2 py-3">{describeModel(playbook)}</td>
                        <td className="px-2 py-3">{describeEffort(playbook)}</td>
                        <td className="px-2 py-3 text-xs">{playbook.enabled ? "On" : "Off"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="text-sm text-muted">This project has no playbooks.</p>
            )}
          </div>

          <div className="rf-panel space-y-2 p-4 text-sm">
            <h2 className={heading}>Set by the app</h2>
            <ul className="space-y-1 text-muted">
              <li>Session reflections: {describeModel({ model: reflectionModel() })}, a setting of the deployment (RF_REFLECTION_MODEL).</li>
              <li>The second check of a plan for hard stops: {modelName("haiku")}, fixed in the code.</li>
              <li>Investigations: {describeModel(undefined)}.</li>
            </ul>
          </div>

          <p className="text-xs text-muted">
            &quot;Not set&quot; passes no model or effort to Claude Code, so its own default applies: Sonnet 5.6 at medium effort in December 2026, and it can change when Claude Code is updated. Each
            session page shows what the session was really planned and built with.
          </p>
        </>
      )}
    </section>
  );
}
