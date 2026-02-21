import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type {
  Agent,
  AgentVersionNote,
  DocumentationNode,
  GithubAuthorization,
  ImprovementTask,
  InvestigationResult,
  ParentRepository,
  Project,
  ProjectCheckout,
  ProjectSettings,
  ProjectMember,
  ServiceRepository,
  Session,
  SessionTouchpoint,
  SystemSettings,
  User,
  UserRole
} from "@/lib/types";
import { hasProjectMembership } from "@/lib/access-rules";
import { demoNow, seededIso } from "@/lib/demo-seed";

const now = demoNow();
const defaultGithubScopes = ["repo", "workflow"];
const defaultGithubOrganizations = ["recursive-factory", "team-infra", "platform-labs"];

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function buildGuideContent(project: Project, repositories: ServiceRepository[]): string {
  const moduleSection =
    repositories.length === 0
      ? "- No module repositories are linked yet."
      : repositories
          .map((repo) => `- \`${repo.submodulePath}\` -> \`${repo.name}\`: ${repo.description}`)
          .join("\n");

  return [
    `# ${project.name} Parent Repository`,
    "",
    "This repository is the project entrypoint used for cross-repository analysis and checkout.",
    "",
    "## Submodules",
    moduleSection,
    "",
    "## Agent Workflow",
    "- Clone the parent repository first.",
    "- Initialize and update submodules to get the full project tree.",
    "- Use module repositories for service-specific changes and keep parent metadata synchronized."
  ].join("\n");
}

function syncParentGuideFiles(parentRepository: ParentRepository, content: string, timestamp: string): void {
  parentRepository.agentsMdContent = content;
  parentRepository.claudeMdContent = content;
  parentRepository.updatedAt = timestamp;
}

function githubAuthorizationKey(userId: string, githubOrg: string): string {
  return `${userId}:${githubOrg}`;
}

function githubRepositoryKey(githubOrg: string, githubRepoName: string): string {
  return `${githubOrg}/${githubRepoName}`;
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password: string, passwordHash: string): boolean {
  const [algorithm, salt, hash] = passwordHash.split(":");
  if (algorithm !== "scrypt" || !salt || !hash) {
    return false;
  }
  const expected = Buffer.from(hash, "hex");
  const computed = scryptSync(password, salt, 64);
  if (expected.length !== computed.length) {
    return false;
  }
  return timingSafeEqual(expected, computed);
}

function buildUsernameFromEmail(email: string): string {
  const localPart = email.toLowerCase().split("@")[0] ?? "user";
  const base = localPart.replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || "user";
  let username = base;
  let suffix = 1;
  while (users.some((user) => user.username === username)) {
    username = `${base}${suffix}`;
    suffix += 1;
  }
  return username;
}

const users: User[] = [
  {
    id: "u-admin",
    username: "admin",
    email: "admin@recursive.factory",
    passwordHash: hashPassword("admin"),
    githubUsername: "recursive-admin",
    role: "admin",
    active: true,
    createdAt: now,
    updatedAt: now
  },
  {
    id: "u-power",
    username: "power",
    email: "power@recursive.factory",
    passwordHash: hashPassword("power"),
    githubUsername: "recursive-power",
    role: "power_user",
    active: true,
    createdAt: now,
    updatedAt: now
  },
  {
    id: "u-standard",
    username: "dev",
    email: "dev@recursive.factory",
    passwordHash: hashPassword("dev"),
    githubUsername: "recursive-dev",
    role: "standard",
    active: true,
    createdAt: now,
    updatedAt: now
  }
];

const githubAuthorizations = new Map<string, GithubAuthorization>();
const githubOrganizationsByUser = new Map<string, string[]>();
const githubRepositories = new Map<
  string,
  {
    id: string;
    githubOrg: string;
    githubRepoName: string;
    githubUrl: string;
    createdByUserId: string;
    createdAt: string;
  }
>();

const projects: Project[] = [
  {
    id: "p-recursive-core",
    name: "Recursive Core",
    description: "Parent repository orchestration for multi-service generation.",
    githubOrg: "recursive-factory",
    githubRepoName: "recursive-core-parent",
    parentRepositoryId: "pr-recursive-core",
    githubInstallationId: "gh-install-101",
    status: "active",
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now
  },
  {
    id: "p-security-audit",
    name: "Security Audit Workspace",
    description: "Focused hardening and compliance automation.",
    githubOrg: "recursive-factory",
    githubRepoName: "security-audit-parent",
    parentRepositoryId: "pr-security-audit",
    githubInstallationId: "gh-install-102",
    status: "active",
    lastActivityAt: now,
    createdAt: now,
    updatedAt: now
  }
];

const projectMembers: ProjectMember[] = [
  { id: "pm-1", projectId: "p-recursive-core", userId: "u-admin" },
  { id: "pm-2", projectId: "p-recursive-core", userId: "u-power" },
  { id: "pm-3", projectId: "p-recursive-core", userId: "u-standard" },
  { id: "pm-4", projectId: "p-security-audit", userId: "u-admin" },
  { id: "pm-5", projectId: "p-security-audit", userId: "u-power" }
];

