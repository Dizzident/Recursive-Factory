#!/usr/bin/env node
// Operator step before going back to an earlier version of the app while a project holds new tasks. An earlier version
// does not know the "hold new tasks" switch and would start the whole queue. This writes the hold on each queued task,
// which every version understands. Run INSIDE the app container, right before the rollback:
//
//   docker compose exec -T app node dist/hold-for-rollback.js
//
// Bundled by scripts/build-agent-host.mjs. It starts nothing and prints ids and numbers only. Exit code 0 = go ahead,
// 2 = not yet (the output says why). See docs/AGENT_HOST.md, "Going back to an earlier version". Agents never run it.
const { holdTasksForRollback } = await import("@/lib/dispatch/pause");
const { rollbackQuestions } = await import("@/lib/dispatch/rollback-questions");
const { listAllProjects } = await import("@/lib/mock-db");

const print = (line) => process.stdout.write(`${line}\n`);

function main() {
  let ready = true;
  let found = false;
  for (const project of listAllProjects()) {
    const result = holdTasksForRollback(project.id);
    if (!result) continue;
    found = true;
    print(`${project.id}: ${result.held} queued task(s) held.`);
    if (result.missed) print(`${project.id}: NOT YET: ${result.missed} queued task(s) could not be held. Run this again.`);
    if (result.plansOpen) print(`${project.id}: NOT YET: ${result.plansOpen} task(s) have a plan that is still being written. Wait until it is done, then run this again.`);
    // Ids only. Answering one of these starts work on the earlier version, whatever hold the task carries.
    const { atFailureLimit, open } = rollbackQuestions(project.id);
    if (atFailureLimit.length) print(`${project.id}: ${atFailureLimit.length} held task(s) at the failure limit: ${atFailureLimit.join(", ")}. An earlier version asks "Work keeps failing" about each.`);
    if (open.length) print(`${project.id}: ${open.length} open question(s) about starting work: ${open.join(", ")}.`);
    if (atFailureLimit.length || open.length) print(`${project.id}: until the newer version is back, the operator account answers none of these questions. Approving one starts its tasks.`);
    ready &&= !result.missed && !result.plansOpen;
  }
  if (!found) print("No project holds new tasks, so no task was changed. An earlier version starts queued work as usual.");
  return ready ? 0 : 2;
}

try {
  // The database module keeps the process alive otherwise.
  process.exit(main());
} catch (error) {
  process.stderr.write(`hold-for-rollback failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
