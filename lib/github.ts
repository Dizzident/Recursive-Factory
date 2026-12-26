import { randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

import { getGithubAppCredentials } from "@/lib/mock-db";

type GithubConfig = {
  clientId: string;
  clientSecret: string;
  callbackUrl: string;
};

type PendingGithubState = {
  userId: string;
  nextPath: string;
  createdAt: number;
};

const pendingStates = new Map<string, PendingGithubState>();
const stateTtlMs = 10 * 60 * 1000;

function getGithubConfig():
  | { ok: true; value: GithubConfig }
  | { ok: false; error: "missing_config"; errorDescription: string } {
  const credentials = getGithubAppCredentials();
  if (!credentials) {
    return {
      ok: false,
      error: "missing_config",
      errorDescription: "GitHub app settings are not configured in the application."
    };
  }

  return {
    ok: true,
    value: {
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      callbackUrl: credentials.callbackUrl
    }
  };
}

function pruneExpiredStates(nowMs: number): void {
  for (const [state, value] of pendingStates.entries()) {
    if (value.createdAt + stateTtlMs < nowMs) {
      pendingStates.delete(state);
    }
  }
}

export function createGithubConnectStart(input: { userId: string; nextPath: string }):
  | { ok: true; authorizeUrl: string }
  | { ok: false; error: "missing_config"; errorDescription: string } {
  const config = getGithubConfig();
  if (!config.ok) {
    return config;
  }

  const nowMs = Date.now();
  pruneExpiredStates(nowMs);

  const state = randomBytes(24).toString("hex");
  pendingStates.set(state, {
    userId: input.userId,
    nextPath: input.nextPath,
    createdAt: nowMs
  });

  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", config.value.clientId);
  url.searchParams.set("redirect_uri", config.value.callbackUrl);
  url.searchParams.set("scope", "read:org repo delete_repo");
  url.searchParams.set("state", state);

  return { ok: true, authorizeUrl: url.toString() };
}

export function consumeGithubConnectState(state: string): PendingGithubState | undefined {
  const value = pendingStates.get(state);
  if (!value) {
    return undefined;
  }
  pendingStates.delete(state);
  if (value.createdAt + stateTtlMs < Date.now()) {
    return undefined;
  }
  return value;
}

export async function exchangeGithubCodeForToken(input: {
  code: string;
}): Promise<
  | { ok: true; accessToken: string; scopes: string[] }
  | { ok: false; error: "missing_config" | "oauth_exchange_failed"; errorDescription: string }
> {
  const config = getGithubConfig();
  if (!config.ok) {
    return config;
  }

  const response = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      client_id: config.value.clientId,
      client_secret: config.value.clientSecret,
      code: input.code,
      redirect_uri: config.value.callbackUrl
    }).toString()
  });

  const payload = (await response.json()) as {
    access_token?: string;
    scope?: string;
    error?: string;
    error_description?: string;
  };

  if (!response.ok || !payload.access_token) {
    return {
      ok: false,
      error: "oauth_exchange_failed",
      errorDescription: payload.error_description || payload.error || "Failed to exchange OAuth code with GitHub."
    };
  }

  const scopes = (payload.scope || "")
    .split(",")
    .map((scope) => scope.trim())
    .filter(Boolean);

  return {
    ok: true,
    accessToken: payload.access_token,
    scopes
  };
}

