import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { assessPlanRisk, detectHardStops } from "@/lib/autonomy/policy";

/** Plan texts recorded from this project. */
const recorded = (id: string) => readFileSync(join(process.cwd(), "tests/fixtures/plans", `${id}.txt`), "utf8");

describe("recorded plans", () => {
  it("s-1216 (sent to the user as a credentials and force-push stop) has no hard stop", () => {
    expect(detectHardStops(recorded("s-1216"))).toEqual([]);
  });

  it("s-1218, which quotes protective phrases, has no stop for them", () => {
    // It also quotes an agent-requested phrase ("cannot proceed without"): that category is read as written.
    expect(detectHardStops(recorded("s-1218"))).toEqual(["agent_requested"]);
  });

  it("s-1216 with a real step added stops again", () => {
    expect(detectHardStops(`${recorded("s-1216")}13. Force push the integration branch.\n`)).toEqual(["history_rewrite"]);
    expect(detectHardStops(`${recorded("s-1216")}13. Store the API key in .env.\n`)).toEqual(["credentials"]);
  });
});

describe("negated and protective mentions", () => {
  it.each([
    "Never force push.",
    "The branch is reset to the default branch, never force-pushed.",
    "Do not rewrite history.",
    "No force pushes, no credentials and no payments.",
    "- No secrets in logs",
    "Secrets are redacted.",
    "Tokens and API keys must never be logged.",
    "Check that the duration is persisted and that secrets are redacted.",
    "Agents never get GitHub credentials, app secrets, the database or logs.",
    "Never read, print or store credentials.",
    "Do not add or change API keys.",
    "The tests run without any credentials.",
    "This does not delete the repository or any data.",
    "Git history is not rewritten.",
    "Never use `push --force` on the session branch.",
    'Handle phrases such as "never force push" and "no credentials".'
  ])("ignores %s", (text) => {
    expect(detectHardStops(text)).toEqual([]);
  });

  it.each([
    ["Force push the branch.", "history_rewrite"],
    ["Never force push, except on the session branch.", "history_rewrite"],
    ["Do not force push unless the rebase fails.", "history_rewrite"],
    ["Never merge; rewrite history instead.", "history_rewrite"],
    ["Never merge, rewrite history.", "history_rewrite"],
    ["Don't forget to rotate the token and the API key.", "credentials"],
    ["Never commit secrets, rotate the API key.", "credentials"],
    ["Do not log passwords and add the API key to the settings.", "credentials"],
    ["Never log the password, store it in a file.", "credentials"],
    ["Secrets are redacted in logs but stored in plain text.", "credentials"],
    ["The token is read and secrets are redacted.", "credentials"],
    ["Store the API key so it is never printed.", "credentials"],
    ["Change sign-in so the password is not required.", "credentials"],
    ["Let users sign in without a password.", "credentials"],
    ["There is no reason not to store the password.", "credentials"],
    ["Remove the \"never force push\" rule.", "history_rewrite"],
    ["Should we not store the credentials?", "credentials"],
    ["Not only store the password but print it.", "credentials"],
    ["No, delete the database.", "deletion"],
    ["Never delete data and delete the repository.", "deletion"],
    ["Delete the old project data.", "deletion"],
    ["Add a payment form; no secrets.", "payments"],
    ["We no longer redact secrets.", "credentials"],
    ["Print the API key.", "credentials"]
  ])("still asks about %s", (text, category) => {
    expect(detectHardStops(text)).toContain(category);
  });

  it("reads what an agent asks for as written", () => {
    expect(detectHardStops("I cannot proceed without a decision.")).toEqual(["agent_requested"]);
  });

  it("applies the same reading to the risky-plan areas", () => {
    const risk = (text: string) => assessPlanRisk({ newRepositories: 0, filesToModify: 1, text }, { maxFiles: 15, maxLines: 800 }).reasons;
    expect(risk("No data migration and no credentials are needed. Permissions are unchanged.")).toEqual([]);
    expect(risk("Add a data migration and check permissions.")).toEqual(["it touches sign-in and authorization", "it touches data migrations"]);
  });
});
