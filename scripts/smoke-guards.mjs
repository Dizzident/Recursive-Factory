// Host guards for scripts/smoke-reviewer-schemas.mjs: refuse to start a real Claude run as root or anywhere the
// app's data, logs or secrets are readable. Node built-ins only, so they run before any app code is loaded.
// There is deliberately no flag or variable that overrides a refusal.
import { closeSync, constants, accessSync, openSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const APP_DIRS = ["/srv/recursive-factory/data", "/srv/recursive-factory/logs"];
export const SECRET_ENV_NAMES = ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "GITHUB_CLIENT_SECRET", "GITHUB_TOKEN", "GH_TOKEN"];
export const SECRETS_DIR = "/run/secrets";
export const PID1_ENVIRON = "/proc/1/environ";

export const HOST_FS = {
  list: (path) => void readdirSync(path),
  traverse: (path) => accessSync(path, constants.X_OK),
  // Opened and closed without reading: /proc/<pid>/environ is only refused at open, not by access().
  open: (path) => closeSync(openSync(path, constants.O_RDONLY | constants.O_NONBLOCK))
};

const EXPECTED_DENIALS = new Set(["ENOENT", "EACCES", "EPERM"]);

/** A reason to refuse, or undefined when the path is missing or closed to us. */
function probe(access, path, what) {
  try {
    access(path);
  } catch (error) {
    if (EXPECTED_DENIALS.has(error?.code)) {
      return undefined;
    }
    return `could not check ${path} (${/^[A-Z0-9_]+$/.test(error?.code) ? error.code : "unexpected error"})`;
  }
  return `${path} ${what}`;
}

function uidRefusal(label, read) {
  let uid;
  try {
    uid = read?.();
  } catch {
    uid = undefined;
  }
  if (!Number.isInteger(uid)) {
    return `the ${label} user id cannot be determined`;
  }
  return uid === 0 ? `the ${label} user is root` : undefined;
}

/** Returns every reason to refuse (names paths and variables, never their contents). Empty means the host is fine. */
export function checkHostGuards({ env, repoRoot, getuid = process.getuid, geteuid = process.geteuid, fs = HOST_FS }) {
  const reasons = [uidRefusal("real", getuid), uidRefusal("effective", geteuid)];
  for (const dir of [...APP_DIRS, SECRETS_DIR]) {
    reasons.push(probe(fs.list, dir, "can be listed"), probe(fs.traverse, dir, "can be traversed"));
  }
  for (const name of SECRET_ENV_NAMES) {
    if (env[name]?.trim()) {
      reasons.push(`the environment variable ${name} is set`);
    }
  }
  reasons.push(probe(fs.open, join(repoRoot, ".env"), "is readable"), probe(fs.open, PID1_ENVIRON, "is readable"));
  return reasons.filter(Boolean);
}
