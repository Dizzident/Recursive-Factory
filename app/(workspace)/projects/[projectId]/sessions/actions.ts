"use server";

import { redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { runLoggedAction } from "@/lib/actions/run-action";
import { MAX_SEARCH_CHARS } from "@/lib/list-query";
import { getLogger } from "@/lib/logging/logger";

const logger = getLogger("action.project-sessions");

export async function applyFiltersAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  await runLoggedAction(logger, { route: "/projects/[projectId]/sessions#applyFilters", projectId }, async (_log, setMeta) => {
    // Read-only navigation, but still a public endpoint: require project access like the page does.
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });

    const search = new URLSearchParams({
      status: String(formData.get("status") || "all"),
      agentId: String(formData.get("agentId") || "all")
    });
    for (const name of ["type", "from", "to", "q"]) {
      const value = String(formData.get(name) || "").trim();
      if (value) search.set(name, value.slice(0, MAX_SEARCH_CHARS));
    }
    redirect(`/projects/${encodeURIComponent(projectId)}/sessions?${search.toString()}`);
  });
}
