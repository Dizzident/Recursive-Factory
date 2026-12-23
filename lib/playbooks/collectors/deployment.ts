import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from "node:fs";
import { join } from "node:path";

import { getAgentHostHealth } from "@/lib/agent-host/update";
import { fetchGithubWorkflowRuns } from "@/lib/github";
import { getDefaultDbPath } from "@/lib/db/connection";
import { INTEGRATION_BRANCH } from "@/lib/integration-state";
import { getLogDirectory, getLogger, serializeError } from "@/lib/logging/logger";
import { measureCodeVolume } from "@/lib/maintenance/code-volume-usage";
import {
  findGithubAuthorizationForProject,
  getParentRepositoryByProjectId,
  getSystemSettings
} from "@/lib/mock-db";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import { capText, oneLine } from "@/lib/playbooks/text";
import type { FolderSizeCategory } from "@/lib/project-files";
import { listScheduledJobStatuses, runAllowlistedCommand } from "@/lib/scheduler";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";

const logger = getLogger("playbooks.collectors.deployment");

const mb = (bytes: number) => `${(bytes / 1_048_576).toFixed(1)} MB`;
const gb = (bytes: number) => `${(bytes / 1_073_741_824).toFixed(1)} GB`;

function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function directorySize(path: string): number {
  try {
    return readdirSync(path).reduce((sum, name) => sum + fileSize(join(path, name)), 0);
  } catch {
    return 0;
  }
}

function diskUsage(label: string, path: string): string {
  try {
    const stats = statfsSync(path);
    const total = stats.blocks * stats.bsize;
    const free = stats.bavail * stats.bsize;
    return `${label} (${path}): ${gb(total - free)} used of ${gb(total)} (${Math.round(((total - free) / total) * 100)}%)`;
  } catch {
    return `${label} (${path}): not readable`;
  }
}

const CATEGORY_LABELS: Record<FolderSizeCategory, string> = {
  worktreeNodeModules: "worktree node_modules",
  worktreeOther: "other worktree content",
  sharedCheckouts: "shared checkouts",
  trash: "trash",
  planCheckouts: "plan checkouts",
  otherProjectContent: "other project content",
  homes: "homes"
};

/**
 * What the Recursive Factory project's own folders take, by category: no other project's, because nobody accepted
 * giving this project's runs totals over all projects (docs/security/change-log.md). Totals only, no paths.
 */
async function codeVolumeBreakdown(): Promise<string[]> {
  const heading = "Code volume breakdown, the Recursive Factory project's own folders only (allocated size)";
  try {
    const usage = await measureCodeVolume([TEMPLATE_PROJECT_ID]);
    if (usage.projects === 0 || usage.failed + usage.notReached === usage.projects) {
      return [`${heading}: not measured`];
    }
    const lines = [`${heading}:`];
    for (const [key, total] of Object.entries(usage.totals)) {
      const size = total.bytes >= 1_073_741_824 ? gb(total.bytes) : mb(total.bytes);
      lines.push(`  - ${CATEGORY_LABELS[key as FolderSizeCategory]}: ${size}${total.partial ? " (partial)" : ""}`);
    }
    const incomplete = usage.partial + usage.failed + usage.notReached;
    if (incomplete) {
      lines.push(`  Partial figures are lower bounds; projects not fully measured: ${incomplete} of ${usage.projects}.`);
    }
    const homes = usage.homesOnCodeFilesystem;
    lines.push(`  Homes are ${homes === undefined ? "on an unknown filesystem relative to" : homes ? "on the same filesystem as" : "on a different filesystem from"} the code root.`);
    return lines;
  } catch (error) {
    logger.warn("code volume not measured", { error: serializeError(error) });
    return [`${heading}: not measured`];
  }
}

/** HEAD commit read straight from .git files: no git process is run in a project-owned repository. */
export function readCheckoutHead(repoPath: string): string {
  try {
    const head = readFileSync(join(repoPath, ".git", "HEAD"), "utf8").trim();
    if (!head.startsWith("ref: ")) {
      return `detached at ${head.slice(0, 12)}`;
    }
    const ref = head.slice(5);
    const refFile = join(repoPath, ".git", ref);
    let sha = existsSync(refFile) ? readFileSync(refFile, "utf8").trim() : "";
    if (!sha && existsSync(join(repoPath, ".git", "packed-refs"))) {
      const line = readFileSync(join(repoPath, ".git", "packed-refs"), "utf8")
        .split("\n")
        .find((candidate) => candidate.endsWith(` ${ref}`));
      sha = line?.split(" ")[0] ?? "";
    }
    return `${ref.replace("refs/heads/", "")} @ ${sha ? sha.slice(0, 12) : "unknown commit"}`;
  } catch {
    return "no checkout found";
  }
}

