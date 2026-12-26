import { createHash } from "node:crypto";
import { chmodSync, chownSync, closeSync, constants, existsSync, fchmodSync, fchownSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { execFile, spawn, spawnSync } from "node:child_process";

import { readProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { assertNoForcedPush } from "@/lib/must-ask/push-guard";
import { buildMaintenanceEnv } from "@/lib/maintenance-command";
import { createProjectFile, emptyProjectFolder } from "@/lib/project-files";
import { resolveSourceCodeRoot, resolveUserHomeRoot } from "@/lib/runtime-paths";

const UID_MIN = Number(process.env.RF_PROJECT_UID_MIN || "20000");
const UID_RANGE = Number(process.env.RF_PROJECT_UID_RANGE || "40000");
const DEFAULT_HOME_MODE = 0o700;
const HOME_ROOT_MODE = 0o711;
// Group-shared, closed to everyone else: one project's agent must not read another project's code.
const PROJECT_DIR_MODE = 0o2770;

// The app's own secrets never reach project processes (Claude sessions, git). With SESSION_SECRET an agent could
// forge an admin login; with APP_ENCRYPTION_KEY it could decrypt the stored GitHub tokens.
const APP_SECRET_ENV_NAMES = new Set(["SESSION_SECRET", "APP_ENCRYPTION_KEY", "GITHUB_CLIENT_SECRET", "GITHUB_CLIENT_ID", "GITHUB_TOKEN", "GH_TOKEN"]);
const APP_SECRET_ENV_PATTERN = /(SECRET|ENCRYPTION|PASSWORD|PRIVATE_KEY)/i;
// The app's own runtime configuration is not the project's: NODE_ENV=production makes `npm ci` skip dev
// dependencies, npm_config_* (set because the app is launched via npm) points npm at root's cache, and RF_*
// would aim the project's own tests and tools at the live app's database and paths.
const APP_CONFIG_ENV_PATTERN = /^(RF_|npm_|NODE_ENV$)/i;
// Credentials the project process is meant to use.
const PROJECT_CREDENTIAL_ENV_NAMES = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]);

export function stripAppSecrets(env: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const result: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(env)) {
    if (APP_CONFIG_ENV_PATTERN.test(name)) {
      continue;
    }
    if (PROJECT_CREDENTIAL_ENV_NAMES.has(name) || (!APP_SECRET_ENV_NAMES.has(name) && !APP_SECRET_ENV_PATTERN.test(name))) {
      result[name] = value;
    }
  }
  return result as NodeJS.ProcessEnv;
}
const MAX_COLLISION_RETRIES = 128;
const APP_USER_FALLBACK = process.env.RF_APP_USER || "root";
const logger = getLogger("project-user-runtime");

const ALLOWED_COMMANDS = new Set(["git", "mkdir", "rm", "chown", "chmod", "tee", "touch"]);
/** Commands the autopilot runs asynchronously as the project user to verify a checkout (see runAsProjectUserAsync). */
const ALLOWED_ASYNC_COMMANDS = new Set(["git", "npm"]);

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function isRootRuntime(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

function strictProjectUserMode(): boolean {
  return process.env.RF_STRICT_PROJECT_USERS === "1";
}

function hashHex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function sanitizeProjectId(projectId: string): string {
  const normalized = projectId.trim().toLowerCase();
  if (!normalized) {
    throw new Error("projectId is required");
  }
  return normalized.replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "project";
}

function usernameFromProject(projectId: string, hash: string, attempt: number): string {
  const base = sanitizeProjectId(projectId).slice(0, 16);
  const suffix = hash.slice(0, 8);
  const retry = attempt > 0 ? attempt.toString(36).slice(0, 2) : "";
  return `rf-${base}-${suffix}${retry}`.slice(0, 32);
}

function numericFromHash(hash: string): number {
  const value = Number.parseInt(hash.slice(0, 8), 16);
  return UID_MIN + (value % UID_RANGE);
}

/**
 * The whole environment of a system command (chown, chmod, find, getent, useradd and the like). Fixed, never the app's:
 * another process of a project's user can read the environment of one that runs as that user while it runs
 * (docs/security/policy.md §2).
 */
export const SYSTEM_COMMAND_ENV = {
  PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  LANG: "C"
} as unknown as NodeJS.ProcessEnv;

function runSystem(command: string, args: string[], as?: { uid: number; gid: number }): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: SYSTEM_COMMAND_ENV,
    ...as
  });
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || ""
  };
}

