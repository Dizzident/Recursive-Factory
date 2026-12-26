import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";

import { resolveClaudeRuntimeAuth } from "@/lib/claude/auth-resolver";
import { hasEnvironmentLogin, isolatedEnv, ISOLATION_ARGS, makePrivateHome, MCP_TOOLS } from "@/lib/claude/one-shot-isolation";
import type { PrivateHome } from "@/lib/claude/one-shot-isolation";
import { modelRefusal, modelRefusedSentence, modelSettingsSentence, reportedAnother } from "@/lib/claude/models";
import type { ClaudeRuntimeAuthInfo } from "@/lib/claude/types";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSystemSettings, recordClaudeUsage } from "@/lib/mock-db";
import { makeProjectDirectory } from "@/lib/project-files";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";
import type { ClaudeTokenUsage, ClaudeUsageSource, PlaybookEffort } from "@/lib/types";

const logger = getLogger("claude.one-shot");

/** Read-only tools: one-shot runs inspect the repository but never change it. */
const READ_ONLY_TOOLS = ["Read", "Grep", "Glob"];
/** Denied to every one-shot by name. Not needed for the tools `--tools` already leaves out: a second, independent list. */
const DENIED_TOOLS = ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit", "WebFetch", "WebSearch", "Task", "Agent", "Skill", MCP_TOOLS];

const DEFAULT_MAX_TURNS = 15;
const DEFAULT_TIMEOUT_MS = 180_000;
const FILE_LOGIN_ONLY =
  "The Claude login of this project is only in files its agents can write, and the app's own Claude calls do not read those. Sign in again on the project's Claude login page, or set CLAUDE_CODE_OAUTH_TOKEN for the app.";

export interface ClaudeOneShotInput {
  projectId: string;
  prompt: string;
  /** Read this directory instead of the project's shared checkout (plans read the code their session starts from). */
  cwd?: string;
  /** Other directories the file tools may read. They are confined to the working directory and these. */
  readDirs?: string[];
  systemPrompt?: string;
  maxTurns?: number;
  timeoutMs?: number;
  /** No tools of any kind: the run judges only the text in its prompt. */
  noTools?: boolean;
  /**
   * Resume an existing Claude session (e.g. the execution run) so the turn has its full context. Such a call is the one
   * that keeps the project's own home (`needsProjectHome`).
   */
  resumeSessionId?: string;
  /** With resumeSessionId: branch into a new session instead of appending to the original. */
  forkSession?: boolean;
  /**
   * JSON Schema the final answer must satisfy (`claude --json-schema`). The CLI validates it and returns
   * `structured_output`; free-form JSON in prose was sometimes malformed (a reflection once closed its object early).
   */
  jsonSchema?: Record<string, unknown>;
  /** Hard spend cap for the run (`claude --max-budget-usd`). */
  maxBudgetUsd?: number;
  /** Model alias or id (`claude --model`), e.g. "sonnet" or "haiku". */
  model?: string;
  /** Reasoning effort (`claude --effort`). */
  effort?: PlaybookEffort;
  /** Where a person sets this run's model, named in the message when Claude refuses it. */
  modelSetting?: string;
  /** Where the spend is booked in the cost ledger. Defaults to "other". */
  usageSource?: ClaudeUsageSource;
  /** Id of the record the run belongs to (playbook run, investigation, ...), stored with the ledger entry. */
  usageRefId?: string;
  requestId?: string;
  sessionId?: string;
  /** `claude --no-session-persistence`: the CLI is told not to save the session, so it cannot be resumed. */
  noSessionPersistence?: boolean;
}

export type ClaudeOneShotFailureCode = "auth_unavailable" | "timeout" | "process_error" | "claude_error" | "invalid_output" | "model_refused";

/** Why a run was cut short: spend cap, turn limit or wall-clock timeout. */
export type ClaudeOneShotStopReason = "budget" | "turns" | "timeout";

