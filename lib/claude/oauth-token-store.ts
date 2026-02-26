import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const OAUTH_TOKEN_PATTERN = /sk-ant-oat01-[A-Za-z0-9_-]{20,}/g;
const OAUTH_TOKEN_FILE = ".claude_code_oauth_token";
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

export function readProjectClaudeOAuthToken(homeDir: string): string | undefined {
  const path = resolveProjectClaudeOAuthTokenPath(homeDir);
  if (!existsSync(path)) {
    return undefined;
  }

  const raw = readFileSync(path, "utf8").trim();
  if (!raw) {
    return undefined;
  }

  const tokens = extractClaudeOAuthTokens(raw);
  return tokens[0];
}

export function writeProjectClaudeOAuthToken(input: {
  homeDir: string;
  token: string;
  uid?: number;
  gid?: number;
}): string {
  const claudeDir = join(input.homeDir, ".claude");
  mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
  const path = resolveProjectClaudeOAuthTokenPath(input.homeDir);
  writeFileSync(path, `${input.token.trim()}\n`, { mode: 0o600 });

  if (
    typeof process.getuid === "function" &&
    process.getuid() === 0 &&
    typeof input.uid === "number" &&
    typeof input.gid === "number"
  ) {
    chownSync(path, input.uid, input.gid);
    chmodSync(path, 0o600);
  }

  return path;
}
