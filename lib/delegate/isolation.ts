/**
 * Keeps the trial's call apart from what the project's agents can write. They share the call's Unix user and its home, so
 * a server, a hook, a setting or an instruction file they left could load into it. The one-shot itself does the isolating
 * (lib/claude/one-shot.ts); this file asks it what that takes and lets no call start that lacks a part of it.
 */
import { spawn } from "node:child_process";
import { chmodSync, chownSync, lstatSync, mkdtempSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";

import { buildOneShotArgs, isolationOf } from "@/lib/claude/one-shot";
import type { ClaudeOneShotDeps } from "@/lib/claude/one-shot";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { setDelegateIsolationCheck } from "@/lib/mock-db";
import { ensureProjectUnixIdentity, resolveProjectUnixIdentity } from "@/lib/project-user-runtime";
import { resolveUserHomeRoot } from "@/lib/runtime-paths";

const logger = getLogger("delegate.isolation");

/** What the trial asks of every call. Without a transcript, no agent of the project can read the proposal from a file. */
export const ISOLATED_CALL = { noTools: true, noSessionPersistence: true } as const;

type Spawn = NonNullable<ClaudeOneShotDeps["spawnImpl"]>;

/** What `isolationOf` of the one-shot says cuts such a call off. The list stays there, so it cannot drift. */
type Isolation = ReturnType<typeof isolationOf>;

/** The other arguments a call of the trial may hold. A flag that is not here could add a folder, a tool or a setting. */
const OWN_FLAGS = new Set(["-p", "--output-format", "--max-turns", "--append-system-prompt", "--json-schema", "--max-budget-usd", "--model", "--effort", "--no-session-persistence"]);

/** What a call lacks to be isolated, empty when nothing. Without `real` it judges the call the trial would make. */
export function isolationMissing(real?: { projectId: string; args: readonly string[]; env: NodeJS.ProcessEnv }): string[] {
  const isolation = isolationOf(ISOLATED_CALL);
  if (!isolation.args.length) return ["isolation by the one-shot"];
  const args = real?.args ?? buildOneShotArgs(ISOLATED_CALL);
  const at = args.findIndex((_, start) => isolation.args.every((value, index) => args[start + index] === value));
  const others = at < 0 ? [] : [...args.slice(0, at), ...args.slice(at + isolation.args.length)];
  return [
    ...(at < 0 ? ["an argument"] : []),
    ...(args.some((arg, index) => arg === "--tools" && args[index + 1] === "") ? [] : ['--tools ""']),
    ...(others.some((arg) => arg.startsWith("-") && !OWN_FLAGS.has(arg)) ? ["a list of arguments without an unknown one"] : []),
    ...(args.includes("--no-session-persistence") ? [] : ["--no-session-persistence"]),
    ...(isolation.privateHome ? [] : ["a private home"]),
    ...(real ? environmentMissing(real.projectId, real.env, isolation) : [])
  ];
}

setDelegateIsolationCheck(() => isolationMissing());

/** The one-shot does not vouch for what HOME and CLAUDE_CONFIG_DIR point to, so that is looked at here. */
function environmentMissing(projectId: string, env: NodeJS.ProcessEnv, isolation: Isolation): string[] {
  const inside = (folder: string, path: string) => !relative(folder, path).startsWith("..");
  const { HOME: home, CLAUDE_CONFIG_DIR: config } = env;
  return [
    ...(Object.entries(isolation.env).every(([name, value]) => env[name] === value) ? [] : ["a variable"]),
    ...(home && !inside(resolveProjectUnixIdentity(projectId).homeDir, home) ? [] : ["a home that is not the project's"]),
    ...(home && isEmptyFolder(home) ? [] : ["a home that is new and empty"]),
    // The CLI prefers this folder to the one in HOME.
    ...(!config || (home && inside(home, config)) ? [] : ["a settings folder in the private home"])
  ];
}

function isEmptyFolder(path: string): boolean {
  try {
    return readdirSync(path).length === 0;
  } catch {
    return false;
  }
}

/** One call's process: refuses to start one that is not isolated, and knows whether it started and when it has ended. */
export interface CallWatch {
  spawnImpl: Spawn;
  started: boolean;
  refused: boolean;
  /** Settles once the process has ended. After a timeout that is later than the one-shot's result. */
  ended: Promise<void>;
}

export function watchCall(projectId: string): CallWatch {
  let end = () => {};
  const watch: CallWatch = {
    started: false,
    refused: false,
    ended: new Promise((resolve) => (end = resolve)),
    spawnImpl(command, args, options) {
      const missing = isolationMissing({ projectId, args, env: options.env });
      if (missing.length) {
        watch.refused = true;
        throw new Error(`the call lacks ${missing.join(", ")}`);
      }
      const child = (spawn as Spawn)(command, args, options);
      watch.started = child.pid !== undefined;
      child.once("exit", end);
      return child;
    }
  };
  return watch;
}

/**
 * A new empty folder for one call to run in. It stands beside the project homes, a folder of the app's, so no agent can put
 * a file in a folder above it. Under root the project's user can enter it and not write to it.
 */
export function makeEmptyFolder(projectId: string): { path: string; remove: () => void } {
  const identity = ensureProjectUnixIdentity(projectId);
  const path = mkdtempSync(join(resolveUserHomeRoot(), "rf-delegate-"));
  if (process.getuid?.() === 0) chownSync(path, 0, identity.gid);
  chmodSync(path, 0o750);
  return { path, remove: () => rmSync(path, { recursive: true, force: true }) };
}

/**
 * Removes the empty folders that calls left when the app was stopped during them; run at start-up. Only a real folder with
 * the name `makeEmptyFolder` gives, that belongs to the app's own user, is touched; `rmdir` removes neither a link nor a
 * folder that holds anything.
 */
export function removeLeftoverFolders(): number {
  const root = resolveUserHomeRoot();
  let names: string[] = [];
  try {
    names = readdirSync(root).filter((name) => /^rf-delegate-[A-Za-z0-9]{6}$/.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") logger.warn("could not look for left-over folders", { error: serializeError(error) });
  }
  return names.filter((name) => {
    const path = join(root, name);
    try {
      const found = lstatSync(path);
      if (!found.isDirectory() || found.uid !== process.getuid?.()) return false;
      rmdirSync(path);
      return true;
    } catch (error) {
      logger.warn("left a folder of the assistant's trial in place", { error: serializeError(error) });
      return false;
    }
  }).length;
}