export type ClaudeOneShotResult =
  | { ok: true; text: string; claudeSessionId?: string; costUsd?: number; usage?: ClaudeTokenUsage; numTurns?: number; /** The models the CLI reports it used, the one that cost most first: small helper calls can run on another one. */ models?: string[] }
  | {
      ok: false;
      code: ClaudeOneShotFailureCode;
      reason: string;
      stopReason?: ClaudeOneShotStopReason;
      /** A settings file, and not the account, is the likely reason that the model could not be used. */
      settingsRefused?: true;
      /** Partial spend and tokens, reported even when the run did not finish. */
      costUsd?: number;
      usage?: ClaudeTokenUsage;
      claudeSessionId?: string;
      numTurns?: number;
    };

export interface ClaudeOneShotRuntime {
  cwd: string;
  uid?: number;
  gid?: number;
  env: NodeJS.ProcessEnv;
  auth: ClaudeRuntimeAuthInfo;
}

type SpawnFn = (
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdio: "pipe"; uid?: number; gid?: number }
) => ChildProcessWithoutNullStreams;

export interface ClaudeOneShotDeps {
  spawnImpl?: SpawnFn;
  resolveRuntime?: (projectId: string) => Promise<ClaudeOneShotRuntime>;
  claudeBinary?: string;
}

/** Resolves cwd, Unix identity and auth for a project exactly as the live stream route does. */
async function resolveProjectRuntime(projectId: string): Promise<ClaudeOneShotRuntime> {
  const settings = getSystemSettings();
  const cwd = join(settings.sourceCodeRoot, projectId, "repo");
  const identity = ensureProjectUnixIdentity(projectId);
  makeProjectDirectory(identity, cwd);
  const auth = await resolveClaudeRuntimeAuth({
    env: withProjectEnv(projectId),
    uid: identity.uid,
    gid: identity.gid,
    cwd
  });
  return {
    cwd,
    uid: identity.uid,
    gid: identity.gid,
    env: withProjectEnv(projectId, auth.env),
    auth: auth.info
  };
}

/**
 * The one exception to the private home: a conversation to resume is stored in the project's home, which its agents can
 * write. The isolation arguments and variables still apply. Only the session reflection does this; its conversation is
 * itself the agent's, so its answer is no check of that agent's work.
 */
function needsProjectHome(input: Pick<ClaudeOneShotInput, "resumeSessionId">): boolean {
  return Boolean(input.resumeSessionId?.trim());
}

export function buildOneShotArgs(
  input: Pick<
    ClaudeOneShotInput,
    "noTools" | "readDirs" | "systemPrompt" | "maxTurns" | "resumeSessionId" | "forkSession" | "jsonSchema" | "maxBudgetUsd" | "model" | "effort" | "noSessionPersistence"
  >
): string[] {
  const args = [
    "-p",
    "--output-format",
    "json",
    "--max-turns",
    String(input.maxTurns ?? DEFAULT_MAX_TURNS),
    ...ISOLATION_ARGS,
    // The built-in tools that exist for the run ("" for none); --allowedTools lets it use them without being asked.
    "--tools",
    ...(input.noTools ? [""] : [READ_ONLY_TOOLS.join(","), "--allowedTools", READ_ONLY_TOOLS.join(",")]),
    "--disallowedTools",
    (input.noTools ? [...READ_ONLY_TOOLS, ...DENIED_TOOLS] : DENIED_TOOLS).join(",")
  ];
  if (input.readDirs?.length && !input.noTools) {
    args.push("--add-dir", ...input.readDirs);
  }
  if (input.systemPrompt?.trim()) {
    args.push("--append-system-prompt", input.systemPrompt.trim());
  }
  if (input.jsonSchema) {
    args.push("--json-schema", JSON.stringify(input.jsonSchema));
  }
  if (typeof input.maxBudgetUsd === "number" && Number.isFinite(input.maxBudgetUsd) && input.maxBudgetUsd > 0) {
    args.push("--max-budget-usd", String(input.maxBudgetUsd));
  }
  if (input.model?.trim()) {
    args.push("--model", input.model.trim());
  }
  if (input.effort) {
    args.push("--effort", input.effort);
  }
  if (input.noSessionPersistence) {
    args.push("--no-session-persistence");
  }
  if (input.resumeSessionId?.trim()) {
    args.push("--resume", input.resumeSessionId.trim());
    if (input.forkSession) {
      args.push("--fork-session");
    }
  }
  return args;
}

