// @vitest-environment jsdom
/** Every blocking pop-up in the app is the shared dialog: its title, where focus starts and what Escape does. */
import { act, Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: () => {} }),
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("not found");
  }
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children?: ReactNode }) => <a href={href} {...rest}>{children}</a> }));
vi.mock("@/lib/auth", () => {
  const user = async () => ({ id: "u-admin", username: "admin", email: "admin@example.com", role: "admin" });
  return { requireSessionUser: vi.fn(user), requireRole: vi.fn(user) };
});
vi.mock("@/lib/agent-host/paused", () => ({ listPausedConversations: async () => [] }));

import AdminPage from "@/app/(workspace)/admin/page";
import AgentsPage from "@/app/(workspace)/agents/page";
import ProjectOverviewPage from "@/app/(workspace)/projects/[projectId]/page";
import ProjectsPage from "@/app/(workspace)/projects/page";
import { PermissionDialog } from "@/app/components/permission-dialog";
import { Dialog } from "@/components/dialog";
import { ProjectDeleteDialog } from "@/components/project-delete-dialog";
import { RepositoryDeleteDialog } from "@/components/repository-delete-dialog";

let container: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();

const render = (node: ReactNode) => act(async () => root.render(node));
const dialog = () => container.querySelector<HTMLDivElement>('[role="dialog"]')!;
const title = () => document.getElementById(dialog().getAttribute("aria-labelledby")!)?.textContent;
const button = (label: string) => [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label)!;
const click = (label: string) =>
  act(async () => {
    button(label).focus();
    button(label).click();
  });

async function press(key: string, init: KeyboardEventInit = {}) {
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

async function type(input: HTMLInputElement, text: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  push.mockReset();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("permission request", () => {
  const onAllow = vi.fn();
  const onDeny = vi.fn();
  const request = (toolUseId: string) => (
    <PermissionDialog pending={{ toolUseId, toolName: "Bash", input: { command: "ls" } }} onAllow={onAllow} onDeny={onDeny} />
  );

  beforeEach(async () => {
    onAllow.mockReset();
    onDeny.mockReset();
    await render(request("tool-1"));
  });

  it("is named by its heading and starts on neither button, so Enter and Space answer nothing", async () => {
    expect(title()).toBe("Permission Required");
    expect(document.activeElement).toBe(dialog());
    await press("Enter");
    await press(" ");
    expect(onAllow).not.toHaveBeenCalled();
    expect(onDeny).not.toHaveBeenCalled();
  });

  it("denies that request on Escape, once, and never allows it", async () => {
    await press("Escape");
    expect(onDeny).toHaveBeenCalledExactlyOnceWith("tool-1");
    expect(onAllow).not.toHaveBeenCalled();
  });

  it("does not deny on a held Escape", async () => {
    await press("Escape", { repeat: true });
    expect(onDeny).not.toHaveBeenCalled();
  });

  it("moves focus off the buttons when a new request replaces the one shown", async () => {
    button("Allow").focus();
    await render(request("tool-2"));
    expect(document.activeElement).toBe(dialog());
    await press("Escape");
    expect(onDeny).toHaveBeenCalledExactlyOnceWith("tool-2");
  });
});

describe.each([
  {
    name: "project",
    element: <ProjectDeleteDialog projectId="p-x" projectName="Sample" />,
    heading: "Delete Project",
    closeHref: "/projects/p-x?modal=settings"
  },
  {
    name: "repository",
    element: <RepositoryDeleteDialog projectId="p-x" repositoryId="r-y" repositoryName="Sample" />,
    heading: "Delete Repository",
    closeHref: "/projects/p-x/repositories/r-y"
  }
])("$name delete dialog", ({ name, element, heading, closeHref }) => {
  const input = () => container.querySelector<HTMLInputElement>('input:not([type="checkbox"])')!;
  const deleteButton = () => button(heading);

  /** Types the name and, for a project, goes on to the second step. */
  async function reachDelete() {
    await type(input(), "Sample");
    if (name === "project") await click("Continue");
  }

  beforeEach(() => render(element));

  it("starts in the name box and goes to the Close target on Escape, sending nothing", async () => {
    expect(title()).toBe(heading);
    expect(document.activeElement).toBe(input());
    await press("Escape");
    expect(push).toHaveBeenCalledExactlyOnceWith(closeHref);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("never starts on the delete button, and Escape there still sends nothing", async () => {
    await reachDelete();
    expect(deleteButton()).toBeDefined();
    expect(dialog().contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(deleteButton());
    await press("Escape");
    expect(push).toHaveBeenCalledExactlyOnceWith(closeHref);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores Escape while deleting", async () => {
    fetchMock.mockReturnValue(new Promise(() => {}));
    await reachDelete();
    await click(heading);
    expect(button("Deleting...").disabled).toBe(true);
    expect(dialog().contains(document.activeElement)).toBe(true);
    await press("Escape");
    expect(push).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

it("keeps focus inside, on neither delete button, going back and forth between the project delete steps", async () => {
  await render(<ProjectDeleteDialog projectId="p-x" projectName="Sample" />);
  await type(container.querySelector<HTMLInputElement>("input")!, "Sample");
  await click("Continue");
  expect(document.activeElement).toBe(dialog());
  await click("Back");
  expect(document.activeElement).toBe(container.querySelector("input"));
  expect(fetchMock).not.toHaveBeenCalled();
});

type Elements = ReactElement<{ children?: ReactNode }>;

/** The pop-ups a server page returns, taken out of its element tree so they can be mounted by themselves. */
function dialogsIn(node: ReactNode): Elements[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const element = child as Elements;
    return element.type === Dialog ? [element] : dialogsIn(element.props.children);
  });
}

const projectParams = Promise.resolve({ projectId: "p-recursive-core" });
const projects = (modal: "createProjectModal" | "githubSettingsModal") => ProjectsPage({ searchParams: Promise.resolve({ modal }) });

it.each([
  ["Initialize New Project", "/projects", () => projects("createProjectModal")],
  ["GitHub OAuth App Settings", "/projects", () => projects("githubSettingsModal")],
  [
    "Project Settings",
    "/projects/p-recursive-core",
    () => ProjectOverviewPage({ params: projectParams, searchParams: Promise.resolve({ modal: "settings" }) })
  ],
  ["Invite User", "/admin?tab=userManagement", () => AdminPage({ searchParams: Promise.resolve({ modal: "inviteUserModal" }) })],
  [
    "Edit User Role",
    "/admin?tab=userManagement",
    () => AdminPage({ searchParams: Promise.resolve({ modal: "editUserRoleModal", editUserId: "u-power" }) })
  ],
  ["Create Agent", "/agents", () => AgentsPage({ searchParams: Promise.resolve({ modal: "createAgentModal" }) })],
  [
    "Save Version Note",
    "/agents?agentId=a-security",
    () => AgentsPage({ searchParams: Promise.resolve({ modal: "saveVersionNoteModal", agentId: "a-security" }) })
  ]
])("the %s pop-up is named by its title and closes to %s on Escape", async (heading, closeHref, page) => {
  const found = dialogsIn(await page());
  expect(found).toHaveLength(1);
  await render(found[0]);
  expect(title()).toBe(heading);
  expect(document.activeElement).toBe(dialog());
  await press("Escape");
  expect(push).toHaveBeenCalledExactlyOnceWith(closeHref);
});
