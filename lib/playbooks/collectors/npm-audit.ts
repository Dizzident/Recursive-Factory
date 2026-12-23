/**
 * `npm audit` for the Security collector. npm obeys the `.npmrc` of the folder it audits, which agents can write, so
 * it does not run in the checkout or as root: it runs as the project's user, with the maintenance environment, on an
 * app-owned copy of the committed package files. Every failure throws, which the collector reports as unknown.
 *
 * The result is not tamper-proof. Agents of the project can write the repository (threat-model gap 8), so what git
 * prints can be steered, and the config check is not atomic with the reads that follow it. The npm process, its
 * output and its cache belong to the project's user too. Without root there is no second user.
 */
import { chmodSync, chownSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { findUnsafeGitConfigKeys, HARDENING_ARGS } from "@/lib/git-runtime";
import { buildMaintenanceEnv } from "@/lib/maintenance-command";
import { readProjectFile } from "@/lib/project-files";
import { ensureProjectUnixIdentity, isCredentialedProxy, MAX_ASYNC_OUTPUT, runAsProjectUserAsync } from "@/lib/project-user-runtime";

const GIT_TIMEOUT_MS = 30_000;
const NPM_TIMEOUT_MS = 90_000;
const PACKAGE_FILES = [
  { name: "package.json", maxBytes: 1024 * 1024 },
  { name: "package-lock.json", maxBytes: 20 * 1024 * 1024 }
];
const MAX_REPORT_BYTES = 10 * 1024 * 1024;
/** The npm config files of the checkout that `npm audit --prefix <checkout>` would obey. */
const CHECKOUT_NPMRC_FILES = [".npmrc", "etc/npmrc"];
/** A registry (scoped too), a CA or CA file (per registry too), or any proxy setting. */
const NETWORK_KEY = /(?:(?:^|:)(?:registry|ca|cafile)|proxy)(?:\[\])?$/;

function setsNetworkSetting(npmrc: string): boolean {
  return npmrc.split(/[\r\n]+/).some((line) => {
    const text = line.trim();
    if (text.startsWith("#") || text.startsWith(";")) return false;
    const key = text.split("=")[0].split(/[;#]/)[0].trim();
    // npm unquotes and unescapes keys and expands ${VAR} in them. Such a key is not worked out here: it counts.
    return /["'\\$]/.test(key) || NETWORK_KEY.test(key);
  });
}

/**
 * The npm config files of the app itself: the user file (`~/.npmrc`, or the one the environment names) and the global
 * one (under the prefix, by default Node's own, and any the environment names).
 */
export function appNpmConfigFiles(env: Record<string, string | undefined>, execPath: string = process.execPath): string[] {
  const setting = (key: string) => Object.entries(env).find(([name, value]) => value && name.toLowerCase() === `npm_config_${key}`)?.[1];
  const prefix = setting("prefix") || env.PREFIX || dirname(dirname(execPath));
  const files = [join(env.HOME || homedir(), ".npmrc"), setting("userconfig"), join(prefix, "etc", "npmrc"), setting("globalconfig")];
  return [...new Set(files.filter((file): file is string => Boolean(file)))];
}

/** Why the app's own npm config could point npm at another registry, CA or proxy than the audit uses, if it could. */
function appNetworkSetting(env: Record<string, string | undefined>): string | undefined {
  // npm reads `npm_config_https_proxy` as `https-proxy`, in either case, and ignores an empty value.
  const inEnvironment = Object.entries(env).some(
    ([name, value]) => value && /^npm_config_/i.test(name) && NETWORK_KEY.test(name.slice("npm_config_".length).toLowerCase().replace(/_/g, "-"))
  );
  if (inEnvironment) return "an npm_config variable of the app sets a registry, CA or proxy";
  for (const file of appNpmConfigFiles(env)) {
    let text = "";
    try {
      text = readFileSync(file, "utf8");
    } catch (error) {
      // Neither the path nor the reason is repeated: the path can come from the environment.
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return "the app's own npm config could not be read";
    }
    if (setsNetworkSetting(text)) return "the app's own npm config sets a registry, CA or proxy";
  }
  return undefined;
}

export async function runNpmAudit(projectId: string, checkout: string): Promise<{ code: number; stdout: string; stderr: string }> {
  // The runner would drop such a value and npm would try without the proxy; report unknown instead.
  if (Object.entries(buildMaintenanceEnv(process.env)).some(([name, value]) => isCredentialedProxy(name, value))) {
    throw new Error("a proxy setting holds a login, which is not given to the project's user");
  }
  const appSetting = appNetworkSetting(process.env);
  if (appSetting) throw new Error(`${appSetting}, which this audit does not use`);
  const identity = ensureProjectUnixIdentity(projectId);
  const temp = mkdtempSync(join(tmpdir(), "rf-npm-audit-"));
  try {
    // Under root: owned by root, readable and not writable by the project's group.
    const share = (path: string, mode: number) => {
      if (process.getuid?.() === 0) chownSync(path, 0, identity.gid);
      chmodSync(path, mode);
    };
    share(temp, 0o750);
    const copy = join(temp, "copy");
    mkdirSync(copy);
    share(copy, 0o750);
    const userConfig = join(temp, "npmrc");
    writeFileSync(userConfig, "", { flag: "wx" });
    share(userConfig, 0o640);

    const run = (command: "git" | "npm", args: string[], timeoutMs: number, stdoutFd?: number) =>
      runAsProjectUserAsync({ projectId, command, args, cwd: copy, timeoutMs, maintenanceEnv: true, stdoutFd });

    /** Stdout goes to a new file of the app's, outside the copy, and is read back through the same descriptor. */
    const capture = async (command: "git" | "npm", args: string[], timeoutMs: number, file: string, maxBytes: number) => {
      const fd = openSync(join(temp, file), "wx+", 0o600);
      try {
        const result = await run(command, args, timeoutMs, fd);
        if (result.timedOut) throw new Error(`${command} timed out`);
        if (result.status === null) throw new Error(`${command} did not finish: ${result.stderr}`);
        const size = fstatSync(fd).size;
        if (size > maxBytes) throw new Error(`${command} printed more than ${maxBytes} bytes`);
        const output = Buffer.alloc(size);
        let read = 0;
        while (read < size) {
          const count = readSync(fd, output, read, size - read, read);
          if (count === 0) break;
          read += count;
        }
        return { status: result.status, output: output.subarray(0, read), stderr: result.stderr };
      } finally {
        closeSync(fd);
      }
    };

    const git = [...HARDENING_ARGS, "-C", checkout];
    const config = await run("git", [...git, "config", "--list", "--includes", "--local"], GIT_TIMEOUT_MS);
    if (config.timedOut || config.status !== 0 || config.stdout.length >= MAX_ASYNC_OUTPUT) {
      throw new Error("the checkout's git config could not be read");
    }
    // The keys are not named: a key can hold an address with a credential in it.
    if (findUnsafeGitConfigKeys(config.stdout).length) {
      throw new Error("the checkout's git config holds a setting the app refuses");
    }

    // npm would prefer a shrinkwrap to the lockfile; auditing the lockfile alone could read clean when it is stale.
    const tree = await run("git", [...git, "--no-replace-objects", "ls-tree", "--name-only", "HEAD", "--", "npm-shrinkwrap.json"], GIT_TIMEOUT_MS);
    if (tree.timedOut || tree.status !== 0) throw new Error("the committed files could not be listed");
    if (tree.stdout.trim()) throw new Error("the repository commits npm-shrinkwrap.json, which this audit does not read");

    // The audit ignores the project's npm config. Where that config names another registry, CA or proxy, a result from
    // the default ones could read clean for packages never checked. Read as the project's user; a link is refused.
    for (const file of CHECKOUT_NPMRC_FILES) {
      if (setsNetworkSetting(readProjectFile(identity, join(checkout, file)) ?? "")) {
        throw new Error(`the checkout's ${file} sets a registry, CA or proxy, which this audit does not use`);
      }
    }

    for (const { name, maxBytes } of PACKAGE_FILES) {
      const blob = await capture("git", [...git, "--no-replace-objects", "cat-file", "blob", `HEAD:${name}`], GIT_TIMEOUT_MS, `stdout-${name}`, maxBytes);
      if (blob.status !== 0) throw new Error(`the committed ${name} could not be read`);
      writeFileSync(join(copy, name), blob.output, { flag: "wx" });
      share(join(copy, name), 0o640);
    }

    const audit = await capture(
      "npm",
      ["audit", "--json", "--package-lock-only", "--prefix", copy, "--userconfig", userConfig, "--cache", join(identity.homeDir, ".npm")],
      NPM_TIMEOUT_MS,
      "stdout-audit.json",
      MAX_REPORT_BYTES
    );
    return { code: audit.status, stdout: audit.output.toString("utf8"), stderr: audit.stderr };
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