interface CliResultPayload {
  type?: unknown;
  subtype?: unknown;
  is_error?: unknown;
  result?: unknown;
  structured_output?: unknown;
  session_id?: unknown;
  total_cost_usd?: unknown;
  usage?: unknown;
  modelUsage?: unknown;
  num_turns?: unknown;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Reads the CLI result's `usage` block (snake_case token counters). */
export function parseTokenUsage(raw: unknown): ClaudeTokenUsage | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const usage = raw as Record<string, unknown>;
  return {
    inputTokens: numberOrZero(usage.input_tokens),
    outputTokens: numberOrZero(usage.output_tokens),
    cacheCreationTokens: numberOrZero(usage.cache_creation_input_tokens),
    cacheReadTokens: numberOrZero(usage.cache_read_input_tokens)
  };
}

/**
 * Token usage of a whole run. The CLI's per-model `modelUsage` totals are preferred: when a run is stopped by
 * --max-budget-usd its top-level `usage` block is all zeros while `modelUsage` still has the real counts
 * (recorded in tests/fixtures/claude-cli/result-budget-stopped.json). Falls back to `usage`.
 */
export function parseResultUsage(result: { usage?: unknown; modelUsage?: unknown }): ClaudeTokenUsage | undefined {
  if (result.modelUsage && typeof result.modelUsage === "object") {
    const models = Object.values(result.modelUsage as Record<string, unknown>).filter(
      (entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object"
    );
    if (models.length > 0) {
      const sum = (field: string) => models.reduce((total, model) => total + numberOrZero(model[field]), 0);
      return {
        inputTokens: sum("inputTokens"),
        outputTokens: sum("outputTokens"),
        cacheCreationTokens: sum("cacheCreationInputTokens"),
        cacheReadTokens: sum("cacheReadInputTokens")
      };
    }
  }
  return parseTokenUsage(result.usage);
}

/** The models of a run's `modelUsage`, the main one (most cost, then most output) first. */
function usedModels(modelUsage: object): string[] {
  const share = (value: unknown, field: string) => numberOrZero((value as Record<string, unknown> | null)?.[field]);
  return Object.entries(modelUsage)
    .sort(([, a], [, b]) => share(b, "costUSD") - share(a, "costUSD") || share(b, "outputTokens") - share(a, "outputTokens"))
    .map(([model]) => model);
}

function stopReasonForSubtype(subtype: unknown): ClaudeOneShotStopReason | undefined {
  if (subtype === "error_max_budget_usd") {
    return "budget";
  }
  if (subtype === "error_max_turns") {
    return "turns";
  }
  return undefined;
}

/** Parses `claude -p --output-format json` stdout (a single result object, or an event array in verbose mode). */
export function parseOneShotOutput(stdout: string): ClaudeOneShotResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.trim());
  } catch {
    return { ok: false, code: "invalid_output", reason: "Claude returned output that was not valid JSON." };
  }

  const candidates = Array.isArray(parsed) ? parsed : [parsed];
  const result = [...candidates]
    .reverse()
    .find((entry): entry is CliResultPayload => Boolean(entry) && typeof entry === "object" && (entry as CliResultPayload).type === "result");

  if (!result) {
    return { ok: false, code: "invalid_output", reason: "Claude output did not include a result." };
  }

  const text = typeof result.result === "string" ? result.result : "";
  if (result.is_error === true || (typeof result.subtype === "string" && result.subtype !== "success")) {
    const subtype = typeof result.subtype === "string" ? result.subtype : undefined;
    const stopReason = stopReasonForSubtype(subtype);
    const detail =
      stopReason === "budget"
        ? "the run hit its spend limit (error_max_budget_usd)"
        : stopReason === "turns"
          ? "the run hit its turn limit (error_max_turns)"
          : text || subtype || "unknown error";
    return {
      ok: false,
      code: "claude_error",
      reason: `Claude did not finish successfully: ${detail}`,
      stopReason,
      costUsd: typeof result.total_cost_usd === "number" ? result.total_cost_usd : undefined,
      usage: parseResultUsage(result),
      claudeSessionId: typeof result.session_id === "string" ? result.session_id : undefined,
      numTurns: typeof result.num_turns === "number" ? result.num_turns : undefined
    };
  }

  // With --json-schema the validated object is authoritative; hand it to the callers' parsers as JSON text.
  const structured = result.structured_output;
  return {
    ok: true,
    text: structured !== undefined && structured !== null && typeof structured === "object" ? JSON.stringify(structured) : text,
    claudeSessionId: typeof result.session_id === "string" ? result.session_id : undefined,
    costUsd: typeof result.total_cost_usd === "number" ? result.total_cost_usd : undefined,
    usage: parseResultUsage(result),
    numTurns: typeof result.num_turns === "number" ? result.num_turns : undefined,
    ...(result.modelUsage && typeof result.modelUsage === "object" ? { models: usedModels(result.modelUsage) } : {})
  };
}

