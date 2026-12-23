"use client";

import Link from "next/link";
import { useState } from "react";

import { Dialog } from "@/components/dialog";

export function RepositoryDeleteDialog({
  projectId,
  repositoryId,
  repositoryName
}: {
  projectId: string;
  repositoryId: string;
  repositoryName: string;
}) {
  const [repositoryNameConfirmation, setRepositoryNameConfirmation] = useState("");
  const [deleteRemoteRepository, setDeleteRemoteRepository] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nameMatches = repositoryNameConfirmation.trim() === repositoryName;
  const consequenceDescription = deleteRemoteRepository
    ? "This will remove the repository from Recursive Factory and permanently delete the GitHub repository."
    : "This will remove the repository from Recursive Factory. The GitHub repository will remain unchanged.";

  async function handleDelete() {
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/repositories/${encodeURIComponent(repositoryId)}`,
        {
          method: "DELETE",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            repositoryNameConfirmation: repositoryNameConfirmation.trim(),
            deleteRemoteRepository
          })
        }
      );

      const payload = (await response.json()) as { error?: string; error_description?: string };
      if (!response.ok) {
        if (payload.error === "git_failure" || payload.error === "storage_failure") {
          setError("Repository deletion cannot continue due to a system error. Contact an administrator.");
          return;
        }
        setError(payload.error_description || "Repository deletion failed.");
        return;
      }

      window.location.assign(`/projects/${projectId}/repositories?toast=repository_deleted`);
    } catch {
      setError("Repository deletion failed due to a network error.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog
      labelledBy="repository-delete-title"
      closeHref={`/projects/${projectId}/repositories/${repositoryId}`}
      escapeDisabled={submitting}
      className="fixed inset-0 z-20 flex items-center justify-center bg-black/85 p-4"
    >
      <div className="rf-panel rf-clip w-full max-w-xl p-6">
        <div className="mb-5 flex items-center justify-between">
          <h2 id="repository-delete-title" className="text-lg uppercase tracking-wider text-danger">Delete Repository</h2>
          <Link href={`/projects/${projectId}/repositories/${repositoryId}`} className="text-muted hover:text-accent">
            Close
          </Link>
        </div>

        <div className="space-y-4 text-sm">
          <p className="border border-danger bg-danger/10 px-3 py-2 text-danger">
            This action is permanent. Type the exact repository name to continue.
          </p>
          <label className="block text-xs uppercase tracking-wider text-accent">
            Type repository name: <span className="text-text">{repositoryName}</span>
            <input
              className="rf-input mt-2"
              value={repositoryNameConfirmation}
              onChange={(event) => setRepositoryNameConfirmation(event.target.value)}
              autoFocus
            />
          </label>
          <label className="flex items-center gap-2 text-xs text-text">
            <input
              type="checkbox"
              checked={deleteRemoteRepository}
              onChange={(event) => setDeleteRemoteRepository(event.target.checked)}
            />
            Delete remote GitHub repository
          </label>
          <p className="border border-warning bg-warning/10 px-3 py-2 text-warning">{consequenceDescription}</p>
          {error ? <p className="border border-danger bg-danger/10 px-3 py-2 text-danger">{error}</p> : null}
          <div className="flex gap-2">
            <Link href={`/projects/${projectId}/repositories/${repositoryId}`} className="rf-button-secondary flex-1 text-center">
              Cancel
            </Link>
            <button
              type="button"
              className="rf-button-primary flex-1 bg-danger text-black not-disabled:hover:bg-danger/80"
              disabled={!nameMatches || submitting}
              onClick={handleDelete}
            >
              {submitting ? "Deleting..." : "Delete Repository"}
            </button>
          </div>
        </div>
      </div>
    </Dialog>
  );
}
