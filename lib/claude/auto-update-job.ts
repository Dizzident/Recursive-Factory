import { runAllowlistedCommand } from "@/lib/maintenance-command";
import type { JobResult } from "@/lib/scheduler";

const DEFAULT_CLAUDE_NPM_PACKAGE = process.env.RF_CLAUDE_NPM_PACKAGE?.trim() || "@anthropic-ai/claude-code";
const COMMAND_TIMEOUT_MS = Number(process.env.RF_CLAUDE_UPDATE_TIMEOUT_MS || "900000");

export async function runClaudeAutoUpdateJob(): Promise<JobResult> {
  const packageName = DEFAULT_CLAUDE_NPM_PACKAGE;

  const before = await runAllowlistedCommand({
    command: "claude",
    args: ["--version"],
    timeoutMs: 30_000
  });

  const update = await runAllowlistedCommand({
    command: "npm",
    args: ["install", "-g", `${packageName}@latest`],
    timeoutMs: COMMAND_TIMEOUT_MS
  });

  const after = await runAllowlistedCommand({
    command: "claude",
    args: ["--version"],
    timeoutMs: 30_000
  });

  const output = [
    `before_version: ${before.stdout.trim() || before.stderr.trim() || "unknown"}`,
    `update_exit_code: ${update.code}`,
    update.stdout.trim(),
    update.stderr.trim(),
    `after_version: ${after.stdout.trim() || after.stderr.trim() || "unknown"}`
  ]
    .filter(Boolean)
    .join("\n");

  if (before.code !== 0 || update.code !== 0 || after.code !== 0) {
    return {
      status: "failed",
      output,
      error: "Claude auto-update command failed."
    };
  }

  return {
    status: "success",
    output
  };
}

