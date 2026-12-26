import { lstatSync } from "node:fs";
import { join } from "node:path";

import { getLogger, serializeError } from "@/lib/logging/logger";
import { makeProjectDirectory, ProjectFileError, readProjectFile, writeProjectFile } from "@/lib/project-files";

const logger = getLogger("claude.oauth-token-store");

const OAUTH_TOKEN_PATTERN = /sk-ant-oat01-[A-Za-z0-9_-]{20,}/g;
const OAUTH_TOKEN_FILE = ".claude_code_oauth_token";
const MAX_TOKEN_FILE_BYTES = 16 * 1024;
const ANSI_ESCAPE_PATTERN = /\x1b\[[0-9;?]*[A-Za-z]/g;

function normalizeTextForTokenMatching(text: string): string {
  return text.replace(ANSI_ESCAPE_PATTERN, "").replace(/[\r\n]+/g, "");
}

export function extractClaudeOAuthTokens(text: string): string[] {
  if (!text) {
    return [];
  }

  const directMatches = text.match(OAUTH_TOKEN_PATTERN) || [];
  const normalizedMatches = normalizeTextForTokenMatching(text).match(OAUTH_TOKEN_PATTERN) || [];
  return Array.from(new Set([...directMatches, ...normalizedMatches]));
}

export function redactClaudeOAuthTokens(text: string): string {
  if (!text) {
    return text;
  }
  return text.replace(OAUTH_TOKEN_PATTERN, "[redacted_oauth_token]");
}

export function sanitizeClaudeTerminalDebugText(text: string): string {
  if (!text) {
    return text;
  }
  const withoutAnsi = text.replace(ANSI_ESCAPE_PATTERN, "");
  return redactClaudeOAuthTokens(withoutAnsi);
}

export function resolveProjectClaudeOAuthTokenPath(homeDir: string): string {
  return join(homeDir, ".claude", OAUTH_TOKEN_FILE);
}

/** Whether anything stands where the project's login is stored, whatever it is. Only a clear "no such file" is a no. Nothing is opened. */
export function hasStoredClaudeOAuthToken(homeDir: string): boolean {
  try {
    lstatSync(resolveProjectClaudeOAuthTokenPath(homeDir));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** The token file is in the project's home, so it is read and written only as the project's user. */
export function readProjectClaudeOAuthToken(owner: { homeDir: string; uid: number; gid: number }): string | undefined {
  const path = resolveProjectClaudeOAuthTokenPath(owner.homeDir);
  // Only spares a process when there is no token.
  if (!hasStoredClaudeOAuthToken(owner.homeDir)) return undefined;

  try {
    const raw = readProjectFile(owner, path, { maxBytes: MAX_TOKEN_FILE_BYTES })?.trim();
    return raw ? extractClaudeOAuthTokens(raw)[0] : undefined;
  } catch (error) {
    // The error names the path and a code, never what is in the file.
    logger.warn("stored Claude login not read", {
      file: path,
      reason: error instanceof ProjectFileError ? error.code : "failed",
      error: serializeError(error)
    });
    return undefined;
  }
}

export function writeProjectClaudeOAuthToken(input: { homeDir: string; token: string; uid: number; gid: number }): string {
  const path = resolveProjectClaudeOAuthTokenPath(input.homeDir);
  makeProjectDirectory(input, join(input.homeDir, ".claude"), 0o700);
  writeProjectFile(input, path, `${input.token.trim()}\n`, 0o600);
  return path;
}
