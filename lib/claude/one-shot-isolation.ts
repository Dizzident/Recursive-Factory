// What an app-made one-shot Claude call may load. The call runs as the project's Unix user, in a folder and with a home
// that the project's agents can write, so everything the CLI would pick up there by itself (settings, hooks, MCP
// servers, plugins, skills, custom agents, CLAUDE.md, AGENTS.md, memory) is switched off by the arguments and the
// environment below, and the CLI gets a new, empty home for each call. A flag the CLI does not know ends the call with an
// error; nothing here retries without it. What stays open is in docs/security/threat-model.md, Known gaps.
import { chmodSync, chownSync, mkdirSync, mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { emptyProjectFolder } from "@/lib/project-files";
import type { FileOwner } from "@/lib/project-files";

/** The plugin built into the CLI that reads AGENTS.md, under its current and its earlier id. */
const AGENTS_MD_PLUGINS = ["cc-plugin-agents-md@builtin", "agents-md@builtin"];

/**
 * `--safe-mode` leaves built-in plugins on, and one of them reads AGENTS.md: this turns that off. `--settings` is read
 * from the command line, so no file of the project takes part.
 */
const SETTINGS = { pluginConfigs: Object.fromEntries(AGENTS_MD_PLUGINS.map((id) => [id, { options: { instructionFiles: "managed-only" } }])) };

/** Part of every one-shot call; there is no option to leave any of it out. */
export const ISOLATION_ARGS: readonly string[] = [
  // No settings files of the user, project or folder; no code-running tools or WebFetch; file tools only in the working
  // folder (and --add-dir folders).
  "--restricted",
  // No CLAUDE.md, skills, installed plugins, hooks, MCP servers, custom commands or agents, output styles or memory.
  "--safe-mode",
  // MCP servers only from --mcp-config, which is never given.
  "--strict-mcp-config",
  "--setting-sources",
  "",
  "--disable-slash-commands",
  "--settings",
  JSON.stringify(SETTINGS)
];

/** The flags among them, for a script that checks `claude --help` before it spends money. */
export const ISOLATION_FLAGS = ISOLATION_ARGS.filter((arg) => arg.startsWith("--"));

/** Matches the tools of every MCP server, which the lists of built-in tools do not name. */
export const MCP_TOOLS = "mcp__*";

/** The same again for the parts that have a switch of their own, and three inputs that no flag covers. */
const ISOLATION_ENV: Readonly<Record<string, string>> = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  // The built-in artifacts server and its tool.
  CLAUDE_CODE_DISABLE_ARTIFACT: "1",
  // Prompts quote text agents wrote: an `@path` in it must stay text and not become the file's content.
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  // The git status the CLI adds to its system prompt carries branch names and commit subjects agents wrote.
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1"
};

/** Variables through which a login reaches the CLI without a file in the home. */
const LOGIN_VARIABLES = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY"
];

/** Whether the login is in the environment. One that is only in files of the project's home does not reach the call. */
export function hasEnvironmentLogin(env: NodeJS.ProcessEnv): boolean {
  return LOGIN_VARIABLES.some((name) => Boolean(env[name]?.trim()));
}

export interface PrivateHome {
  /** The new, empty folder, mode 0700. */
  dir: string;
  /** Removes it. Call it once the CLI has ended. */
  remove(): Promise<void>;
}

/**
 * A home for one call. The outer folder belongs to the app and is new, so no agent can have put anything in the inner
 * one before the call or can swap it; only the app's user may list the outer one. The inner one belongs to the project's
 * user, who runs the call: another process of that user that learns the path can write into it while the call runs.
 */
export function makePrivateHome(owner: Partial<FileOwner>): PrivateHome {
  const outer = mkdtempSync(join(tmpdir(), "rf-one-shot-"));
  const dir = join(outer, "home");
  const user: FileOwner = { uid: owner.uid ?? process.getuid?.() ?? 0, gid: owner.gid ?? process.getgid?.() ?? 0 };
  const removeFolders = () => {
    rmdirSync(dir);
    rmdirSync(outer);
  };
  mkdirSync(dir, { mode: 0o700 });
  try {
    if (process.getuid?.() === 0) chownSync(dir, user.uid, user.gid);
    // The project's user must pass through, and may not list.
    chmodSync(outer, 0o711);
  } catch (error) {
    removeFolders();
    throw error;
  }
  return {
    dir,
    async remove() {
      // The content is the project user's, so that user removes it; the app only removes the two empty folders.
      await emptyProjectFolder(user, outer, dir, 10_000);
      removeFolders();
    }
  };
}

/**
 * The environment of one call. Without a private home the CLI keeps the project's own home and settings folder, which
 * is only for resuming a conversation that is stored there (see `needsProjectHome` in one-shot.ts).
 */
export function isolatedEnv(env: NodeJS.ProcessEnv, home: string | undefined): NodeJS.ProcessEnv {
  return {
    ...env,
    ...ISOLATION_ENV,
    // HOME for the rest the CLI and the programs it starts look up there; CLAUDE_CONFIG_DIR because it would win over HOME.
    ...(home ? { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CLAUDE_CODE_TMPDIR: home } : {})
  };
}
