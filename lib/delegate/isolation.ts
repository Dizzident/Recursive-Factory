/**
 * Keeps the trial's call apart from what the project's agents can write. They share the call's Unix user and its home, so
 * without the flags below a server, a hook, a setting or an instruction file they left would load into it. The flags are
 * added by the one-shot itself (lib/claude/one-shot.ts); this file only checks for them, and no call starts without all.
 */
import { chmodSync, chownSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { buildOneShotArgs } from "@/lib/claude/one-shot";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import { resolveUserHomeRoot } from "@/lib/runtime-paths";

/** What the trial asks of every call. Without a transcript, no agent of the project can read the proposal from a file. */
export const ISOLATED_CALL = { noTools: true, noSessionPersistence: true } as const;

/**
 * What the one-shot's arguments lack, empty when the call is isolated: no built-in tools, no MCP servers but the app's,
 * and none of the user, project and local sources, which hold settings, hooks and CLAUDE.md files.
 */
export function isolationMissing(args: readonly string[] = buildOneShotArgs(ISOLATED_CALL)): string[] {
  const isEmpty = (flag: string) => args.includes(flag) && args[args.indexOf(flag) + 1] === "";
  return [
    ...(isEmpty("--tools") ? [] : ['--tools ""']),
    ...(args.includes("--strict-mcp-config") ? [] : ["--strict-mcp-config"]),
    ...(isEmpty("--setting-sources") ? [] : ['--setting-sources ""'])
  ];
}

/**
 * Runs `work` in a new empty folder and removes it afterwards. It stands beside the project homes, a folder of the app's,
 * so no agent can put a file in a folder above it. Under root the project's user can enter it and not write to it.
 */
export async function inEmptyFolder<T>(projectId: string, work: (folder: string) => Promise<T>): Promise<T> {
  const identity = ensureProjectUnixIdentity(projectId);
  const folder = mkdtempSync(join(resolveUserHomeRoot(), "rf-delegate-"));
  try {
    if (process.getuid?.() === 0) chownSync(folder, 0, identity.gid);
    chmodSync(folder, 0o750);
    return await work(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
