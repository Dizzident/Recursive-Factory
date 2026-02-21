import type { Agent, Project, ProjectMember, Session, SystemSettings, User, UserRole } from "@/lib/types";

const now = new Date().toISOString();

const users: User[] = [
  {
    id: "u-admin",
    email: "admin@recursive.factory",
    oauthProvider: "github",
    oauthId: "gh_admin_1",
    role: "admin",
    active: true,
    createdAt: now,
    updatedAt: now
  },
  {
    id: "u-power",
    email: "power@recursive.factory",
    oauthProvider: "github",
    oauthId: "gh_power_1",
    role: "power_user",
    active: true,
    createdAt: now,
    updatedAt: now
  },
  {
    id: "u-standard",
    email: "dev@recursive.factory",
    oauthProvider: "github",
    oauthId: "gh_std_1",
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
  { id: "a-fullstack", name: "Full Stack Agent", description: "End-to-end feature delivery", version: "2.4.1", isActive: true },
  { id: "a-security", name: "Security Audit Agent", description: "Threat model and vulnerability remediation", version: "1.8.2", isActive: true },
  { id: "a-bugfix", name: "Bug Fix Agent", description: "Debug and fix regressions", version: "1.3.0", isActive: true }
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
    createdAt: now,
    updatedAt: now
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
    createdAt: now,
    updatedAt: now
  }
];

let systemSettings: SystemSettings = {
  defaultAiModel: "claude-sonnet-4",
  storagePath: "/var/lib/recursive-factory",
  githubAppSettings: "recursive-factory-app",
  updatedAt: now
};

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
  return projectMembers.some((m) => m.userId === userId && m.projectId === projectId);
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

export function createSession(input: {
  projectId: string;
  userId: string;
  agentId: string;
  initialPrompt: string;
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
  }
  return session;
}

export function findUserByEmail(email: string): User | undefined {
  return users.find((u) => u.email.toLowerCase() === email.toLowerCase());
}

export function autoOnboardOAuthUser(email: string, oauthId: string): User {
  const existing = findUserByEmail(email);
  if (existing) {
    return existing;
  }

  const user: User = {
    id: `u-${users.length + 1}`,
    email,
    oauthProvider: "github",
    oauthId,
    role: "standard",
    active: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  users.push(user);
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
    email,
    oauthProvider: "github",
    oauthId: `invited_${Date.now()}`,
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
