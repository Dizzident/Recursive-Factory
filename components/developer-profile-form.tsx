"use client";

import { useActionState, useState } from "react";

import { PendingSubmitButton } from "@/components/pending-submit-button";
import type { ProfileFormState } from "@/lib/developer-profile";
import type { DeveloperProfileContent, DeveloperRuleCheck, DeveloperRuleMode, UnmatchedFileMode } from "@/lib/types";

interface RuleRow {
  key: number;
  text: string;
  mode: DeveloperRuleMode;
  check: "" | DeveloperRuleCheck;
}

interface LanguageRow {
  key: number;
  name: string;
  patterns: string;
  rules: RuleRow[];
}

type Options<T extends string> = Array<{ value: T; label: string }>;

const label = "block text-xs uppercase tracking-wider text-accent";
const danger = "border border-danger px-3 py-2 text-xs font-semibold uppercase tracking-wider text-danger hover:bg-danger hover:text-black";
const tones = {
  success: "border-success bg-success/10 text-success",
  warning: "border-warning bg-warning/10 text-warning",
  danger: "border-danger bg-danger/10 text-danger"
};

function toRows(content: DeveloperProfileContent | undefined): LanguageRow[] {
  let key = 0;
  return (content?.languages ?? []).map((language) => ({
    key: (key += 1),
    name: language.name,
    patterns: language.patterns.join(", "),
    rules: language.rules.map((rule) => ({ key: (key += 1), text: rule.text, mode: rule.mode, check: rule.check ?? "" }))
  }));
}

function Result({ state }: { state: ProfileFormState }) {
  if (state.status === "idle") return null;
  const tone = state.status === "error" ? state.tone : state.status === "saved" && !state.loosened.length ? "success" : "warning";
  const messages =
    state.status === "error"
      ? state.messages
      : state.status === "unchanged"
        ? ["Nothing was saved: the profile already is like this."]
        : [`Saved as version ${state.version}.`, ...(state.loosened.length ? ["This loosens the profile and is recorded in the activity list.", ...state.loosened] : [])];
  return (
    <div role={tone === "success" ? "status" : "alert"} className={`border px-3 py-2 text-sm ${tones[tone]}`}>
      {messages.map((message, index) => (
        <p key={index}>{message}</p>
      ))}
    </div>
  );
}

