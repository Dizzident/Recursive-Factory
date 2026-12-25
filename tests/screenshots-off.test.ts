import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { screenshotsAvailable } from "@/lib/screenshots/switch";

// Screenshots are not built (docs/decisions/0047-review-screenshots-not-built.md). These read the switch and the text of
// three repository files; they are no proof that nothing weakens the container. A task that builds the renderer with a
// person's approval changes them on purpose.

const read = (file: string): string => readFileSync(path.resolve(__dirname, "..", file), "utf8");

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("review screenshots switch", () => {
  it("returns false", () => {
    expect(screenshotsAvailable()).toBe(false);
  });

  it("returns false with RF_SCREENSHOTS=1 set", () => {
    vi.stubEnv("RF_SCREENSHOTS", "1");
    expect(screenshotsAvailable()).toBe(false);
  });
});

describe("repository text about a renderer", () => {
  it("package.json lists no playwright or puppeteer dependency", () => {
    const manifest = JSON.parse(read("package.json")) as Record<string, Record<string, string> | undefined>;
    const names = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((key) => Object.keys(manifest[key] ?? {}));
    expect(names.filter((name) => /playwright|puppeteer/i.test(name))).toEqual([]);
  });

  it("docker-compose.yml has no renderer service", () => {
    expect(read("docker-compose.yml")).not.toMatch(/^ +["']?[\w-]*renderer[\w-]*["']?:/im);
  });

  it("docker-compose.yml has no rf_render volume", () => {
    expect(read("docker-compose.yml")).not.toMatch(/rf_render/i);
  });

  it("the Dockerfile names no Chromium, Chrome, Playwright or Puppeteer", () => {
    expect(read("Dockerfile")).not.toMatch(/chromium|google-chrome|playwright|puppeteer/i);
  });

  it.each(["docker-compose.yml", "Dockerfile"])("%s holds no unconfined seccomp profile and no --no-sandbox", (file) => {
    const text = read(file);
    expect(text).not.toMatch(/seccomp[:=]unconfined/i);
    expect(text).not.toContain("--no-sandbox");
  });
});
