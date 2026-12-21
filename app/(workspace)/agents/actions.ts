"use server";

import { redirect } from "next/navigation";

import { runLoggedAction } from "@/lib/actions/run-action";
import { requireRole } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { createAgent, getAgentById, runAgentValidation, saveAgentVersionWithNote, updateAgentDraft } from "@/lib/mock-db";

const logger = getLogger("action.agents");
const AGENT_MANAGER_ROLES = ["power_user", "admin"] as const;

function parseTools(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function agentPath(agentId: string, query: string): string {
  return `/agents?agentId=${encodeURIComponent(agentId)}&${query}`;
}

export async function createAgentAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/agents#createAgent" }, async (_log, setMeta) => {
    const actor = await requireRole([...AGENT_MANAGER_ROLES]);
    setMeta({ userId: actor.id });

    const name = String(formData.get("name") || "").trim();
    const description = String(formData.get("description") || "").trim();
    const systemPrompt = String(formData.get("systemPrompt") || "").trim();
    const tools = parseTools(String(formData.get("tools") || ""));

    if (!name || !description || !systemPrompt || tools.length === 0) {
      redirect("/agents?modal=createAgentModal&error=invalid_create");
    }

    const agent = createAgent({ name, description, systemPrompt, tools });
    setMeta({ agentId: agent.id });
    redirect(agentPath(agent.id, "toast=created"));
  });
}

export async function saveDraftAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/agents#saveDraft" }, async (_log, setMeta) => {
    const actor = await requireRole([...AGENT_MANAGER_ROLES]);
    setMeta({ userId: actor.id });

    const agentId = String(formData.get("agentId") || "");
    const name = String(formData.get("name") || "").trim();
    const description = String(formData.get("description") || "").trim();
    const systemPrompt = String(formData.get("systemPrompt") || "").trim();
    const tools = parseTools(String(formData.get("tools") || ""));

    if (!agentId || !getAgentById(agentId) || !name || !description || !systemPrompt || tools.length === 0) {
      redirect(agentPath(agentId, "error=invalid_save"));
    }

    updateAgentDraft({ agentId, name, description, systemPrompt, tools });
    setMeta({ agentId });
    redirect(agentPath(agentId, "toast=draft_saved"));
  });
}

export async function saveVersionNoteAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/agents#saveVersionNote" }, async (_log, setMeta) => {
    const actor = await requireRole([...AGENT_MANAGER_ROLES]);
    setMeta({ userId: actor.id });

    const agentId = String(formData.get("agentId") || "");
    const note = String(formData.get("note") || "").trim();

    if (!agentId || !getAgentById(agentId) || !note) {
      redirect(agentPath(agentId, "modal=saveVersionNoteModal&error=missing_note"));
    }

    saveAgentVersionWithNote({ agentId, note });
    setMeta({ agentId });
    redirect(agentPath(agentId, "toast=version_saved"));
  });
}

export async function runTestSuiteAction(formData: FormData) {
  await runLoggedAction(logger, { route: "/agents#runTestSuite" }, async (_log, setMeta) => {
    const actor = await requireRole([...AGENT_MANAGER_ROLES]);
    setMeta({ userId: actor.id });

    const agentId = String(formData.get("agentId") || "");
    if (!agentId || !getAgentById(agentId)) {
      redirect("/agents?error=missing_agent");
    }

    const result = runAgentValidation(agentId);
    setMeta({ agentId, passed: result.ok });
    redirect(agentPath(agentId, `toast=${result.ok ? "test_passed" : "test_failed"}`));
  });
}
