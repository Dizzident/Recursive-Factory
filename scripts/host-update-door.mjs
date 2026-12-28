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
// Prints exactly one line first: "DOOR-ALLOWED <candidate>" (exit 0), "DOOR-WAITS <candidate>" (exit 2, a person's
// answer is among what it waits for) or "DOOR-UNCHECKED <candidate>" (exit 3, it could not read or check all of it), then
// the reasons, one per line. Exit 1, or any other output, means the door could not answer: the updater installs nothing.
// An older app that does not have this file cannot print the line, so it can never count as allowed.
// Bundled by scripts/build-agent-host.mjs. Agents never run it.
// The answer alone goes to stdout, and its first line is the one the updater reads: the app's log lines, which its
// logger writes to the console, go to stderr instead (set before any app module loads; the updater drops stderr).
const answer = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const { mayGoToMain } = await import("@/lib/must-ask/main-door");
const { doorAnswer } = await import("@/lib/host-updater/door-answer");

async function main() {
  // What it prints, and the check that the answer is about the commit asked about: lib/host-updater/door-answer.ts.
  const { code, lines } = await doorAnswer(process.argv.slice(2), mayGoToMain);
  if (code === 1 && !lines.length) process.stderr.write("usage: host-update-door.js <projectId> <deployed commit> <candidate commit>, or the door answered about another commit\n");
  for (const line of lines) answer(`${line}\n`);
  return code;
}

try {
  // The database module keeps the process alive otherwise.
  process.exit(await main());
} catch (error) {
  process.stderr.write(`host-update-door failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
