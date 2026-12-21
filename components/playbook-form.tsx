import { COLLECTOR_DESCRIPTIONS } from "@/lib/playbooks/collectors";
import { CATEGORY_LABELS, PLAYBOOK_CATEGORIES } from "@/lib/playbooks/form";
import { PLAYBOOK_COLLECTOR_IDS, PLAYBOOK_EFFORTS } from "@/lib/types";
import type { Agent, Playbook, Project } from "@/lib/types";

const DEFAULTS: Pick<Playbook, "category" | "trigger" | "collectors" | "windowHours" | "budget"> = {
  category: "monitoring",
  trigger: { kind: "manual" },
  collectors: ["app_logs"],
  windowHours: 24,
  budget: { maxBudgetUsd: 0.5, maxTurns: 10, timeoutMinutes: 10 }
};

const label = "block text-xs uppercase tracking-wider text-accent";

/** Create/edit form shared by /playbooks/new and /playbooks/[id]. Server actions do the authorization. */
export function PlaybookForm({
  action,
  playbook,
  projects,
  agents,
  submitLabel
}: {
  action: (formData: FormData) => Promise<void>;
  playbook?: Playbook;
  projects: Project[];
  agents: Agent[];
  submitLabel: string;
}) {
  const value = playbook ?? { ...DEFAULTS, projectId: projects[0]?.id ?? "", agentId: agents[0]?.id ?? "", name: "", description: "", instructions: "", promptTemplate: "", enabled: false };

  return (
    <form action={action} className="space-y-4">
      {playbook ? <input type="hidden" name="playbookId" value={playbook.id} /> : null}
      <div className="grid gap-4 md:grid-cols-2">
        <label className={label}>
          Name
          <input name="name" required defaultValue={value.name} className="rf-input mt-2" />
        </label>
        <label className={label}>
          Category
          <select name="category" defaultValue={value.category} className="rf-input mt-2">
            {PLAYBOOK_CATEGORIES.map((category) => (
              <option key={category} value={category}>
                {CATEGORY_LABELS[category]}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Project
          {playbook ? (
            <>
              <input type="hidden" name="projectId" value={playbook.projectId} />
              <input disabled value={projects.find((project) => project.id === playbook.projectId)?.name ?? playbook.projectId} className="rf-input mt-2" />
            </>
          ) : (
            <select name="projectId" defaultValue={value.projectId} className="rf-input mt-2">
              {projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          )}
        </label>
        <label className={label}>
          Agent (its system prompt is used)
          <select name="agentId" defaultValue={value.agentId} className="rf-input mt-2">
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.name}
              </option>
            ))}
          </select>
        </label>
      </div>

      <label className={label}>
        Description
        <input name="description" defaultValue={value.description} className="rf-input mt-2" />
      </label>

      <div className="grid gap-4 md:grid-cols-3">
        <label className={label}>
          Trigger
          <select name="triggerKind" defaultValue={value.trigger.kind} className="rf-input mt-2">
            <option value="manual">Manual only</option>
            <option value="cron">Schedule (cron, UTC)</option>
          </select>
        </label>
        <label className={label}>
          Cron expression (5 fields, UTC)
          <input name="cron" defaultValue={value.trigger.cron ?? ""} placeholder="0 7 * * *" className="rf-input mt-2 font-mono" />
        </label>
        <label className="flex items-end gap-2 pb-2 text-xs uppercase tracking-wider text-accent">
          <input type="checkbox" name="enabled" defaultChecked={value.enabled} /> Enabled
        </label>
      </div>

      <fieldset className="border border-neutral-900 p-3">
        <legend className="px-2 text-xs uppercase tracking-wider text-accent">Context collectors</legend>
        <p className="mb-2 text-xs text-muted">
          The application gathers this data itself, redacts it and puts it in the prompt as {"{{collector_id}}"}. Agents never read logs, the database or secrets directly.
        </p>
        <div className="grid gap-2 md:grid-cols-2">
          {PLAYBOOK_COLLECTOR_IDS.map((id) => (
            <label key={id} className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="collectors" value={id} defaultChecked={value.collectors.includes(id)} className="mt-1" />
              <span>
                <span className="font-mono text-accent">{id}</span>
                <span className="block text-xs text-muted">{COLLECTOR_DESCRIPTIONS[id]}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <label className={label}>
        Playbook instructions (appended to the agent&apos;s system prompt)
        <textarea name="instructions" rows={6} defaultValue={value.instructions} className="rf-input mt-2" />
      </label>
      <label className={label}>
        Prompt template (variables: {"{{now}} {{project_name}} {{window_hours}} {{input}}"} and one per collector)
        <textarea name="promptTemplate" rows={10} required defaultValue={value.promptTemplate} className="rf-input mt-2 font-mono text-xs" />
      </label>

      <div className="grid gap-4 md:grid-cols-4">
        <label className={label}>
          Max budget (USD)
          <input name="maxBudgetUsd" type="number" step="0.01" min="0.01" max="25" defaultValue={value.budget.maxBudgetUsd} className="rf-input mt-2" />
        </label>
        <label className={label}>
          Max turns
          <input name="maxTurns" type="number" min="1" max="100" defaultValue={value.budget.maxTurns} className="rf-input mt-2" />
        </label>
        <label className={label}>
          Timeout (minutes)
          <input name="timeoutMinutes" type="number" min="1" max="60" defaultValue={value.budget.timeoutMinutes} className="rf-input mt-2" />
        </label>
        <label className={label}>
          Data window (hours)
          <input name="windowHours" type="number" min="1" max="336" defaultValue={value.windowHours} className="rf-input mt-2" />
        </label>
        <label className={label}>
          Model (optional)
          <input name="model" defaultValue={playbook?.model ?? ""} placeholder="sonnet, haiku, …" className="rf-input mt-2" />
        </label>
        <label className={label}>
          Effort (optional)
          <select name="effort" defaultValue={playbook?.effort ?? ""} className="rf-input mt-2">
            <option value="">Default</option>
            {PLAYBOOK_EFFORTS.map((effort) => (
              <option key={effort} value={effort}>
                {effort}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-end gap-2 pb-2 text-xs uppercase tracking-wider text-accent md:col-span-2">
          <input type="checkbox" name="requiresInput" defaultChecked={playbook?.requiresInput ?? false} /> Asks for a free-text input when run ({"{{input}}"})
        </label>
        <label className="flex items-end gap-2 pb-2 text-xs uppercase tracking-wider text-accent md:col-span-2">
          <input type="checkbox" name="includeReferenceExample" defaultChecked={playbook?.includeReferenceExample ?? false} /> Include the best &quot;good&quot; reference example in the prompt ({"{{reference_example}}"}, max 3000 characters)
        </label>
      </div>

      <fieldset className="border border-neutral-900 p-3">
        <legend className="px-2 text-xs uppercase tracking-wider text-accent">Owner (owns documents in the repository)</legend>
        <label className="flex items-center gap-2 text-xs uppercase tracking-wider text-accent">
          <input type="checkbox" name="owner" defaultChecked={playbook?.owner ?? false} /> Owner playbook: can be asked questions and reviews changes in its area
        </label>
        <div className="mt-3 grid gap-4 md:grid-cols-2">
          <label className="block text-xs uppercase tracking-wider text-accent">
            Owned paths (one glob per line, e.g. docs/architecture/**)
            <textarea name="ownedPaths" rows={3} defaultValue={(playbook?.ownedPaths ?? []).join("\n")} className="rf-input mt-2" />
          </label>
          <label className="block text-xs uppercase tracking-wider text-accent">
            Review paths (changes here need this owner&apos;s review)
            <textarea name="reviewPaths" rows={3} defaultValue={(playbook?.reviewPaths ?? []).join("\n")} className="rf-input mt-2" />
          </label>
        </div>
      </fieldset>

      <fieldset className="border border-neutral-900 p-3">
        <legend className="px-2 text-xs uppercase tracking-wider text-accent">Review targets (playbooks with the playbook_review collector)</legend>
        <div className="grid gap-4 md:grid-cols-3">
          <label className={label}>
            Which playbooks
            <select name="reviewMode" defaultValue={playbook?.reviewTargets?.mode ?? ""} className="rf-input mt-2">
              <option value="">Not a reviewer</option>
              <option value="all">All playbooks of the project</option>
              <option value="category">One category</option>
              <option value="ids">A list of playbook ids</option>
            </select>
          </label>
          <label className={label}>
            Category
            <select name="reviewCategory" defaultValue={playbook?.reviewTargets?.mode === "category" ? playbook.reviewTargets.category : "devops"} className="rf-input mt-2">
              {PLAYBOOK_CATEGORIES.map((category) => (
                <option key={category} value={category}>
                  {CATEGORY_LABELS[category]}
                </option>
              ))}
            </select>
          </label>
          <label className={label}>
            Playbook ids (comma separated)
            <input name="reviewIds" defaultValue={playbook?.reviewTargets?.mode === "ids" ? playbook.reviewTargets.ids.join(", ") : ""} className="rf-input mt-2 font-mono" />
          </label>
        </div>
      </fieldset>

      {playbook ? (
        <label className={label}>
          Change note (recorded with the new version if you change prompt, instructions, budget, schedule, model, effort or collectors)
          <input name="changeNote" maxLength={500} className="rf-input mt-2" placeholder="Why this change?" />
        </label>
      ) : null}

      <button type="submit" className="rf-button-primary">
        {submitLabel}
      </button>
    </form>
  );
}
