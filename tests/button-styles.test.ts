/**
 * The shared button and field styles: the keyboard focus ring and the disabled look, read from the built CSS.
 * No browser: it does not show how the ring looks or whether a container cuts it off.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import tailwind from "@tailwindcss/postcss";
import postcss, { type AtRule, type Container, type Root, type Rule } from "postcss";
import { beforeAll, describe, expect, it } from "vitest";

const BUTTONS = ["rf-button-primary", "rf-button-secondary", "rf-button-critical"];
const STYLES = [...BUTTONS, "rf-input"];

interface Declaration {
  /** The full selector, nesting resolved. */
  selector: string;
  /** Surrounding conditional at-rules, such as `@media (hover: hover)`. */
  conditions: string[];
  prop: string;
  value: string;
  /** Position in the built file. */
  order: number;
}

let declarations: Declaration[] = [];

function resolve(parent: string, selector: string): string {
  if (!parent) return selector;
  return selector.includes("&") ? selector.replaceAll("&", parent) : `${parent} ${selector}`;
}

function flatten(root: Root): Declaration[] {
  const found: Declaration[] = [];
  const walk = (node: Container, selector: string, conditions: string[]) => {
    node.each((child) => {
      if (child.type === "decl") {
        found.push({ selector, conditions, prop: child.prop, value: child.value, order: found.length });
      } else if (child.type === "rule") {
        walk(child as Rule, resolve(selector, (child as Rule).selector), conditions);
      } else if (child.type === "atrule") {
        const at = child as AtRule;
        // @property and @keyframes declare no element styles.
        if (at.name === "property" || at.name === "keyframes" || !at.nodes) return;
        walk(at, selector, at.name === "layer" ? conditions : [...conditions, `@${at.name} ${at.params}`]);
      }
    });
  };
  walk(root, "", []);
  return found;
}

/** A utility's class name as it appears in a selector. */
const classSelector = (name: string) => `.${name.replace(/[:/[\]]/g, "\\$&")}`;

/** The declarations of rules that start with this class, not of a longer class name. */
function of(name: string): Declaration[] {
  const start = classSelector(name);
  return declarations.filter((d) => d.selector.startsWith(start) && !/^[\w\\-]/.test(d.selector.slice(start.length)));
}