const agents: Agent[] = [
  {
    id: "a-fullstack",
    name: "Full Stack Agent",
    description: "End-to-end feature delivery",
    systemPrompt: "You are a pragmatic full stack engineer. Always produce implementation plan then execute.",
    tools: ["filesystem", "git", "tests"],
    version: "2.4.1",
    isActive: true,
    draft: false,
    updatedAt: now
  },
  {
    id: "a-security",
    name: "Security Audit Agent",
    description: "Threat model and vulnerability remediation",
    systemPrompt: "You are a security engineer focused on exploitability and mitigations.",
    tools: ["filesystem", "static-analysis"],
    version: "1.8.2",
    isActive: true,
    draft: false,
    updatedAt: now
  },
  {
    id: "a-bugfix",
    name: "Bug Fix Agent",
    description: "Debug and fix regressions",
    systemPrompt: "You isolate regressions, propose root causes, and ship minimal safe fixes.",
    tools: ["filesystem", "tests"],
    version: "1.3.0",
    isActive: true,
    draft: false,
    updatedAt: now
  }
];

const agentVersionNotes: AgentVersionNote[] = [
  {
    id: "av-1",
    agentId: "a-fullstack",
    version: "2.4.1",
    note: "Improved repository split decision checklist.",
    createdAt: now
  },
  {
    id: "av-2",
    agentId: "a-security",
    version: "1.8.2",
    note: "Added stricter JWT handling validations.",
    createdAt: now
  }
];

const sessions: Session[] = [
  {
    id: "s-1201",
    projectId: "p-recursive-core",
    userId: "u-power",
    agentId: "a-fullstack",
    type: "user_driven",
    status: "executing",
    initialPrompt: "Add user authentication service",
    plan: "Create auth package, wire middleware, add tests",
    logFilePath: "/var/log/recursive/s-1201.log",
    createdAt: seededIso(10),
    updatedAt: seededIso(16)
  },
  {
    id: "s-1202",
    projectId: "p-security-audit",
    userId: "u-admin",
    agentId: "a-security",
    type: "security",
    status: "pending_input",
    initialPrompt: "Audit token handling patterns",
    plan: "",
    logFilePath: "/var/log/recursive/s-1202.log",
    createdAt: seededIso(20),
    updatedAt: seededIso(20)
  }
];

const improvementTasks: ImprovementTask[] = [
  {
    id: "it-501",
    sourceSessionId: "s-1201",
    type: "application_update",
    description: "Harden auth middleware token parsing.",
    reflectionText: "Token parsing assumptions were too optimistic in mixed legacy requests.",
    proposedChange: "Apply stricter header normalization and add malformed token tests.",
    status: "queued",
    autoVerified: false,
    createdAt: now,
    updatedAt: now
  },
  {
    id: "it-502",
    sourceSessionId: "s-1200",
    type: "scaffolding_update",
    description: "Refine planning prompt checklist for repository split decisions.",
    reflectionText: "Repository split criteria were not consistently requested in refinement.",
    proposedChange: "Update system prompt with mandatory repo-creation decision rubric.",
    status: "deployed",
    autoVerified: true,
    createdAt: now,
    updatedAt: now
  }
];

const serviceRepositories: ServiceRepository[] = [
  {
    id: "sr-auth",
    projectId: "p-recursive-core",
    parentRepositoryId: "pr-recursive-core",
    name: "auth-service",
    description: "Authentication and token lifecycle service.",
    githubRepoId: "ghr-301",
    githubUrl: "https://github.com/recursive-factory/auth-service",
    submodulePath: "modules/auth-service",
    status: "active",
    fileCount: 128,
    linesOfCode: 6230,
    lastCommit: "feat: harden token verification",
    updatedAt: now
  },
  {
    id: "sr-api",
    projectId: "p-recursive-core",
    parentRepositoryId: "pr-recursive-core",
    name: "api-gateway",
    description: "Gateway routes and orchestration APIs.",
    githubRepoId: "ghr-302",
    githubUrl: "https://github.com/recursive-factory/api-gateway",
    submodulePath: "modules/api-gateway",
    status: "active",
    fileCount: 212,
    linesOfCode: 11420,
    lastCommit: "fix: session routing edge case",
    updatedAt: now
  },
  {
    id: "sr-audit",
    projectId: "p-security-audit",
    parentRepositoryId: "pr-security-audit",
    name: "audit-worker",
    description: "Background vulnerability and compliance scanner.",
    githubRepoId: "ghr-303",
    githubUrl: "https://github.com/recursive-factory/audit-worker",
    submodulePath: "modules/audit-worker",
    status: "deprecated",
    fileCount: 89,
    linesOfCode: 4822,
    lastCommit: "chore: archive legacy scanner implementation",
    updatedAt: now
  }
];