/** How many fields an entry has, and which of them are ids, in each local account file. */
const ACCOUNT_FILES = { passwd: { fields: 7, ids: [2, 3] }, group: { fields: 4, ids: [2] } } as const;

/**
 * The entry for `key` (a name, or a user or group id) read from the local account file, only where that is the answer
 * `getent` would give: nsswitch.conf asks `files` first. It spares a process on every command run for a project. The
 * file is read each time and nothing is kept, so a removed or recreated user is seen at once. `undefined` means "ask
 * getent", also when there is no entry, because a later source may have one.
 */
export function readLocalAccount(database: keyof typeof ACCOUNT_FILES, key: string, etcDir = "/etc"): string[] | undefined {
  const { fields, ids } = ACCOUNT_FILES[database];
  try {
    const sources = readFileSync(join(etcDir, "nsswitch.conf"), "utf8")
      .split("\n")
      .map((line) => line.split("#")[0].trim())
      .filter((line) => line.startsWith(`${database}:`));
    const [first, next] = (sources[0]?.slice(database.length + 1).trim() ?? "").split(/\s+/);
    // An action such as [SUCCESS=continue] after `files` means its answer is not final.
    if (sources.length !== 1 || first !== "files" || next?.startsWith("[")) {
      return undefined;
    }
    const column = /^\d+$/.test(key) ? 2 : 0;
    const entry = readFileSync(join(etcDir, database), "utf8")
      .split("\n")
      .map((line) => line.split(":"))
      .find((parts) => parts[column] === key);
    return entry && entry.length === fields && ids.every((id) => /^\d+$/.test(entry[id])) ? entry : undefined;
  } catch {
    return undefined;
  }
}

/** The fields of a user's or group's entry, or `undefined` when there is none. */
function lookupAccount(database: keyof typeof ACCOUNT_FILES, key: string): string[] | undefined {
  const local = readLocalAccount(database, key);
  if (local) {
    return local;
  }
  const result = runSystem("getent", [database, key]);
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim().split(":") : undefined;
}

function getPasswdByUser(username: string): { uid: number; gid: number; home: string } | undefined {
  const parts = lookupAccount("passwd", username);
  if (!parts || parts.length < 7) {
    return undefined;
  }
  return {
    uid: Number(parts[2]),
    gid: Number(parts[3]),
    home: parts[5]
  };
}

function getPasswdByUid(uid: number): { username: string; uid: number; gid: number; home: string } | undefined {
  const parts = lookupAccount("passwd", String(uid));
  if (!parts || parts.length < 7) {
    return undefined;
  }
  return {
    username: parts[0],
    uid: Number(parts[2]),
    gid: Number(parts[3]),
    home: parts[5]
  };
}

function ensureGroup(gid: number, groupName: string): void {
  if (lookupAccount("group", String(gid)) || lookupAccount("group", groupName)) {
    return;
  }
  const created = runSystem("groupadd", ["-g", String(gid), groupName]);
  if (created.status !== 0) {
    throw new Error(`Failed to create group ${groupName}: ${created.stderr || created.stdout}`);
  }
}

