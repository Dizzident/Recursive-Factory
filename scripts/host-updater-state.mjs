// What the host updater (scripts/host-updater.sh) reads from the app, inside the app container and read-only:
//   docker compose exec -T app node scripts/host-updater-state.mjs --project <factory project id> --since <app start time>
//     [--format 2 [--quiet-since <time>] [--gated]]
//
// Prints one JSON object with a fixed key order. Without --format (the report-only updater of decision 0035, which
// matches it as a whole):
//   { projectId, integration: { status, head }, dataSchemaVersion, busy: [reason] }
// With --format 2 (the updater of decision 0061, which checks it field by field with python3):
//   { projectId, deploy: "auto" | "ask", dataSchemaVersion, busy: [reason], schedulerRanAt: time | null }
// where `deploy` is the factory project's "Deploying" rule (anything unreadable reads "ask"), `busy` also names
// agent_turn (below), and `schedulerRanAt` is when the newest scheduled job run started.
// Anything that cannot be read or parsed exits non-zero with nothing on stdout, and the updater then does nothing.
// A status this file does not know counts as busy. It reads the app's records directly, outside the data layer, so
// tests/host-updater-state.test.ts creates each busy kind with the app's own functions.
//
// Busy reasons, for every project unless said otherwise:
//   planning_task          an improvement task marked "planning", whatever its status
//   playbook_run           a playbook run queued or running (owners' reviews are playbook runs)
//   workflow_step          a workflow run step "running", including one that waits for a person's answer
//   plan_job               a session's planning job queued or running
//   integration_merging    a project's integration branch merging, or a session queued or merging for it
//   integration_attention  the factory project's integration branch needs a person (other projects' is a resting state)
//   reflection             a session-end reflection running
//   scheduled_job          a scheduled job running that started after the app container did (older rows are orphans)
//   session_preparing      an executing session with no agent turn yet, or changed within the preparation window
//   finished_work_check    an executing session whose turn ended within the same window
//   unknown_status         a status, or a time, this file does not know how to read
//   agent_turn             (format 2 only) an executing session whose agent has a turn running
// With --quiet-since (format 2), the time the updater asked the app to start nothing new: a turn that ended after it
// is not finished_work_check, because no check of finished work starts while the request holds (isHostDraining).
// With --gated (format 2), the request holds now: a session queued for integration is not integration_merging, nor is
// the project's "merging" state while sessions wait and none merges, because no merge starts while the request holds
// (runIntegration). A merge already running still counts.
//
// Left out, on purpose:
//   - agent conversations, in format 1: they run in the agent-host container and survive an app restart;
//   - pending project cleanups: durable and retried (docs/decisions/0028), and a refused one would block for good.
// Work the app holds only in memory (workspace preparation, finished-work evaluation) cannot be seen from here; the two
// time windows above are a heuristic for it. One-shot investigations are stored records but are not counted.
import { pathToFileURL } from "node:url";

import Database from "better-sqlite3";

/** The same window as PREPARATION_GRACE_MS in lib/session-workspace.ts (a test compares them). */
export const PREPARATION_GRACE_MS = 30 * 60_000;

const INTEGRATION_STATUSES = ["empty", "merging", "ready", "attention"];
const RESTING_SESSION_STATUSES = ["pending_input", "refining", "approved", "completed", "failed"];
const RESTING_INTEGRATION_STATUSES = ["merged", "conflict", "checks_failed", "changes_requested", "awaiting_review", "escalated"];
const RESTING_REFLECTION_STATUSES = ["pending", "completed", "failed", "skipped"];
const RESTING_RUN_STATUSES = ["completed", "failed", "stopped_budget", "stopped_timeout"];
const RESTING_STEP_STATUSES = ["waiting", "done", "skipped"];
const WORKFLOW_RUN_STATUSES = ["running", "waiting", "completed", "failed", "cancelled"];
const RESTING_DISPATCH_STATES = [undefined, "declined", "blocked"];

/** Throws on anything that is not an object, so a record of an unexpected shape is "cannot be read", not "idle". */
function object(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("unexpected shape");
  return value;
}

