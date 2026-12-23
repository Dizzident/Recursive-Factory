import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { enqueueBackgroundJob, processBootTimeIso } from "@/lib/claude/background-jobs";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import { sharedCheckoutInUse } from "@/lib/session-workspace";
import { getLogger } from "@/lib/logging/logger";
import {
  checkoutProjectRepositories,
  completeInvestigation,
  failInvestigation,
  getInvestigation,
  getProjectById,
  getSystemSettings,
  listInvestigations,
  listRepositoriesForProject
} from "@/lib/mock-db";
import type { Investigation, InvestigationResultItem, ProjectRepository } from "@/lib/types";

const logger = getLogger("claude.investigation");
const MAX_FINDINGS = 20;
const MAX_SNIPPET_CHARS = 1500;

type OneShotRunner = (input: ClaudeOneShotInput) => Promise<ClaudeOneShotResult>;

export interface InvestigationDeps {
  runner?: OneShotRunner;
  /** Syncs the parent checkout; returns false when it could not. */
  checkout?: (input: { projectId: string; userId: string }) => boolean;
  /** Whether the project checkout directory has any content. */
  hasCheckoutContent?: (projectId: string) => boolean;
}

function moduleRepositories(repositories: ProjectRepository[]): ProjectRepository[] {
  return repositories.filter((repository) => repository.repositoryType === "module" && repository.submodulePath);
}

export function buildInvestigationPrompt(input: {
  projectName: string;
  query: string;
  scope: Investigation["scope"];
  repositories: ProjectRepository[];
}): string {
  const modules = moduleRepositories(input.repositories);
  const moduleList = modules.length ? modules.map((repository) => `- ${repository.submodulePath} (${repository.name})`).join("\n") : "- (none)";

  const scopeInstructions =
    input.scope === "all_services"
      ? ["Scope: ALL SERVICES. Analyze the parent repository and every service submodule:", moduleList]
      : [
          "Scope: PARENT REPOSITORY ONLY. Analyze the parent repository's own files; do not descend into these submodule directories:",
          moduleList
        ];

  return [
    `You are running a read-only deep-dive investigation of the project "${input.projectName}".`,
    "Do NOT create, modify, or delete any files.",
    "The current working directory is the parent repository; service repositories are git submodules inside it.",
    "",
    "## Investigation query",
    input.query.trim(),
    "",
    ...scopeInstructions,
    "",
    "## Response format",
    "Investigate thoroughly, then respond with ONLY a JSON object (no prose, no code fence) of this shape:",
    "{",
    '  "summary": "consolidated findings and architectural insights, a few sentences",',
    '  "findings": [',
    "    {",
    '      "filePath": "path relative to the current working directory",',
    '      "line": <1-based line number of the snippet start, or null>,',
    '      "snippet": "short verbatim code excerpt (a few lines)",',
    '      "insight": "why this location matters for the query"',
    "    }",
    "  ]",
    "}",
    `Return at most ${MAX_FINDINGS} findings, most important first. An empty findings array is fine if nothing relevant exists.`
  ].join("\n");
}

export const INVESTIGATION_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          filePath: { type: "string" },
          line: { type: ["integer", "null"] },
          snippet: { type: "string" },
          insight: { type: "string" }
        },
        required: ["filePath", "snippet", "insight"]
      }
    }
  },
  required: ["summary", "findings"]
};

function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) {
    candidates.push(fenced[1].trim());
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first !== -1 && last > first) {
    candidates.push(trimmed.slice(first, last + 1));
  }
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