function ensureUser(identity: ProjectUnixIdentity): void {
  const existing = getPasswdByUser(identity.username);
  if (existing) {
    if (existing.uid !== identity.uid || existing.gid !== identity.gid) {
      throw new Error(`User ${identity.username} exists with mismatched uid/gid.`);
    }
    return;
  }
  const created = runSystem("useradd", [
    "-m",
    "-d",
    identity.homeDir,
    "-u",
    String(identity.uid),
    "-g",
    String(identity.gid),
    "-s",
    "/bin/bash",
    identity.username
  ]);
  if (created.status !== 0) {
    throw new Error(`Failed to create user ${identity.username}: ${created.stderr || created.stdout}`);
  }
}

function ensureHome(identity: ProjectUnixIdentity): void {
  // Project users must pass through (not list) the home root: their own files are read as them. An existing folder is
  // left as the operator made it.
  if (mkdirSync(resolveUserHomeRoot(), { recursive: true, mode: HOME_ROOT_MODE })) {
    chmodSync(resolveUserHomeRoot(), HOME_ROOT_MODE);
  }
  mkdirSync(identity.homeDir, { recursive: true, mode: DEFAULT_HOME_MODE });
  // Safe as root: the home root belongs to the app, so no project can put a link where its home is.
  if (isRootRuntime()) {
    chownSync(identity.homeDir, identity.uid, identity.gid);
  }
  chmodSync(identity.homeDir, DEFAULT_HOME_MODE);
  writeDefaultGitIdentity(identity);
}

export const AGENT_GIT_NAME = "Recursive Factory Agent";

/**
 * Gives the project user a git identity so session commits are attributed to the agent, not guessed from
 * `git log` (a session once committed as the repository owner). Written once; a repo's own config still wins.
 */
export function writeDefaultGitIdentity(identity: Pick<ProjectUnixIdentity, "homeDir" | "username" | "uid" | "gid">): void {
  const gitconfigPath = join(identity.homeDir, ".gitconfig");
  // Only spares a process when something is already there; the write itself never replaces or follows anything.
  if (lstatSync(gitconfigPath, { throwIfNoEntry: false })) {
    return;
  }
  try {
    createProjectFile(identity, gitconfigPath, `[user]\n\tname = ${AGENT_GIT_NAME}\n\temail = ${identity.username}@recursive-factory.invalid\n`);
  } catch (error) {
    // The project still starts; its commits fail until the identity can be written.
    logger.warn("could not write the default git identity", { file: gitconfigPath, error: serializeError(error) });
  }
}

