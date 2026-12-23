// The shipped image (the app and the agent host) must not carry development dependencies; lint and tests need them.
//
// How this decides: it matches the stage (`FROM ... AS`), COPY and prune lines in the text of the Dockerfile, and the
// text of docker-compose.yml and package.json. It does not build or run an image, so a change to the stages that keeps
// that text matching would pass.
//
// The type packages are checked the same way, from the text of package.json and package-lock.json: a lock entry without
// `"dev": true` (`devOptional` included) is taken to survive the prune.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");
const dockerfile = read("Dockerfile");
const compose = read("docker-compose.yml");
const manifest = read("package.json");
const lock = read("package-lock.json");

type Stage = { name: string; from: string; lines: string[] };

function stages(docker: string): Stage[] {
  const result: Stage[] = [];
  const lines = docker.replace(/\\\n\s*/g, " ").split("\n").map((line) => line.trim());
  for (const line of lines) {
    if (!line || line.startsWith("#")) continue;
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/i.exec(line);
    if (from) result.push({ from: from[1], name: from[2] ?? "", lines: [] });
    else result.at(-1)?.lines.push(line);
  }
  return result;
}

function service(document: string, name: string): string {
  return new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|^volumes:)`, "m").exec(document)?.[1] ?? "";
}

/** What lets development dependencies into the shipped image, or keeps them from the tests; empty when nothing does. */
function problems(docker: string, composeFile: string, packageFile: string): string[] {
  const found: string[] = [];
  const all = stages(docker);
  const byName = Object.fromEntries(all.map((stage) => [stage.name, stage]));
  const is = (name: string, from: string, lines: string[]) =>
    byName[name]?.from === from && JSON.stringify(byName[name].lines) === JSON.stringify(lines);

  if (all.at(-1)?.name !== "runtime") found.push("the last stage is not runtime");
  if (!is("runtime", "app-base", ["COPY --from=pruned /app /app"])) found.push("runtime takes more or other than the pruned /app");
  if (!is("pruned", "build", ["RUN npm prune --omit=dev"])) found.push("pruned is not the build without dev dependencies");
  if (!is("test", "app-base", ["COPY --from=build /app /app"])) found.push("test does not take the full tree");
  if (byName.build?.from !== "base" || !byName.build.lines.includes("RUN npm ci")) found.push("build does not install the full tree");
  for (const name of ["base", "app-base"]) {
    const lines = byName[name]?.lines ?? [];
    if (lines.some((line) => /\bnpm\s+(ci\b|(install|i)\b(?!\s+-g\b))|--from=/.test(line))) {
      found.push(`${name}, which runtime starts from, installs packages or copies from a stage`);
    }
  }
  if (byName["app-base"]?.from !== "base" || byName.base?.from.includes("recursive-factory")) found.push("runtime starts from another image");

  for (const [name, target] of [["app", "runtime"], ["agent-host", "runtime"], ["test", "test"]]) {
    if (!new RegExp(`^ {6}target: ${target}$`, "m").test(service(composeFile, name))) found.push(`${name} does not build ${target}`);
  }
  if (!/^ {4}image: recursive-factory:test$/m.test(service(composeFile, "test"))) found.push("test shares the shipped image's tag");
  if (!/\s--build(\s|$)/.test(JSON.parse(packageFile).scripts["docker:test"])) found.push("docker:test can run an old image");
  return found;
}

describe("Dockerfile stages", () => {
  it("ship the pruned tree, and test the full one under its own tag", () => {
    expect(problems(dockerfile, compose, manifest)).toEqual([]);
  });

  const altered = (text: string, from: string, to: string) => {
    expect(text).toContain(from);
    return text.replace(from, to);
  };

  it.each([
    ["runtime copying the full tree", () => [altered(dockerfile, "--from=pruned", "--from=build"), compose, manifest]],
    ["a second copy into runtime", () => [`${dockerfile}COPY --from=build /app/node_modules /app/node_modules\n`, compose, manifest]],
    ["a stage after runtime", () => [`${dockerfile}\nFROM build AS extra\n`, compose, manifest]],
    ["a prune that keeps dev packages", () => [altered(dockerfile, "npm prune --omit=dev", "npm prune"), compose, manifest]],
    ["an install after the prune", () => [altered(dockerfile, "--omit=dev\n", "--omit=dev\nRUN npm install\n"), compose, manifest]],
    ["an install in the shared base", () => [altered(dockerfile, "FROM base AS build", "RUN npm ci\nFROM base AS build"), compose, manifest]],
    ["tests on the pruned tree", () => [altered(dockerfile, "--from=build", "--from=pruned"), compose, manifest]],
    ["an app built from the test stage", () => [dockerfile, altered(compose, "target: runtime", "target: test"), manifest]],
    ["tests tagged as the shipped image", () => [dockerfile, altered(compose, "recursive-factory:test", "recursive-factory:local"), manifest]],
    ["docker:test without --build", () => [dockerfile, compose, altered(manifest, " --build test", " test")]]
  ])("reports %s", (_name, copy) => {
    const [docker, composeFile, packageFile] = copy();
    expect(problems(docker, composeFile, packageFile)).not.toEqual([]);
  });
});

/** The `@types/*` packages that `dependencies` asks for. */
function typeDependencies(packageFile: string): string[] {
  return Object.keys(JSON.parse(packageFile).dependencies ?? {}).filter((name) => name.startsWith("@types/"));
}

/** The type packages, nested ones included, that the lock does not mark as development only. */
function shippedTypePackages(lockFile: string): string[] {
  const packages: Record<string, { dev?: boolean }> = JSON.parse(lockFile).packages;
  return Object.entries(packages)
    .filter(([path, entry]) => /(^|\/)node_modules\/(@types\/[^/]+|undici-types)$/.test(path) && entry.dev !== true)
    .map(([path]) => path)
    .sort();
}

describe("type packages in the shipped image", () => {
  it("are not asked for by dependencies", () => {
    expect(typeDependencies(manifest)).toEqual([]);
  });

  it("are reported when one is put back into dependencies", () => {
    const altered = JSON.parse(manifest);
    altered.dependencies["@types/better-sqlite3"] = "^9.6.0";
    expect(typeDependencies(JSON.stringify(altered))).toEqual(["@types/better-sqlite3"]);
  });

  it("are only the ones a production package needs", () => {
    expect(shippedTypePackages(lock)).toEqual([
      // winston needs logform, which lists it under `dependencies`.
      "node_modules/@types/triple-beam"
    ]);
  });
});
