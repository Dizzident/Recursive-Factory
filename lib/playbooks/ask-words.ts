/**
 * Words that make a new or re-ranked task ask although detectHardStops finds nothing. Words only: no sentence is judged,
 * so a negated safeguard asks too, and a risk worded without them does not (docs/security/threat-model.md, gap 43).
 */
const ASK_WORDS: ReadonlyArray<readonly [string, RegExp]> = [
  ["credentials", /credential/],
  ["secrets", /secret/],
  ["tokens", /token/],
  ["passwords", /pass ?(word|phrase)/],
  ["deleting", /delet/],
  ["purging", /purg/],
  // Removing only together with something that holds data.
  ["removing data", /^(?=[\s\S]*remov)[\s\S]*\b(data|database|records?|accounts?|users?|tables?|rows?|files?|backups?|history|logs?)\b/],
  ["access", /\baccess(es|ed|ing)?\b/],
  ["roles", /\broles?\b/],
  ["admins", /admin/],
  ["permissions", /permission/],
  ["the sandbox", /sandbox/],
  ["redaction", /redact/],
  ["logs", /\blog(s|ged|ging|ger|gers)?\b/],
  ["the policy", /\bpolic(y|ies)\b/]
];

export function askWords(text: string): string[] {
  // "accessToken" and "API_TOKEN" name a token too.
  const plain = text.replace(/([a-z0-9])([A-Z])|([A-Z])([A-Z][a-z])/g, "$1$3 $2$4").replace(/_/g, " ").toLowerCase();
  return ASK_WORDS.filter(([, pattern]) => pattern.test(plain)).map(([label]) => label);
}