function sharedGroupId(): number | undefined {
  const raw = process.env.RF_SHARED_GID?.trim();
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function ensureProjectRoot(identity: ProjectUnixIdentity, projectId: string): void {
  const projectRoot = resolveSourceCodeRootForProject(projectId);
  mkdirSync(projectRoot, { recursive: true, mode: PROJECT_DIR_MODE });
  if (isRootRuntime()) {
    const gid = sharedGroupId() ?? identity.gid;
    chownSync(projectRoot, identity.uid, gid);
    chmodSync(projectRoot, PROJECT_DIR_MODE);
  }
}

function resolveSourceCodeRootForProject(projectId: string, sourceCodeRoot?: string): string {
  return resolve(sourceCodeRoot || resolveSourceCodeRoot(), sanitizeProjectId(projectId));
}

function pathContains(root: string, target: string): boolean {
  if (target === root) {
    return true;
  }
  return target.startsWith(`${root}${sep}`);
}

export interface ProjectUnixIdentity {
  username: string;
  uid: number;
  gid: number;
  homeDir: string;
}

export interface RunAsProjectUserInput {
  projectId: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  /** An already-open file that receives stdout, for binary output (git bundles). */
  stdoutFd?: number;
  /** Kills the command after this long. Without it there is no limit. */
  timeoutMs?: number;
  /** The command fails when it prints more. Without it Node's own limit of 1 MiB applies. */
  maxOutputBytes?: number;
}

export function resolveProjectUnixIdentity(projectId: string): ProjectUnixIdentity {
  const normalizedProjectId = sanitizeProjectId(projectId);
  const userHomeRoot = resolveUserHomeRoot();
  for (let attempt = 0; attempt < MAX_COLLISION_RETRIES; attempt += 1) {
    const hash = hashHex(`${normalizedProjectId}:${attempt}`);
    const uid = numericFromHash(hash);
    const gid = uid;
    const username = usernameFromProject(normalizedProjectId, hash, attempt);
    const homeDir = resolve(userHomeRoot, username);

    if (!isRootRuntime()) {
      return {
        username,
        uid: typeof process.getuid === "function" ? process.getuid() : uid,
        gid: typeof process.getgid === "function" ? process.getgid() : gid,
        homeDir
      };
    }

    const userByName = getPasswdByUser(username);
    if (userByName && userByName.uid === uid && userByName.gid === gid) {
      return { username, uid, gid, homeDir };
    }

    const userByUid = getPasswdByUid(uid);
    if (userByUid && userByUid.username !== username) {
      continue;
    }

    return { username, uid, gid, homeDir };
  }

  throw new Error(`Unable to resolve deterministic unix identity for ${projectId}`);
}

const globalGuard = globalThis as typeof globalThis & { __rfSealedProject?: (projectId: string) => boolean };

/**
 * The web app says which deleted projects are being, or have been, cleaned up (lib/mock-db.ts): their user, home and
 * closed code folder must not be made again. A hook, because this module also runs in the agent host, which has no
 * database (and there nothing is refused).
 */
export function setSealedProjectCheck(check: (projectId: string) => boolean): void {
  globalGuard.__rfSealedProject = check;
}

export function ensureProjectUnixIdentity(projectId: string): ProjectUnixIdentity {
  if (globalGuard.__rfSealedProject?.(sanitizeProjectId(projectId))) {
    throw new Error(`Project ${projectId} was deleted; its user and folders are not made again.`);
  }
  const identity = resolveProjectUnixIdentity(projectId);
  if (!isRootRuntime()) {
    if (strictProjectUserMode() && !isTestRuntime()) {
      throw new Error("Project user isolation requires running as root.");
    }
    mkdirSync(identity.homeDir, { recursive: true, mode: DEFAULT_HOME_MODE });
    return identity;
  }

  ensureGroup(identity.gid, identity.username);
  ensureUser(identity);
  ensureHome(identity);
  ensureProjectRoot(identity, projectId);
  return identity;
}

/** `storedLogin: false` leaves out the token file in the project's home, which its agents can write. */
export function withProjectEnv(projectId: string, baseEnv?: NodeJS.ProcessEnv, options: { storedLogin?: boolean } = {}): NodeJS.ProcessEnv {
  const identity = ensureProjectUnixIdentity(projectId);
  const merged: NodeJS.ProcessEnv = {
    ...stripAppSecrets({ ...process.env, ...(baseEnv || {}) }),
    HOME: identity.homeDir,
    USER: identity.username,
    LOGNAME: identity.username
  };

  // A project's own Claude login wins; otherwise the deployment-wide CLAUDE_CODE_OAUTH_TOKEN (from
  // `claude setup-token`) lets every project use the operator's Claude account without a per-project login.
  const storedToken = options.storedLogin === false ? undefined : readProjectClaudeOAuthToken(identity);
  if (storedToken) {
    merged.CLAUDE_CODE_OAUTH_TOKEN = storedToken;
  } else if (!merged.CLAUDE_CODE_OAUTH_TOKEN?.trim()) {
    delete merged.CLAUDE_CODE_OAUTH_TOKEN;
  }

  return merged;
}

export function runAsProjectUser(input: RunAsProjectUserInput): {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
} {
  if (!ALLOWED_COMMANDS.has(input.command)) {
    throw new Error(`Command is not allowlisted for project runtime: ${input.command}`);
  }
  const identity = ensureProjectUnixIdentity(input.projectId);
  const env = withProjectEnv(input.projectId, input.env);
  const result = spawnSync(input.command, input.args, {
    cwd: input.cwd,
    encoding: "utf8",
    env,
    uid: identity.uid,
    gid: identity.gid,
    input: input.input,
    ...(input.timeoutMs === undefined ? {} : { timeout: input.timeoutMs, killSignal: "SIGKILL" as const }),
    ...(input.maxOutputBytes === undefined ? {} : { maxBuffer: input.maxOutputBytes }),
    ...(input.stdoutFd === undefined ? {} : { stdio: ["pipe", input.stdoutFd, "pipe"] as const })
  });
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    error: result.error || undefined
  };
}

