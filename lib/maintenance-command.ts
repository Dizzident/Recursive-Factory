/**
 * Maintenance commands (the Claude auto-update and its operator check) and the environment they get. No database imports:
 * scripts/maintenance-check.mjs bundles this module and runs beside the app, which alone writes the database.
 */
import { spawn } from "node:child_process";

interface RunCommandInput {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export const ALLOWED_COMMANDS = new Set(["npm", "claude"]);

export const MAINTENANCE_ENV_KEYS = [
  "PATH",
  "HOME",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR"
];

/**
 * The environment for maintenance commands. They can run as root and run third-party code (install scripts), so this is
 * an allow list: app secrets, the Claude login, RF_* and anything added later stay out until listed here.
 */
export function buildMaintenanceEnv(source: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: Record<string, string> = {};
  for (const key of MAINTENANCE_ENV_KEYS) {
    const value = source[key];
    if (value?.trim()) {
      env[key] = value;
    }
  }
  return env as NodeJS.ProcessEnv;
}

export async function runAllowlistedCommand(input: RunCommandInput): Promise<{ code: number; stdout: string; stderr: string }> {
  if (!ALLOWED_COMMANDS.has(input.command)) {
    throw new Error(`Disallowed command: ${input.command}`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(input.command, input.args, {
      env: buildMaintenanceEnv({ ...process.env, ...input.env }),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    if (input.timeoutMs && input.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
      }, input.timeoutMs);
      timer.unref();
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string | Buffer) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: string | Buffer) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });

    child.on("error", (error) => {
      if (timer) {
        clearTimeout(timer);
      }
      reject(error);
    });

    child.on("exit", (code) => {
      if (timer) {
        clearTimeout(timer);
      }
      if (timedOut) {
        resolve({
          code: code ?? 124,
          stdout,
          stderr: `${stderr}\nCommand timed out.`
        });
        return;
      }
      resolve({
        code: code ?? 1,
        stdout,
        stderr
      });
    });
  });
}
