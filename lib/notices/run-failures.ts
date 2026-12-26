/** What a playbook run that did not finish leaves: always its own notice, and for a refused login also the login notice. */
import { isLoginFailure, reportLoginFailure } from "@/lib/notices/checks";
import { noticeDigestLines } from "@/lib/notices/user-list";
import { raiseRunFailure } from "@/lib/playbooks/output";
import type { Playbook, PlaybookRun } from "@/lib/types";

export function raiseRunProblem(playbook: Playbook, run: PlaybookRun, message: string, failure: { code: string } | undefined, now: Date): void {
  if (failure && isLoginFailure(failure)) reportLoginFailure(playbook.projectId, now);
  // The failed digest still lists what only the user can do.
  const lines = playbook.category === "orchestrator" ? noticeDigestLines(playbook.projectId, now) : [];
  raiseRunFailure(playbook, run, lines.length ? `${message}\n\n${lines.join("\n")}` : message, now);
}
