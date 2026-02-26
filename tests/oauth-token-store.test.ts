import { describe, expect, it } from "vitest";

import { extractClaudeOAuthTokens, redactClaudeOAuthTokens, sanitizeClaudeTerminalDebugText } from "@/lib/claude/oauth-token-store";

describe("oauth token store helpers", () => {
  it("extracts Claude OAuth tokens from text", () => {
    const token = "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890_abcd";
    const extracted = extractClaudeOAuthTokens(`prefix ${token} suffix`);
    expect(extracted).toEqual([token]);
  });

  it("redacts Claude OAuth tokens from text", () => {
    const token = "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890_abcd";
    const redacted = redactClaudeOAuthTokens(`token=${token}`);
    expect(redacted).not.toContain(token);
    expect(redacted).toContain("[redacted_oauth_token]");
  });

  it("extracts tokens when terminal wraps output with ANSI/control codes", () => {
    const tokenA = "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWX";
    const tokenB = "YZ1234567890_abcd";
    const wrapped = `\u001b[38;5;246m${tokenA}\r\n${tokenB}\u001b[39m`;
    const extracted = extractClaudeOAuthTokens(wrapped);
    expect(extracted).toContain(`${tokenA}${tokenB}`);
  });

  it("sanitizes debug text by stripping ANSI and redacting tokens", () => {
    const token = "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890_abcd";
    const sanitized = sanitizeClaudeTerminalDebugText(`\u001b[31m${token}\u001b[39m`);
    expect(sanitized).not.toContain("\u001b[31m");
    expect(sanitized).toContain("[redacted_oauth_token]");
  });
});
