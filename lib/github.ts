import { randomBytes } from "node:crypto";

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
  name: string;
  status: string;
  conclusion: string | null;
  branch: string;
  event: string;
  createdAt: string;
  url: string;
}

/** Latest GitHub Actions runs of a branch (read-only). Never throws; failures are returned as a message. */
export async function fetchGithubWorkflowRuns(input: {
  accessToken: string;
  owner: string;
  name: string;
  branch?: string;
  limit?: number;
}): Promise<{ ok: true; runs: GithubWorkflowRunSummary[] } | { ok: false; reason: string }> {
  const query = new URLSearchParams({ per_page: String(input.limit ?? 5) });
  if (input.branch) {
    query.set("branch", input.branch);
  }
  try {
    const response = await fetch(
      `https://api.github.com/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.name)}/actions/runs?${query.toString()}`,
      { headers: githubApiHeaders(input.accessToken), signal: AbortSignal.timeout(10_000) }
    );
    if (!response.ok) {
      return { ok: false, reason: `GitHub responded with status ${response.status}.` };
    }
    const payload = (await response.json().catch(() => ({}))) as {
      workflow_runs?: Array<{
        name?: string;
        status?: string;
        conclusion?: string | null;
        head_branch?: string;
        event?: string;
        created_at?: string;
        html_url?: string;
      }>;
    };
    return {
      ok: true,
      runs: (payload.workflow_runs ?? []).map((run) => ({
        name: run.name ?? "workflow",
        status: run.status ?? "unknown",
        conclusion: run.conclusion ?? null,
        branch: run.head_branch ?? "",
        event: run.event ?? "",
        createdAt: run.created_at ?? "",
        url: run.html_url ?? ""
      }))
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "GitHub request failed." };
  }
}
