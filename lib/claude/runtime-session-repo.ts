import { getDb } from "@/lib/db/connection";

export type ClaudeRuntimeSessionStatus = "active" | "detached" | "ended" | "expired";

export interface ClaudeRuntimeSessionRow {
  runtimeSessionId: string;
  userId: string;
  projectId: string;
  appSessionId: string;
  tabId: string;
  status: ClaudeRuntimeSessionStatus;
  started: boolean;
  claudeSessionId?: string;
  authMode?: "cli_login" | "api_key" | "unavailable";
  cwd: string;
  snapshotDir: string;
  createdAt: string;
  updatedAt: string;
  lastActivityAt: string;
  /** The agent host owns this conversation's process (it survives restarts of the app). */
  hostOwned: boolean;
  /** Last state the host reported: starting, running, idle, paused or exited. */
  hostState?: string;
  /** Number of the host's events for this conversation the app has already processed. */
  hostLastOffset: number;
  pausedAt?: string;
}

export interface ClaudePermissionRequestRow {
  runtimeSessionId: string;
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  createdAt: string;
}

interface RuntimeSessionDbRow {
  runtime_session_id: string;
  user_id: string;
  project_id: string;
  app_session_id: string;
  tab_id: string;
  status: ClaudeRuntimeSessionStatus;
  started: number;
  claude_session_id: string | null;
  auth_mode: "cli_login" | "api_key" | "unavailable" | null;
  cwd: string;
  snapshot_dir: string;
  created_at: string;
  updated_at: string;
  last_activity_at: string;
  host_owned: number;
  host_state: string | null;
  host_last_offset: number;
  paused_at: string | null;
}

interface PermissionDbRow {
  runtime_session_id: string;
  tool_use_id: string;
  tool_name: string;
  input_json: string;
  created_at: string;
}

function toRuntimeRow(row: RuntimeSessionDbRow): ClaudeRuntimeSessionRow {
  return {
    runtimeSessionId: row.runtime_session_id,
    userId: row.user_id,
    projectId: row.project_id,
    appSessionId: row.app_session_id,
    tabId: row.tab_id,
    status: row.status,
    started: row.started === 1,
    claudeSessionId: row.claude_session_id ?? undefined,
    authMode: row.auth_mode ?? undefined,
    cwd: row.cwd,
    snapshotDir: row.snapshot_dir,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastActivityAt: row.last_activity_at,
    hostOwned: row.host_owned === 1,
    hostState: row.host_state ?? undefined,
    hostLastOffset: row.host_last_offset ?? 0,
    pausedAt: row.paused_at ?? undefined
  };
}

