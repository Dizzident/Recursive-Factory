// @vitest-environment jsdom
/** The header's menu for narrow screens. jsdom applies no Tailwind, so breakpoints, layering and width are not covered. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const location = vi.hoisted(() => ({ pathname: "/dashboard" as string | null }));
vi.mock("next/navigation", () => ({ usePathname: () => location.pathname }));
vi.mock("next/link", () => ({
  default: ({ href, children, onClick, ...rest }: { href: string; children: React.ReactNode; onClick?: () => void } & Record<string, unknown>) => (
    <a
      href={href}
      {...rest}
      onClick={(event) => {
        event.preventDefault();
        onClick?.();
      }}
    >
      {children}
    </a>
  )
}));

import { MobileMenu } from "@/components/mobile-menu";
import type { UserRole } from "@/lib/types";

let container: HTMLDivElement;
let root: Root;
const signOut = vi.fn(async () => {});

async function render(role: UserRole = "standard", attentionCount = 0) {
  await act(async () => {
    root.render(<MobileMenu role={role} attentionCount={attentionCount} email="dev@example.com" signOutAction={signOut} />);
  });
}

const menuButton = () => container.querySelector<HTMLButtonElement>("button[aria-controls]")!;
const panel = () => document.getElementById(menuButton().getAttribute("aria-controls")!)!;
const navLinks = () => [...container.querySelectorAll('nav[aria-label="Main menu"] a')].map((link) => link.getAttribute("href"));
const link = (href: string) => container.querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;
const click = async (element: HTMLElement) => act(async () => element.click());

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  location.pathname = "/dashboard";
  signOut.mockClear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const everyone = ["/dashboard", "/projects", "/investigations"];
const managers = [...everyone, "/improvement-pipeline", "/playbooks", "/agents"];

describe("mobile menu", () => {
  it.each([
    ["standard", everyone, 0],
    ["power_user", managers, 3],
    ["admin", [...managers, "/admin"], 4]
  ] as const)("shows a %s their links", async (role, links, tags) => {
    await render(role);
    expect(navLinks()).toEqual(links);
    expect(panel().textContent!.split("[ADMIN]")).toHaveLength(tags + 1);
  });

  it("is a button named Menu that opens and closes the panel", async () => {
    await render();
    expect(menuButton().type).toBe("button");
    expect(menuButton().textContent).toBe("Menu");
    expect(menuButton().getAttribute("aria-describedby")).toBeNull();
    expect(menuButton().getAttribute("aria-expanded")).toBe("false");
    expect(panel().hidden).toBe(true);

    await click(menuButton());
    expect(menuButton().getAttribute("aria-expanded")).toBe("true");
    expect(panel().hidden).toBe(false);

    await click(menuButton());
    expect(panel().hidden).toBe(true);
  });

  it("shows the attention count on the button, as a description, and on Dashboard", async () => {
    await render("standard", 2);
    expect(menuButton().querySelector('[aria-hidden="true"]')!.textContent).toBe("2");
    expect(document.getElementById(menuButton().getAttribute("aria-describedby")!)!.textContent).toBe("2 open attention items");
    expect(link("/dashboard").textContent).toBe("Dashboard2");
  });

  it("has the Account link with the email, and Sign Out calls the given action", async () => {
    await render();
    await click(menuButton());
    expect(link("/account").textContent).toBe("Accountdev@example.com");

    const signOutButton = panel().querySelector<HTMLButtonElement>('form button[type="submit"]')!;
    expect(signOutButton.textContent).toBe("Sign Out");
    await click(signOutButton);
    expect(signOut).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape and returns focus to the button", async () => {
    await render();
    await click(menuButton());
    link("/projects").focus();
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(panel().hidden).toBe(true);
    expect(document.activeElement).toBe(menuButton());
  });

  it("leaves focus alone on Escape while closed", async () => {
    await render();
    await act(async () => void document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.activeElement).not.toBe(menuButton());
  });

  it.each(["/dashboard", "/projects", "/account"])("closes when the %s link is chosen", async (href) => {
    await render();
    await click(menuButton());
    await click(link(href));
    expect(panel().hidden).toBe(true);
  });

  it("closes when the path changes", async () => {
    await render();
    await click(menuButton());
    location.pathname = "/projects";
    await render();
    expect(panel().hidden).toBe(true);
    await click(menuButton());
    expect(panel().hidden).toBe(false);
  });

  it.each([
    ["/projects", "/projects", "page"],
    ["/projects/p-1/sessions", "/projects", "true"],
    ["/account", "/account", "page"],
    ["/account/security", "/account", "true"]
  ])("on %s marks %s with aria-current=%s", async (pathname, href, value) => {
    location.pathname = pathname;
    await render();
    expect(link(href).getAttribute("aria-current")).toBe(value);
    expect(container.querySelectorAll("[aria-current]")).toHaveLength(1);
  });

  it.each([null, "/projects-archive"])("marks nothing on %s", async (pathname) => {
    location.pathname = pathname;
    await render();
    expect(container.querySelectorAll("[aria-current]")).toHaveLength(0);
  });
});
