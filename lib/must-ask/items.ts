/** The topics of the owner's must-ask list (docs/security/must-ask.md). */
export type MustAskItem = "money" | "credentials" | "access" | "history" | "deletion" | "rules" | "audit";

/** What a person is told a question is about. */
export const MUST_ASK_ITEMS: Record<MustAskItem, string> = {
  money: "money and spending limits",
  credentials: "real passwords, keys and tokens",
  access: "who can reach or use the app",
  history: "overwriting what is on GitHub",
  deletion: "deleting stored data",
  rules: "what the app may do without asking you",
  audit: "the app's record of what it did"
};