const parentRepositories: ParentRepository[] = projects.map((project, index) => {
  const modules = serviceRepositories.filter((repo) => repo.projectId === project.id);
  const content = buildGuideContent(project, modules);
  return {
    id: project.parentRepositoryId,
    projectId: project.id,
    githubOrg: project.githubOrg,
    githubRepoName: project.githubRepoName,
    githubRepoId: `ghr-parent-${index + 101}`,
    githubUrl: `https://github.com/${project.githubOrg}/${project.githubRepoName}`,
    defaultBranch: "main",
    agentsMdContent: content,
    claudeMdContent: content,
    submodules: modules.map((repo) => ({
      serviceRepositoryId: repo.id,
      name: repo.name,
      path: repo.submodulePath,
      githubUrl: repo.githubUrl
    })),
    updatedAt: now
  };
});

const sessionTouchpoints: SessionTouchpoint[] = [
  {
    id: "st-1",
    sessionId: "s-1201",
    serviceRepositoryId: "sr-auth",
    summary: "Added stricter bearer token parser and expanded malformed token tests.",
    createdAt: now
  },
  {
    id: "st-2",
    sessionId: "s-1201",
    serviceRepositoryId: "sr-api",
    summary: "Updated session start route middleware ordering.",
    createdAt: now
  }
];

const documentationNodes: DocumentationNode[] = [
  {
    id: "doc-1",
    projectId: "p-recursive-core",
    title: "Project Overview",
    path: "Project Root/Overview.md",
    content: "# Recursive Core Overview\n\n- Parent repository architecture\n- Session lifecycle and hooks\n- Service boundaries",
    isReadOnly: true,
    generatedBySessionId: "s-1201",
    updatedAt: now
  },
  {
    id: "doc-2",
    projectId: "p-recursive-core",
    serviceRepositoryId: "sr-auth",
    title: "Auth Service Notes",
    path: "Project Root/Services/auth-service/README.md",
    content:
      "# Auth Service\n\n## Responsibilities\n- Token issue and validation\n- OAuth callback handling\n\n## Recent Changes\n- Hardened malformed token handling",
    isReadOnly: true,
    generatedBySessionId: "s-1201",
    updatedAt: now
  },
  {
    id: "doc-3",
    projectId: "p-recursive-core",
    serviceRepositoryId: "sr-api",
    title: "API Gateway Sessions",
    path: "Project Root/Services/api-gateway/Sessions.md",
    content:
      "# API Gateway Sessions\n\n## Routes\n- `POST /sessions`\n- `GET /sessions/:id`\n\n## Notes\n- Session status transitions are enforced server-side.",
    isReadOnly: true,
    generatedBySessionId: "s-1201",
    updatedAt: now
  }
];

let systemSettings: SystemSettings = {
  defaultAiModel: "claude-sonnet-4",
  storagePath: "/var/lib/recursive-factory",
  githubAppSettings: "recursive-factory-app",
  updatedAt: now
};

const projectSettingsById = new Map<string, ProjectSettings>(
  projects.map((project) => [
    project.id,
    {
      projectId: project.id,
      apiKey: `rf-${project.id}-key`,
      docsSyncEnabled: true,
      externalApiAccessEnabled: true,
      updatedAt: now
    }
  ])
);

export function listUsers(): User[] {
  return users.slice();
}

export function listProjectsForUser(userId: string): Project[] {
  const projectIds = new Set(projectMembers.filter((p) => p.userId === userId).map((p) => p.projectId));
  return projects.filter((p) => projectIds.has(p.id));
}

export function listAllProjects(): Project[] {
  return projects.slice();
}

export function getProjectById(projectId: string): Project | undefined {
  return projects.find((p) => p.id === projectId);
}

export function hasProjectAccess(userId: string, projectId: string): boolean {
  return hasProjectMembership(projectMembers, userId, projectId);
}

export function listSessionsForUserProjects(userId: string): Session[] {
  const userProjects = new Set(listProjectsForUser(userId).map((p) => p.id));
  return sessions.filter((s) => userProjects.has(s.projectId));
}

export function listSessionsForProject(projectId: string): Session[] {
  return sessions.filter((s) => s.projectId === projectId);
}

export function getSessionById(sessionId: string): Session | undefined {
  return sessions.find((s) => s.id === sessionId);
}

export function listRecentRunningSessionViews(userId: string): Array<{
  sessionId: string;
  projectId: string;
  projectName: string;
  agentName: string;
  status: "executing" | "pending";
}> {
  const agentMap = new Map(agents.map((a) => [a.id, a.name]));
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));

  return listSessionsForUserProjects(userId)
    .filter((s) => s.status === "executing" || s.status === "pending_input")
    .map((s) => ({
      sessionId: s.id,
      projectId: s.projectId,
      projectName: projectMap.get(s.projectId) ?? "Unknown Project",
      agentName: agentMap.get(s.agentId) ?? "Unknown Agent",
      status: s.status === "executing" ? "executing" : "pending"
    }));
}

function createParentRepositoryRecord(project: Project, timestamp: string): ParentRepository {
  const guideContent = buildGuideContent(project, []);
  return {
    id: project.parentRepositoryId,
    projectId: project.id,
    githubOrg: project.githubOrg,
    githubRepoName: project.githubRepoName,
    githubRepoId: `ghr-parent-${parentRepositories.length + 101}`,
    githubUrl: `https://github.com/${project.githubOrg}/${project.githubRepoName}`,
    defaultBranch: "main",
    agentsMdContent: guideContent,
    claudeMdContent: guideContent,
    submodules: [],
    updatedAt: timestamp
  };
}

