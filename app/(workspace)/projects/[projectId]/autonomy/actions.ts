"use server";

import { redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { runLoggedAction } from "@/lib/actions/run-action";
import { requestDecision } from "@/lib/autonomy/decisions";
import { parsePolicyForm } from "@/lib/autonomy/form";
import { applyPolicyChange, canChangePolicy } from "@/lib/autonomy/policy-store";
import { resolvePolicy } from "@/lib/autonomy/policy";
import { getLogger } from "@/lib/logging/logger";
import { getProjectById, setProjectMaxParallelSessions } from "@/lib/mock-db";
import { parseLimitInput } from "@/lib/parallel/limits";

const logger = getLogger("action.autonomy-policy");

/**
 * Saves the project's intervention policy. Changing the policy is a hard stop: administrators and power users of the
 * project apply it directly; anyone else's change becomes a decision request for someone who may.
 */
export async function savePolicyAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const basePath = `/projects/${encodeURIComponent(projectId)}/autonomy`;
  await runLoggedAction(logger, { route: "/projects/[projectId]/autonomy#savePolicy", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    const project = getProjectById(projectId);
    const change = parsePolicyForm(formData);
    if (!project || !change) {
      setMeta({ rejected: "invalid_policy" });
      redirect(`${basePath}?error=invalid_policy`);
    }

    if (canChangePolicy(actor, projectId)) {
      applyPolicyChange(projectId, change, actor.id);
      setMeta({ applied: true });
      redirect(`${basePath}?saved=1`);
    }

    const label = resolvePolicy(change).label;
    requestDecision({
      projectId,
      dedupeKey: `policy:${projectId}:${JSON.stringify(change)}`,
      title: `Policy change requested: ${label}`,
      question: `${actor.username} asked to change how much ${project.name} does on its own to "${label}". Do you approve?`,
      context: "Changing the intervention policy is something the app never decides by itself. Approving applies the requested settings; rejecting leaves things as they are.",
      options: [
        { id: "approve", label: "Approve the change", description: "Apply the requested policy." },
        { id: "reject", label: "Reject", description: "Keep the current policy." }
      ],
      ruleId: "hard_stop:policy_change",
      link: basePath,
      action: { type: "policy_change", patch: { preset: change.preset, overrides: change.overrides }, requestedByUserId: actor.id }
    });
    setMeta({ applied: false, requested: true });
    redirect(`${basePath}?requested=1`);
  });
}

/** Saves how many execution sessions of the project may run at once. Administrators and power users of the project only. */
export async function saveParallelSessionsAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const basePath = `/projects/${encodeURIComponent(projectId)}/autonomy`;
  await runLoggedAction(logger, { route: "/projects/[projectId]/autonomy#saveParallelSessions", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    if (!canChangePolicy(actor, projectId)) {
      setMeta({ rejected: "forbidden" });
      redirect(`${basePath}?error=parallel_forbidden`);
    }
    const value = parseLimitInput(formData.get("maxParallelSessions"));
    if (!getProjectById(projectId) || value === undefined) {
      setMeta({ rejected: "invalid_limit" });
      redirect(`${basePath}?error=invalid_parallel`);
    }
    setProjectMaxParallelSessions(projectId, value);
    setMeta({ maxParallelSessions: value });
    redirect(`${basePath}?parallelSaved=1`);
  });
}
