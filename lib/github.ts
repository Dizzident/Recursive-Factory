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

export async function createGithubRepositoryRemote(input: {
  accessToken: string;
  githubOrg: string;
  githubRepoName: string;
  description: string;
}): Promise<
  | { ok: true; value: { id: string; githubUrl: string } }
  | { ok: false; error: "repository_exists" | "github_api_failure"; errorDescription: string }
> {
  const response = await fetch(`https://api.github.com/orgs/${encodeURIComponent(input.githubOrg)}/repos`, {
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
