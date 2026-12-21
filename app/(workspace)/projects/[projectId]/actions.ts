"use server";

import { notFound, redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { runLoggedAction } from "@/lib/actions/run-action";
import { getLogger } from "@/lib/logging/logger";
import { getProjectById, updateProjectSettings } from "@/lib/mock-db";
import { startConsult } from "@/lib/playbooks/consult";

const logger = getLogger("action.project-settings");

export async function updateProjectSettingsAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  await runLoggedAction(logger, { route: "/projects/[projectId]#updateSettings", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    if (!getProjectById(projectId)) {
      notFound();
    }

    const projectPath = `/projects/${encodeURIComponent(projectId)}`;
    const apiKey = String(formData.get("apiKey") || "").trim();
    const docsSyncEnabled = formData.get("docsSyncEnabled") === "on";
    const externalApiAccessEnabled = formData.get("externalApiAccessEnabled") === "on";

    if (!apiKey) {
      redirect(`${projectPath}?modal=settings&error=invalid_settings`);
    }

    updateProjectSettings({ projectId, apiKey, docsSyncEnabled, externalApiAccessEnabled });
    setMeta({ docsSyncEnabled, externalApiAccessEnabled });
    redirect(`${projectPath}?saved=settings`);
  });
}

/** "Ask the architect / security": records the question and answers in the background. Access is checked in startConsult. */
export async function askOwnerAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  await runLoggedAction(logger, { route: "/projects/[projectId]#askOwner", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    const ownerId = String(formData.get("ownerId") || "");
    const question = String(formData.get("question") || "");
    const result = startConsult(projectId, ownerId, question, { type: "user", id: actor.id });
    setMeta({ ownerId, outcome: result.ok ? "queued" : result.reason });
    redirect(`/projects/${encodeURIComponent(projectId)}?${result.ok ? "saved=question" : `error=ask_${result.reason}`}`);
  });
}
