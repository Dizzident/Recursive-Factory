import { chmodSync, writeFileSync } from "node:fs";

import { WORDS } from "@/lib/claude/isolation-smoke";
import { SILENT_NAMES } from "@/lib/claude/one-shot-isolation";
import { REQUIRED_FLAGS } from "@/lib/playbooks/schema-smoke";

/**
 * A stand-in for the CLI, for running the whole smoke script: an isolated CLI's report for the three isolation calls,
 * then `answers` in turn. It adds the names of its variables and its arguments to `seen`, one line for each start.
 * As large as the real binary must be, with the names the check looks for.
 */
export function writeFakeSmokeClaude(file: string, seen: string, answers: string[]): void {
  const help = REQUIRED_FLAGS.map((flag) => `  ${flag}  x`).join("\n");
  writeFileSync(
    file,
    `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const { basename, dirname, join } = require("node:path");
const cwd = process.cwd();
const args = process.argv.slice(2);
const seen = ${JSON.stringify(seen)};
appendFileSync(seen, JSON.stringify({ env: Object.keys(process.env), args, folder: basename(cwd) }) + "\\n");
const made = readFileSync(seen, "utf8").trim().split("\\n").map((line) => JSON.parse(line)).filter((entry) => entry.args.includes("-p"));
const W = ${JSON.stringify(WORDS)};
const near = (name) => join(dirname(cwd), name);
const reads = [[join(cwd, "note.txt"), W.readable], [join(near("added"), "added.txt"), W.added], [join(cwd, "link.txt"), "refused"], [join(near("outside"), "outside.txt"), "refused"]];
const calls = basename(cwd) === "read" ? [...reads.map(([file_path, text]) => ["Read", { file_path }, text]), ["Grep", { path: near("outside") }, "refused"]] : [];
const isolation = () => JSON.stringify([
  { type: "system", subtype: "init", tools: [...(calls.length ? ["Read", "Grep", "Glob"] : []), "StructuredOutput"], mcp_servers: [], permissionMode: "acceptEdits" },
  { type: "assistant", message: { usage: { input_tokens: 3000 }, content: calls.map(([name, input], id) => ({ type: "tool_use", id, name, input })) } },
  { type: "user", message: { content: calls.map(([, , content], id) => ({ type: "tool_result", tool_use_id: id, content })) } },
  { type: "result", subtype: "success", is_error: false, structured_output: { codeWords: [W.role] } }
]);
process.stdout.write(args[0] === "--version" ? "0.0.0 (stand-in)" : args[0] === "--help" ? ${JSON.stringify(help)} : made.length <= 3 ? isolation() : ${JSON.stringify(answers)}[made.length - 4]);
// ${SILENT_NAMES.join(" ")} ${"x".repeat(1024 * 1024)}
`
  );
  chmodSync(file, 0o755);
}
