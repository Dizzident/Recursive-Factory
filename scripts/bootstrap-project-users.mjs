#!/usr/bin/env node
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";

const sourceCodeRoot = process.env.RF_SOURCE_CODE_ROOT || "/srv/recursive-factory/code";
const userHomeRoot = process.env.RF_USER_HOME_ROOT || "/srv/recursive-factory/homes";
const dbPath = process.env.RF_DB_PATH || "/srv/recursive-factory/data/recursive-factory.sqlite";
const uidMin = Number(process.env.RF_PROJECT_UID_MIN || "20000");
const uidRange = Number(process.env.RF_PROJECT_UID_RANGE || "40000");
const maxRetries = 128;

// The whole environment of every command below, the same as SYSTEM_COMMAND_ENV in lib/project-user-runtime.ts: this
// script has the app's secrets in its own, and a project's processes can read that of a command run as their user.
const COMMAND_ENV = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" };

function run(command, args, as) {
  const result = spawnSync(command, args, { encoding: "utf8", env: COMMAND_ENV, ...as });
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || ""
  };
}

function hashHex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function sanitizeProjectId(projectId) {
  const normalized = String(projectId || "").trim().toLowerCase();
  const sanitized = normalized.replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return sanitized || "project";
}

function usernameFor(projectId, hash, attempt) {
  const base = sanitizeProjectId(projectId).slice(0, 16);
  const suffix = hash.slice(0, 8);
  const retry = attempt > 0 ? attempt.toString(36).slice(0, 2) : "";
  return `rf-${base}-${suffix}${retry}`.slice(0, 32);
}

function uidFromHash(hash) {
  const value = Number.parseInt(hash.slice(0, 8), 16);
  return uidMin + (value % uidRange);
}

function passwdByName(username) {
  const out = run("getent", ["passwd", username]);
  if (out.status !== 0 || !out.stdout.trim()) {
    return undefined;
  }
  const parts = out.stdout.trim().split(":");
  return {
    username: parts[0],
    uid: Number(parts[2]),
    gid: Number(parts[3])
  };
}

function passwdByUid(uid) {
  const out = run("getent", ["passwd", String(uid)]);
  if (out.status !== 0 || !out.stdout.trim()) {
    return undefined;
  }
  const parts = out.stdout.trim().split(":");
  return {
    username: parts[0],
    uid: Number(parts[2]),
    gid: Number(parts[3])
  };
}

function resolveIdentity(projectId) {
  const normalized = sanitizeProjectId(projectId);
  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    const hash = hashHex(`${normalized}:${attempt}`);
    const uid = uidFromHash(hash);
    const gid = uid;
    const username = usernameFor(normalized, hash, attempt);
    const byName = passwdByName(username);
    if (byName && byName.uid === uid && byName.gid === gid) {
      return { username, uid, gid, homeDir: resolve(userHomeRoot, username) };
    }
    const byUid = passwdByUid(uid);
    if (byUid && byUid.username !== username) {
      continue;
    }
    return { username, uid, gid, homeDir: resolve(userHomeRoot, username) };
  }
  throw new Error(`Unable to resolve identity for ${projectId}`);
}

function ensureGroup(gid, name) {
  if (run("getent", ["group", String(gid)]).status === 0) {
    return;
  }
  if (run("getent", ["group", name]).status === 0) {
    return;
  }
  const created = run("groupadd", ["-g", String(gid), name]);
  if (created.status !== 0) {
    throw new Error(created.stderr || created.stdout || `Failed creating group ${name}`);
  }
}

function ensureUser(identity) {
  const existing = passwdByName(identity.username);
  if (existing) {
    if (existing.uid !== identity.uid || existing.gid !== identity.gid) {
      throw new Error(`User ${identity.username} exists with mismatched uid/gid`);
    }
    return;
  }
  const created = run("useradd", [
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
    throw new Error(created.stderr || created.stdout || `Failed creating user ${identity.username}`);
  }
}

function ensurePermissions(identity, projectId) {
  mkdirSync(userHomeRoot, { recursive: true, mode: 0o755 });
  mkdirSync(identity.homeDir, { recursive: true, mode: 0o700 });
  run("chown", ["-R", `${identity.uid}:${identity.gid}`, identity.homeDir]);
  run("chmod", ["700", identity.homeDir]);

  const projectRoot = resolve(sourceCodeRoot, sanitizeProjectId(projectId));
  // A code root created on the way must stay passable for project users; only the project folders are closed.
  mkdirSync(sourceCodeRoot, { recursive: true, mode: 0o755 });
  mkdirSync(projectRoot, { recursive: true, mode: 0o2770 });
  // -h: as root, change a link itself and never what it points to; agents may be changing this tree.
  run("chown", ["-R", "-h", `${identity.uid}:${identity.gid}`, projectRoot]);
  // As the project user when we are root: agents may be changing this tree, and a link they swap in mid-way must not
  // make root change modes elsewhere.
  const asProject = process.getuid?.() === 0 ? { uid: identity.uid, gid: identity.gid } : undefined;
  // u+rX: as the owner, a folder it had locked itself would otherwise fail the whole run.
  const closed = run("chmod", ["-R", "u+rX,g+rwX,o-rwx", projectRoot], asProject);
  // The mkdir mode is filtered by the umask and ignored for an existing folder.
  chmodSync(projectRoot, 0o2770);
  if (closed.status !== 0) {
    throw new Error(closed.stderr || closed.stdout || `Failed closing ${projectRoot} to other users`);
  }
}

function loadProjectIds() {
  if (!existsSync(dbPath)) {
    return [];
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    // On a new data root the database holds only the version table until the app first starts
    // (scripts/run-data-upgrades.mjs runs just before this script): there are no projects yet. Any other database
    // without a records table is not one this script understands, and the start stops as before.
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name));
    if (!tables.includes("records")) {
      if (tables.every((name) => name === "metadata")) {
        return [];
      }
      throw new Error("The database has tables but no records table: refusing to guess which projects exist.");
    }
    const rows = db.prepare("SELECT id FROM records WHERE type = ?").all("project");
    return rows.map((row) => String(row.id)).filter(Boolean);
  } finally {
    db.close();
  }
}

function main() {
  const projects = loadProjectIds();
  const failures = [];
  for (const projectId of projects) {
    const identity = resolveIdentity(projectId);
    ensureGroup(identity.gid, identity.username);
    ensureUser(identity);
    // One project's failure must not leave the projects after it open.
    try {
      ensurePermissions(identity, projectId);
    } catch (error) {
      failures.push(error.message);
    }
  }
  if (failures.length > 0) {
    throw new Error(failures.join("\n"));
  }
}

main();

