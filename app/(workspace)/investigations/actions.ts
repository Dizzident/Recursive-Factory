"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser } from "@/lib/auth";
import { scheduleInvestigation } from "@/lib/claude/investigation";
import { getLogger } from "@/lib/logging/logger";
import { createInvestigation, getProjectById, hasProjectAccess } from "@/lib/mock-db";

const logger = getLogger("action.investigations");
const MAX_QUERY_LENGTH = 2000;

export async function startInvestigationAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  await runLoggedAction(logger, { route: "/investigations#startInvestigation", projectId }, async (_log, setMeta) => {
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id });

    const query = String(formData.get("query") || "").trim();
    const scope = String(formData.get("scope") || "") === "all_services" ? "all_services" : "parent_repo";

    // Spec 5.1.1: any user with access to the project may investigate it.
    if (!projectId || !getProjectById(projectId) || !hasProjectAccess(actor.id, projectId)) {
      redirect("/investigations?error=project_access_denied");
    }
    if (!query || query.length > MAX_QUERY_LENGTH) {
      redirect(`/investigations?error=missing_query&projectId=${encodeURIComponent(projectId)}`);
    }

    const investigation = createInvestigation({ projectId, userId: actor.id, query, scope });
    scheduleInvestigation(investigation.id);
    setMeta({ investigationId: investigation.id, scope });
    redirect(`/investigations?id=${encodeURIComponent(investigation.id)}`);
  });
}
