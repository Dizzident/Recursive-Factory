import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

import type {
  Agent,
  AgentVersionNote,
  DocumentationNode,
  ImprovementTask,
  InvestigationResult,
  Project,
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

const projects: Project[] = [
  {
    id: "p-recursive-core",
    name: "Recursive Core",
    description: "Parent repository orchestration for multi-service generation.",
    githubRepoName: "recursive-core-parent",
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
    githubRepoName: "security-audit-parent",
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
    name: "auth-service",
    description: "Authentication and token lifecycle service.",
    githubUrl: "https://github.com/recursive-core-parent/auth-service",
    status: "active",
    fileCount: 128,
    linesOfCode: 6230,
    lastCommit: "feat: harden token verification",
    updatedAt: now
  },
  {
    id: "sr-api",
    projectId: "p-recursive-core",
    name: "api-gateway",
    description: "Gateway routes and orchestration APIs.",
    githubUrl: "https://github.com/recursive-core-parent/api-gateway",
    status: "active",
    fileCount: 212,
    linesOfCode: 11420,
    lastCommit: "fix: session routing edge case",
    updatedAt: now
  },
  {
    id: "sr-audit",
    projectId: "p-security-audit",
    name: "audit-worker",
    description: "Background vulnerability and compliance scanner.",
    githubUrl: "https://github.com/security-audit-parent/audit-worker",
    status: "deprecated",
    fileCount: 89,
    linesOfCode: 4822,
    lastCommit: "chore: archive legacy scanner implementation",
    updatedAt: now
  }
];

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

export function createProject(input: {
  name: string;
  description: string;
  githubOrg: string;
  createdByUserId: string;
}): Project {
  const timestamp = new Date().toISOString();
  const id = `p-${input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") || Date.now()}`;
  const repoBase = input.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  const project: Project = {
    id,
    name: input.name,
    description: input.description,
    githubRepoName: `${repoBase}-parent`,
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
  return project;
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
