"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser } from "@/lib/auth";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { describeModelUse, readModelFields } from "@/lib/claude/models";
import { errorCodes } from "@/lib/error-messages";
import { getLogger } from "@/lib/logging/logger";
import { getProjectById, listAttentionItems, resolveAttentionItem, setRoleModel } from "@/lib/mock-db";
import { canAccessPlaybookProject, canManagePlaybooks } from "@/lib/playbooks/access";
import { getRoleModel, MODELS_PATH, modelsPageFor, refusedTitle, ROLE_LABELS } from "@/lib/role-models";
import type { ModelRole, PlaybookEffort } from "@/lib/types";

const logger = getLogger("action.role-models");

/** Server actions are public endpoints: who may save is decided here, and that it is a person in `setRoleModel`. */
export async function saveRoleModelAction(formData: FormData) {
  await runLoggedAction(logger, { route: `${MODELS_PATH}#save` }, async (_log, setMeta) => {
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id });
    if (!canManagePlaybooks(actor)) {
      redirect("/dashboard?error=access_denied");
    }
    const projectId = String(formData.get("projectId") || "");
    if (!getProjectById(projectId) || !canAccessPlaybookProject(actor, projectId)) {
      redirect(`${MODELS_PATH}?error=${errorCodes(["You do not have access to that project."])}`);
    }
    const back = modelsPageFor(projectId);
    const refuse = (errors: string[]): never => redirect(`${back}&error=${encodeURIComponent(errorCodes(errors))}`);
    const role = String(formData.get("role") || "") as ModelRole;
    setMeta({ projectId });

    const { problem, model, effort } = readModelFields(formData);
    if (problem) refuse([problem]);
    const before = getRoleModel(projectId, role);
    // An unknown role or effort is refused by `setRoleModel`.
    const saved = setRoleModel(projectId, role, { model, effort: effort as PlaybookEffort | undefined }, actor.id);
    if (!saved.ok) return refuse(saved.errors);

    const after = getRoleModel(projectId, role);
    if (before.model !== after.model || before.effort !== after.effort) {
      recordAutopilotEvent({
        projectId,
        ruleId: "role_model",
        kind: "recorded",
        actor: actor.id,
        summary: `Changed the ${role}'s model to ${describeModelUse(after)}`,
        outcome: `It was ${describeModelUse(before)}. Runs that start from now on use it.`
      });
    }
    // The alert about a refused model is answered by saving.
    for (const item of listAttentionItems({ projectIds: [projectId], status: "open" })) {
      if (item.title === refusedTitle(role)) resolveAttentionItem(item.id, "acknowledged", actor.id);
    }
    revalidatePath(MODELS_PATH);
    redirect(`${back}&saved=${ROLE_LABELS[role].toLowerCase()}`);
  });
}
