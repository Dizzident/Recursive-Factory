import { getPlaybookRun, listReferenceExamples } from "@/lib/mock-db";
import { findingLevel } from "@/lib/playbooks/filing-cap";
import { capText, redactText } from "@/lib/playbooks/text";
import type { PlaybookRun, ReferenceExample } from "@/lib/types";

export const REFERENCE_EXAMPLE_MAX_CHARS = 3000;

/** The best "good" example: highest overall grade first, then newest. Examples whose run is gone are ignored. */
export function bestGoodExample(playbookId: string): { example: ReferenceExample; run: PlaybookRun } | undefined {
  const candidates = listReferenceExamples(playbookId)
    .filter((example) => example.kind === "good")
    .flatMap((example) => {
      const run = getPlaybookRun(example.runId);
      return run?.report ? [{ example, run }] : [];
    });
  // listReferenceExamples is newest first and Array.sort is stable, so equal grades keep the newest first.
  return candidates.sort((a, b) => (b.run.grade?.overall ?? 0) - (a.run.grade?.overall ?? 0))[0];
}

/** A run's report rendered as a sample of the expected output; redacted and capped. */
export function renderReferenceExample(run: PlaybookRun, note: string): string {
  const report = run.report;
  if (!report) {
    return "";
  }
  const lines = [`Summary: ${report.summary}`, `Health: ${report.health}`];
  for (const finding of report.findings.slice(0, 5)) {
    lines.push(`- [${findingLevel(finding)}/${finding.kind}] ${finding.title}: ${finding.detail}${finding.recommendation ? ` Recommendation: ${finding.recommendation}` : ""}`);
  }
  if (note) {
    lines.push(`Why this was good: ${note}`);
  }
  return capText(redactText(lines.join("\n")), REFERENCE_EXAMPLE_MAX_CHARS, "reference example");
}

export function referenceExampleText(playbookId: string): string | undefined {
  const best = bestGoodExample(playbookId);
  return best ? renderReferenceExample(best.run, best.example.note) || undefined : undefined;
}
