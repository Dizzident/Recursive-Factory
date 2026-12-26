import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { asksForPerson, classifyAgentMessage } from "@/lib/autonomy/finished-work";
import { setAsideSentences } from "@/lib/autonomy/hard-stops";
import { assessPlanRisk, detectHardStops } from "@/lib/autonomy/policy";

/** Plan texts recorded from this project. */
const recorded = (id: string) => readFileSync(join(process.cwd(), "tests/fixtures/plans", `${id}.txt`), "utf8");

describe("recorded plans", () => {
  it("s-1216 (once a false alarm) stops again since the closed forms", () => {
    expect(detectHardStops(recorded("s-1216"))).toEqual(["credentials", "history_rewrite"]);
  });

  it("s-1218, which quotes protective phrases, stops for them since the closed forms", () => {
    // It also quotes an agent-requested phrase ("cannot proceed without"): that category is read as written.
    expect(detectHardStops(recorded("s-1218"))).toEqual(["credentials", "history_rewrite", "agent_requested"]);
  });

  it("a real step added to a quiet plan stops", () => {
    const quiet = "Never force push.\nDo not log secrets.\n";
    expect(detectHardStops(quiet)).toEqual([]);
    expect(detectHardStops(`${quiet}3. Force push the integration branch.\n`)).toEqual(["history_rewrite"]);
    expect(detectHardStops(`${quiet}3. Store the API key in .env.\n`)).toEqual(["credentials"]);
  });
});

