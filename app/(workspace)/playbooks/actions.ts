"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser, safeNextPath } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { getAttentionItem, getPlaybook, resolveAttentionItem } from "@/lib/mock-db";
import { canAccessPlaybookProject, canManagePlaybooks } from "@/lib/playbooks/access";
import { parsePlaybookForm } from "@/lib/playbooks/form";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import {
  createPlaybookAndSchedule,
  deletePlaybookAndSchedule,
  togglePlaybookAndSchedule,
  updatePlaybookAndSchedule
} from "@/lib/playbooks/service";
import type { User } from "@/lib/types";

const logger = getLogger("action.playbooks");

/** Editing and running playbooks needs admin/power_user and access to the playbook's project. */
async function requireManager(): Promise<User> {
  const actor = await requireSessionUser();
  if (!canManagePlaybooks(actor)) {
    redirect("/dashboard?error=access_denied");
  }
  return actor;
}

function playbookForManager(actor: User, playbookId: string) {
  const playbook = playbookId ? getPlaybook(playbookId) : undefined;
  if (!playbook || !canAccessPlaybookProject(actor, playbook.projectId)) {
    redirect("/playbooks?error=not_found");
  }
  return playbook;
}

function errorRedirect(path: string, errors: string[]): never {
  redirect(`${path}${path.includes("?") ? "&" : "?"}error=${encodeURIComponent(errors.join(" ").slice(0, 300))}`);
}

export async function createPlaybookAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#create" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const input = parsePlaybookForm(formData);
    if (!canAccessPlaybookProject(actor, input.projectId)) {
      errorRedirect("/playbooks/new", ["You do not have access to that project."]);
    }
    const result = createPlaybookAndSchedule(input);
    if (!result.ok) {
      errorRedirect("/playbooks/new", result.errors);
    }
    setMeta({ playbookId: result.value.id, projectId: result.value.projectId });
    redirect(`/playbooks/${result.value.id}?toast=created`);
  });
}

export async function updatePlaybookAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#update" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const playbook = playbookForManager(actor, String(formData.get("playbookId") || ""));
    setMeta({ playbookId: playbook.id, projectId: playbook.projectId });
    const { projectId: _ignored, ...input } = parsePlaybookForm(formData);
    const result = updatePlaybookAndSchedule(playbook.id, input);
    if (!result?.ok) {
      errorRedirect(`/playbooks/${playbook.id}`, result ? result.errors : ["Playbook not found."]);
    }
    redirect(`/playbooks/${playbook.id}?toast=saved`);
  });
}

export async function togglePlaybookAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#toggle" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const playbook = playbookForManager(actor, String(formData.get("playbookId") || ""));
    const enabled = String(formData.get("enabled") || "") === "true";
    togglePlaybookAndSchedule(playbook.id, enabled);
    setMeta({ playbookId: playbook.id, projectId: playbook.projectId, enabled });
    redirect(safeNextPath(String(formData.get("returnTo") || "")) ?? "/playbooks");
  });
}

export async function runPlaybookAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#run" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const playbook = playbookForManager(actor, String(formData.get("playbookId") || ""));
    setMeta({ playbookId: playbook.id, projectId: playbook.projectId });
    const started = startPlaybookRun(playbook.id, { trigger: "manual", userId: actor.id, input: String(formData.get("input") || "") });
    if (!started.ok) {
      const message =
        started.reason === "already_running"
          ? "This playbook is already running."
          : started.reason === "input_required"
            ? "This playbook needs an input text."
            : "The playbook cannot run.";
      errorRedirect(`/playbooks/${playbook.id}`, [message]);
    }
    setMeta({ runId: started.run.id });
    redirect(`/playbooks/${playbook.id}?run=${started.run.id}&toast=started`);
  });
}

export async function deletePlaybookAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#delete" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const playbook = playbookForManager(actor, String(formData.get("playbookId") || ""));
    deletePlaybookAndSchedule(playbook.id);
    setMeta({ playbookId: playbook.id, projectId: playbook.projectId });
    redirect("/playbooks?toast=deleted");
  });
}

async function resolveAttention(formData: FormData, status: "acknowledged" | "dismissed", route: string) {
  await runLoggedAction(logger, { route }, async (_log, setMeta) => {
    // Any member of the item's project may acknowledge or dismiss it.
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id });
    const item = getAttentionItem(String(formData.get("itemId") || ""));
    if (!item || !canAccessPlaybookProject(actor, item.projectId)) {
      redirect("/dashboard?error=access_denied");
    }
    resolveAttentionItem(item.id, status, actor.id);
    setMeta({ itemId: item.id, projectId: item.projectId, status });
    redirect(safeNextPath(String(formData.get("returnTo") || "")) ?? "/dashboard");
  });
}

export async function acknowledgeAttentionAction(formData: FormData) {
  await resolveAttention(formData, "acknowledged", "/playbooks#acknowledge");
}

export async function dismissAttentionAction(formData: FormData) {
  await resolveAttention(formData, "dismissed", "/playbooks#dismiss");
}
