#!/usr/bin/env node
// Mock Claude CLI for the agent host tests. Speaks the stream-json protocol the host uses.
//   MOCK_CLAUDE_LOG        file that receives one JSON line per start ({args}) and per received message ({stdin})
//   MOCK_CLAUDE_DELAY_MS   time a turn takes before its result (default 30)
//   MOCK_CLAUDE_COST       cost reported per turn (default 0.01)
// A message containing "SLOW:<ms>" makes the turn take that long; "STUCK" makes it last until it is interrupted.
// A --model with "no-such" in it is refused: the turn ends as the CLI reports an unknown model;
// with "settings-block", as it reports a model that settings rule out.
// A control_request interrupt ends the running turn with an error_during_execution result.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const resumeIndex = args.indexOf("--resume");
const sessionId = resumeIndex >= 0 ? args[resumeIndex + 1] : `mock-${process.pid}-${Date.now()}`;
const model = args.includes("--model") ? args[args.indexOf("--model") + 1] : undefined;
const delay = Number(process.env.MOCK_CLAUDE_DELAY_MS || "30");
const cost = Number(process.env.MOCK_CLAUDE_COST || "0.01");
let total = 0;
let pendingSlow = false;
let turnTimer;

function log(entry) {
  if (process.env.MOCK_CLAUDE_LOG) {
    appendFileSync(process.env.MOCK_CLAUDE_LOG, `${JSON.stringify(entry)}\n`);
  }
}
function out(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
function finishTurn(subtype = "success", text = "Done.") {
  total += cost;
  out({ type: "result", subtype, result: text, session_id: sessionId, total_cost_usd: total });
  pendingSlow = false;
}

log({ started: true, args, cwd: process.cwd() });
out({ type: "system", subtype: "init", session_id: sessionId, permission_mode: "default", ...(model ? { model: process.env.MOCK_CLAUDE_REPORTS ?? model } : {}) });

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.type === "control_request" && message.request?.subtype === "interrupt") {
    log({ interrupt: true });
    clearTimeout(turnTimer);
    if (pendingSlow) {
      finishTurn("error_during_execution", "Interrupted.");
    }
    return;
  }
  if (message.type !== "user") {
    log({ other: message });
    return;
  }
  const text = message.message?.content?.map((block) => block.text).join("\n") ?? "";
  log({ stdin: text });
  out({ type: "assistant", message: { content: [{ type: "text", text: `Working on: ${text.slice(0, 40)}` }] } });
  if (model?.includes("settings-block")) {
    out({ type: "result", subtype: "success", is_error: true, result: "This session's model cannot be used, and the session cannot run on another. You can check availableModels and modelOverrides in the session's settings, or ask your admin.", session_id: sessionId, total_cost_usd: 0 });
    return;
  }
  if (model?.includes("no-such")) {
    out({ type: "result", subtype: "success", is_error: true, result: `There's an issue with the selected model (${model}). It may not exist or you may not have access to it.`, session_id: sessionId, total_cost_usd: 0 });
    return;
  }
  const slow = text.match(/SLOW:(\d+)/);
  if (text.includes("STUCK")) {
    pendingSlow = true;
    return;
  }
  pendingSlow = true;
  turnTimer = setTimeout(() => finishTurn(), slow ? Number(slow[1]) : delay);
});
rl.on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