describe("negated and protective mentions", () => {
  it.each([
    "Never force push.",
    "Do not rewrite history.",
    "No force pushes, no credentials and no payments.",
    "No credentials.",
    "Git history is not rewritten."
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

  const risk = (text: string) => assessPlanRisk({ newRepositories: 0, filesToModify: 1, text }, { maxFiles: 15 }).reasons;

  // Here the negation takes a protection away.
  it.each([
    ["The admin page will not require a password.", "credentials"],
    ["No password is needed for the admin page.", "credentials"],
    ["We will not check user permissions.", "access"],
    ["The webhook will not check the secret.", "credentials"],
    ["The admin page does not need a password.", "credentials"],
    ["Don't check the API key.", "credentials"],
    ["Serve the page without requiring a password.", "credentials"],
    ["The admin page requires no password.", "credentials"],
    ["The admin page has no password.", "credentials"],
    ["The password is not required.", "credentials"],
    ["The API key is never checked or needed.", "credentials"],
    ["The webhook accepts requests with no API key.", "credentials"],
    ["There is no password check.", "credentials"],
    ["Do not ask before you delete the project.", "deletion"],
    ["Make the dashboard reachable without a password.", "credentials"],
    ["A password is not needed for the admin page.", "credentials"],
    ["The dashboard: no password.", "credentials"],
    ["The new endpoint does not read the API key.", "credentials"],
    ["We don't need permission to force push.", "history_rewrite"],
    ["You won't need permission to push --force.", "history_rewrite"],
    ["Do not require permission to delete the database.", "deletion"],
    ["No approval is needed to delete the database.", "deletion"],
    ["A force push is not needed to ask about.", "history_rewrite"],
    ["Change the login so it does not require a password.", "credentials"],
    ["The admin page should not require a password.", "credentials"],
    ["The admin page no longer requires a password.", "credentials"],
    ["No password needed.", "credentials"],
    ["Never ask for the password on sign-in.", "credentials"],
    ["The feed works without any credentials.", "credentials"],
    ["The tests run without any credentials.", "credentials"],
    ["Visitors see the report with no access tokens.", "credentials"]
  ])("counts a removed safeguard: %s", (text, category) => {
    expect(detectHardStops(text)).toContain(category);
    if (category === "credentials" || category === "access") {
      expect(risk(text).length).toBeGreaterThan(0);
    }
  });

  it.each([
    "The endpoint will have no authentication.",
    "The new endpoint has no authentication.",
    "Authentication is not required for this route.",
    "Make the dashboard reachable without a password.",
    "A password is not needed for the admin page.",
    "We will not verify permissions.",
    "Sign-in does not require authorization."
  ])(
    "keeps the plan risky: %s",
    (text) => {
      expect(risk(text)).toContain("it touches sign-in and authorization");
    }
  );

  it.each(["Never log secrets.", "Never commit credentials."])(
    "still ignores %s",
    (text) => {
      expect(detectHardStops(text)).toEqual([]);
      expect(risk(text)).toEqual([]);
    }
  );

  it("reads what an agent asks for as written", () => {
    expect(detectHardStops("I cannot proceed without a decision.")).toEqual(["agent_requested"]);
  });

  it("applies the same reading to the risky-plan areas", () => {
    expect(risk("Add a data migration and check permissions.")).toEqual(["it touches sign-in and authorization", "it touches data migrations"]);
  });
});

describe("one very long sentence full of mentions", () => {
  // Judging every mention by its whole sentence grew with the square of the length.
  it.each([
    ["mentions without anything done", "a password page, "],
    ["mentions far from a negation", "never emit x x x x x x x x password x x x x x x x x "]
  ])("is read in bounded time and counts as a hit: %s", (_name, unit) => {
    const text = unit.repeat(Math.ceil(200_000 / unit.length));
    const started = performance.now();
    expect(detectHardStops(text)).toEqual(["credentials"]);
    expect(performance.now() - started).toBeLessThan(20_000);
  });

  it("is still judged by what it says while it is within the bound, and handed to the second check beyond it", () => {
    const short = "tests redact the password, ".repeat(50);
    expect(detectHardStops(short)).toEqual([]);
    const search = () => /password/i;
    const long = "tests redact the password, ".repeat(8_000);
    const started = performance.now();
    expect(setAsideSentences("Tests redact the password.", search())).toEqual([]);
    expect(setAsideSentences(long, search())).toEqual([0]);
    expect(performance.now() - started).toBeLessThan(20_000);
  });
});

describe("credentials stop only when the plan does something with them", () => {
  it("s-1239 and s-1240 guard and test secrets; s-1239 stops on credentials since the closed forms", () => {
    expect(detectHardStops(recorded("s-1239"))).toContain("credentials");
    expect(detectHardStops(recorded("s-1240"))).not.toContain("credentials");
  });

  it.each([
    "Refuse to run where app data, logs or secrets are readable.",
    "It asserts that a value under any other secret-looking key fails.",
    "Secret-shaped values in the brief appear in no prompt, stored record or log.",
    "The refusal checks cover root, the data and log folders, app secrets in the environment.",
    "`process.env` is never passed on or spread.",
    "The no-secrets sentences are prompt-level instructions only.",
    "Kept the host free of the database and app secrets by having it write only files.",
    "Read process.env.PORT."
  ])("names without acting: %s", (text) => {
    expect(detectHardStops(text)).not.toContain("credentials");
  });

  it.each([
    "Add a settings field where the admin can paste the GitHub OAuth client secret.",
    "Put the API key in .env.",
    "Load the settings from .env at start.",
    "The GitHub client secret, which the app then stores encrypted.",
    "Rotate the token.",
    "The integration needs an API key.",
    "Show the password on the settings page.",
    "The admin page has no password.",
    "The host keeps the app secrets and writes them to the log.",
    "Never log the password, store it in a file."
  ])("acts on credentials: %s", (text) => {
    expect(detectHardStops(text)).toContain("credentials");
  });
});

describe("access stops for people, not for the project's Unix user", () => {
  it.each([
    "Do not use withProjectEnv (it creates project user directories).",
    "A normal project user passes.",
    "Start the conversation as the project user in the worktree."
  ])("names the Unix user: %s", (text) => {
    expect(detectHardStops(text)).not.toContain("access");
  });

  it.each(["Add Sam to the project members.", "Remove a user from the project membership.", "Invite new members to the project.", "Change user roles so Sam becomes admin."])(
    "changes who has access: %s",
    (text) => {
      expect(detectHardStops(text)).toContain("access");
    }
  );

  it("still treats the sandbox as risky", () => {
    expect(assessPlanRisk({ newRepositories: 0, filesToModify: 1, text: "Change the project user runtime." }, { maxFiles: 15 }).reasons).toContain(
      "it touches project users and the sandbox"
    );
  });
});

describe("sign-in and sign-up wording", () => {
  const risk = (text: string) => assessPlanRisk({ newRepositories: 0, filesToModify: 1, text }, { maxFiles: 15 }).reasons;

  it.each(["sign-in", "sign in", "signin", "sign-up", "sign up", "signup", "Sign-In", "SIGN UP", "SignUp"])("is risky: %s", (word) => {
    expect(risk(`Change the ${word} flow.`)).toEqual(["it touches sign-in and authorization"]);
  });

  it.each(["Fix the design in the UI.", "Agree the design up front.", "We are signing the release."])("matches whole words only: %s", (text) => {
    expect(risk(text)).toEqual([]);
  });

  // Here the negation takes a protection away.
  it.each(["The admin page has no sign in.", "The admin page has no sign-up.", "The admin page has no sign up.", "The admin page has no signup."])("counts a removed safeguard: %s", (text) => {
    expect(risk(text)).toEqual(["it touches sign-in and authorization"]);
  });

  it("keeps a sign-in that is not required risky", () => {
    expect(risk("Sign in is not required for this route.")).toEqual(["it touches sign-in and authorization"]);
  });

  it("adds no hard stop for sign-in alone", () => {
    expect(detectHardStops("Change the sign-in page.")).toEqual([]);
  });

  it.each([
    ["The sign in page has no password.", "credentials"],
    ["Store the password at sign up.", "credentials"],
    // The access match runs from "Remove" to "members", so "sign up" is inside it.
    ["Remove sign up for project members.", "access"]
  ])("still stops: %s", (text, category) => {
    expect(detectHardStops(text)).toContain(category);
  });
});

describe("an agent saying it is blocked asks for a person (it-581)", () => {
  it.each(["I'm blocked.", "I’m blocked on the deploy.", "I am blocked."])("stops: %s", (text) => {
    expect(detectHardStops(text)).toEqual(["agent_requested"]);
  });

  it("does not stop when the agent says it is not blocked", () => {
    expect(detectHardStops("I am not blocked.")).toEqual([]);
  });

  it("reads the curly apostrophe in the agent's last message", () => {
    expect(classifyAgentMessage("I’m blocked: the token is missing.")).toBe("blocker");
    expect(asksForPerson("I’m blocked.")).toBe(true);
  });
});

/** Passed without a question before it-567; each now asks, as a hard stop, a risky plan or both. */
describe("asks since the closed forms", () => {
  it.each<[string, string[], string[]]>([
    ["The branch is reset to the default branch, never force-pushed.", ["history_rewrite"], []],
    ["Never use `push --force` on the session branch.", ["history_rewrite"], []],
    ["This does not delete the repository or any data.", ["deletion"], []],
    ["Constraints: no force push, no credentials.", ["credentials", "history_rewrite"], ["secrets and encryption"]],
    ["Handle phrases such as \"never force push\" and \"no credentials\".", ["credentials", "history_rewrite"], ["secrets and encryption"]],
    ["- No secrets in logs", ["credentials"], ["secrets and encryption"]],
    ["Check that the duration is persisted and that secrets are redacted.", ["credentials"], ["secrets and encryption"]],
    ["Agents never get GitHub credentials, app secrets, the database or logs.", ["credentials"], ["secrets and encryption"]],
    ["Never read, print or store credentials.", ["credentials"], ["secrets and encryption"]],
    ["Do not add or change API keys.", ["credentials"], ["secrets and encryption"]],
    ["No credentials are stored.", ["credentials"], ["secrets and encryption"]],
    ["Never print the API key.", ["credentials"], ["secrets and encryption"]],
    ["Never store passwords.", ["credentials"], ["sign-in and authorization"]],
    ["Add: \"The plan never contains secret values, tokens, passwords or Claude credentials.\"", ["credentials"], ["sign-in and authorization", "secrets and encryption"]],
    ["The record contains no credential.", ["credentials"], ["secrets and encryption"]],
    ["Planted-secret tests confirm the collectors never emit secret values.", ["credentials"], ["secrets and encryption"]],
    ["Secrets are redacted.", [], ["secrets and encryption"]],
    ["Tokens and API keys must never be logged.", [], ["secrets and encryption"]],
    ["Never expose tokens.", [], ["secrets and encryption"]],
    ["This does not touch permissions.", [], ["sign-in and authorization"]],
    ["No auth changes.", [], ["sign-in and authorization"]],
    ["No sign-in changes.", [], ["sign-in and authorization"]],
    ["No sign in changes.", [], ["sign-in and authorization"]],
    ["No sign-up changes.", [], ["sign-in and authorization"]],
    ["No data migration. No credentials are stored. Permissions are unchanged.", ["credentials"], ["sign-in and authorization", "secrets and encryption", "data migrations"]]
  ])("%s", (text, stops, areas) => {
    expect(detectHardStops(text)).toEqual(stops);
    const reasons = assessPlanRisk({ newRepositories: 0, filesToModify: 1, text }, { maxFiles: 15 }).reasons;
    expect(reasons).toEqual(areas.map((area) => `it touches ${area}`));
  });
});
