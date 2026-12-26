#!/usr/bin/env node
// What waits before main (decision 0062): for each project, or the one named, whether main may move to a commit of
// rf/integration (its tip when none is named), and every matter on the owner's must-ask list that has no person's yes.
// main is read from GitHub, as the daily question reads it. Run INSIDE the app container:
//
//   docker compose exec -T app node dist/main-door.js [projectId [commit]]
//
// Bundled by scripts/build-agent-host.mjs. It changes nothing and asks nothing. Exit code 0 = may go to main, 2 = waits
// (the output says why), 1 = the check itself failed. See docs/AGENT_HOST.md, "What waits before main". Agents never run it.
const { mayGoToMainNow } = await import("@/lib/must-ask/main-door");
const { getParentRepositoryByProjectId, listAllProjects } = await import("@/lib/mock-db");

const print = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const [projectId, commit] = process.argv.slice(2);
  const projects = listAllProjects().filter((project) => (projectId ? project.id === projectId : true) && getParentRepositoryByProjectId(project.id));
  if (!projects.length) {
    print(projectId ? `${projectId}: no such project with a repository.` : "No project has a repository.");
    return projectId ? 1 : 0;
  }
  let waits = false;
  for (const project of projects) {
    const verdict = await mayGoToMainNow(project.id, commit);
    const at = verdict.commit ? verdict.commit.slice(0, 12) : "no commit";
    print(`${project.id}: ${at}${verdict.main ? ` (main on GitHub: ${verdict.main.slice(0, 12)})` : ""}: ${verdict.allowed ? "may go to main." : "WAITS."}`);
    for (const reason of verdict.reasons) print(`  - ${reason}`);
    waits ||= !verdict.allowed;
  }
  return waits ? 2 : 0;
}

try {
  // The database module keeps the process alive otherwise.
  process.exit(await main());
} catch (error) {
  process.stderr.write(`main-door failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
