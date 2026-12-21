// Node loader hooks that let the agent host run the app's TypeScript sources directly (Node strips the types):
// they resolve the "@/" alias and extensionless imports. Registered by scripts/ts-register.mjs
// (`node --import ./scripts/ts-register.mjs scripts/agent-host.mjs`).
import { existsSync, statSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSIONS = [".ts", ".tsx", ".mjs", ".js"];

function candidate(base) {
  if (existsSync(base) && statSync(base).isFile()) {
    return base;
  }
  for (const extension of EXTENSIONS) {
    if (existsSync(base + extension)) {
      return base + extension;
    }
  }
  for (const extension of EXTENSIONS) {
    const index = resolvePath(base, `index${extension}`);
    if (existsSync(index)) {
      return index;
    }
  }
  return undefined;
}

export async function resolve(specifier, context, nextResolve) {
  let base;
  if (specifier.startsWith("@/")) {
    base = resolvePath(ROOT, specifier.slice(2));
  } else if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
    base = resolvePath(dirname(fileURLToPath(context.parentURL)), specifier);
  }
  if (base && !base.includes("/node_modules/")) {
    const found = candidate(base);
    if (found) {
      return nextResolve(pathToFileURL(found).href, context);
    }
  }
  return nextResolve(specifier, context);
}