async function claudeVersion(): Promise<string> {
  try {
    const result = await runAllowlistedCommand({ command: "claude", args: ["--version"], timeoutMs: 10_000 });
    return result.code === 0 ? result.stdout.trim() || "unknown" : `unavailable (exit ${result.code})`;
  } catch {
    return "not installed";
  }
}

/** The agent host (it owns the agents' conversations) as the Deployment Check reads it: reachable or not, versions, load. */
export async function describeAgentHost(): Promise<string[]> {
  const health = await getAgentHostHealth();
  const lines: string[] = [];
  if (!health.reachable) {
    lines.push(`Agent host: UNREACHABLE at ${health.socketPath} (${oneLine(health.error ?? "no answer", 200)}); conversations keep running in it if it is up, the app retries with backoff (${health.retryFailures} consecutive failures)`);
    return lines;
  }
  if (health.state === "protocol_mismatch") {
    lines.push(`Agent host: PROTOCOL MISMATCH (app speaks ${health.appProtocol}, host ${health.hostProtocol ?? "unknown"}); update the older side`);
    return lines;
  }
  lines.push(
    `Agent host: reachable, version ${health.hostVersion}, protocol ${health.hostProtocol} (app ${health.appProtocol}), up ${((health.uptimeSec ?? 0) / 3600).toFixed(1)} h; conversations running ${health.running}, idle ${health.idle}, paused ${health.paused}${health.draining ? "; DRAINING" : ""}`
  );
  for (const warning of health.warnings) {
    lines.push(`  warning: ${warning}`);
  }
  return lines;
}

/** Process, host, scheduler, storage, checkout and CI facts for a DevOps sanity check. */
export async function collectDeployment(context: CollectorContext): Promise<string> {
  const settings = getSystemSettings();
  const dbPath = getDefaultDbPath();
  const lines = [
    `Process uptime: ${(process.uptime() / 3600).toFixed(1)} h; Node ${process.version}; platform ${process.platform}; Claude CLI ${await claudeVersion()}`,
    `Database: ${mb(fileSize(dbPath))} (+ ${mb(fileSize(`${dbPath}-wal`))} write-ahead log)`,
    `Log directory: ${mb(directorySize(getLogDirectory()))} in ${getLogDirectory()}`,
    diskUsage("Data volume", settings.runtimeDataRoot),
    diskUsage("Code volume", settings.sourceCodeRoot),
    diskUsage("Log volume", getLogDirectory()),
    ...(context.project.id === TEMPLATE_PROJECT_ID ? await codeVolumeBreakdown() : []),
    ...(await describeAgentHost()),
    `Scheduler: ${settings.schedulerEnabled ? "enabled" : "DISABLED"}, display timezone ${settings.schedulerTimezone}; Claude auto-update ${settings.claudeAutoUpdateEnabled ? "on" : "off"}`
  ];

  const jobs = listScheduledJobStatuses();
  lines.push(`Scheduled jobs (${jobs.length}):`);
  for (const job of jobs.slice(0, 20)) {
    lines.push(
      `  - ${job.jobKey} ${job.enabled ? "" : "(disabled) "}${job.cronExpression ?? job.scheduleKind}: last ${job.lastRunAt ?? "never"} ${job.lastStatus ?? ""}, next ${job.nextRunAt ?? "unscheduled"}${job.lastError ? `, error: ${oneLine(job.lastError, 160)}` : ""}`
    );
  }

  const parent = getParentRepositoryByProjectId(context.project.id);
  lines.push(`Checkout: ${readCheckoutHead(join(settings.sourceCodeRoot, context.project.id, "repo"))}`);
  if (parent) {
    lines.push(`Default branch: ${parent.defaultBranch}; repository ${parent.githubOrg}/${parent.githubRepoName}`);
    const authorization = findGithubAuthorizationForProject(context.project.id);
    if (!authorization) {
      lines.push("GitHub Actions: skipped (no stored GitHub connection can read this repository).");
    } else {
      for (const branch of new Set([INTEGRATION_BRANCH, parent.defaultBranch])) {
        const result = await fetchGithubWorkflowRuns({
          accessToken: authorization.accessToken,
          owner: parent.githubOrg,
          name: parent.githubRepoName,
          branch,
          limit: 5
        });
        if (!result.ok) {
          lines.push(`GitHub Actions on ${branch}: unavailable (${oneLine(result.reason, 160)})`);
        } else if (!result.runs.length) {
          lines.push(`GitHub Actions: no runs on ${branch}.`);
        } else {
          lines.push(`GitHub Actions on ${branch} (latest first):`);
          for (const run of result.runs) {
            lines.push(`  - ${oneLine(run.name, 80)}: ${run.conclusion ?? run.status} (${run.event}, ${run.createdAt})`);
          }
        }
      }
    }
  }
  return capText(lines.join("\n"), COLLECTOR_MAX_CHARS, "deployment summary");
}