export async function fetchGithubOrganizations(accessToken: string): Promise<string[]> {
  const response = await fetch("https://api.github.com/user/orgs?per_page=100", {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${accessToken}`,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });
  if (!response.ok) {
    return [];
  }
  const payload = (await response.json()) as Array<{ login?: string }>;
  return payload
    .map((org) => org.login?.trim() || "")
    .filter(Boolean);
}

function githubApiHeaders(accessToken: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${accessToken}`,
    "X-GitHub-Api-Version": "2022-11-28"
  };
}

/**
 * Revokes one token of this OAuth app (DELETE /applications/{client_id}/token), leaving the user's grant alone.
 * When GitHub refuses, the token is tried once: a 401 means it is already invalid. The result never holds the token.
 */
export async function revokeGithubToken(
  accessToken: string
): Promise<{ ok: true; alreadyInvalid: boolean } | { ok: false; reason: "missing_config" | "refused" | "unreachable" }> {
  const config = getGithubConfig();
  if (!config.ok) {
    return { ok: false, reason: "missing_config" };
  }
  try {
    const response = await fetch(`https://api.github.com/applications/${encodeURIComponent(config.value.clientId)}/token`, {
      method: "DELETE",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Basic ${Buffer.from(`${config.value.clientId}:${config.value.clientSecret}`).toString("base64")}`,
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28"
      },
      body: JSON.stringify({ access_token: accessToken }),
      signal: AbortSignal.timeout(15_000)
    });
    if (response.status === 204) {
      return { ok: true, alreadyInvalid: false };
    }
    const check = await fetch("https://api.github.com/user", { headers: githubApiHeaders(accessToken), signal: AbortSignal.timeout(15_000) });
    return check.status === 401 ? { ok: true, alreadyInvalid: true } : { ok: false, reason: "refused" };
  } catch {
    return { ok: false, reason: "unreachable" };
  }
}

/** The login of the GitHub account the token belongs to (its personal account). */
export async function fetchGithubViewerLogin(accessToken: string): Promise<string | undefined> {
  try {
    const response = await fetch("https://api.github.com/user", { headers: githubApiHeaders(accessToken) });
    if (!response.ok) {
      return undefined;
    }
    const payload = (await response.json()) as { login?: string };
    return payload.login?.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** Personal account first, then organizations, without duplicates. */
export async function fetchGithubAccounts(accessToken: string): Promise<string[]> {
  const [viewer, organizations] = await Promise.all([fetchGithubViewerLogin(accessToken), fetchGithubOrganizations(accessToken)]);
  return Array.from(new Set([...(viewer ? [viewer] : []), ...organizations]));
}

export type GithubRepositoryLookup =
  | {
      ok: true;
      value: { id: string; owner: string; name: string; githubUrl: string; defaultBranch: string; canPush: boolean; archived: boolean };
    }
  | { ok: false; error: "repository_not_found" | "github_api_failure"; errorDescription: string };

/** Looks up an existing repository the token can see (used to import it as a project's parent repository). */
export async function fetchGithubRepository(input: { accessToken: string; owner: string; name: string }): Promise<GithubRepositoryLookup> {
  let response: Response;
  try {
    response = await fetch(`https://api.github.com/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}`, {
      headers: githubApiHeaders(input.accessToken)
    });
  } catch (error) {
    return { ok: false, error: "github_api_failure", errorDescription: error instanceof Error ? error.message : "GitHub request failed." };
  }
  if (response.status === 404 || response.status === 403) {
    return {
      ok: false,
      error: "repository_not_found",
      errorDescription: `Repository ${input.owner}/${input.name} was not found or the GitHub connection cannot access it.`
    };
  }
  const payload = (await response.json().catch(() => ({}))) as {
    id?: number;
    name?: string;
    html_url?: string;
    default_branch?: string;
    archived?: boolean;
    owner?: { login?: string };
    permissions?: { push?: boolean };
    message?: string;
  };
  if (!response.ok || !payload.id || !payload.html_url || !payload.name || !payload.owner?.login) {
    return { ok: false, error: "github_api_failure", errorDescription: payload.message || "GitHub repository lookup failed." };
  }
  return {
    ok: true,
    value: {
      id: String(payload.id),
      owner: payload.owner.login,
      name: payload.name,
      githubUrl: payload.html_url,
      defaultBranch: payload.default_branch || "main",
      canPush: payload.permissions?.push === true,
      archived: payload.archived === true
    }
  };
}

export async function createGithubRepositoryRemote(input: {
  accessToken: string;
  githubOrg: string;
  githubRepoName: string;
  description: string;
}): Promise<
  | { ok: true; value: { id: string; githubUrl: string } }
  | { ok: false; error: "repository_exists" | "github_api_failure"; errorDescription: string }
> {
  // Repositories for the token's own (personal) account are created via /user/repos; /orgs/<login>/repos 404s for users.
  const viewer = await fetchGithubViewerLogin(input.accessToken);
  const isPersonalAccount = Boolean(viewer) && viewer!.toLowerCase() === input.githubOrg.toLowerCase();
  const endpoint = isPersonalAccount
    ? "https://api.github.com/user/repos"
    : `https://api.github.com/orgs/${encodeURIComponent(input.githubOrg)}/repos`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${input.accessToken}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      name: input.githubRepoName,
      description: input.description,
      private: true,
      auto_init: true
    })
  });

  const payload = (await response.json()) as {
    id?: number;
    html_url?: string;
    message?: string;
  };

  if (response.status === 422) {
    return {
      ok: false,
      error: "repository_exists",
      errorDescription: payload.message || "Repository already exists or cannot be created."
    };
  }
  if (!response.ok || !payload.id || !payload.html_url) {
    return {
      ok: false,
      error: "github_api_failure",
      errorDescription: payload.message || "GitHub repository creation failed."
    };
  }

  return {
    ok: true,
    value: {
      id: String(payload.id),
      githubUrl: payload.html_url
    }
  };
}