/** [ids, classes and pseudo-classes, elements] for the simple selectors used here; `:where()` counts nothing. */
function specificity(selector: string): [number, number] {
  const bare = selector.replace(/:where\((?:[^()]|\([^()]*\))*\)/g, "").replace(/\\./g, "x");
  return [(bare.match(/#/g) ?? []).length, (bare.match(/\.|\[|(?<!:):(?!:)/g) ?? []).length];
}

beforeAll(async () => {
  const from = fileURLToPath(new URL("../app/globals.css", import.meta.url));
  const result = await postcss([tailwind()]).process(readFileSync(from, "utf8"), { from });
  declarations = flatten(result.root as Root);
}, 120_000);

describe("keyboard focus ring", () => {
  it.each(STYLES)("%s has a solid 2px accent outline, offset by 2px", (name) => {
    const ring = of(name).filter((d) => d.selector.includes(":focus-visible"));
    const value = (prop: string) => ring.filter((d) => d.prop === prop).map((d) => d.value);

    expect(value("outline-style")).toEqual(["var(--tw-outline-style)"]);
    expect(value("outline-width")).toEqual(["2px"]);
    expect(value("outline-offset")).toEqual(["2px"]);
    expect(value("outline-color")).toEqual(["var(--color-accent)"]);
    // The style variable is solid unless something on the element sets it.
    expect(of(name).filter((d) => d.prop === "--tw-outline-style")).toEqual([]);
  });

  it("rf-input does not remove the outline and keeps its focus border colour", () => {
    expect(of("rf-input").filter((d) => d.prop === "outline-style" && d.value === "none")).toEqual([]);
    const border = of("rf-input").filter((d) => d.prop === "border-color" && d.selector.endsWith(":focus"));
    expect(border.map((d) => d.value)).toEqual(["var(--color-cyan-300)"]);
  });
});

describe("disabled buttons", () => {
  it.each(BUTTONS)("%s is faded with a not-allowed pointer", (name) => {
    const disabled = of(name).filter((d) => d.selector === `${classSelector(name)}:disabled`);

    expect(disabled.find((d) => d.prop === "opacity")?.value).toBe("60%");
    expect(disabled.find((d) => d.prop === "cursor")?.value).toBe("not-allowed");
  });

  it.each(BUTTONS)("%s changes nothing on hover when disabled, and keeps hover on links", (name) => {
    const hover = of(name).filter((d) => d.selector.includes(":hover"));

    expect(hover.length).toBeGreaterThan(0);
    for (const declaration of hover) {
      expect(declaration.selector).toContain(":where(:not(:disabled))");
      // A link is never :enabled.
      expect(declaration.selector).not.toContain(":enabled");
    }
  });

  it.each(BUTTONS)("%s hover weighs no more than a class with :hover, so a page's own hover colour wins", (name) => {
    const hover = of(name).filter((d) => d.selector.includes(":hover"));
    const pageColour = of("hover:bg-danger").find((d) => d.prop === "background-color");

    expect(pageColour).toBeDefined();
    for (const declaration of hover) {
      expect(specificity(declaration.selector)).toEqual(specificity(pageColour!.selector));
      expect(declaration.order).toBeLessThan(pageColour!.order);
    }
  });

  it("lets a waiting button keep the wait pointer and 60% opacity", () => {
    const shared = BUTTONS.flatMap((name) => of(name).filter((d) => d.selector.endsWith(":disabled")));
    const wait = of("disabled:cursor-wait").find((d) => d.prop === "cursor");
    const faded = of("disabled:opacity-60").find((d) => d.prop === "opacity");

    expect(shared.length).toBeGreaterThan(0);
    expect(wait?.value).toBe("wait");
    for (const declaration of shared) {
      expect(declaration.order).toBeLessThan(wait!.order);
      expect(declaration.order).toBeLessThan(faded!.order);
    }
  });
});

describe("page hover colours on buttons that can be disabled", () => {
  const source = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

  it.each([
    ["components/project-delete-dialog.tsx", "not-disabled:hover:bg-danger/80", 1],
    ["components/repository-delete-dialog.tsx", "not-disabled:hover:bg-danger/80", 1],
    ["app/(workspace)/projects/[projectId]/sessions/[sessionId]/page.tsx", "not-disabled:hover:bg-danger", 3],
    ["app/(workspace)/projects/[projectId]/workflows/[runId]/page.tsx", "not-disabled:hover:bg-danger", 1]
  ] as const)("%s only changes colour while enabled", (path, utility, count) => {
    const classNames = [...source(path).matchAll(/className="([^"]*)"/g)].map((match) => match[1].split(" "));

    expect(classNames.filter((classes) => classes.includes(utility))).toHaveLength(count);
    const rules = of(utility).filter((d) => d.prop === "background-color");
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule.selector).toContain(":not(:disabled)");
  });

  it.each([
    "components/project-delete-dialog.tsx",
    "components/repository-delete-dialog.tsx"
  ])("%s has no unguarded danger hover", (path) => {
    expect(source(path)).not.toMatch(/(?<!not-disabled:)hover:bg-danger/);
  });

  it("guards the danger hover of every submit button that disables itself", () => {
    const page = source("app/(workspace)/projects/[projectId]/sessions/[sessionId]/page.tsx");
    const buttons = [...page.matchAll(/<PendingSubmitButton[^>]*className="([^"]*)"/g)].map((match) => match[1]);

    expect(buttons.filter((classes) => /(?<!not-disabled:)hover:bg-danger/.test(classes))).toEqual([]);
  });

  it("uses a defined button style for the owners' Ask button", () => {
    expect(source("components/owners-panel.tsx")).not.toMatch(/className="rf-button"/);
  });
});