export function readState({ dbPath, projectId, since, now = Date.now() }) {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) throw new Error("bad start time");
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    // One snapshot for every question.
    return db.transaction(() => query(db, projectId, sinceMs, now))();
  } finally {
    db.close();
  }
}

/** The answer in format 2 (decision 0061). */
export function readStateV2({ dbPath, projectId, since, quietSince, gated = false, now = Date.now() }) {
  const sinceMs = Date.parse(since);
  if (!Number.isFinite(sinceMs)) throw new Error("bad start time");
  const quietMs = quietSince === undefined ? undefined : Date.parse(quietSince);
  if (quietMs !== undefined && !Number.isFinite(quietMs)) throw new Error("bad quiet time");
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return db.transaction(() => {
      const state = query(db, projectId, sinceMs, now, { turns: true, quietMs, gated });
      const ran = db.prepare("SELECT max(started_at) AS at FROM job_runs").get()?.at;
      const schedulerRanAt = typeof ran === "string" && Number.isFinite(Date.parse(ran)) ? new Date(Date.parse(ran)).toISOString() : null;
      return { projectId: state.projectId, deploy: deployRule(db, projectId), dataSchemaVersion: state.dataSchemaVersion, busy: state.busy, schedulerRanAt };
    })();
  } finally {
    db.close();
  }
}

/**
 * The factory project's "Deploying" rule, as lib/autonomy/policy.ts reads it: an override wins, else the preset's
 * (only "autonomous" deploys by itself). No policy, or one this cannot read, is "ask": the updater then does nothing.
 * tests/host-updater-state.test.ts compares this with loadPolicy for every preset.
 */
function deployRule(db, projectId) {
  try {
    const row = db.prepare("SELECT json FROM records WHERE type = 'intervention_policy' AND id = ?").get(projectId);
    if (!row) return "ask";
    const policy = object(JSON.parse(row.json));
    const override = policy.overrides?.deploy;
    if (override !== undefined) return override === "auto" ? "auto" : "ask";
    return policy.preset === "autonomous" ? "auto" : "ask";
  } catch {
    return "ask";
  }
}