function toPermissionRow(row: PermissionDbRow): ClaudePermissionRequestRow {
  let parsed: Record<string, unknown> = {};
  try {
    const value = JSON.parse(row.input_json) as unknown;
    if (value && typeof value === "object") {
      parsed = value as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }

  return {
    runtimeSessionId: row.runtime_session_id,
    toolUseId: row.tool_use_id,
    toolName: row.tool_name,
    input: parsed,
    createdAt: row.created_at
  };
}

export function getRuntimeSessionById(runtimeSessionId: string): ClaudeRuntimeSessionRow | undefined {
  const row = getDb()
    .prepare(
      `
      SELECT * FROM claude_runtime_sessions
      WHERE runtime_session_id = ?
    `
    )
    .get(runtimeSessionId) as RuntimeSessionDbRow | undefined;

  return row ? toRuntimeRow(row) : undefined;
}

export function getRuntimeSessionByComposite(input: {
  userId: string;
  projectId: string;
  appSessionId: string;
  tabId: string;
}): ClaudeRuntimeSessionRow | undefined {
  const row = getDb()
    .prepare(
      `
      SELECT * FROM claude_runtime_sessions
      WHERE user_id = ?
        AND project_id = ?
        AND app_session_id = ?
        AND tab_id = ?
    `
    )
    .get(input.userId, input.projectId, input.appSessionId, input.tabId) as RuntimeSessionDbRow | undefined;

  return row ? toRuntimeRow(row) : undefined;
}

export function upsertRuntimeSessionByComposite(input: {
  runtimeSessionId: string;
  userId: string;
  projectId: string;
  appSessionId: string;
  tabId: string;
  cwd: string;
  snapshotDir: string;
  authMode?: "cli_login" | "api_key" | "unavailable";
  claudeSessionId?: string;
  status: ClaudeRuntimeSessionStatus;
  started: boolean;
  now?: string;
}): ClaudeRuntimeSessionRow {
  const now = input.now || new Date().toISOString();
  const existing = getRuntimeSessionByComposite(input);
  const runtimeSessionId = existing?.runtimeSessionId || input.runtimeSessionId;

  getDb()
    .prepare(
      `
      INSERT INTO claude_runtime_sessions (
        runtime_session_id,
        user_id,
        project_id,
        app_session_id,
        tab_id,
        status,
        started,
        claude_session_id,
        auth_mode,
        cwd,
        snapshot_dir,
        created_at,
        updated_at,
        last_activity_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, project_id, app_session_id, tab_id)
      DO UPDATE SET
        runtime_session_id = excluded.runtime_session_id,
        status = excluded.status,
        started = excluded.started,
        claude_session_id = COALESCE(excluded.claude_session_id, claude_runtime_sessions.claude_session_id),
        auth_mode = COALESCE(excluded.auth_mode, claude_runtime_sessions.auth_mode),
        cwd = excluded.cwd,
        snapshot_dir = excluded.snapshot_dir,
        updated_at = excluded.updated_at,
        last_activity_at = excluded.last_activity_at
    `
    )
    .run(
      runtimeSessionId,
      input.userId,
      input.projectId,
      input.appSessionId,
      input.tabId,
      input.status,
      input.started ? 1 : 0,
      input.claudeSessionId ?? null,
      input.authMode ?? null,
      input.cwd,
      input.snapshotDir,
      existing?.createdAt || now,
      now,
      now
    );

  const row = getRuntimeSessionByComposite(input);
  if (!row) {
    throw new Error("Failed to upsert runtime session.");
  }
  return row;
}

export function updateRuntimeSession(
  runtimeSessionId: string,
  patch: Partial<{
    status: ClaudeRuntimeSessionStatus;
    started: boolean;
    claudeSessionId?: string;
    authMode?: "cli_login" | "api_key" | "unavailable";
    cwd: string;
    snapshotDir: string;
    lastActivityAt: string;
    hostOwned: boolean;
    hostState: string | null;
    hostLastOffset: number;
    pausedAt: string | null;
  }>
): ClaudeRuntimeSessionRow | undefined {
  const current = getRuntimeSessionById(runtimeSessionId);
  if (!current) {
    return undefined;
  }

  const nextUpdatedAt = new Date().toISOString();
  const nextLastActivity = patch.lastActivityAt || current.lastActivityAt;

  getDb()
    .prepare(
      `
      UPDATE claude_runtime_sessions
      SET status = ?,
          started = ?,
          claude_session_id = ?,
          auth_mode = ?,
          cwd = ?,
          snapshot_dir = ?,
          updated_at = ?,
          last_activity_at = ?,
          host_owned = ?,
          host_state = ?,
          host_last_offset = ?,
          paused_at = ?
      WHERE runtime_session_id = ?
    `
    )
    .run(
      patch.status ?? current.status,
      (patch.started ?? current.started) ? 1 : 0,
      patch.claudeSessionId ?? current.claudeSessionId ?? null,
      patch.authMode ?? current.authMode ?? null,
      patch.cwd ?? current.cwd,
      patch.snapshotDir ?? current.snapshotDir,
      nextUpdatedAt,
      nextLastActivity,
      (patch.hostOwned ?? current.hostOwned) ? 1 : 0,
      patch.hostState === undefined ? (current.hostState ?? null) : patch.hostState,
      patch.hostLastOffset ?? current.hostLastOffset,
      patch.pausedAt === undefined ? (current.pausedAt ?? null) : patch.pausedAt,
      runtimeSessionId
    );

  return getRuntimeSessionById(runtimeSessionId);
}

export function touchRuntimeSession(runtimeSessionId: string, at?: string): void {
  getDb()
    .prepare(
      `
      UPDATE claude_runtime_sessions
      SET updated_at = ?, last_activity_at = ?
      WHERE runtime_session_id = ?
    `
    )
    .run(at || new Date().toISOString(), at || new Date().toISOString(), runtimeSessionId);
}

export function upsertPermissionRequest(input: {
  runtimeSessionId: string;
  toolUseId: string;
  toolName: string;
  input: Record<string, unknown>;
  at?: string;
}): void {
  const at = input.at || new Date().toISOString();
  getDb()
    .prepare(
      `
      INSERT INTO claude_permission_requests (
        runtime_session_id,
        tool_use_id,
        tool_name,
        input_json,
        created_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(runtime_session_id, tool_use_id)
      DO UPDATE SET
        tool_name = excluded.tool_name,
        input_json = excluded.input_json
    `
    )
    .run(input.runtimeSessionId, input.toolUseId, input.toolName, JSON.stringify(input.input || {}), at);
  touchRuntimeSession(input.runtimeSessionId, at);
}

export function deletePermissionRequest(runtimeSessionId: string, toolUseId: string, at?: string): void {
  getDb()
    .prepare(
      `
      DELETE FROM claude_permission_requests
      WHERE runtime_session_id = ? AND tool_use_id = ?
    `
    )
    .run(runtimeSessionId, toolUseId);
  touchRuntimeSession(runtimeSessionId, at);
}

export function clearPermissionRequests(runtimeSessionId: string, at?: string): void {
  getDb()
    .prepare(
      `
      DELETE FROM claude_permission_requests
      WHERE runtime_session_id = ?
    `
    )
    .run(runtimeSessionId);
  touchRuntimeSession(runtimeSessionId, at);
}

export function listPermissionRequests(runtimeSessionId: string): ClaudePermissionRequestRow[] {
  const rows = getDb()
    .prepare(
      `
      SELECT * FROM claude_permission_requests
      WHERE runtime_session_id = ?
      ORDER BY created_at ASC
    `
    )
    .all(runtimeSessionId) as PermissionDbRow[];

  return rows.map(toPermissionRow);
}

export function listRuntimeSessionsForAppSession(appSessionId: string): ClaudeRuntimeSessionRow[] {
  const rows = getDb()
    .prepare("SELECT * FROM claude_runtime_sessions WHERE app_session_id = ?")
    .all(appSessionId) as RuntimeSessionDbRow[];
  return rows.map(toRuntimeRow);
}

export function listRuntimeSessionsForProject(projectId: string): ClaudeRuntimeSessionRow[] {
  const rows = getDb().prepare("SELECT * FROM claude_runtime_sessions WHERE project_id = ?").all(projectId) as RuntimeSessionDbRow[];
  return rows.map(toRuntimeRow);
}

export function listRuntimeSessionsByStatuses(statuses: ClaudeRuntimeSessionStatus[]): ClaudeRuntimeSessionRow[] {
  if (!statuses.length) {
    return [];
  }

  const placeholders = statuses.map(() => "?").join(", ");
  const rows = getDb()
    .prepare(
      `
      SELECT * FROM claude_runtime_sessions
      WHERE status IN (${placeholders})
      ORDER BY last_activity_at ASC
    `
    )
    .all(...statuses) as RuntimeSessionDbRow[];

  return rows.map(toRuntimeRow);
}

export function deleteRuntimeSession(runtimeSessionId: string): void {
  const database = getDb();
  const tx = database.transaction((id: string) => {
    database.prepare("DELETE FROM claude_permission_requests WHERE runtime_session_id = ?").run(id);
    database.prepare("DELETE FROM claude_runtime_sessions WHERE runtime_session_id = ?").run(id);
  });
  tx(runtimeSessionId);
}

/** Runtime sessions the host owns and has not finished with (running, idle or paused), for reconciling after a restart. */
export function listHostOwnedRuntimeSessions(): ClaudeRuntimeSessionRow[] {
  const rows = getDb()
    .prepare("SELECT * FROM claude_runtime_sessions WHERE host_owned = 1 AND host_state IS NOT NULL AND host_state != 'exited'")
    .all() as RuntimeSessionDbRow[];
  return rows.map(toRuntimeRow);
}