const DEFAULT_GIT_NETWORK_UID = 19000;
/** What the git user inherits from the app: how to find git and how to reach GitHub. Nothing else. */
const GIT_NETWORK_ENV_NAMES = [
  "PATH",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "GIT_SSL_CAINFO",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy"
];

/**
 * The identity of the only git process that is given a GitHub key: a user of its own, outside every project's range,
 * so no agent can read that process's arguments or environment (docs/decisions/0010). Without root there is no second
 * user; strict mode then fails rather than run it as somebody else.
 */
export function resolveGitNetworkIdentity(): { uid: number; gid: number; separate: boolean } {
  const uid = Number(process.env.RF_GIT_UID?.trim() || DEFAULT_GIT_NETWORK_UID);
  if (!Number.isInteger(uid) || uid <= 0 || (uid >= UID_MIN && uid < UID_MIN + UID_RANGE)) {
    throw new Error("RF_GIT_UID must be a non-root uid outside the project user range.");
  }
  if (isRootRuntime()) {
    return { uid, gid: uid, separate: true };
  }
  if (strictProjectUserMode()) {
    throw new Error("Running git with GitHub credentials requires root, to use a separate user.");
  }
  return {
    uid: typeof process.getuid === "function" ? process.getuid() : uid,
    gid: typeof process.getgid === "function" ? process.getgid() : uid,
    separate: false
  };
}

/**
 * Runs `git` (nothing else) as the git user with an environment built from scratch. The key travels only in that
 * environment, never in the arguments. Callers are lib/git-network.ts; its cwd is never a project checkout. A forced
 * push is refused here, whoever asks for it.
 */
export function runAsGitNetworkUser(input: {
  args: string[];
  cwd: string;
  home: string;
  authHeader?: string;
  input?: string;
  stdoutFd?: number;
}): { status: number | null; stdout: string; stderr: string; error?: Error } {
  assertNoForcedPush(input.args);
  const identity = resolveGitNetworkIdentity();
  const env: Record<string, string> = {};
  for (const name of GIT_NETWORK_ENV_NAMES) {
    const value = process.env[name];
    if (value !== undefined) {
      env[name] = value;
    }
  }
  Object.assign(env, { HOME: input.home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
  if (input.authHeader) {
    Object.assign(env, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: input.authHeader
    });
  }
  const result = spawnSync("git", input.args, {
    cwd: input.cwd,
    encoding: "utf8",
    env: env as NodeJS.ProcessEnv,
    maxBuffer: 32 * 1024 * 1024,
    input: input.input,
    ...(identity.separate ? { uid: identity.uid, gid: identity.gid } : {}),
    ...(input.stdoutFd === undefined ? {} : { stdio: ["pipe", input.stdoutFd, "pipe"] as const })
  });
  return { status: result.status, stdout: result.stdout || "", stderr: result.stderr || "", error: result.error || undefined };
}

/**
 * Checks (typecheck, tests) never need Claude, and with the project's login present a test that expects "no login"
 * made a real, paid Claude call and then failed. Check commands therefore run without the project's Claude login.
 */
export function withoutClaudeLogin(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env };
  for (const name of PROJECT_CREDENTIAL_ENV_NAMES) {
    delete result[name];
  }
  return result;
}

