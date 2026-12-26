#!/usr/bin/env node
// Operator step: records a commit of rf/integration that the operator made or checked by hand, so that the app may move
// the default branch over it (docs/decisions/0061-unattended-updates.md, lib/auto-update/main-move.ts). The app moves
// the default branch only over merges it recorded itself and commits recorded here. Run INSIDE the app container:
//
//   docker compose exec -T app node dist/record-main-commit.js <projectId> <40-character commit> "<why>"
//
// Bundled by scripts/build-agent-host.mjs. It changes nothing on GitHub and prints the commit and the time only. Agents
// never run it: sessions cannot reach the app container.
const { recordOperatorCommit } = await import("@/lib/auto-update/main-move");
const { getProjectById } = await import("@/lib/mock-db");

function main([projectId, commit, ...why]) {
  if (!projectId || !commit || !why.length) {
    process.stderr.write("usage: record-main-commit.js <projectId> <40-character commit> <why>\n");
    return 64;
  }
  if (!getProjectById(projectId)) {
    process.stderr.write(`no project ${projectId}\n`);
    return 1;
  }
  const entry = recordOperatorCommit(projectId, commit, why.join(" "));
  process.stdout.write(`${projectId}: recorded ${entry.commit} at ${entry.at}.\n`);
  return 0;
}

try {
  // The database module keeps the process alive otherwise.
  process.exit(main(process.argv.slice(2)));
} catch (error) {
  process.stderr.write(`record-main-commit failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
