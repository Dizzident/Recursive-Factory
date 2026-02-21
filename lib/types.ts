export type UserRole = "standard" | "power_user" | "admin";
export type OAuthProvider = "github" | "google";

export interface User {
  id: string;
  email: string;
  oauthProvider: OAuthProvider;
  oauthId: string;
  role: UserRole;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  githubRepoName: string;
  githubInstallationId: string;
  status: "active" | "archived";
  lastActivityAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectMember {
  id: string;
  projectId: string;
  userId: string;
}

export interface Session {
  id: string;
  projectId: string;
  userId: string;
  agentId: string;
  type: "user_driven" | "self_reflective" | "improvement" | "security" | "bug_fix";
  status: "pending_input" | "refining" | "approved" | "executing" | "completed" | "failed";
  initialPrompt: string;
  plan: string;
  reflectionData?: string;
  logFilePath: string;
  createdAt: string;
  updatedAt: string;
}

export interface Agent {
  id: string;
  name: string;
  description: string;
  version: string;
  isActive: boolean;
}

export interface RunningSessionView {
  sessionId: string;
  projectId: string;
  projectName: string;
  agentName: string;
  status: "executing" | "pending";
}

export interface SystemSettings {
  defaultAiModel: string;
  storagePath: string;
  githubAppSettings: string;
  updatedAt: string;
}