/** Normalizes a reported path to be relative to the parent repository root; undefined if unusable. */
export function normalizeFindingPath(rawPath: string, projectId: string): string | undefined {
  let path = rawPath.trim().replace(/\\/g, "/");
  const checkoutMarker = `/${projectId}/repo/`;
  const markerIndex = path.indexOf(checkoutMarker);
  if (markerIndex !== -1) {
    path = path.slice(markerIndex + checkoutMarker.length);
  }
  path = path.replace(/^\.\//, "");
  if (!path || path.startsWith("/") || path.split("/").includes("..")) {
    return undefined;
  }
  return path;
}

/** Maps a parent-relative path to its owning repository (deepest matching submodule wins) and GitHub URL. */
export function locateFinding(
  path: string,
  line: number | undefined,
  repositories: ProjectRepository[]
): Pick<InvestigationResultItem, "service" | "githubUrl"> {
  const owner = moduleRepositories(repositories)
    .filter((repository) => path === repository.submodulePath || path.startsWith(`${repository.submodulePath}/`))
    .sort((a, b) => (b.submodulePath?.length ?? 0) - (a.submodulePath?.length ?? 0))[0];
  const repository = owner ?? repositories.find((candidate) => candidate.repositoryType === "parent");
  const pathInRepository = owner ? path.slice((owner.submodulePath?.length ?? 0) + 1) : path;

  if (!repository?.githubUrl) {
    return { service: owner?.name ?? "parent-repo", githubUrl: "" };
  }
  const base = repository.githubUrl.replace(/\/+$/, "");
  const branch = encodeURIComponent(repository.defaultBranch || "main");
  const encodedPath = pathInRepository.split("/").map(encodeURIComponent).join("/");
  return {
    service: owner ? repository.name : "parent-repo",
    githubUrl: `${base}/blob/${branch}/${encodedPath}${line ? `#L${line}` : ""}`
  };
}

export function parseInvestigationResponse(
  text: string,
  context: { projectId: string; repositories: ProjectRepository[] }
): { summary: string; items: InvestigationResultItem[] } | undefined {
  const parsed = extractJsonObject(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }
  const raw = parsed as Record<string, unknown>;
  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (!summary) {
    return undefined;
  }

  const items: InvestigationResultItem[] = [];
  for (const entry of Array.isArray(raw.findings) ? raw.findings : []) {
    if (!entry || typeof entry !== "object" || items.length >= MAX_FINDINGS) {
      continue;
    }
    const finding = entry as Record<string, unknown>;
    const filePath = typeof finding.filePath === "string" ? normalizeFindingPath(finding.filePath, context.projectId) : undefined;
    if (!filePath) {
      continue;
    }
    const lineValue = typeof finding.line === "number" ? finding.line : Number(finding.line);
    const line = Number.isInteger(lineValue) && lineValue > 0 ? lineValue : undefined;
    const snippet = typeof finding.snippet === "string" ? finding.snippet.slice(0, MAX_SNIPPET_CHARS) : "";
    const insight = typeof finding.insight === "string" ? finding.insight.trim() : undefined;

    items.push({ filePath, line, snippet, insight, ...locateFinding(filePath, line, context.repositories) });
  }

  return { summary, items };
}

function defaultHasCheckoutContent(projectId: string): boolean {
  const checkoutPath = join(getSystemSettings().sourceCodeRoot, projectId, "repo");
  return existsSync(checkoutPath) && readdirSync(checkoutPath).some((entry) => entry !== ".git");
}

function defaultCheckout(input: { projectId: string; userId: string }): boolean {
  // Never switch branches or stash files under a session that is working in the checkout.
  return Boolean(
    checkoutProjectRepositories({ projectId: input.projectId, userId: input.userId, skipRemoteRefresh: sharedCheckoutInUse(input.projectId) })
  );
}

/** Runs one investigation: sync the parent checkout (spec 5.1.2), then a read-only Claude analysis. */
export async function runInvestigation(investigationId: string, deps: InvestigationDeps = {}): Promise<void> {
  const investigation = getInvestigation(investigationId);
  if (!investigation || investigation.status !== "running") {
    return;
  }
  const context = { investigationId, projectId: investigation.projectId, userId: investigation.userId };
  const project = getProjectById(investigation.projectId);
  if (!project) {
    failInvestigation(investigationId, "The project no longer exists.");
    return;
  }

  const checkedOut = (deps.checkout ?? defaultCheckout)({ projectId: project.id, userId: investigation.userId });
  if (!checkedOut) {
    if (!(deps.hasCheckoutContent ?? defaultHasCheckoutContent)(project.id)) {
      failInvestigation(
        investigationId,
        "The project's parent repository could not be checked out. Check the GitHub connection, then check out the repository from the Repositories page."
      );
      return;
    }
    logger.warn("checkout failed; using existing checkout", context);
  }

  const repositories = listRepositoriesForProject(project.id);
  const result = await (deps.runner ?? runClaudeOneShot)({
    projectId: project.id,
    prompt: buildInvestigationPrompt({ projectName: project.name, query: investigation.query, scope: investigation.scope, repositories }),
    jsonSchema: INVESTIGATION_SCHEMA,
    usageSource: "investigation",
    usageRefId: investigationId,
    maxTurns: 30,
    timeoutMs: 300_000
  });

  if (!result.ok) {
    failInvestigation(investigationId, result.reason, result.code);
    return;
  }
  const report = parseInvestigationResponse(result.text, { projectId: project.id, repositories });
  if (!report) {
    failInvestigation(investigationId, "Claude responded, but not with a report in the expected format. Try running the investigation again.");
    return;
  }

  completeInvestigation(investigationId, report);
  logger.info("investigation completed", { ...context, findings: report.items.length });
}

export function scheduleInvestigation(investigationId: string, deps?: InvestigationDeps): boolean {
  return enqueueBackgroundJob(`investigation:${investigationId}`, () => runInvestigation(investigationId, deps), { projectId: getInvestigation(investigationId)?.projectId ?? "" });
}

/** Investigations still "running" after a restart lost their job; fail them so users can re-run. */
export function failInterruptedInvestigations(): number {
  const bootTime = processBootTimeIso();
  // Only records untouched since before this process started can have lost their job.
  const interrupted = listInvestigations({ status: "running" }).filter((investigation) => investigation.updatedAt < bootTime);
  for (const investigation of interrupted) {
    failInvestigation(investigation.id, "Interrupted by an application restart. Run the investigation again.");
  }
  return interrupted.length;
}