function refreshParentRepositoryMetadata(projectId: string, timestamp: string): void {
  const project = getProjectById(projectId);
  const parentRepository = parentRepositories.find((repo) => repo.projectId === projectId);
  if (!project || !parentRepository) {
    return;
  }

  const repositories = listServiceRepositories(projectId);
  parentRepository.submodules = repositories.map((repo) => ({
    serviceRepositoryId: repo.id,
    name: repo.name,
    path: repo.submodulePath,
    githubUrl: repo.githubUrl
  }));
  syncParentGuideFiles(parentRepository, buildGuideContent(project, repositories), timestamp);
}

export function listProjectRepositories(projectId: string): { parent: ParentRepository | undefined; modules: ServiceRepository[] } {
  return {
    parent: parentRepositories.find((repo) => repo.projectId === projectId),
    modules: listServiceRepositories(projectId)
  };
}

export function getParentRepositoryByProjectId(projectId: string): ParentRepository | undefined {
  return parentRepositories.find((repo) => repo.projectId === projectId);
}

export function connectGithubForUserOrg(input: {
  userId: string;
  githubOrg: string;
  scopes?: string[];
  accessToken?: string;
}): GithubAuthorization {
  const authorization: GithubAuthorization = {
    userId: input.userId,
    githubOrg: input.githubOrg,
    accessToken: input.accessToken || `gho_${randomBytes(16).toString("hex")}`,
    scopes: input.scopes && input.scopes.length > 0 ? input.scopes : defaultGithubScopes,
    connectedAt: new Date().toISOString()
  };
  githubAuthorizations.set(githubAuthorizationKey(input.userId, input.githubOrg), authorization);
  const existingOrganizations = githubOrganizationsByUser.get(input.userId) ?? [];
  if (!existingOrganizations.includes(input.githubOrg)) {
    githubOrganizationsByUser.set(input.userId, existingOrganizations.concat(input.githubOrg).sort());
  }
  return { ...authorization };
}

export function getGithubAuthorization(userId: string, githubOrg: string): GithubAuthorization | undefined {
  const authorization = githubAuthorizations.get(githubAuthorizationKey(userId, githubOrg));
  return authorization ? { ...authorization } : undefined;
}

export function connectGithubForUser(input: {
  userId: string;
  accessToken?: string;
  scopes?: string[];
  organizations?: string[];
}): { organizations: string[]; authorizations: GithubAuthorization[] } {
  const organizations = (input.organizations && input.organizations.length > 0 ? input.organizations : defaultGithubOrganizations).map((org) =>
    org.trim()
  );
  const uniqueOrganizations = Array.from(new Set(organizations.filter(Boolean)));
  githubOrganizationsByUser.set(input.userId, uniqueOrganizations);

  const authorizations = uniqueOrganizations.map((githubOrg) =>
    connectGithubForUserOrg({
      userId: input.userId,
      githubOrg,
      scopes: input.scopes,
      accessToken: input.accessToken
    })
  );

  return {
    organizations: uniqueOrganizations,
    authorizations
  };
}

export function listGithubOrganizationsForUser(userId: string): string[] {
  return (githubOrganizationsByUser.get(userId) ?? []).slice();
}

function createGithubRepository(input: {
  userId: string;
  githubOrg: string;
  githubRepoName: string;
}): { ok: true; value: { id: string; githubUrl: string } } | { ok: false; error: "github_not_connected" | "repository_exists" } {
  const authorization = githubAuthorizations.get(githubAuthorizationKey(input.userId, input.githubOrg));
  if (!authorization) {
    return { ok: false, error: "github_not_connected" };
  }
  const key = githubRepositoryKey(input.githubOrg, input.githubRepoName);
  if (githubRepositories.has(key)) {
    return { ok: false, error: "repository_exists" };
  }

  const repository = {
    id: `ghr-remote-${githubRepositories.size + 1001}`,
    githubOrg: input.githubOrg,
    githubRepoName: input.githubRepoName,
    githubUrl: `https://github.com/${input.githubOrg}/${input.githubRepoName}`,
    createdByUserId: input.userId,
    createdAt: new Date().toISOString()
  };
  githubRepositories.set(key, repository);
  return { ok: true, value: { id: repository.id, githubUrl: repository.githubUrl } };
}

function deleteGithubRepository(githubOrg: string, githubRepoName: string): void {
  githubRepositories.delete(githubRepositoryKey(githubOrg, githubRepoName));
}

function rollbackProjectCreation(projectId: string): void {
  const projectIndex = projects.findIndex((project) => project.id === projectId);
  if (projectIndex >= 0) {
    projects.splice(projectIndex, 1);
  }

  const parentRepositoryIndex = parentRepositories.findIndex((repository) => repository.projectId === projectId);
  if (parentRepositoryIndex >= 0) {
    parentRepositories.splice(parentRepositoryIndex, 1);
  }

  for (let index = serviceRepositories.length - 1; index >= 0; index -= 1) {
    if (serviceRepositories[index]?.projectId === projectId) {
      serviceRepositories.splice(index, 1);
    }
  }

  for (let index = projectMembers.length - 1; index >= 0; index -= 1) {
    if (projectMembers[index]?.projectId === projectId) {
      projectMembers.splice(index, 1);
    }
  }
  projectSettingsById.delete(projectId);
}