export async function deleteGithubRepositoryRemote(input: {
  accessToken: string;
  githubOrg: string;
  githubRepoName: string;
}): Promise<{ ok: true } | { ok: false; error: "github_api_failure"; errorDescription: string }> {
  const response = await fetch(`https://api.github.com/repos/${encodeURIComponent(input.githubOrg)}/${encodeURIComponent(input.githubRepoName)}`, {
    method: "DELETE",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${input.accessToken}`,
      "X-GitHub-Api-Version": "2022-11-28"
    }
  });

  if (response.status === 204) {
    return { ok: true };
  }

  let message = "GitHub repository deletion failed.";
  try {
    const payload = (await response.json()) as { message?: string };
    if (payload.message) {
      message = payload.message;
    }
  } catch {
    // Ignore non-JSON payloads and keep default message.
  }

  return {
    ok: false,
    error: "github_api_failure",
    errorDescription: message
  };
}

export interface GithubWorkflowRunSummary {
  id: number;
  workflowId: number;
  name: string;
  status: string;
  conclusion: string | null;
  branch: string;
  headSha: string;
  /** `owner/name` of the repository the run's commit is in; differs from the repository for runs from a fork. */
  headRepository: string;
  event: string;
  createdAt: string;
  url: string;
  /** 1, or higher after the run was run again under the same id. */
  attempt: number;
  /** The workflow file the run comes from, such as `.github/workflows/ci.yml`; empty when GitHub did not say. */
  path?: string;
}

export type GithubReadFailure = { ok: false; reason: string; rateLimited?: true };

const ACTIONS_TIMEOUT_MS = 10_000;

function statusFailure(status: number): GithubReadFailure {
  return { ok: false, reason: `GitHub responded with status ${status}.`, ...(status === 403 || status === 429 ? { rateLimited: true as const } : {}) };
}

function actionsUrl(owner: string, name: string, path: string): string {
  return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/${path}`;
}

/** Latest GitHub Actions runs of a branch (read-only). Never throws; failures are returned as a message. */
export async function fetchGithubWorkflowRuns(input: {
  accessToken: string;
  owner: string;
  name: string;
  branch?: string;
  limit?: number;
  status?: "completed";
  event?: "push";
  /** Only runs of exactly this commit. */
  headSha?: string;
}): Promise<{ ok: true; runs: GithubWorkflowRunSummary[] } | GithubReadFailure> {
  const query = new URLSearchParams({ per_page: String(input.limit ?? 5) });
  for (const key of ["branch", "status", "event"] as const) {
    const value = input[key];
    if (value) {
      query.set(key, value);
    }
  }
  if (input.headSha) {
    query.set("head_sha", input.headSha);
  }
  try {
    const response = await fetch(actionsUrl(input.owner, input.name, `runs?${query.toString()}`), {
      headers: githubApiHeaders(input.accessToken),
      signal: AbortSignal.timeout(ACTIONS_TIMEOUT_MS)
    });
    if (!response.ok) {
      return statusFailure(response.status);
    }
    const payload = (await response.json().catch(() => ({}))) as {
      workflow_runs?: Array<{
        id?: number;
        workflow_id?: number;
        name?: string;
        status?: string;
        conclusion?: string | null;
        head_branch?: string;
        head_sha?: string;
        head_repository?: { full_name?: string } | null;
        event?: string;
        created_at?: string;
        html_url?: string;
        run_attempt?: number;
        path?: string;
      }>;
    };
    return {
      ok: true,
      runs: (payload.workflow_runs ?? []).map((run) => ({
        id: run.id ?? 0,
        workflowId: run.workflow_id ?? 0,
        name: run.name ?? "workflow",
        status: run.status ?? "unknown",
        conclusion: run.conclusion ?? null,
        branch: run.head_branch ?? "",
        headSha: run.head_sha ?? "",
        headRepository: run.head_repository?.full_name ?? "",
        event: run.event ?? "",
        createdAt: run.created_at ?? "",
        url: run.html_url ?? "",
        attempt: run.run_attempt ?? 1,
        path: typeof run.path === "string" ? run.path : ""
      }))
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "GitHub request failed." };
  }
}

export interface GithubWorkflowJob {
  id: number;
  name: string;
  conclusion: string | null;
  failedSteps: string[];
  /** How many steps GitHub lists for the job; undefined when it sends no step list. */
  stepCount?: number;
}

/** The jobs of a run's latest attempt (read-only, at most 50). Never throws. */
export async function fetchGithubRunJobs(input: {
  accessToken: string;
  owner: string;
  name: string;
  runId: number;
}): Promise<{ ok: true; jobs: GithubWorkflowJob[]; complete: boolean } | GithubReadFailure> {
  try {
    const response = await fetch(actionsUrl(input.owner, input.name, `runs/${Math.trunc(input.runId)}/jobs?filter=latest&per_page=50`), {
      headers: githubApiHeaders(input.accessToken),
      signal: AbortSignal.timeout(ACTIONS_TIMEOUT_MS)
    });
    if (!response.ok) {
      return statusFailure(response.status);
    }
    const payload = (await response.json()) as {
      total_count?: number;
      jobs?: Array<{ id?: number; name?: string; conclusion?: string | null; steps?: Array<{ name?: string; conclusion?: string | null }> }>;
    };
    if (!Array.isArray(payload.jobs)) {
      return { ok: false, reason: "GitHub returned no job list." };
    }
    return {
      ok: true,
      // False when the run may have more jobs than the list holds.
      complete: payload.jobs.length <= 50 && (typeof payload.total_count === "number" ? payload.total_count <= payload.jobs.length : payload.jobs.length < 50),
      jobs: payload.jobs.slice(0, 50).map((job) => ({
        id: job.id ?? 0,
        name: job.name ?? "job",
        conclusion: job.conclusion ?? null,
        stepCount: Array.isArray(job.steps) ? job.steps.length : undefined,
        failedSteps: (job.steps ?? [])
          .filter((step) => step.conclusion === "failure" || step.conclusion === "timed_out")
          .map((step) => step.name ?? "step")
      }))
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "GitHub request failed." };
  }
}

/**
 * The messages GitHub attached to one job (read-only; a job's id is its check run's id). The text is from outside the
 * app. Never throws, and an unreadable answer is no messages: a refusal here must not stop the CI watch as a rate limit.
 */
export async function fetchGithubJobNotes(input: { accessToken: string; owner: string; name: string; jobId: number }): Promise<string[]> {
  try {
    const url = `https://api.github.com/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}/check-runs/${Math.trunc(input.jobId)}/annotations`;
    const response = await fetch(url, { headers: githubApiHeaders(input.accessToken), redirect: "error", signal: AbortSignal.timeout(ACTIONS_TIMEOUT_MS) });
    if (!response.ok) {
      return [];
    }
    const payload = (await response.json()) as Array<{ message?: unknown } | null>;
    return Array.isArray(payload) ? payload.flatMap((note) => (typeof note?.message === "string" ? [note.message] : [])) : [];
  } catch {
    return [];
  }
}

/**
 * The only hosts a job log redirect is followed to: the Actions results storage accounts and Actions hosts GitHub
 * lists at https://api.github.com/meta (read 2026-12-22). Another host makes the log unreadable.
 */
const LOG_HOSTS = [/^productionresultssa(?:1?\d|[34]\d|1\d\d)\.blob\.core\.windows\.net$/, /^[a-z0-9-]+\.actions\.githubusercontent\.com$/];

const INTERNAL_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
  ["224.0.0.0", 3]
] as const) {
  INTERNAL_ADDRESSES.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 127],
  ["64:ff9b::", 96],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8]
] as const) {
  INTERNAL_ADDRESSES.addSubnet(network, prefix, "ipv6");
}