/**
 * Runs a single non-interactive, read-only Claude turn in the project's checkout
 * as the project's Unix user, and returns the final result text.
 */
export async function runClaudeOneShot(input: ClaudeOneShotInput, deps: ClaudeOneShotDeps = {}): Promise<ClaudeOneShotResult> {
  const context = { requestId: input.requestId, projectId: input.projectId, sessionId: input.sessionId };
  const startedAt = Date.now();

  let runtime: ClaudeOneShotRuntime;
  try {
    runtime = await (deps.resolveRuntime ?? resolveProjectRuntime)(input.projectId);
  } catch (error) {
    logger.error("runtime resolution failed", { ...context, error: serializeError(error) });
    return { ok: false, code: "process_error", reason: "Could not prepare the project runtime for Claude." };
  }

  if (runtime.auth.mode === "unavailable") {
    logger.warn("auth unavailable", { ...context, reason: runtime.auth.reason });
    return {
      ok: false,
      code: "auth_unavailable",
      reason: runtime.auth.reason || "Claude authentication is unavailable."
    };
  }

  if (input.cwd) {
    runtime = { ...runtime, cwd: input.cwd };
  }

  const { uid, gid } = runtime;
  let home: PrivateHome | undefined;
  if (!needsProjectHome(input)) {
    if (!hasEnvironmentLogin(runtime.env)) {
      // Never the project's home instead: an agent could bring that about by removing the stored token.
      logger.warn("auth unavailable", { ...context, reason: "the login is only in files of the project's home" });
      return { ok: false, code: "auth_unavailable", reason: FILE_LOGIN_ONLY };
    }
    try {
      home = makePrivateHome({ uid, gid });
    } catch (error) {
      logger.error("private home failed", { ...context, error: serializeError(error) });
      return { ok: false, code: "process_error", reason: "Could not prepare a private folder for Claude." };
    }
  }
  const env = isolatedEnv(runtime.env, home?.dir);
  const removeHome = async () => {
    try {
      await home?.remove();
    } catch (error) {
      logger.warn("private home not removed", { ...context, folder: home?.dir, error: serializeError(error) });
    }
  };

  const spawnProcess = deps.spawnImpl ?? (spawn as SpawnFn);
  const args = buildOneShotArgs(input);
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  logger.info("one-shot start", {
    ...context,
    authMode: runtime.auth.mode,
    maxTurns: input.maxTurns ?? DEFAULT_MAX_TURNS,
    timeoutMs,
    maxBudgetUsd: input.maxBudgetUsd,
    model: input.model,
    effort: input.effort
  });

  // Resolved once the process has ended: on a timeout that is after the result, and possibly never.
  let ended = () => {};
  const processEnded = new Promise<void>((resolve) => {
    ended = resolve;
  });
  const result = await new Promise<ClaudeOneShotResult>((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";

    const finish = (outcome: ClaudeOneShotResult) => {
      if (settled) {
        return;
      }
      settled = true;
      const asked = input.model?.trim();
      const refusal =
        !outcome.ok && !outcome.stopReason && (outcome.code === "claude_error" || outcome.code === "process_error")
          ? modelRefusal(outcome.reason, asked, outcome.code === "process_error")
          : undefined;
      let result: ClaudeOneShotResult = outcome;
      if (!outcome.ok && refusal === "refused") {
        result = { ...outcome, code: "model_refused", reason: modelRefusedSentence(asked, input.modelSetting ?? "this kind of run in the app's code") };
      } else if (!outcome.ok && refusal === "settings") {
        // An ordinary failure of this run: another run may read other settings.
        result = { ...outcome, reason: modelSettingsSentence(asked), settingsRefused: true };
      }
      if (result.ok && reportedAnother(input.model, result.models ?? [])) {
        logger.warn("claude used another model than the one asked for", { ...context, model: input.model, reported: result.models });
      }
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      if (typeof result.costUsd === "number" && result.costUsd > 0) {
        try {
          recordClaudeUsage({
            projectId: input.projectId,
            source: input.usageSource ?? "other",
            costUsd: result.costUsd,
            usage: result.usage,
            refId: input.usageRefId,
            model: input.model?.trim() || undefined,
            effort: input.effort
          });
        } catch (error) {
          logger.warn("usage record failed", { ...context, error: serializeError(error) });
        }
      }
      if (result.ok) {
        logger.info("one-shot end", { ...context, durationMs, costUsd: result.costUsd, claudeSessionId: result.claudeSessionId });
      } else {
        logger.warn("one-shot failed", { ...context, durationMs, code: result.code, reason: result.reason });
      }
      resolve(result);
    };

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnProcess(deps.claudeBinary || "claude", args, {
        cwd: runtime.cwd,
        env,
        stdio: "pipe",
        uid,
        gid
      });
    } catch (error) {
      logger.error("spawn failed", { ...context, error: serializeError(error) });
      resolve({ ok: false, code: "process_error", reason: "Could not start the Claude CLI." });
      return;
    }

    const timer = setTimeout(() => {
      // Settle before killing so the close handler cannot report the kill as a crash.
      finish({
        ok: false,
        code: "timeout",
        stopReason: "timeout",
        reason: `Claude did not respond within ${Math.round(timeoutMs / 1000)} seconds.`
      });
      child.kill("SIGTERM");
    }, timeoutMs);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      logger.error("process error", { ...context, error: serializeError(error) });
      finish({ ok: false, code: "process_error", reason: `Claude CLI failed to run: ${error.message}` });
    });

    child.on("close", (code, signal) => {
      ended();
      if (settled) {
        return;
      }
      const parsed = stdout.trim() ? parseOneShotOutput(stdout) : undefined;
      if (parsed) {
        finish(parsed);
        return;
      }
      const detail = stderr.trim().split("\n").slice(-3).join(" ").slice(0, 500);
      finish({
        ok: false,
        code: "process_error",
        reason: `Claude CLI exited (${signal ?? `code ${String(code)}`}) without a result${detail ? `: ${detail}` : "."}`
      });
    });

    child.stdin.on("error", () => {
      // The process may exit before reading stdin; the close handler reports the outcome.
    });
    child.stdin.end(input.prompt);
  });
  if (!result.ok && result.code === "timeout") {
    void processEnded.then(removeHome);
  } else {
    await removeHome();
  }
  return result;
}
