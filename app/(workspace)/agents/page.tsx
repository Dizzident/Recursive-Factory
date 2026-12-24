
import { FeedbackSlot } from "@/components/feedback-slot";
import { Dialog } from "@/components/dialog";
import { requireRole } from "@/lib/auth";
import { getAgentById, listAgents, listAgentVersionNotes } from "@/lib/mock-db";
import { createAgentAction, saveDraftAction, saveVersionNoteAction, runTestSuiteAction } from "./actions";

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
          <h1 className="text-2xl font-bold uppercase tracking-wider">Agent Management</h1>
          <p className="text-sm text-muted">Create, edit, validate, and version AI agent definitions.</p>
        </div>
        <a href="/agents?modal=createAgentModal" className="rf-button-primary">
          Create New Agent
        </a>
      </div>

      {params.toast === "created" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Agent created.</p>
      ) : null}
      {params.toast === "draft_saved" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Draft saved.</p>
      ) : null}
      {params.toast === "version_saved" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Agent version updated.</p>
      ) : null}
      {params.toast === "test_passed" ? (
        <p className="border border-success bg-success/10 px-3 py-2 text-sm text-success">Validation passed.</p>
      ) : null}
      {params.toast === "test_failed" ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">Validation failed.</p>
      ) : null}
      {params.error ? (
        <p className="border border-danger bg-danger/10 px-3 py-2 text-sm text-danger">Please check required fields and retry.</p>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[1fr_2fr]">
        <aside className="rf-panel p-4">
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wider text-accent">Agents</h2>
          <ul className="space-y-2">
            {agents.map((agent) => (
              <li key={agent.id}>
                <a
                  href={`/agents?agentId=${agent.id}`}
                  className={`block border px-3 py-2 text-sm ${
                    selectedAgent?.id === agent.id ? "border-accent bg-black text-accent" : "border-neutral-900 bg-black hover:border-accent"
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

        <div className="rf-panel p-6">
          {!selectedAgent ? (
            <p className="text-sm text-muted">No agents available.</p>
          ) : (
            <form action={saveDraftAction} className="space-y-4">
              <input type="hidden" name="agentId" value={selectedAgent.id} />
              <label className="block text-xs uppercase tracking-wider text-accent">
                Agent Name
                <input name="name" defaultValue={selectedAgent.name} className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Description
                <input
                  name="description"
                  defaultValue={selectedAgent.description}
                  className="rf-input mt-2"
                />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                System Prompt
                <textarea
                  name="systemPrompt"
                  rows={8}
                  defaultValue={selectedAgent.systemPrompt}
                  className="rf-input mt-2"
                />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Tools/Capabilities (comma separated)
                <input
                  name="tools"
                  defaultValue={selectedAgent.tools.join(", ")}
                  className="rf-input mt-2"
                />
              </label>

              <div className="flex flex-wrap gap-2">
                <button type="submit" className="rf-button-primary">
                  Save Changes
                </button>
                <a
                  href={`/agents?agentId=${selectedAgent.id}&modal=saveVersionNoteModal`}
                  className="rf-button-secondary"
                >
                  Save Version Note
                </a>
                <button
                  type="submit"
                  formAction={runTestSuiteAction}
                  className="rf-button-secondary"
                >
                  Run Test Suite
                </button>
              </div>

              <div>
                <h3 className="mb-2 text-sm font-semibold uppercase text-muted">Version History</h3>
                <ul className="space-y-2 text-sm">
                  {versionNotes.map((note) => (
                    <li key={note.id} className="border border-neutral-900 bg-black px-3 py-2">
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

      <FeedbackSlot subjectType="page" subjectId="/agents" pagePath="/agents" />

      {params.modal === "createAgentModal" ? (
        <Dialog
          labelledBy="create-agent-title"
          closeHref="/agents"
          className="fixed inset-0 z-20 flex items-center justify-center bg-black/80 p-4"
        >
          <div className="rf-panel rf-clip w-full max-w-xl p-6">
            <h3 id="create-agent-title" className="text-lg font-semibold">Create Agent</h3>
            <form action={createAgentAction} className="mt-4 space-y-4">
              <label className="block text-xs uppercase tracking-wider text-accent">
                Agent Name
                <input name="name" required className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Description
                <input name="description" required className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                System Prompt
                <textarea name="systemPrompt" required rows={6} className="rf-input mt-2" />
              </label>
              <label className="block text-xs uppercase tracking-wider text-accent">
                Tools/Capabilities
                <input
                  name="tools"
                  placeholder="filesystem, git, tests"
                  required
                  className="rf-input mt-2"
                />
              </label>
              <div className="flex justify-end gap-2">
                <a href="/agents" className="rf-button-secondary">
                  Cancel
                </a>
                <button type="submit" className="rf-button-primary">
                  Create
                </button>
              </div>
            </form>
          </div>
        </Dialog>
      ) : null}

      {params.modal === "saveVersionNoteModal" && selectedAgent ? (
        <Dialog
          labelledBy="version-note-title"
          closeHref={`/agents?agentId=${selectedAgent.id}`}
          className="fixed inset-0 z-20 flex items-center justify-center bg-black/80 p-4"
        >
          <div className="rf-panel rf-clip w-full max-w-lg p-6">
            <h3 id="version-note-title" className="text-lg font-semibold">Save Version Note</h3>
            <form action={saveVersionNoteAction} className="mt-4 space-y-4">
              <input type="hidden" name="agentId" value={selectedAgent.id} />
              <label className="block text-xs uppercase tracking-wider text-accent">
                Version Note / Changelog
                <textarea name="note" rows={4} required className="rf-input mt-2" />
              </label>
              <div className="flex justify-end gap-2">
                <a href={`/agents?agentId=${selectedAgent.id}`} className="rf-button-secondary">
                  Cancel
                </a>
                <button type="submit" className="rf-button-primary">
                  Save
                </button>
              </div>
            </form>
          </div>
        </Dialog>
      ) : null}
    </section>
  );
}