export type ResolveHost = (host: string) => Promise<string[]>;

const resolveHostAddresses: ResolveHost = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address);

/** Private, loopback, link-local and other non-public addresses (IPv4-mapped IPv6 is judged as its IPv4 address). */
export function isInternalAddress(address: string): boolean {
  const family = isIP(address);
  return !family || INTERNAL_ADDRESSES.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * What may be said about an error beside a reason: its class and code, never its message or stack, which can name the
 * signed log address. A character pattern, not a judgement: short text of the allowed characters passes it.
 */
export interface LogErrorLabel {
  errorName: string;
  errorCode?: string;
}

const ERROR_LABEL = /^[A-Za-z0-9_.:-]{1,39}$/;

function labelPart(value: unknown): string | undefined {
  if (typeof value !== "string" && !(typeof value === "number" && Number.isFinite(value))) {
    return undefined;
  }
  const text = String(value);
  return ERROR_LABEL.test(text) ? text : undefined;
}

function errorLabelOf(error: unknown): LogErrorLabel {
  try {
    const { name, code, cause } = Object(error) as { name?: unknown; code?: unknown; cause?: unknown };
    const errorCode = labelPart(code === undefined ? (Object(cause) as { code?: unknown }).code : code);
    return { errorName: labelPart(name) ?? "UnknownError", ...(errorCode === undefined ? {} : { errorCode }) };
  } catch {
    // A property that throws when read must not break the "never throws" of the callers.
    return { errorName: "UnknownError" };
  }
}

/** The signed log address, when it may be fetched. The name is looked up again by fetch; TLS then has to match it. */
async function allowedLogUrl(location: string, resolveHost: ResolveHost): Promise<{ url: URL } | { url?: undefined; lookupError?: LogErrorLabel }> {
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return {};
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password || !LOG_HOSTS.some((host) => host.test(url.hostname))) {
    return {};
  }
  try {
    const addresses = await resolveHost(url.hostname);
    return addresses.length && !addresses.some(isInternalAddress) ? { url } : {};
  } catch (error) {
    return { lookupError: errorLabelOf(error) };
  }
}