export async function initializeProjectWithGithub(input: {
  name: string;
  description: string;
  githubOrg: string;
  createdByUserId: string;
  simulateStorageFailure?: boolean;
  createRemoteRepository?: (args: {
    accessToken: string;
    githubOrg: string;
    githubRepoName: string;
    description: string;
  }) => Promise<{ ok: true; value: { id: string; githubUrl: string } } | { ok: false; error: "repository_exists" | "github_api_failure"; errorDescription: string }>;
  deleteRemoteRepository?: (args: { accessToken: string; githubOrg: string; githubRepoName: string }) => Promise<void>;
}): Promise<
  | { ok: true; value: Project }
  | { ok: false; error: "github_not_connected" | "repository_exists" | "storage_failure" | "github_api_failure"; errorDescription: string }
> {
  const repoBase = slugify(input.name) || `project-${Date.now()}`;
  const parentRepoName = `${repoBase}-parent`;
  const authorization = getGithubAuthorization(input.createdByUserId, input.githubOrg);
  if (!authorization) {
    return {
      ok: false,
      error: "github_not_connected",
      errorDescription: "Connect GitHub before creating a project."
    };
  }

  const remoteRepository = await (input.createRemoteRepository
    ? input.createRemoteRepository({
        accessToken: authorization.accessToken,
        githubOrg: input.githubOrg,
        githubRepoName: parentRepoName,
        description: `${input.name} parent repository`
      })
    : Promise.resolve(createGithubRepository({
        userId: input.createdByUserId,
        githubOrg: input.githubOrg,
        githubRepoName: parentRepoName
      })).then((result) =>
        result.ok
          ? result
          : {
              ok: false as const,
              error: (result.error === "repository_exists" ? "repository_exists" : "github_api_failure") as
                | "repository_exists"
                | "github_api_failure",
              errorDescription:
                result.error === "repository_exists" ? "A parent repository with this name already exists." : "GitHub repository creation failed."
            }
      ));

  if (!remoteRepository.ok) {
    return {
      ok: false,
      error: remoteRepository.error,
      errorDescription: remoteRepository.errorDescription
    };
  }

  let createdProject: Project | undefined;
  try {
    if (input.simulateStorageFailure) {
      throw new Error("Simulated storage failure.");
    }
    createdProject = createProject({
      name: input.name,
      description: input.description,
      githubOrg: input.githubOrg,
      createdByUserId: input.createdByUserId
    });

    const parentRepository = getParentRepositoryByProjectId(createdProject.id);
    if (!parentRepository) {
      throw new Error("Parent repository record missing.");
    }
    parentRepository.githubRepoId = remoteRepository.value.id;
    parentRepository.githubUrl = remoteRepository.value.githubUrl;
    parentRepository.updatedAt = new Date().toISOString();

    return { ok: true, value: createdProject };
  } catch {
    if (input.deleteRemoteRepository) {
      await input.deleteRemoteRepository({
        accessToken: authorization.accessToken,
        githubOrg: input.githubOrg,
        githubRepoName: parentRepoName
      });
    } else {
      deleteGithubRepository(input.githubOrg, parentRepoName);
    }
    if (createdProject) {
      rollbackProjectCreation(createdProject.id);
    }
    return {
      ok: false,
      error: "storage_failure",
      errorDescription: "Project storage failed. GitHub repository creation was rolled back."
    };
  }
}