/** A proxy setting by name: `HTTP_PROXY`, `NO_PROXY`, `npm_config_https-proxy`, `npm_config_noproxy` and the like. */
export function isProxyVariable(name: string): boolean {
  return /(?:[_-]|no)proxy$/i.test(name);
}

/** The maintenance path hands no proxy value of the app to a project's user, whose sessions could read it. */
function withoutProxies(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isProxyVariable(name))) as NodeJS.ProcessEnv;
}

export interface AsyncRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Stdout passed `maxStdoutBytes`: the process was killed and `stdout` holds only what came before. */
  overflowed?: boolean;
}

/** Output beyond this is silently dropped; a caller that must see everything treats output this long as cut. */
export const MAX_ASYNC_OUTPUT = 200_000;
/** With `maintenanceEnv`: how long the pipes may stay open after the process has exited. */
const EXIT_GRACE_MS = 2_000;

/**
 * Runs an allowlisted command as the project user without blocking the server (typecheck and tests take minutes).
 * Same stripped environment and identity as runAsProjectUser; output is capped and the process is killed on timeout.
 *
 * `maintenanceEnv` swaps the stripped environment for the maintenance allow list (buildMaintenanceEnv) with the
 * project user's HOME, USER and LOGNAME, without withProjectEnv: no Claude login, unlisted variable or proxy value
 * (isProxyVariable). Only the dependency audit uses it (tests/npm-audit-project-user.test.ts).
 *
 * It also stops waiting for pipes that stay open after exit (a process that left the group holds them, out of the
 * timeout kill's reach): they are closed after a grace period and the result reads as `timedOut`.
 *
 * `maxStdoutBytes` replaces the default cap on stdout with a hard limit: at the first chunk past it the process group
 * is killed, both pipes are closed and the result reads as `overflowed`.
 */
export function runAsProjectUserAsync(input: {
  projectId: string;
  command: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  maintenanceEnv?: boolean;
  maxStdoutBytes?: number;
  /** With maxStdoutBytes: one character for each byte, so that the caller gets every byte back. */
  stdoutBytes?: boolean;
  /** Starts the command through `/usr/bin/nice` at this much lower priority: a whole number from 0 to 19. */
  niceness?: number;
}): Promise<AsyncRunResult> {
  if (!ALLOWED_ASYNC_COMMANDS.has(input.command)) {
    throw new Error(`Command is not allowlisted for project runtime: ${input.command}`);
  }
  const { niceness } = input;
  // No negative value: the app runs as root, so `nice` would raise the priority.
  if (niceness !== undefined && !(Number.isInteger(niceness) && niceness >= 0 && niceness <= 19)) {
    throw new Error(`A niceness must be a whole number from 0 to 19, not ${niceness}`);
  }
  const [command, args] = niceness === undefined ? [input.command, input.args] : ["/usr/bin/nice", ["-n", String(niceness), input.command, ...input.args]];
  const identity = ensureProjectUnixIdentity(input.projectId);
  const env: NodeJS.ProcessEnv = input.maintenanceEnv
    ? { ...withoutProxies(buildMaintenanceEnv({ ...process.env, ...input.env })), HOME: identity.homeDir, USER: identity.username, LOGNAME: identity.username }
    : withoutClaudeLogin(withProjectEnv(input.projectId, input.env));
  return new Promise((resolvePromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    // Own process group, so a timeout also stops what npm started (test workers, tsc).
    const child = spawn(command, args, {
      cwd: input.cwd,
      env,
      uid: identity.uid,
      gid: identity.gid,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    });
    const killGroup = () => {
      try {
        if (child.pid) {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, input.timeoutMs);
    const append = (current: string, chunk: Buffer) => (current.length < MAX_ASYNC_OUTPUT ? current + chunk.toString("utf8") : current);
    const limit = input.maxStdoutBytes;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let overflowed = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      if (limit === undefined) {
        stdout = append(stdout, chunk);
        return;
      }
      if (overflowed) return;
      bytes += chunk.length;
      if (bytes <= limit) {
        chunks.push(chunk);
        return;
      }
      overflowed = true;
      killGroup();
      // Closing the pipes also stops a process that left the group: its next write fails.
      child.stdout?.destroy();
      child.stderr?.destroy();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = append(stderr, chunk);
    });
    let grace: NodeJS.Timeout | undefined;
    if (input.maintenanceEnv) {
      child.on("exit", () => {
        grace = setTimeout(() => {
          timedOut = true;
          child.stdout?.destroy();
          child.stderr?.destroy();
        }, EXIT_GRACE_MS);
      });
    }
    const limited = () => (limit === undefined ? {} : { stdout: Buffer.concat(chunks).toString(input.stdoutBytes ? "latin1" : "utf8"), overflowed });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolvePromise({ status: null, stdout, stderr: `${stderr}${error.message}`, timedOut, ...limited() });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      clearTimeout(grace);
      resolvePromise({ status: code, stdout, stderr, timedOut, ...limited() });
    });
  });
}

