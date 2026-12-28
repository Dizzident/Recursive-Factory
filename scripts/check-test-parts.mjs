#!/usr/bin/env node
// Checks that GitHub CI's parts together run every test file once: `vitest list --filesOnly --shard=k/n` for k from 1
// to n gives exactly the files of `vitest list --filesOnly`, none twice and none left out. Each part runs it before its
// tests (.github/workflows/ci.yml), so a split that drops or repeats a file fails the run.
//
//   node scripts/check-test-parts.mjs <parts>
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The problems of a split: files left out, run twice, or run although not in the whole list. Empty when there are none. */
export function partsProblems(whole, parts) {
  const problems = [];
  const seen = new Map();
  parts.forEach((files, index) => {
    for (const file of files) seen.set(file, [...(seen.get(file) ?? []), index + 1]);
  });
  const all = new Set(whole);
  if (all.size !== whole.length) problems.push("the whole list names a file twice");
  if (!whole.length) problems.push("the whole list is empty");
  for (const file of whole) {
    const inParts = seen.get(file) ?? [];
    if (!inParts.length) problems.push(`${file} is in no part`);
    else if (inParts.length > 1) problems.push(`${file} is in parts ${inParts.join(", ")}`);
  }
  for (const file of seen.keys()) if (!all.has(file)) problems.push(`${file} is in a part but not in the whole list`);
  return problems;
}

/** The test files `vitest list --filesOnly` names, with `extra` arguments. */
function listed(extra) {
  const output = execFileSync(process.execPath, ["node_modules/vitest/vitest.mjs", "list", "--filesOnly", ...extra], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] });
  return output.split("\n").map((line) => line.trim()).filter((line) => /\.test\.[cm]?[jt]sx?$/.test(line));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const count = Number(process.argv[2]);
  if (!Number.isInteger(count) || count < 1) {
    console.error("usage: node scripts/check-test-parts.mjs <parts>");
    process.exit(2);
  }
  const whole = listed([]);
  const parts = Array.from({ length: count }, (_, index) => listed([`--shard=${index + 1}/${count}`]));
  const problems = partsProblems(whole, parts);
  if (problems.length) {
    console.error(`The ${count} parts do not run every test file once:\n- ${problems.join("\n- ")}`);
    process.exit(1);
  }
  console.log(`The ${count} parts together run all ${whole.length} test files, each once (${parts.map((files) => files.length).join(" + ")}).`);
}
