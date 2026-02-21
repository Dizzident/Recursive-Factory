import { redirect } from "next/navigation";

import { requireRole } from "@/lib/auth";
import {
  createAgent,
  getAgentById,
  listAgents,
  listAgentVersionNotes,
  runAgentValidation,
  saveAgentVersionWithNote,
  updateAgentDraft
} from "@/lib/mock-db";

function parseTools(raw: string): string[] {
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

async function createAgentAction(formData: FormData) {
  "use server";

  const name = String(formData.get("name") || "").trim();
  const description = String(formData.get("description") || "").trim();
  const systemPrompt = String(formData.get("systemPrompt") || "").trim();
  const tools = parseTools(String(formData.get("tools") || ""));

  if (!name || !description || !systemPrompt || tools.length === 0) {
    redirect("/agents?modal=createAgentModal&error=invalid_create");
  }

  const agent = createAgent({ name, description, systemPrompt, tools });
  redirect(`/agents?agentId=${agent.id}&toast=created`);
}

async function saveDraftAction(formData: FormData) {
  "use server";

  const agentId = String(formData.get("agentId") || "");
  const name = String(formData.get("name") || "").trim();
  const description = String(formData.get("description") || "").trim();
  const systemPrompt = String(formData.get("systemPrompt") || "").trim();
  const tools = parseTools(String(formData.get("tools") || ""));

  if (!agentId || !name || !description || !systemPrompt || tools.length === 0) {
    redirect(`/agents?agentId=${agentId}&error=invalid_save`);
  }

  updateAgentDraft({ agentId, name, description, systemPrompt, tools });
  redirect(`/agents?agentId=${agentId}&toast=draft_saved`);
}

async function saveVersionNoteAction(formData: FormData) {
  "use server";

  const agentId = String(formData.get("agentId") || "");
  const note = String(formData.get("note") || "").trim();

  if (!agentId || !note) {
    redirect(`/agents?agentId=${agentId}&modal=saveVersionNoteModal&error=missing_note`);
  }

  saveAgentVersionWithNote({ agentId, note });
  redirect(`/agents?agentId=${agentId}&toast=version_saved`);
}

async function runTestSuiteAction(formData: FormData) {
  "use server";

  const agentId = String(formData.get("agentId") || "");
  if (!agentId) {
    redirect("/agents?error=missing_agent");
  }

  const result = runAgentValidation(agentId);
  redirect(`/agents?agentId=${agentId}&toast=${result.ok ? "test_passed" : "test_failed"}`);
}

export default async function AgentsPage({
  searchParams
}: {
  searchParams: Promise<{
    agentId?: string;
    modal?: "createAgentModal" | "saveVersionNoteModal";
    toast?: string;
    error?: string;
  }>;
}) {
  await requireRole(["power_user", "admin"]);

  const params = await searchParams;
  const agents = listAgents();
  const selectedAgent = params.agentId ? getAgentById(params.agentId) : agents[0];
  const versionNotes = selectedAgent ? listAgentVersionNotes(selectedAgent.id) : [];

  return (
    <section className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">Agent Management</h1>
          <p className="text-sm text-muted">Create, edit, validate, and version AI agent definitions.</p>
        </div>
        <a href="/agents?modal=createAgentModal" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">
          Create New Agent
        </a>
      </div>

      {params.toast === "created" ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">Agent created.</p>
      ) : null}
      {params.toast === "draft_saved" ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">Draft saved.</p>
      ) : null}
      {params.toast === "version_saved" ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">Agent version updated.</p>
      ) : null}
      {params.toast === "test_passed" ? (
        <p className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-700">Validation passed.</p>
      ) : null}
      {params.toast === "test_failed" ? (
        <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">Validation failed.</p>
      ) : null}
      {params.error ? (
        <p className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">Please check required fields and retry.</p>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[1fr,2fr]">
        <aside className="rounded-xl border border-slate-200 bg-panel p-4">
          <h2 className="mb-3 text-sm font-semibold uppercase text-muted">Agents</h2>
          <ul className="space-y-2">
            {agents.map((agent) => (
              <li key={agent.id}>
                <a
                  href={`/agents?agentId=${agent.id}`}
                  className={`block rounded-md px-3 py-2 text-sm ${
                    selectedAgent?.id === agent.id ? "bg-cyan-50 text-accent" : "bg-slate-50 hover:bg-slate-100"
                  }`}
                >
                  <p className="font-medium">{agent.name}</p>
                  <p className="text-xs text-muted">
                    v{agent.version} {agent.draft ? "• Draft" : "• Active"}
                  </p>
                </a>
              </li>
            ))}
          </ul>
        </aside>

        <div className="rounded-xl border border-slate-200 bg-panel p-6">
          {!selectedAgent ? (
            <p className="text-sm text-muted">No agents available.</p>
          ) : (
            <form action={saveDraftAction} className="space-y-4">
              <input type="hidden" name="agentId" value={selectedAgent.id} />
              <label className="block text-sm font-medium">
                Agent Name
                <input name="name" defaultValue={selectedAgent.name} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="block text-sm font-medium">
                Description
                <input
                  name="description"
                  defaultValue={selectedAgent.description}
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
                />
              </label>
              <label className="block text-sm font-medium">
                System Prompt
                <textarea
                  name="systemPrompt"
                  rows={8}
                  defaultValue={selectedAgent.systemPrompt}
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
                />
              </label>
              <label className="block text-sm font-medium">
                Tools/Capabilities (comma separated)
                <input
                  name="tools"
                  defaultValue={selectedAgent.tools.join(", ")}
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
                />
              </label>

              <div className="flex flex-wrap gap-2">
                <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">
                  Save Changes
                </button>
                <a
                  href={`/agents?agentId=${selectedAgent.id}&modal=saveVersionNoteModal`}
                  className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50"
                >
                  Save Version Note
                </a>
                <button
                  type="submit"
                  formAction={runTestSuiteAction}
                  className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50"
                >
                  Run Test Suite
                </button>
              </div>

              <div>
                <h3 className="mb-2 text-sm font-semibold uppercase text-muted">Version History</h3>
                <ul className="space-y-2 text-sm">
                  {versionNotes.map((note) => (
                    <li key={note.id} className="rounded-md bg-slate-50 px-3 py-2">
                      <p className="font-medium">v{note.version}</p>
                      <p>{note.note}</p>
                    </li>
                  ))}
                </ul>
              </div>
            </form>
          )}
        </div>
      </div>

      {params.modal === "createAgentModal" ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-xl rounded-xl bg-panel p-6 shadow-lg">
            <h3 className="text-lg font-semibold">Create Agent</h3>
            <form action={createAgentAction} className="mt-4 space-y-4">
              <label className="block text-sm font-medium">
                Agent Name
                <input name="name" required className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="block text-sm font-medium">
                Description
                <input name="description" required className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="block text-sm font-medium">
                System Prompt
                <textarea name="systemPrompt" required rows={6} className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <label className="block text-sm font-medium">
                Tools/Capabilities
                <input
                  name="tools"
                  placeholder="filesystem, git, tests"
                  required
                  className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
                />
              </label>
              <div className="flex justify-end gap-2">
                <a href="/agents" className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50">
                  Cancel
                </a>
                <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">
                  Create
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {params.modal === "saveVersionNoteModal" && selectedAgent ? (
        <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-lg rounded-xl bg-panel p-6 shadow-lg">
            <h3 className="text-lg font-semibold">Save Version Note</h3>
            <form action={saveVersionNoteAction} className="mt-4 space-y-4">
              <input type="hidden" name="agentId" value={selectedAgent.id} />
              <label className="block text-sm font-medium">
                Version Note / Changelog
                <textarea name="note" rows={4} required className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2" />
              </label>
              <div className="flex justify-end gap-2">
                <a href={`/agents?agentId=${selectedAgent.id}`} className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50">
                  Cancel
                </a>
                <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white">
                  Save
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}
    </section>
  );
}
