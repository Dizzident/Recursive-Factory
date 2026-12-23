"use server";

import { notFound, redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { runLoggedAction } from "@/lib/actions/run-action";
import { canChangePolicy } from "@/lib/autonomy/policy-store";
import { getDispatchController } from "@/lib/dispatch/controller";
import { getLogger } from "@/lib/logging/logger";
import { getProjectById, updateProjectSettings } from "@/lib/mock-db";
import { postOwnersChat } from "@/lib/owners-chat";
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

/** "Check the queue now": starts a dispatcher pass in the background. Administrators and the project's power users. */
export async function checkQueueNowAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  await runLoggedAction(logger, { route: "/projects/[projectId]#checkQueueNow", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    if (!getProjectById(projectId)) {
      notFound();
    }
    const projectPath = `/projects/${encodeURIComponent(projectId)}`;
    if (!canChangePolicy(actor, projectId)) {
      setMeta({ rejected: "forbidden" });
      redirect(`${projectPath}?error=check_queue_forbidden`);
    }
    getDispatchController().runNow(projectId);
    redirect(`${projectPath}?saved=queue_check`);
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

/** A project member's message to the owners. It is a person's input for the next owners' review, never an approval. */
export async function postOwnersChatAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  await runLoggedAction(logger, { route: "/projects/[projectId]#postOwnersChat", projectId }, async (_log, setMeta) => {
    // Membership for every role: administrators who are not members are refused.
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    if (!getProjectById(projectId)) {
      notFound();
    }
    const projectPath = `/projects/${encodeURIComponent(projectId)}`;
    const message = postOwnersChat({ projectId, authorType: "person", authorName: actor.username, userId: actor.id, text: String(formData.get("message") || "").slice(0, 3000) });
    if (!message) {
      redirect(`${projectPath}?error=chat_empty`);
    }
    setMeta({ messageId: message.id });
    redirect(`${projectPath}?saved=chat#owners-chat`);
  });
}
