#!/usr/bin/env node
// Operator tool for the agent host, run INSIDE the app container (it needs the root-only socket and the app's database):
//
//   docker compose exec app node --experimental-transform-types --disable-warning=ExperimentalWarning \
//     --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ./scripts/ts-register.mjs scripts/agent-host-ctl.mjs <command>
//
// Commands (JSON on stdout, exit code 0 = success):
//   status               host health (reachable, version, protocol, uptime, conversation counts)
//   drain [timeoutSec]   stop new work, pause every conversation at a turn boundary (default wait 600 s per turn)
//   resume-all           resume the conversations a drain paused (also cancels a drain on the same host)
//   wait-ready [sec]     wait until the host answers and is not draining (default 120 s)
// scripts/deploy-agent-host.sh calls these in order; agents never run them.
const command = process.argv[2] ?? "status";
const argument = Number(process.argv[3]);

const { getAgentHostHealth, drainAgentHost, resumeAfterUpdate } = await import("@/lib/agent-host/update");

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  switch (command) {
    case "status": {
      const health = await getAgentHostHealth();
      print(health);
      return health.reachable && health.state !== "protocol_mismatch" ? 0 : 2;
    }
    case "drain": {
      const timeoutMs = Number.isFinite(argument) && argument > 0 ? argument * 1000 : undefined;
      const summary = await drainAgentHost({ timeoutMs });
      print(summary);
      return summary.failed.length ? 3 : 0;
    }
    case "resume-all": {
      const result = await resumeAfterUpdate();
      print(result);
      return result.resumeFailed.length ? 3 : 0;
    }
    case "wait-ready": {
      const deadline = Date.now() + (Number.isFinite(argument) && argument > 0 ? argument : 120) * 1000;
      for (;;) {
        const health = await getAgentHostHealth();
        if (health.state === "protocol_mismatch") {
          print(health);
          return 2;
        }
        if (health.reachable && health.state === "ok") {
          print(health);
          return 0;
        }
        if (Date.now() > deadline) {
          print(health);
          return 4;
        }
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
    default:
      process.stderr.write(`Unknown command "${command}". Use status, drain, resume-all or wait-ready.\n`);
      return 64;
  }
}

try {
  process.exit(await main());
} catch (error) {
  process.stderr.write(`agent-host-ctl failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
