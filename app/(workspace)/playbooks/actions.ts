"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireSessionUser, safeNextPath } from "@/lib/auth";
import { readModelFields } from "@/lib/claude/models";
import { errorCodes } from "@/lib/error-messages";
import { getLogger } from "@/lib/logging/logger";
import { getAttentionItem, getPlaybook, getPlaybookRun, hasProjectAccess, markReferenceExample, removeReferenceExample, listReferenceExamples, resolveAttentionItem } from "@/lib/mock-db";
import { rollUpNotices } from "@/lib/notices/rollup";
import { parseGradeForm, setHumanGrade } from "@/lib/playbooks/grading";
import { canAccessPlaybookProject, canManagePlaybooks } from "@/lib/playbooks/access";
import { parsePlaybookForm } from "@/lib/playbooks/form";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import {
  createPlaybookAndSchedule,
  deletePlaybookAndSchedule,
  restoreVersionAndSchedule,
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
  redirect(`${path}${path.includes("?") ? "&" : "?"}error=${encodeURIComponent(errorCodes(errors))}`);
}

export async function createPlaybookAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#create" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const input = parsePlaybookForm(formData);
    if (!canAccessPlaybookProject(actor, input.projectId)) {
      errorRedirect("/playbooks/new", ["You do not have access to that project."]);
    }
    const { problem } = readModelFields(formData);
    if (problem) {
      errorRedirect("/playbooks/new", [problem]);
    }
    const result = createPlaybookAndSchedule(input, { author: actor.id });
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
    const { problem } = readModelFields(formData);
    if (problem) {
      errorRedirect(`/playbooks/${playbook.id}`, [problem]);
    }
    const { projectId: _ignored, ...input } = parsePlaybookForm(formData);
    const note = String(formData.get("changeNote") || "").slice(0, 500);
    const result = updatePlaybookAndSchedule(playbook.id, input, { author: actor.id, note });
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
            : started.reason === "update_waiting"
              ? "The server is about to be updated, so no run starts now."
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
    // Any member of the item's project may acknowledge or dismiss it, and administrators may act on any project's item,
    // except `membersOnly` items: those need membership for every role.
    const actor = await requireSessionUser();
    setMeta({ userId: actor.id });
    const item = getAttentionItem(String(formData.get("itemId") || ""));
    if (!item || !(item.membersOnly ? hasProjectAccess(actor.id, item.projectId) : canAccessPlaybookProject(actor, item.projectId))) {
      redirect("/dashboard?error=access_denied");
    }
    resolveAttentionItem(item.id, status, actor.id);
    // A place is free: the next notice the rollup lists stands on its own.
    if (item.sourcePlaybookId) rollUpNotices(item.projectId, item.sourcePlaybookId, new Date());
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

/** The run's playbook must be one the actor can manage; returns both. */
function runForManager(actor: User, runId: string) {
  const run = runId ? getPlaybookRun(runId) : undefined;
  const playbook = run ? getPlaybook(run.playbookId) : undefined;
  if (!run || !playbook || !canAccessPlaybookProject(actor, playbook.projectId)) {
    redirect("/playbooks?error=not_found");
  }
  return { run, playbook };
}

export async function gradeRunAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#gradeRun" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const { run, playbook } = runForManager(actor, String(formData.get("runId") || ""));
    setMeta({ runId: run.id, playbookId: playbook.id, projectId: playbook.projectId });
    const result = setHumanGrade(run.id, actor.id, parseGradeForm(formData));
    if (!result.ok) {
      errorRedirect(`/playbooks/${playbook.id}?run=${run.id}`, result.errors);
    }
    redirect(`/playbooks/${playbook.id}?run=${run.id}&toast=graded`);
  });
}

export async function markReferenceExampleAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#markExample" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const { run, playbook } = runForManager(actor, String(formData.get("runId") || ""));
    setMeta({ runId: run.id, playbookId: playbook.id, projectId: playbook.projectId });
    const kind = String(formData.get("kind") || "");
    const note = String(formData.get("note") || "").trim();
    if ((kind !== "good" && kind !== "bad") || !note) {
      errorRedirect(`/playbooks/${playbook.id}?run=${run.id}`, ["Choose good or bad and say why in a short note."]);
    }
    if (run.status === "queued" || run.status === "running") {
      errorRedirect(`/playbooks/${playbook.id}?run=${run.id}`, ["Only finished runs can be reference examples."]);
    }
    markReferenceExample({ runId: run.id, kind, note, userId: actor.id });
    redirect(`/playbooks/${playbook.id}?run=${run.id}&toast=example_saved`);
  });
}

export async function removeReferenceExampleAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#removeExample" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const playbook = playbookForManager(actor, String(formData.get("playbookId") || ""));
    const exampleId = String(formData.get("exampleId") || "");
    // The example must belong to this (authorized) playbook.
    if (listReferenceExamples(playbook.id).some((example) => example.id === exampleId)) {
      removeReferenceExample(exampleId);
    }
    setMeta({ playbookId: playbook.id, projectId: playbook.projectId, exampleId });
    redirect(`/playbooks/${playbook.id}?toast=example_removed`);
  });
}

export async function restorePlaybookVersionAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/playbooks#restoreVersion" }, async (_log, setMeta) => {
    const actor = await requireManager();
    setMeta({ userId: actor.id });
    const playbook = playbookForManager(actor, String(formData.get("playbookId") || ""));
    const number = Number(formData.get("version"));
    setMeta({ playbookId: playbook.id, projectId: playbook.projectId, version: number });
    const result = Number.isInteger(number) ? restoreVersionAndSchedule(playbook.id, number, actor.id) : undefined;
    if (!result?.ok) {
      errorRedirect(`/playbooks/${playbook.id}`, result ? result.errors : ["That version does not exist."]);
    }
    redirect(`/playbooks/${playbook.id}?toast=restored`);
  });
}
