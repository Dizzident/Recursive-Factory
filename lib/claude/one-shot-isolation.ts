// What an app-made one-shot Claude call may load. The call runs as the project's Unix user, in a folder and with a home
// that the project's agents can write, so everything the CLI would pick up there by itself (settings, hooks, MCP
// servers, plugins, skills, custom agents, CLAUDE.md, AGENTS.md, memory) is switched off by the arguments and the
// environment below, and the CLI gets a new, empty home for each call. A flag the CLI does not know ends the call with an
// error; nothing here retries without it. What stays open is in docs/security/threat-model.md, Known gaps.
import { randomBytes } from "node:crypto";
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

/** Which of `flags` the help text does not list as an option of its own; a mention in a description does not count. */
export function missingFlags(help: string, flags: readonly string[]): string[] {
  return flags.filter((flag) => !new RegExp(`^ {0,4}(?:-{1,2}[\\w-]+, )*${flag}(?=[\\s,=<\\[]|$)`, "m").test(help));
}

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

/**
 * For the git commands the CLI runs by itself. The call's folder is a checkout whose git config agents can write, and
 * git runs programs named there (`core.fsmonitor`, filters, hooks). `GIT_DIR` points at nothing, so git finds no
 * repository and reads no config of one. The rest holds for a git that is given a repository all the
 * same, for the monitor and hooks only: against a filter there is `GIT_DIR` alone.
 */
const GIT_SETTINGS = [
  ["core.fsmonitor", "false"],
  ["core.hooksPath", "/dev/null"]
];
const GIT_ENV: Readonly<Record<string, string>> = {
  GIT_DIR: "/dev/null",
  // The private home has no .gitconfig; this also covers a file named another way (XDG_CONFIG_HOME).
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_COUNT: String(GIT_SETTINGS.length),
  ...Object.fromEntries(GIT_SETTINGS.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]]))
};

/**
 * Names the CLI ignores without a word when it does not know them, unlike a flag. The smoke check looks for them in the
 * installed CLI (lib/claude/isolation-smoke.ts).
 */
export const SILENT_NAMES = [...Object.keys(ISOLATION_ENV), "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_TMPDIR", "pluginConfigs", "instructionFiles", "managed-only", "cc-plugin-agents-md"];

/** Variables through which a login reaches the CLI without a file in the home. */
export const LOGIN_VARIABLES = [
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY"
];

/** Whether the environment holds a login. */
export function hasEnvironmentLogin(env: NodeJS.ProcessEnv): boolean {
  return LOGIN_VARIABLES.some((name) => Boolean(env[name]?.trim()));
}

/**
 * Every variable by which a deployment can hold a login, or say where it is used: by family, since a provider has many and
 * a later CLI may add some. All of `ANTHROPIC_*` is among them: its addresses, headers, profiles and model names belong to
 * the login they were set for.
 */
const LOGIN_FAMILIES = [
  /^(?:ANTHROPIC|AWS|AZURE|GOOGLE|GCLOUD|GCP|CLOUDSDK|CLOUD_ML|VERTEX)_/i,
  // The CLI's own tokens, keys, client certificate and the switches that choose a provider; not its token limits.
  /^CLAUDE_(?:CODE_USE_|.*(?:TOKEN(?!S)|KEY|AUTH|CLIENT_CERT|CREDENTIAL|GATEWAY))/i,
  // The identity endpoints of the cloud a server runs in.
  /^(?:MSI|IDENTITY)_(?:ENDPOINT|HEADER|SECRET)$/i
];

/** The environment without any login, for a call that brings its own or needs none. */
export function withoutLogins(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !LOGIN_FAMILIES.some((family) => family.test(name)))) as unknown as NodeJS.ProcessEnv;
}

export interface PrivateHome {
  /** The new, empty folder, mode 0700. */
  dir: string;
  /** Removes it. Call it once the CLI has ended. */
  remove(): Promise<void>;
}

/**
 * A home for one call. The outer folder belongs to the app and is new, so no agent can have put anything in the inner
 * one before the call or can swap it. Only the app's user may list the outer one, and the inner name cannot be guessed.
 * The inner one belongs to the project's user, who runs the call: another process of that user can still learn the path
 * from the running call's environment (/proc) and write into it.
 */
export function makePrivateHome(owner: Partial<FileOwner>): PrivateHome {
  const outer = mkdtempSync(join(tmpdir(), "rf-one-shot-"));
  const dir = join(outer, randomBytes(16).toString("hex"));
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

/** The variables every call is given, whatever its environment holds. */
export const ISOLATING_VARIABLES: Readonly<Record<string, string>> = { ...ISOLATION_ENV, ...GIT_ENV };

/** The environment of one call, with its private home. */
export function isolatedEnv(env: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  return {
    ...env,
    ...ISOLATING_VARIABLES,
    // HOME for the rest the CLI and the programs it starts look up there; CLAUDE_CONFIG_DIR because it would win over HOME.
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDE_CODE_TMPDIR: home
  };
}