export function enforceProjectPath(projectId: string, targetPath: string, sourceCodeRoot?: string): string {
  const projectRoot = resolveSourceCodeRootForProject(projectId, sourceCodeRoot);
  const normalized = resolve(targetPath);
  if (!pathContains(projectRoot, normalized)) {
    throw new Error(`Path escapes project root (${projectId}): ${targetPath}`);
  }
  return normalized;
}

export function applyProjectOwnership(projectId: string, targetPath: string): void {
  if (!existsSync(targetPath)) {
    return;
  }
  const identity = ensureProjectUnixIdentity(projectId);
  if (!isRootRuntime()) {
    return;
  }
  const projectRoot = resolveSourceCodeRootForProject(projectId);
  // The project user can replace a path inside its folder with a link. One that is already there is left alone (the
  // project folder itself is the operator's); one swapped in later is why `chmod` below runs as the project user.
  if (resolve(targetPath) !== projectRoot && lstatSync(targetPath).isSymbolicLink()) {
    return;
  }
  const sharedGid = sharedGroupId() ?? identity.gid;
  // -h: this runs as root, and a link swapped in after the check above must not hand over what it points to.
  const chownResult = runSystem("chown", ["-R", "-h", `${identity.uid}:${sharedGid}`, targetPath]);
  if (chownResult.status !== 0) {
    throw new Error(chownResult.stderr || chownResult.stdout || "Failed to apply project ownership.");
  }
  // Not as root: `chmod -R` follows a link it is given, and the project user can only change what the project owns.
  // u+rX: as the owner, a folder it had locked itself would otherwise fail the whole run.
  const chmodResult = runSystem("chmod", ["-R", "u+rX,g+rwX,o-rwx", targetPath], { uid: identity.uid, gid: sharedGid });
  if (chmodResult.status !== 0) {
    throw new Error(chmodResult.stderr || chmodResult.stdout || "Failed to apply project file modes.");
  }
  if (existsSync(projectRoot)) {
    chmodSync(projectRoot, PROJECT_DIR_MODE);
  }
}

/** Removing a large code folder takes minutes; a helper past this is killed and the step retried. */
const CLEANUP_TIMEOUT_MS = 30 * 60_000;

/** A process as the given user (or as root, without one), killed after a timeout; resolves with its exit status. */
function runToEnd(command: string, args: string[], as?: { uid: number; gid: number }): Promise<number | null> {
  return new Promise((done) => {
    const child = spawn(command, args, {
      cwd: "/",
      env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv,
      stdio: "ignore",
      timeout: CLEANUP_TIMEOUT_MS,
      killSignal: "SIGKILL",
      ...as
    });
    child.once("error", () => done(null));
    child.once("exit", (status) => done(status));
  });
}

