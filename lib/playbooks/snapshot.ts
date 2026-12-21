import type { Playbook, PlaybookConfigSnapshot, PlaybookChange } from "@/lib/types";

/** The versioned part of a playbook: everything a human or the reviewer may tune. Name, project, agent and enabled are not versioned. */
export function snapshotPlaybook(playbook: Playbook | PlaybookConfigSnapshot): PlaybookConfigSnapshot {
  return {
    instructions: playbook.instructions,
    promptTemplate: playbook.promptTemplate,
    budget: { ...playbook.budget },
    trigger: playbook.trigger.kind === "cron" ? { kind: "cron", cron: playbook.trigger.cron } : { kind: "manual" },
    model: playbook.model || undefined,
    effort: playbook.effort || undefined,
    collectors: [...playbook.collectors],
    windowHours: playbook.windowHours,
    reviewTargets: playbook.reviewTargets ? structuredClone(playbook.reviewTargets) : undefined,
    includeReferenceExample: playbook.includeReferenceExample ? true : undefined
  };
}

function canonical(config: PlaybookConfigSnapshot): string {
  return JSON.stringify(snapshotPlaybook(config));
}

export function sameConfig(a: PlaybookConfigSnapshot, b: PlaybookConfigSnapshot): boolean {
  return canonical(a) === canonical(b);
}

/** Names of the configuration fields that differ, for change notes. */
export function changedConfigFields(before: PlaybookConfigSnapshot, after: PlaybookConfigSnapshot): string[] {
  const a = snapshotPlaybook(before);
  const b = snapshotPlaybook(after);
  const labels: Array<[keyof PlaybookConfigSnapshot, string]> = [
    ["instructions", "instructions"],
    ["promptTemplate", "prompt template"],
    ["budget", "budget"],
    ["trigger", "schedule"],
    ["model", "model"],
    ["effort", "effort"],
    ["collectors", "collectors"],
    ["windowHours", "window"],
    ["reviewTargets", "review targets"],
    ["includeReferenceExample", "reference example"]
  ];
  return labels.filter(([key]) => JSON.stringify(a[key]) !== JSON.stringify(b[key])).map(([, label]) => label);
}

/** Applies one proposed change to a configuration, returning a new snapshot. */
export function applyChangeToConfig(config: PlaybookConfigSnapshot, change: PlaybookChange): PlaybookConfigSnapshot {
  const next = snapshotPlaybook(config);
  switch (change.field) {
    case "promptTemplate":
    case "instructions":
      next[change.field] = change.value;
      break;
    case "budget":
      next.budget = { ...change.value };
      break;
    case "schedule":
      next.trigger = change.value.kind === "cron" ? { kind: "cron", cron: change.value.cron } : { kind: "manual" };
      break;
    case "model":
      next.model = change.value || undefined;
      break;
    case "effort":
      next.effort = change.value || undefined;
      break;
    case "collectors":
      next.collectors = [...change.value];
      break;
  }
  return next;
}

export interface LineDiffEntry {
  kind: "same" | "added" | "removed";
  text: string;
}

/** Line diff (LCS) of two texts; inputs are capped so a huge prompt cannot blow up the page. */
export function diffLines(before: string, after: string, maxLines = 400): LineDiffEntry[] {
  const a = before.split("\n").slice(0, maxLines);
  const b = after.split("\n").slice(0, maxLines);
  const table: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i][j] = a[i] === b[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  const out: LineDiffEntry[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i] });
      i += 1;
      j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      out.push({ kind: "removed", text: a[i] });
      i += 1;
    } else {
      out.push({ kind: "added", text: b[j] });
      j += 1;
    }
  }
  for (; i < a.length; i += 1) out.push({ kind: "removed", text: a[i] });
  for (; j < b.length; j += 1) out.push({ kind: "added", text: b[j] });
  return out;
}

export interface ConfigDiffEntry {
  field: string;
  /** Long text fields get a line diff, the rest a before/after string. */
  lines?: LineDiffEntry[];
  before?: string;
  after?: string;
}

function describe(value: unknown): string {
  return value === undefined || value === null || value === "" ? "(none)" : typeof value === "string" ? value : JSON.stringify(value);
}

/** Diff between two configurations: line diffs for the prompt fields, plain before/after for the rest. */
export function diffConfigs(before: PlaybookConfigSnapshot, after: PlaybookConfigSnapshot): ConfigDiffEntry[] {
  const a = snapshotPlaybook(before);
  const b = snapshotPlaybook(after);
  const entries: ConfigDiffEntry[] = [];
  for (const field of ["promptTemplate", "instructions"] as const) {
    if (a[field] !== b[field]) {
      entries.push({ field, lines: diffLines(a[field], b[field]) });
    }
  }
  for (const [key, label] of [
    ["budget", "budget"],
    ["trigger", "schedule"],
    ["model", "model"],
    ["effort", "effort"],
    ["collectors", "collectors"],
    ["windowHours", "window (hours)"],
    ["reviewTargets", "review targets"],
    ["includeReferenceExample", "include reference example"]
  ] as const) {
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) {
      entries.push({ field: label, before: describe(a[key]), after: describe(b[key]) });
    }
  }
  return entries;
}

/** Diff of one proposed change against the current configuration. */
export function diffForChange(config: PlaybookConfigSnapshot, change: PlaybookChange): ConfigDiffEntry[] {
  return diffConfigs(config, applyChangeToConfig(config, change));
}
