"use client";

import { useState } from "react";
import Link from "next/link";

import { Dialog } from "@/components/dialog";

/** Exactly what the final button removes and keeps (lib/project-cleanup.ts, deleteProjectWithOptions). */
export function deletionLists(deleteRepositories: boolean, imported: boolean): { removed: string[]; kept: string[] } {
  const removed = [
    "The project's records in Recursive Factory: sessions, playbooks, decisions, settings and members",
    "The agent conversation logs",
    "The project's agent home folder, with its stored Claude login",
    "The project's Linux user and group",
    "The app's local git mirrors of the project"
  ];
  const kept: string[] = [];
  if (deleteRepositories) {
    removed.push("The code folder, with its branches and all work never pushed to GitHub");
    removed.push(imported ? "The module repositories on GitHub" : "The parent and module repositories on GitHub");
    if (imported) kept.push("The imported parent repository on GitHub");
  } else {
    removed.push("Session and integration worktrees, after uncommitted session work is saved to local rescue branches (ignored files are not saved)");
    kept.push("The code folder, with its branches and unpushed work, closed to everyone but the server operator");
    kept.push("The repositories on GitHub");
  }
  return { removed, kept };
}

export function ProjectDeleteDialog({ projectId, projectName, imported = false }: { projectId: string; projectName: string; imported?: boolean }) {
  const [step, setStep] = useState<"input" | "confirm">("input");
  const [projectNameConfirmation, setProjectNameConfirmation] = useState("");
  const [deleteRepositories, setDeleteRepositories] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameMatches = projectNameConfirmation.trim() === projectName;
  const { removed, kept } = deletionLists(deleteRepositories, imported);

  async function handleDelete() {
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          projectNameConfirmation: projectNameConfirmation.trim(),
          deleteRepositories
        })
      });
      const payload = (await response.json()) as { error_description?: string; cleanup?: "done" | "pending" | "refused" };
      if (!response.ok) {
        setError(payload.error_description || "Project deletion failed.");
        return;
      }
      window.location.assign(`/projects?toast=project_deleted${payload.cleanup && payload.cleanup !== "done" ? `&cleanup=${payload.cleanup}` : ""}`);
    } catch {
      setError("Project deletion failed due to a network error.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      labelledBy="project-delete-title"
      closeHref={`/projects/${projectId}?modal=settings`}
      escapeDisabled={submitting}
      className="fixed inset-0 z-20 flex items-center justify-center bg-black/85 p-4"
    >
      <div className="rf-panel rf-clip max-h-[90vh] w-full max-w-xl overflow-y-auto p-6">
        <div className="mb-5 flex items-center justify-between">
          <h2 id="project-delete-title" className="text-lg uppercase tracking-wider text-danger">Delete Project</h2>
          <Link href={`/projects/${projectId}?modal=settings`} className="text-muted hover:text-accent">
            Close
          </Link>
        </div>

        {step === "input" ? (
          <div key="input" className="space-y-4 text-sm">
            <p className="border border-danger bg-danger/10 px-3 py-2 text-danger">
              This action is permanent. To continue, type the exact project name.
            </p>
            <label className="block text-xs uppercase tracking-wider text-accent">
              Type project name: <span className="text-text">{projectName}</span>
              <input
                className="rf-input mt-2"
                value={projectNameConfirmation}
                onChange={(event) => setProjectNameConfirmation(event.target.value)}
                autoFocus
              />
            </label>
            <label className="flex items-center gap-2 text-xs text-text">
              <input
                type="checkbox"
                checked={deleteRepositories}
                onChange={(event) => setDeleteRepositories(event.target.checked)}
              />
              Delete repositories
            </label>
            {error ? <p className="border border-danger bg-danger/10 px-3 py-2 text-danger">{error}</p> : null}
            <div className="flex gap-2">
              <Link href={`/projects/${projectId}?modal=settings`} className="rf-button-secondary flex-1 text-center">
                Cancel
              </Link>
              <button type="button" className="rf-button-primary flex-1" disabled={!nameMatches} onClick={() => setStep("confirm")}>
                Continue
              </button>
            </div>
          </div>
        ) : (
          <div key="confirm" className="space-y-4 text-sm">
            <div className="border border-warning bg-warning/10 px-3 py-2 text-warning">
              <p>This is permanent. It removes:</p>
              <ul className="list-disc pl-5">
                {removed.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
              {kept.length ? (
                <>
                  <p className="mt-2">It keeps:</p>
                  <ul className="list-disc pl-5">
                    {kept.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </>
              ) : null}
            </div>
            <p className="text-muted">
              Confirming deletion for <span className="font-semibold text-text">{projectName}</span>.
            </p>
            {error ? <p className="border border-danger bg-danger/10 px-3 py-2 text-danger">{error}</p> : null}
            <div className="flex gap-2">
              <button type="button" className="rf-button-secondary flex-1" onClick={() => setStep("input")} disabled={submitting}>
                Back
              </button>
              <button type="button" className="rf-button-primary flex-1 bg-danger text-black not-disabled:hover:bg-danger/80" onClick={handleDelete} disabled={submitting}>
                {submitting ? "Deleting..." : "Delete Project"}
              </button>
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}