/**
 * The root must be a real folder and `target` one of its own entries. Returns the target under the root's real path, or
 * `undefined` when there is no root.
 */
function directChild(root: string, target: string): { root: string; target: string } | undefined {
  const stat = lstatSync(root, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (stat.isSymbolicLink() || !stat.isDirectory() || resolve(root) !== root || resolve(target) !== target || dirname(target) !== root) {
    throw new Error(`Refused to remove ${target}: ${root} is not the real folder it must be directly inside.`);
  }
  const real = realpathSync(root);
  return { root: real, target: join(real, basename(target)) };
}

/** A project folder that was left as it is: handing it over could give the project's user another owner's file. */
export class FolderHandOverRefused extends Error {}

/**
 * Fails closed unless everything under `folder` that is not a folder, and has more than one link, belongs to `uid`:
 * chown would change such a file under all its names, also one outside the folder. `find` follows no link. It is not
 * limited to one filesystem (no -xdev), because chown -R is not.
 */
async function assertNoForeignHardLink(folder: string, uid: number): Promise<void> {
  const found = await new Promise<string>((done, fail) => {
    execFile("find", [folder, "!", "-type", "d", "-links", "+1", "!", "-user", String(uid), "-print", "-quit"], { timeout: 10 * 60_000, env: SYSTEM_COMMAND_ENV }, (error, stdout) => {
      if (error) fail(new FolderHandOverRefused(`Left ${folder}: it could not be checked for hard links (${error.code ?? error.signal}).`));
      else done(stdout.trim());
    });
  });
  if (found) throw new FolderHandOverRefused(`Left ${folder}: it holds a hard link to a file the project's user does not own.`);
}

/**
 * Removes a deleted project's home or code folder, `folder`, directly inside `root`. A link there is removed as a link.
 * What is in the folder is handed to the recorded user and removed by a process of that user, never by root; root
 * removes only the link or the emptied folder. It never creates the user. It relies on `root` being writable by root
 * alone, and a process still running as that user can add files during the removal, which makes it fail for a retry.
 */
export async function removeProjectFolder(owner: { uid: number; gid: number }, rootPath: string, folderPath: string): Promise<void> {
  const found = directChild(rootPath, folderPath);
  if (!found) return;
  const { root, target: folder } = found;
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) {
    unlinkSync(folder);
    return;
  }
  const as = isRootRuntime() ? { uid: owner.uid, gid: owner.gid } : undefined;
  // Before anything is handed over or removed. A process of the user that is still running can add a link after it.
  await assertNoForeignHardLink(folder, owner.uid);
  if (as) {
    // -h and -R's physical walk: a link is handed over itself, never what it points to.
    const status = await runToEnd("chown", ["-R", "-h", `${owner.uid}:${owner.gid}`, folder]);
    if (status !== 0) throw new Error(`Could not hand ${folder} to the project's user (chown ${status}).`);
  }
  // A folder the user had locked would stop its own removal. Best effort: the removal reports what is left.
  await runToEnd("chmod", ["-R", "u+rwX", folder], as);
  await emptyProjectFolder(owner, root, folder);
  rmdirSync(folder);
}

/**
 * Closes a kept code folder: owner root, mode 0700, so a later project that gets the same Unix user cannot read it.
 * Opened without following a link. A process that already has its working folder inside keeps that access.
 */
export function closeProjectFolder(root: string, folderPath: string): void {
  const folder = directChild(root, folderPath)?.target;
  if (!folder || !lstatSync(folder, { throwIfNoEntry: false })) return;
  const handle = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (isRootRuntime()) fchownSync(handle, 0, 0);
    fchmodSync(handle, DEFAULT_HOME_MODE);
  } finally {
    closeSync(handle);
  }
}

export function getAppRuntimeUser(): string {
  return APP_USER_FALLBACK;
}
