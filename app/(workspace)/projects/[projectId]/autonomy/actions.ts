"use server";

import { redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { runLoggedAction } from "@/lib/actions/run-action";
import { requestDecisionAgain } from "@/lib/autonomy/decisions";
import { parsePolicyForm } from "@/lib/autonomy/form";
import { applyPolicyChange, canChangePolicy } from "@/lib/autonomy/policy-store";
import { resolvePolicy } from "@/lib/autonomy/policy";
import { isolationMissing } from "@/lib/delegate/isolation";
import { offerToDelegate } from "@/lib/delegate/trial";
import { holdNewTasks, pauseDispatch, releaseNewTasks, resumeDispatch } from "@/lib/dispatch/pause";
import { getLogger } from "@/lib/logging/logger";
import { getProjectById, markDelegateQuestion, setDelegateTrial, setProjectMaxParallelSessions } from "@/lib/mock-db";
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
    // The same change may be asked for again after an earlier request was answered.
    requestDecisionAgain({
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

const PAUSE_INTENTS = ["pause", "resume", "hold", "release"] as const;

/**
 * Pause new work or resume it, and hold new tasks or release them (lib/dispatch/pause.ts). Administrators of the project
 * only, so nobody else lifts their pause or hold.
 */
export async function setDispatchPauseAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const basePath = `/projects/${encodeURIComponent(projectId)}/autonomy`;
  await runLoggedAction(logger, { route: "/projects/[projectId]/autonomy#setDispatchPause", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    if (actor.role !== "admin") {
      setMeta({ rejected: "forbidden" });
      redirect(`${basePath}?error=pause_forbidden`);
    }
    const intent = PAUSE_INTENTS.find((known) => known === formData.get("intent"));
    if (!getProjectById(projectId) || !intent) {
      setMeta({ rejected: "invalid_pause" });
      redirect(`${basePath}?error=invalid_pause`);
    }
    if (intent === "pause") {
      pauseDispatch(projectId, "Paused from the Autonomy page.", actor.id);
    } else if (intent === "resume") {
      resumeDispatch(projectId);
    } else if (intent === "hold") {
      holdNewTasks(projectId, "Set on the Autonomy page.", actor.id);
    } else {
      releaseNewTasks(projectId, actor.id);
    }
    setMeta({ intent });
    redirect(`${basePath}?pauseSaved=${intent}`);
  });
}

/**
 * Switches the assistant's trial on or off (lib/delegate): proposals only, there is nothing here that lets it answer.
 * Off by default because each proposal is a paid call. The store lets only a person start it, and the operator stop it.
 */
export async function setDelegateTrialAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const basePath = `/projects/${encodeURIComponent(projectId)}/autonomy`;
  await runLoggedAction(logger, { route: "/projects/[projectId]/autonomy#setDelegateTrial", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    if (!canChangePolicy(actor, projectId)) {
      setMeta({ rejected: "forbidden" });
      redirect(`${basePath}?error=trial_forbidden`);
    }
    const intent = formData.get("intent");
    if (!getProjectById(projectId) || (intent !== "on" && intent !== "off")) {
      setMeta({ rejected: "invalid_trial" });
      redirect(`${basePath}?error=invalid_trial`);
    }
    if (intent === "on" && isolationMissing().length) {
      setMeta({ rejected: "not_isolated" });
      redirect(`${basePath}?error=trial_not_isolated`);
    }
    if (!setDelegateTrial(projectId, intent === "on", actor.id).ok) {
      setMeta({ rejected: "account_kind" });
      redirect(`${basePath}?error=trial_forbidden`);
    }
    offerToDelegate(projectId);
    setMeta({ intent });
    redirect(`${basePath}?trialSaved=1`);
  });
}

/** Marks an answered question of the trial as one only a person decides, or removes the mark. The answer stays as it is. */
export async function markTrialQuestionAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const basePath = `/projects/${encodeURIComponent(projectId)}/autonomy`;
  await runLoggedAction(logger, { route: "/projects/[projectId]/autonomy#markTrialQuestion", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    const decisionId = String(formData.get("decisionId") || "");
    const intent = formData.get("intent");
    if (!canChangePolicy(actor, projectId) || (intent !== "mark" && intent !== "unmark") || !markDelegateQuestion(projectId, decisionId, intent === "mark", actor.id)) {
      setMeta({ rejected: "mark" });
      redirect(`${basePath}?error=trial_mark`);
    }
    setMeta({ decisionId, intent });
    redirect(`${basePath}?trialSaved=1`);
  });
}

/**
 * A person's "ask me now" about work that waits for their yes (decision 0066): one more question today, after the day's
 * question was answered. Only a person's account may; the check is `askMainDoorNow`'s own, not the page's.
 */
export async function askMainDoorNowAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const basePath = `/projects/${encodeURIComponent(projectId)}/autonomy`;
  await runLoggedAction(logger, { route: "/projects/[projectId]/autonomy#askMainDoorNow", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    // Loaded here: the daily question's module reads git and must not load with every action of the page.
    const { askMainDoorNow } = await import("@/lib/must-ask/main-door");
    const said = await askMainDoorNow(projectId, actor.id);
    setMeta({ said });
    redirect(`${basePath}?askedNow=${encodeURIComponent(said)}#ask-now`);
  });
}