/** Reads a body up to `maxBytes`, keeping only its last `tailBytes`; undefined when it is longer or missing. */
async function readTail(response: Response, maxBytes: number, tailBytes: number): Promise<{ text: string; bytes: number } | undefined> {
  const reader = response.body?.getReader();
  if (!reader) {
    return undefined;
  }
  const chunks: Buffer[] = [];
  let kept = 0;
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(Buffer.from(value));
    kept += value.byteLength;
    while (chunks.length > 1 && kept - chunks[0].length >= tailBytes) {
      kept -= chunks.shift()!.length;
    }
  }
  let buffer = Buffer.concat(chunks);
  if (total <= tailBytes) {
    return { text: buffer.toString("utf8"), bytes: total };
  }
  buffer = buffer.subarray(buffer.length - tailBytes);
  // The first line is cut off somewhere, perhaps inside a secret that would then not be recognised: drop it.
  const newline = buffer.indexOf(10);
  return { text: newline === -1 ? "" : buffer.subarray(newline + 1).toString("utf8"), bytes: total };
}

/**
 * The end of one job's log (read-only). GitHub answers with a redirect to a short-lived signed address, which is
 * fetched without the token. That address is never returned, logged or put in a reason. Never throws.
 */
export async function downloadGithubJobLog(input: {
  accessToken: string;
  owner: string;
  name: string;
  jobId: number;
  maxBytes: number;
  tailBytes: number;
  resolveHost?: ResolveHost;
}): Promise<{ ok: true; text: string; bytes: number } | (GithubReadFailure & LogErrorLabel)> {
  try {
    const redirect = await fetch(actionsUrl(input.owner, input.name, `jobs/${Math.trunc(input.jobId)}/logs`), {
      headers: githubApiHeaders(input.accessToken),
      redirect: "manual",
      signal: AbortSignal.timeout(ACTIONS_TIMEOUT_MS)
    });
    if (redirect.status !== 302) {
      return { ...statusFailure(redirect.status), errorName: "LogAddressStatus", errorCode: String(redirect.status) };
    }
    const allowed = await allowedLogUrl(redirect.headers.get("location") ?? "", input.resolveHost ?? resolveHostAddresses);
    const url = allowed.url;
    if (!url) {
      return { ok: false, reason: "The log redirect does not point to an allowed GitHub host.", ...(allowed.lookupError ?? { errorName: "LogRedirectRefused" }) };
    }
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(ACTIONS_TIMEOUT_MS) });
    if (!response.ok) {
      return { ok: false, reason: `The log download responded with status ${response.status}.`, errorName: "LogDownloadStatus", errorCode: String(response.status) };
    }
    const tail = await readTail(response, input.maxBytes, input.tailBytes);
    return tail ? { ok: true, ...tail } : { ok: false, reason: "The log is empty or over the size limit.", errorName: "LogUnusable" };
  } catch (error) {
    // The error could name the signed address: only its filtered name and code are kept.
    return { ok: false, reason: "The log download failed.", ...errorLabelOf(error) };
  }
}
