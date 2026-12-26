/** The notice for a playbook run that did not finish. A missing Claude login is one condition, not one notice per playbook. */
import { getLogger } from "@/lib/logging/logger";
import { isLoginFailure, reportLoginFailure, RUN_FAILURE_PREFIX } from "@/lib/notices/checks";
import { joinNotice } from "@/lib/notices/store";
import { noticeDigestLines } from "@/lib/notices/user-list";
import { raiseRunFailure } from "@/lib/playbooks/output";
import type { Playbook, PlaybookRun } from "@/lib/types";

const logger = getLogger("notices");

export function raiseRunProblem(playbook: Playbook, run: PlaybookRun, message: string, failure: { code: string; reason: string } | undefined, now: Date): void {
  const orchestrator = playbook.category === "orchestrator";
  const login = failure && isLoginFailure(failure) ? reportLoginFailure(playbook.projectId, now) : undefined;
  if (login && !orchestrator) {
    joinNotice(
      login.id,
      { title: `${RUN_FAILURE_PREFIX}${playbook.name}`, detail: message, recommendation: "", severity: "warning" },
      { runId: run.id, playbookId: playbook.id, link: `/playbooks/${playbook.id}?run=${run.id}` },
      now,
      "skip"
    );
    logger.info("run failure counted on the login notice", { projectId: playbook.projectId, playbookId: playbook.id, runId: run.id, itemId: login.id });
    return;
  }
  // The failed digest still lists what only the user can do.
  const lines = orchestrator ? noticeDigestLines(playbook.projectId, now) : [];
  raiseRunFailure(playbook, run, lines.length ? `${message}\n\n${lines.join("\n")}` : message, now);
}