function query(db, projectId, sinceMs, now, options = {}) {
  const busy = new Set();
  const records = (type) => db.prepare("SELECT json FROM records WHERE type = ?").all(type).map((row) => object(JSON.parse(row.json)));
  const metadata = (key) => db.prepare("SELECT value FROM metadata WHERE key = ?").get(key)?.value;
  /** True when `value` lies within the window before now. A missing time is not; an unreadable one counts. */
  const recent = (value) => {
    if (value === undefined) return false;
    const at = Date.parse(value);
    if (!Number.isFinite(at)) {
      busy.add("unknown_status");
      return false;
    }
    return now - at < PREPARATION_GRACE_MS;
  };

  const dataSchemaVersion = Number(metadata("data_schema_version") ?? Number.NaN);
  if (!Number.isInteger(dataSchemaVersion) || dataSchemaVersion <= 0) throw new Error("no data schema version");
  // A wrong project id would read an empty integration state and call it idle.
  if (!db.prepare("SELECT 1 FROM records WHERE type = 'project' AND id = ?").get(projectId)) throw new Error("no such project");

  for (const task of records("improvement_task")) {
    if (task.dispatchState === "planning") busy.add("planning_task");
    else if (!RESTING_DISPATCH_STATES.includes(task.dispatchState)) busy.add("unknown_status");
  }

  for (const run of records("playbook_run")) {
    if (run.status === "queued" || run.status === "running") busy.add("playbook_run");
    else if (!RESTING_RUN_STATUSES.includes(run.status)) busy.add("unknown_status");
  }

  for (const run of records("workflow_run")) {
    if (!WORKFLOW_RUN_STATUSES.includes(run.status)) busy.add("unknown_status");
    for (const step of Object.values(object(run.states))) {
      if (object(step).status === "running") busy.add("workflow_step");
      else if (!RESTING_STEP_STATUSES.includes(step.status)) busy.add("unknown_status");
    }
  }

  // Projects with sessions waiting for a merge (for --gated). A session merging counts as busy by itself.
  const waiting = new Set();
  for (const session of records("session")) {
    const job = session.planJob;
    if (job !== undefined) {
      if (job?.state === "queued" || job?.state === "running") busy.add("plan_job");
      else if (job?.state !== "failed") busy.add("unknown_status");
    }
    if (session.integrationState !== undefined) {
      const status = session.integrationState?.status;
      if (status === "queued" && options.gated) waiting.add(session.projectId);
      else if (status === "queued" || status === "merging") busy.add("integration_merging");
      else if (!RESTING_INTEGRATION_STATUSES.includes(status)) busy.add("unknown_status");
    }
    if (session.reflectionStatus === "running") busy.add("reflection");
    else if (session.reflectionStatus !== undefined && !RESTING_REFLECTION_STATUSES.includes(session.reflectionStatus)) busy.add("unknown_status");

    if (session.status === "executing") {
      const turn = session.agentTurn;
      if (!turn) {
        busy.add("session_preparing");
        continue;
      }
      if (turn.state !== "idle" && turn.state !== "working") busy.add("unknown_status");
      if (options.turns && turn.state === "working") busy.add("agent_turn");
      // patchSession and recordAgentTurn do not both move updatedAt, so both are looked at.
      const changed = [recent(session.updatedAt), recent(turn.updatedAt)].includes(true);
      const endedQuiet = options.quietMs !== undefined && turn.endedAt !== undefined && Date.parse(turn.endedAt) >= options.quietMs;
      if (turn.state === "idle" && recent(turn.endedAt)) {
        if (!endedQuiet) busy.add("finished_work_check");
      } else if (changed) busy.add("session_preparing");
    } else if (!RESTING_SESSION_STATUSES.includes(session.status)) {
      busy.add("unknown_status");
    }
  }

  let integration = { status: "empty", head: null };
  for (const row of db.prepare("SELECT key, value FROM metadata WHERE key >= ? AND key < ?").all("integration_state:", "integration_state;")) {
    const state = object(JSON.parse(row.value));
    const status = INTEGRATION_STATUSES.includes(state.status) ? state.status : "unknown";
    if (status === "unknown") busy.add("unknown_status");
    const stateProject = row.key.slice("integration_state:".length);
    if (status === "merging" && !(options.gated && waiting.has(stateProject))) busy.add("integration_merging");
    if (row.key === `integration_state:${projectId}`) {
      if (status === "attention") busy.add("integration_attention");
      if (state.head !== undefined && !/^[0-9a-f]{40}$/.test(state.head)) throw new Error("unexpected head");
      integration = { status, head: state.head ?? null };
    }
  }

  for (const row of db.prepare("SELECT status, started_at FROM job_runs WHERE status != 'success' AND status != 'failed'").all()) {
    if (row.status !== "running") busy.add("unknown_status");
    else {
      const started = Date.parse(row.started_at);
      // An unreadable start time counts as running now.
      if (!Number.isFinite(started) || started >= sinceMs) busy.add("scheduled_job");
    }
  }

  return { projectId, integration, dataSchemaVersion, busy: [...busy].sort() };
}

function main(argv) {
  const option = (name) => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const projectId = option("--project");
  const since = option("--since");
  const format = option("--format") ?? "1";
  const quietSince = option("--quiet-since");
  const gated = argv.includes("--gated");
  const dbPath = process.env.RF_DB_PATH;
  if (!/^p-[a-z0-9_-]+$/.test(projectId ?? "") || !since || !dbPath || !["1", "2"].includes(format) || ((quietSince !== undefined || gated) && format !== "2")) throw new Error("usage");
  const state = format === "2" ? readStateV2({ dbPath, projectId, since, quietSince, gated }) : readState({ dbPath, projectId, since });
  process.stdout.write(`${JSON.stringify(state)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch {
    // No detail: a parse error can quote a record.
    process.stderr.write("The app's state could not be read.\n");
    process.exitCode = 1;
  }
}
