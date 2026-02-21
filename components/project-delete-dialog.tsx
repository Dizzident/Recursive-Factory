"use client";

import { useState } from "react";
import Link from "next/link";

export function ProjectDeleteDialog({ projectId, projectName }: { projectId: string; projectName: string }) {
  const [step, setStep] = useState<"input" | "confirm">("input");
  const [projectNameConfirmation, setProjectNameConfirmation] = useState("");
  const [deleteRepositories, setDeleteRepositories] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameMatches = projectNameConfirmation.trim() === projectName;
  const confirmationDescription = deleteRepositories
    ? "This will permanently delete this project from Recursive Factory and permanently delete the parent and module repositories from GitHub."
    : "This will permanently delete only this project's data from Recursive Factory. GitHub repositories will remain unchanged.";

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
      const payload = (await response.json()) as { error_description?: string };
      if (!response.ok) {
        setError(payload.error_description || "Project deletion failed.");
        return;
      }
      window.location.assign("/projects?toast=project_deleted");
    } catch {
      setError("Project deletion failed due to a network error.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/85 p-4">
      <div className="rf-panel rf-clip w-full max-w-xl p-6">
        <div className="mb-5 flex items-center justify-between">
          <h2 className="text-lg uppercase tracking-wider text-danger">Delete Project</h2>
          <Link href={`/projects/${projectId}?modal=settings`} className="text-muted hover:text-accent">
            Close
          </Link>
        </div>

        {step === "input" ? (
          <div className="space-y-4 text-sm">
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
          <div className="space-y-4 text-sm">
            <p className="border border-warning bg-warning/10 px-3 py-2 text-warning">{confirmationDescription}</p>
            <p className="text-muted">
              Confirming deletion for <span className="font-semibold text-text">{projectName}</span>.
            </p>
            {error ? <p className="border border-danger bg-danger/10 px-3 py-2 text-danger">{error}</p> : null}
            <div className="flex gap-2">
              <button type="button" className="rf-button-secondary flex-1" onClick={() => setStep("input")} disabled={submitting}>
                Back
              </button>
              <button type="button" className="rf-button-primary flex-1 bg-danger text-black hover:bg-danger/80" onClick={handleDelete} disabled={submitting}>
                {submitting ? "Deleting..." : "Delete Project"}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
