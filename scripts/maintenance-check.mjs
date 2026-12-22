#!/usr/bin/env node
// Operator check after a deploy, run INSIDE the app container while no auto-update is running.
// Bundled by scripts/build-agent-host.mjs into dist/maintenance-check.js:
//
//   docker compose exec app node dist/maintenance-check.js [expected npm global prefix, default /usr/local]
//
// It runs the Claude auto-update job once, which is a real global npm install as root, with the same allow-listed
// environment the app gives it, and checks the npm global prefix before and after. It prints variable names only, never
// values. It does not open the database. Exit code 0 = every check passed. Agents never run it.
const expected = process.argv[2] ?? "/usr/local";

const { buildMaintenanceEnv, runAllowlistedCommand } = await import("@/lib/maintenance-command");
const { runClaudeAutoUpdateJob } = await import("@/lib/claude/auto-update-job");
const { capText, redactText } = await import("@/lib/playbooks/text");

const MAX_OUTPUT_CHARS = 4000;
let failed = false;

/** npm and proxies can print a URL with its password. */
const safe = (text) => capText(redactText(text.replace(/(\/\/)[^/\s"']*@/g, "$1[REDACTED]@")), MAX_OUTPUT_CHARS);
const print = (line) => process.stdout.write(`${line}\n`);

function check(name, ok, detail) {
  failed ||= !ok;
  print(`${ok ? "ok" : "FAILED"}: ${name}${detail ? `: ${safe(detail)}` : ""}`);
}

async function checkPrefix(when) {
  const result = await runAllowlistedCommand({ command: "npm", args: ["prefix", "-g"], timeoutMs: 30_000 });
  const prefix = result.stdout.trim();
  const ok = result.code === 0 && prefix === expected;
  check(`npm global prefix ${when} the update`, ok, ok ? prefix : `expected ${expected}, got ${prefix || result.stderr.trim() || `exit code ${result.code}`}`);
}

try {
  print(`Variables a maintenance command receives: ${Object.keys(buildMaintenanceEnv(process.env)).join(", ")}`);
  await checkPrefix("before");
  const job = await runClaudeAutoUpdateJob();
  print(safe(job.output ?? ""));
  check("Claude auto-update job", job.status === "success", job.error);
  await checkPrefix("after");
} catch (error) {
  check("maintenance check", false, error instanceof Error ? error.message : String(error));
}
process.exitCode = failed ? 1 : 0;