export function createProject(input: {
  name: string;
  description: string;
  githubOrg: string;
  createdByUserId: string;
}): Project {
  const timestamp = new Date().toISOString();
  const baseSlug = slugify(input.name) || `project-${Date.now()}`;
  let nameSlug = baseSlug;
  let suffix = 1;
  while (projects.some((project) => project.id === `p-${nameSlug}`)) {
    nameSlug = `${baseSlug}-${suffix}`;
    suffix += 1;
  }
  const id = `p-${nameSlug}`;
  const parentRepositoryId = `pr-${nameSlug}`;
  const repoBase = nameSlug;
  const project: Project = {
    id,
    name: input.name,
    description: input.description,
    githubOrg: input.githubOrg,
    githubRepoName: `${repoBase}-parent`,
    parentRepositoryId,
    githubInstallationId: `${input.githubOrg}-install-${projects.length + 100}`,
    status: "active",
    lastActivityAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  projects.unshift(project);
  projectSettingsById.set(project.id, {
    projectId: project.id,
    apiKey: `rf-${project.id}-key`,
    docsSyncEnabled: true,
    externalApiAccessEnabled: true,
    updatedAt: timestamp
  });
  projectMembers.push({
    id: `pm-${projectMembers.length + 1}`,
    projectId: project.id,
    userId: input.createdByUserId
  });

  parentRepositories.unshift(createParentRepositoryRecord(project, timestamp));
  return project;
}

export function createModuleRepository(input: {
  projectId: string;
  name: string;
  description: string;
}): ServiceRepository | undefined {
  const project = getProjectById(input.projectId);
  const parentRepository = getParentRepositoryByProjectId(input.projectId);
  if (!project || !parentRepository) {
    return undefined;
  }

  const timestamp = new Date().toISOString();
  const baseModuleSlug = slugify(input.name) || `module-${serviceRepositories.length + 1}`;
  let moduleSlug = baseModuleSlug;
  let suffix = 1;
  while (
    serviceRepositories.some((repo) => repo.projectId === project.id && (repo.name === moduleSlug || repo.id === `sr-${moduleSlug}`))
  ) {
    moduleSlug = `${baseModuleSlug}-${suffix}`;
    suffix += 1;
  }
  const repository: ServiceRepository = {
    id: `sr-${moduleSlug}`,
    projectId: project.id,
    parentRepositoryId: parentRepository.id,
    name: moduleSlug,
    description: input.description,
    githubRepoId: `ghr-${serviceRepositories.length + 301}`,
    githubUrl: `https://github.com/${project.githubOrg}/${moduleSlug}`,
    submodulePath: `modules/${moduleSlug}`,
    status: "active",
    fileCount: 0,
    linesOfCode: 0,
    lastCommit: "chore: initialize repository",
    updatedAt: timestamp
  };

  serviceRepositories.unshift(repository);
  project.lastActivityAt = timestamp;
  project.updatedAt = timestamp;
  refreshParentRepositoryMetadata(project.id, timestamp);
  return repository;
}

export function updateParentRepositoryGuideContent(projectId: string, content: string): ParentRepository | undefined {
  const parentRepository = getParentRepositoryByProjectId(projectId);
  if (!parentRepository) {
    return undefined;
  }

  syncParentGuideFiles(parentRepository, content, new Date().toISOString());
  return parentRepository;
}

export function checkoutProjectRepositories(input: {
  projectId: string;
  destinationRoot?: string;
}): ProjectCheckout | undefined {
  const project = getProjectById(input.projectId);
  const parentRepository = getParentRepositoryByProjectId(input.projectId);
  if (!project || !parentRepository) {
    return undefined;
  }

  const destinationRoot = input.destinationRoot?.trim() || join("/tmp", "recursive-factory-checkouts");
  const parentRepositoryPath = join(destinationRoot, parentRepository.githubRepoName);
  const timestamp = new Date().toISOString();
  const modules = listServiceRepositories(project.id);

  mkdirSync(parentRepositoryPath, { recursive: true });
  writeFileSync(join(parentRepositoryPath, "AGENTS.md"), parentRepository.agentsMdContent, "utf8");
  writeFileSync(join(parentRepositoryPath, "CLAUDE.md"), parentRepository.claudeMdContent, "utf8");

  const gitmodulesContent = modules
    .map((repo) => [`[submodule "${repo.submodulePath}"]`, `\tpath = ${repo.submodulePath}`, `\turl = ${repo.githubUrl}`].join("\n"))
    .join("\n\n");
  writeFileSync(join(parentRepositoryPath, ".gitmodules"), gitmodulesContent, "utf8");

  const modulePaths = modules.map((repo) => {
    const modulePath = join(parentRepositoryPath, repo.submodulePath);
    mkdirSync(modulePath, { recursive: true });
    writeFileSync(
      join(modulePath, "README.md"),
      `# ${repo.name}\n\n${repo.description}\n\nRemote: ${repo.githubUrl}\n`,
      "utf8"
    );
    return modulePath;
  });

  project.lastActivityAt = timestamp;
  project.updatedAt = timestamp;
  return {
    projectId: project.id,
    parentRepositoryPath,
    modulePaths,
    generatedAt: timestamp
  };
}

export function listAgents(): Agent[] {
  return agents.slice();
}

export function getAgentById(agentId: string): Agent | undefined {
  return agents.find((a) => a.id === agentId);
}

export function listAgentVersionNotes(agentId: string): AgentVersionNote[] {
  return agentVersionNotes.filter((note) => note.agentId === agentId);
}

function bumpPatchVersion(version: string): string {
  const [majorRaw, minorRaw, patchRaw] = version.split(".");
  const major = Number(majorRaw) || 1;
  const minor = Number(minorRaw) || 0;
  const patch = Number(patchRaw) || 0;
  return `${major}.${minor}.${patch + 1}`;
}

export function createAgent(input: {
  name: string;
  description: string;
  systemPrompt: string;
  tools: string[];
}): Agent {
  const timestamp = new Date().toISOString();
  const agent: Agent = {
    id: `a-${input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || Date.now()}`,
    name: input.name,
    description: input.description,
    systemPrompt: input.systemPrompt,
    tools: input.tools,
    version: "1.0.0",
    isActive: true,
    draft: false,
    updatedAt: timestamp
  };
  agents.unshift(agent);
  agentVersionNotes.unshift({
    id: `av-${agentVersionNotes.length + 1}`,
    agentId: agent.id,
    version: "1.0.0",
    note: "Initial version created.",
    createdAt: timestamp
  });
  return agent;
}

export function updateAgentDraft(input: {
  agentId: string;
  name: string;
  description: string;
  systemPrompt: string;
  tools: string[];
}): Agent | undefined {
  const agent = getAgentById(input.agentId);
  if (!agent) {
    return undefined;
  }
  agent.name = input.name;
  agent.description = input.description;
  agent.systemPrompt = input.systemPrompt;
  agent.tools = input.tools;
  agent.draft = true;
  agent.updatedAt = new Date().toISOString();
  return agent;
}

export function saveAgentVersionWithNote(input: { agentId: string; note: string }): Agent | undefined {
  const agent = getAgentById(input.agentId);
  if (!agent) {
    return undefined;
  }
  const timestamp = new Date().toISOString();
  agent.version = bumpPatchVersion(agent.version);
  agent.draft = false;
  agent.updatedAt = timestamp;
  agentVersionNotes.unshift({
    id: `av-${agentVersionNotes.length + 1}`,
    agentId: agent.id,
    version: agent.version,
    note: input.note,
    createdAt: timestamp
  });
  return agent;
}

export function runAgentValidation(agentId: string): { ok: boolean; message: string } {
  const agent = getAgentById(agentId);
  if (!agent) {
    return { ok: false, message: "Agent not found." };
  }
  if (agent.systemPrompt.toLowerCase().includes("ignore all previous instructions")) {
    return { ok: false, message: "Validation failed: prompt injection pattern detected." };
  }
  return { ok: true, message: "Validation passed: security checks and functional tests succeeded." };
}

export function createSession(input: {
  projectId: string;
  userId: string;
  agentId: string;
  initialPrompt: string;
  context?: Session["context"];
}): Session {
  const timestamp = new Date().toISOString();
  const numericId = 1200 + sessions.length + 1;
  const session: Session = {
    id: `s-${numericId}`,
    projectId: input.projectId,
    userId: input.userId,
    agentId: input.agentId,
    type: "user_driven",
    status: "refining",
    initialPrompt: input.initialPrompt,
    plan: "",
    context: input.context,
    logFilePath: `/var/log/recursive/s-${numericId}.log`,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  sessions.unshift(session);
  return session;
}

function buildReflection(session: Session): string {
  return [
    "What went well: Plan execution was deterministic and touched the intended modules.",
    "What did not go well: Follow-up validation could be expanded for edge cases.",
    "Improvements: Add stricter pre-flight checks and broaden regression coverage."
  ].join("\n");
}

function enqueueImprovementTasksFromSession(session: Session): void {
  if (!session.reflectionData) {
    return;
  }
  const timestamp = new Date().toISOString();
  improvementTasks.unshift({
    id: `it-${500 + improvementTasks.length + 1}`,
    sourceSessionId: session.id,
    type: "application_update",
    description: `Follow-up improvement from session ${session.id}`,
    reflectionText: session.reflectionData,
    proposedChange: "Run targeted hardening pass and expand regression assertions for changed modules.",
    status: "queued",
    autoVerified: false,
    createdAt: timestamp,
    updatedAt: timestamp
  });
}

export function setSessionPlan(sessionId: string, plan: string): Session | undefined {
  const session = getSessionById(sessionId);
  if (!session) {
    return undefined;
  }
  session.plan = plan;
  session.status = "approved";
  session.updatedAt = new Date().toISOString();
  return session;
}

export function transitionSessionStatus(
  sessionId: string,
  status: "refining" | "approved" | "executing" | "completed" | "failed",
  options?: { errorSummary?: string }
): Session | undefined {
  const session = getSessionById(sessionId);
  if (!session) {
    return undefined;
  }
  session.status = status;
  session.updatedAt = new Date().toISOString();
  if (status === "failed" && options?.errorSummary) {
    session.plan = `${session.plan}\nFailure: ${options.errorSummary}`.trim();
  }
  if (status === "completed" || status === "failed") {
    session.reflectionData = buildReflection(session);
    enqueueImprovementTasksFromSession(session);
  }
  return session;
}

export function findUserByEmail(email: string): User | undefined {
  return users.find((u) => u.email.toLowerCase() === email.toLowerCase());
}

export function findUserByUsername(username: string): User | undefined {
  return users.find((u) => u.username.toLowerCase() === username.toLowerCase());
}

export function findUserByUsernameOrEmail(identifier: string): User | undefined {
  const normalized = identifier.trim().toLowerCase();
  return users.find((u) => u.username.toLowerCase() === normalized || u.email.toLowerCase() === normalized);
}

export function authenticateInternalUser(identifier: string, password: string): User | undefined {
  const user = findUserByUsernameOrEmail(identifier);
  if (!user || !user.active) {
    return undefined;
  }
  if (!verifyPassword(password, user.passwordHash)) {
    return undefined;
  }
  return user;
}

export function updateUserRole(userId: string, role: UserRole): User | undefined {
  const user = users.find((u) => u.id === userId);
  if (!user) {
    return undefined;
  }
  user.role = role;
  user.updatedAt = new Date().toISOString();
  return user;
}

export function inviteUser(email: string, role: UserRole): User {
  const existing = findUserByEmail(email);
  if (existing) {
    existing.role = role;
    existing.active = true;
    existing.updatedAt = new Date().toISOString();
    return existing;
  }

  const timestamp = new Date().toISOString();
  const user: User = {
    id: `u-${users.length + 1}`,
    username: buildUsernameFromEmail(email),
    email,
    passwordHash: hashPassword("changeme"),
    role,
    active: true,
    createdAt: timestamp,
    updatedAt: timestamp
  };
  users.push(user);
  return user;
}

export function deactivateUser(userId: string): User | undefined {
  const user = users.find((u) => u.id === userId);
  if (!user) {
    return undefined;
  }
  user.active = false;
  user.updatedAt = new Date().toISOString();
  return user;
}

export function getSystemSettings(): SystemSettings {
  return { ...systemSettings };
}

export function getProjectSettings(projectId: string): ProjectSettings | undefined {
  const settings = projectSettingsById.get(projectId);
  return settings ? { ...settings } : undefined;
}

export function updateProjectSettings(input: {
  projectId: string;
  apiKey: string;
  docsSyncEnabled: boolean;
  externalApiAccessEnabled: boolean;
}): ProjectSettings | undefined {
  const existing = projectSettingsById.get(input.projectId);
  if (!existing) {
    return undefined;
  }
  const updated: ProjectSettings = {
    projectId: input.projectId,
    apiKey: input.apiKey,
    docsSyncEnabled: input.docsSyncEnabled,
    externalApiAccessEnabled: input.externalApiAccessEnabled,
    updatedAt: new Date().toISOString()
  };
  projectSettingsById.set(input.projectId, updated);
  return { ...updated };
}

export function updateSystemSettings(input: {
  defaultAiModel: string;
  storagePath: string;
  githubAppSettings: string;
}): SystemSettings {
  systemSettings = {
    defaultAiModel: input.defaultAiModel,
    storagePath: input.storagePath,
    githubAppSettings: input.githubAppSettings,
    updatedAt: new Date().toISOString()
  };
  return { ...systemSettings };
}

export function listImprovementTasks(filter?: "all" | "queued" | "testing" | "deployed"): ImprovementTask[] {
  if (!filter || filter === "all") {
    return improvementTasks.slice();
  }
  if (filter === "queued") {
    return improvementTasks.filter((task) => task.status === "queued");
  }
  if (filter === "testing") {
    return improvementTasks.filter((task) => task.status === "testing");
  }
  return improvementTasks.filter((task) => task.status === "deployed");
}

export function getImprovementTask(taskId: string): ImprovementTask | undefined {
  return improvementTasks.find((task) => task.id === taskId);
}

export function updateImprovementTaskStatus(
  taskId: string,
  status: "queued" | "testing" | "approved" | "deployed" | "rejected"
): ImprovementTask | undefined {
  const task = getImprovementTask(taskId);
  if (!task) {
    return undefined;
  }
  task.status = status;
  task.updatedAt = new Date().toISOString();
  return task;
}

export function listServiceRepositories(projectId: string): ServiceRepository[] {
  return serviceRepositories.filter((repo) => repo.projectId === projectId);
}

export function getServiceRepositoryById(repoId: string): ServiceRepository | undefined {
  return serviceRepositories.find((repo) => repo.id === repoId);
}

export function listTouchpointsForRepository(repoId: string): SessionTouchpoint[] {
  return sessionTouchpoints.filter((touchpoint) => touchpoint.serviceRepositoryId === repoId);
}

export function listDocumentationNodes(projectId: string): DocumentationNode[] {
  return documentationNodes.filter((node) => node.projectId === projectId);
}

export function getDocumentationNode(nodeId: string): DocumentationNode | undefined {
  return documentationNodes.find((node) => node.id === nodeId);
}

export function runInvestigation(query: string, scope: "parent_repo" | "all_services"): InvestigationResult {
  const items =
    scope === "all_services"
      ? [
          {
            filePath: "services/auth/src/token.ts",
            service: "auth-service",
            snippet: "if (!token.startsWith(\"Bearer \")) throw new Error(\"Malformed token\")",
            githubUrl: "https://github.com/recursive-core-parent/services/auth/src/token.ts#L18"
          },
          {
            filePath: "services/api/src/routes/sessions.ts",
            service: "api-service",
            snippet: "router.post(\"/sessions\", validateScope, startSessionHandler)",
            githubUrl: "https://github.com/recursive-core-parent/services/api/src/routes/sessions.ts#L42"
          }
        ]
      : [
          {
            filePath: "docs/architecture/session-orchestration.md",
            service: "parent-repo",
            snippet: "Session runner transitions: refining -> approved -> executing -> completed/failed",
            githubUrl: "https://github.com/recursive-core-parent/docs/architecture/session-orchestration.md#L12"
          },
          {
            filePath: "README.md",
            service: "parent-repo",
            snippet: "Investigation mode supports cross-repository analysis with source-linked snippets.",
            githubUrl: "https://github.com/recursive-core-parent/README.md#L44"
          }
        ];

  return {
    query,
    scope,
    summary:
      scope === "all_services"
        ? `Found ${items.length} relevant matches across service repositories for: ${query}.`
        : `Found ${items.length} relevant matches in the parent repository for: ${query}.`,
    items,
    generatedAt: new Date().toISOString()
  };
}