/** Edits a project's developer profile. What is typed stays when a save is refused. The server action checks who may save. */
export function DeveloperProfileForm({
  action,
  projectId,
  version,
  content,
  defaultUnmatched,
  ruleModes,
  unmatchedModes,
  checks
}: {
  action: (previous: ProfileFormState, formData: FormData) => Promise<ProfileFormState>;
  projectId: string;
  version: number;
  content?: DeveloperProfileContent;
  defaultUnmatched: UnmatchedFileMode;
  ruleModes: Options<DeveloperRuleMode>;
  unmatchedModes: Options<UnmatchedFileMode>;
  checks: Options<DeveloperRuleCheck>;
}) {
  const [state, formAction] = useActionState(action, { status: "idle" } as ProfileFormState);
  const [languages, setLanguages] = useState(() => toRows(content));
  const [unmatched, setUnmatched] = useState<UnmatchedFileMode>(content?.unmatched ?? defaultUnmatched);
  const [note, setNote] = useState("");
  const [nextKey, setNextKey] = useState(10_000);
  const takeKey = () => {
    setNextKey((key) => key + 1);
    return nextKey;
  };

  const edit = (key: number, patch: Partial<LanguageRow>) => setLanguages((rows) => rows.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const editRule = (language: LanguageRow, key: number, patch: Partial<RuleRow>) =>
    edit(language.key, { rules: language.rules.map((rule) => (rule.key === key ? { ...rule, ...patch } : rule)) });

  const submitted = JSON.stringify({
    unmatched,
    languages: languages.map((language) => ({
      name: language.name,
      patterns: language.patterns.split(/[,\s]+/).filter(Boolean),
      rules: language.rules.map((rule) => ({ text: rule.text, mode: rule.mode, ...(rule.check ? { check: rule.check } : {}) }))
    }))
  });

  return (
    // React resets a form after its action, which would put each dropdown back on its first option; the state is the value.
    <form action={formAction} onReset={(event) => event.preventDefault()} className="space-y-4">
      <Result state={state} />
      <input type="hidden" name="projectId" value={projectId} />
      {/* After a save the next one builds on the version just written. */}
      <input type="hidden" name="baseVersion" value={state.status === "saved" ? state.version : version} />
      <input type="hidden" name="content" value={submitted} />

      {languages.map((language, at) => (
        <fieldset key={language.key} className="space-y-3 border border-neutral-900 p-3">
          <legend className="px-1 text-xs uppercase tracking-wider text-muted">Language {at + 1}</legend>
          <div className="grid gap-3 md:grid-cols-2">
            <label className={label}>
              Name
              <input value={language.name} onChange={(event) => edit(language.key, { name: event.target.value })} className="rf-input mt-2" />
            </label>
            <label className={label}>
              File names (for example *.ts, Dockerfile)
              <input value={language.patterns} onChange={(event) => edit(language.key, { patterns: event.target.value })} className="rf-input mt-2" />
            </label>
          </div>
          {language.rules.map((rule, ruleAt) => (
            <div key={rule.key} className="grid gap-3 md:grid-cols-[1fr_10rem_10rem_auto] md:items-end">
              <label className={label}>
                Rule {ruleAt + 1}
                <input value={rule.text} onChange={(event) => editRule(language, rule.key, { text: event.target.value })} className="rf-input mt-2" />
              </label>
              <label className={label}>
                Mode
                <select value={rule.mode} onChange={(event) => editRule(language, rule.key, { mode: event.target.value as DeveloperRuleMode })} className="rf-input mt-2">
                  {ruleModes.map((mode) => (
                    <option key={mode.value} value={mode.value}>
                      {mode.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className={label}>
                Check
                <select value={rule.check} onChange={(event) => editRule(language, rule.key, { check: event.target.value as RuleRow["check"] })} className="rf-input mt-2">
                  <option value="">Not checked</option>
                  {checks.map((check) => (
                    <option key={check.value} value={check.value}>
                      {check.label}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" className={danger} onClick={() => edit(language.key, { rules: language.rules.filter((entry) => entry.key !== rule.key) })}>
                Remove Rule
              </button>
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="rf-button-secondary" onClick={() => edit(language.key, { rules: [...language.rules, { key: takeKey(), text: "", mode: "report", check: "" }] })}>
              Add Rule
            </button>
            <button type="button" className={danger} onClick={() => setLanguages((rows) => rows.filter((row) => row.key !== language.key))}>
              Remove Language
            </button>
          </div>
        </fieldset>
      ))}

      <button type="button" className="rf-button-secondary" onClick={() => setLanguages((rows) => [...rows, { key: takeKey(), name: "", patterns: "", rules: [] }])}>
        Add Language
      </button>

      <div className="grid gap-4 md:grid-cols-2">
        <label className={label}>
          Files that match no language
          <select value={unmatched} onChange={(event) => setUnmatched(event.target.value as UnmatchedFileMode)} className="rf-input mt-2">
            {unmatchedModes.map((mode) => (
              <option key={mode.value} value={mode.value}>
                {mode.label}
              </option>
            ))}
          </select>
        </label>
        <label className={label}>
          Change note
          <input name="note" value={note} maxLength={300} onChange={(event) => setNote(event.target.value)} className="rf-input mt-2" />
        </label>
      </div>

      <PendingSubmitButton pendingLabel="Saving…" className="rf-button-primary">
        Save Profile
      </PendingSubmitButton>
    </form>
  );
}
