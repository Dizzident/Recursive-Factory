#!/usr/bin/env node
// The door to main (lib/must-ask/main-door.ts, decision 0062), asked by the host updater (scripts/host-updater.sh)
// before it installs a commit of main. Run INSIDE the running app container, read-only:
//
//   docker compose exec -T app node dist/host-update-door.js <projectId> <deployed commit> <candidate commit>
//
// It asks `mayGoToMain` about the whole change from the version the server runs (the updater's own record, written by
// the operator's account after a checked deploy, which agents cannot write) to the candidate. That judges more than a
// comparison with GitHub's main would (the candidate is on main already): every step since the running version must be a
// merge, revert or records commit the app made, and nothing on the owner's must-ask list in that change may lack a
// person's yes. Anything it cannot read or judge means no.
//
// Prints exactly one line first: "DOOR-ALLOWED <candidate>" (exit 0) or "DOOR-WAITS <candidate>" (exit 2), then the
// reasons, one per line. Exit 1, or any other output, means the door could not answer: the updater installs nothing.
// An older app that does not have this file cannot print the line, so it can never count as allowed.
// Bundled by scripts/build-agent-host.mjs. Agents never run it.
const { mayGoToMain } = await import("@/lib/must-ask/main-door");

const ID = /^[0-9a-f]{40}$/;
const print = (line) => process.stdout.write(`${line}\n`);

async function main() {
  const [projectId, deployed, candidate] = process.argv.slice(2);
  if (!/^p-[a-z0-9_-]+$/.test(projectId ?? "") || !ID.test(deployed ?? "") || !ID.test(candidate ?? "")) {
    process.stderr.write("usage: host-update-door.js <projectId> <deployed commit> <candidate commit>\n");
    return 1;
  }
  const verdict = await mayGoToMain({ projectId, commit: candidate, main: deployed });
  if (verdict.commit !== candidate) return 1;
  print(`${verdict.allowed ? "DOOR-ALLOWED" : "DOOR-WAITS"} ${candidate}`);
  for (const reason of verdict.reasons) print(`- ${reason.replace(/\s+/g, " ").slice(0, 300)}`);
  return verdict.allowed ? 0 : 2;
}

try {
  // The database module keeps the process alive otherwise.
  process.exit(await main());
} catch (error) {
  process.stderr.write(`host-update-door failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
