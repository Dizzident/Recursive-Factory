#!/usr/bin/env node
// Agent host entry point: the long-lived process that owns the Claude CLI processes of the agents' conversations.
// This source imports the app's TypeScript, so node does not run it directly: scripts/build-agent-host.mjs bundles it,
// with its lib/ dependencies, into dist/agent-host.js:
//
//   npm run build:agent-host && node dist/agent-host.js
//
// See docs/AGENT_HOST.md. It needs root (it starts processes as the project users) and holds no app secrets.
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// One level up is the repository root, both from scripts/ and from the bundle in dist/.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { AgentHost } = await import("@/lib/agent-host/host");
const { resolveAgentHostSocketPath, resolveAgentHostStatePath } = await import("@/lib/agent-host/paths");
const { getLogger, serializeError } = await import("@/lib/logging/logger");

const logger = getLogger("agent-host");
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
const build = process.env.RF_BUILD_ID?.trim();
const hostVersion = build ? `${pkg.version}+${build}` : String(pkg.version);

if (typeof process.getuid === "function" && process.getuid() !== 0 && process.env.RF_AGENT_HOST_ALLOW_NON_ROOT !== "1") {
  logger.error("the agent host must run as root (it starts processes as the project users)");
  process.exit(1);
}

const host = new AgentHost({
  socketPath: resolveAgentHostSocketPath(),
  statePath: resolveAgentHostStatePath(),
  hostVersion,
  ownerUid: typeof process.getuid === "function" ? process.getuid() : 0,
  // In the container's own layer: no volume is mounted at /run (docker-compose.yml), so the web app cannot see it.
  tempRoot: "/run/rft"
});

try {
  await host.start();
} catch (error) {
  logger.error("agent host could not start", { error: serializeError(error) });
  process.exit(1);
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) {
    return;
  }
  stopping = true;
  logger.info("agent host stopping", { signal });
  await host.close();
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("uncaughtException", (error) => logger.error("uncaught exception", { error: serializeError(error) }));
process.on("unhandledRejection", (error) => logger.error("unhandled rejection", { error: serializeError(error) }));
