"use server";

import { notFound, redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { runLoggedAction } from "@/lib/actions/run-action";
import { getLogger } from "@/lib/logging/logger";
import { getProjectById, updateProjectSettings } from "@/lib/mock-db";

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
