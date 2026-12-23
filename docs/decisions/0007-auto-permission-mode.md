# 0007 Auto permission mode with denied tools

- **Status:** accepted
- **Date:** 2026-12-21

**Context.** Sessions started by the autopilot have no browser attached to answer permission prompts.

**Decision.** The system setting `sessionPermissionMode` defaults to `auto` (Claude Code auto mode); an administrator can set `manual`. Execution sessions allow `Read`, `Grep`, `Glob` up front and deny `Bash(rm *)` and `Bash(sudo *)` (`lib/claude/claude-session.ts`).

**Consequences.** Most tool calls are judged by Claude Code, not by this app. The deny list is narrow: the real boundary is the project Unix user (0002). In `manual` mode an unattended session waits; its owner is asked in a decision and can deny there, or allow in the conversation (0030).
