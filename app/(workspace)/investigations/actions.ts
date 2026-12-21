"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";

const logger = getLogger("action.investigations");

export async function startInvestigationAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/investigations#startInvestigation" }, async (_log, setMeta) => {
    // Read-only navigation, but still a public endpoint: require a session like the page does.
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id });

    const query = String(formData.get("query") || "").trim();
    const scope = String(formData.get("scope") || "parent_repo");

    if (!query) {
      redirect("/investigations?error=missing_query");
    }

    const normalizedScope = scope === "all_services" ? "all_services" : "parent_repo";
    redirect(`/investigations?query=${encodeURIComponent(query)}&scope=${normalizedScope}`);
  });
}
