import { EFFORT_LABELS, KNOWN_MODELS, OTHER_MODEL } from "@/lib/claude/models";
import { PLAYBOOK_EFFORTS } from "@/lib/types";
import type { ModelChoice } from "@/lib/types";

const label = "block text-xs uppercase tracking-wider text-accent";
const hint = "mt-1 block text-xs normal-case tracking-normal text-muted";

/** Model and effort of one role: the known models, any other full id, or nothing. Read back by `readModelFields`. */
export function ModelFields({ value }: { value: ModelChoice | undefined }) {
  const known = !value?.model || KNOWN_MODELS.some((entry) => entry.id === value.model);
  return (
    <>
      <label className={label}>
        Model
        <select name="model" defaultValue={known ? (value?.model ?? "") : OTHER_MODEL} className="rf-input mt-2">
          <option value="">Not set (Claude Code&apos;s own default)</option>
          {KNOWN_MODELS.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name} ({entry.note})
            </option>
          ))}
          <option value={OTHER_MODEL}>Another model (type its id)</option>
        </select>
      </label>
      <label className={label}>
        Other model id
        <input name="otherModel" defaultValue={known ? "" : value?.model} placeholder="claude-…" autoComplete="off" spellCheck={false} className="rf-input mt-2 font-mono" />
        <span className={hint}>Only with &quot;Another model&quot;.</span>
      </label>
      <label className={label}>
        Effort
        <select name="effort" defaultValue={value?.effort ?? ""} className="rf-input mt-2">
          <option value="">Not set (the model&apos;s own default)</option>
          {PLAYBOOK_EFFORTS.map((effort) => (
            <option key={effort} value={effort}>
              {EFFORT_LABELS[effort]}
            </option>
          ))}
        </select>
        <span className={hint}>More effort is more careful, slower and costs more.</span>
      </label>
    </>
  );
}
