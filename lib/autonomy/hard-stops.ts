/**
 * Reading a mention for intent: "never force push", "secrets are redacted" or "no credentials" say what will NOT
 * happen. A mention is set aside only when it is clearly negated or protective; anything doubtful counts, because a
 * false positive costs one question and a false negative lets the app decide what it must never decide. Pure.
 */

const NEGATORS = new Set(["never", "no", "not", "without", "nor", "neither", "nothing", "don't", "doesn't", "won't", "mustn't", "shouldn't", "can't", "cannot", "isn't", "aren't"]);

function forms(verb: string): string[] {
  const stem = verb.endsWith("e") ? verb.slice(0, -1) : verb;
  return [verb, `${verb}s`, `${verb}es`, `${verb}d`, `${verb}ed`, `${stem}ing`];
}

/** Things that can be done to something sensitive. */
const VERBS = new Set(
  [
    "access", "add", "allow", "ask", "change", "check", "commit", "configure", "copy", "create", "delete", "destroy", "display", "do", "drop", "echo", "edit",
    "enable", "expose", "force", "generate", "get", "grant", "handle", "hardcode", "hard-code", "include", "introduce", "keep", "let", "log", "make", "modify",
    "need", "pass", "permit", "print", "publish", "purge", "push", "put", "read", "receive", "remove", "require", "return", "rewrite", "rotate", "save", "see",
    "send", "set", "show", "store", "switch", "touch", "turn", "update", "use", "wipe", "write"
  ]
    .flatMap(forms)
    .concat(["copied", "copies", "kept", "made", "written", "rewritten", "sent", "shown", "putting", "getting", "setting", "letting", "dropped", "dropping", "committed", "committing"])
);

/** Words that may stand between a negation and the thing it negates. Anything else breaks the negation. */
const FILLERS = new Set([
  "a", "an", "the", "any", "its", "their", "your", "our", "this", "these", "other", "more", "new", "real", "actual", "ever", "of", "to", "be", "in", "into", "from", "on", "or", "and", "then",
  "github", "claude", "app", "user", "users", "api", "access", "oauth", "private", "git", "main", "default", "shared", "integration", "project", "projects", "code",
  "secret", "secrets", "credential", "credentials", "password", "passwords", "token", "tokens", "key", "keys", "payment", "payments", "billing", "data", "history",
  "repo", "repos", "repository", "repositories", "database", "databases", "table", "tables", "branch", "branches", "backup", "backups", "role", "roles",
  "permission", "permissions", "policy", "file", "files", "value", "values", "changes"
]);

/** Said before a negation, these undo it ("remove the 'no force push' rule"). */
const WEAKENERS = /\b(remov\w*|delet\w*|disabl\w*|lift\w*|drop\w*|relax\w*|bypass\w*|skip\w*|overrid\w*|weaken\w*|allow\w*|stop\w*|turn(s|ed|ing)? off)\b/i;
const EXCEPTIONS = /\b(but|except|unless|until|other than|apart from|besides|however|instead|only|if|when|anymore)\b/i;
const OPENS_ACCESS = /\b(access\w*|log ?in|sign\w*|enabl\w*|let|permit\w*|open|public|endpoint|admin)\b/i;

const NOUN_LIST =
  "(?:(?:\\s*,|\\s+(?:or|and|nor))(?:\\s+(?:the|any|api|access|oauth|private|app))*\\s+(?:secrets?|credentials?|passwords?|tokens?|keys?|payments?|history|data|permissions|roles))*";
const DONE =
  "(?:logged|printed|stored|read|changed|rotated|committed|exposed|written|touched|added|pushed|rewritten|deleted|removed|sent|shown|displayed|used|needed|required|involved|affected|modified|included|returned|copied|saved|handled|accessed|dropped)";
/** "… (are|must be|stay) (redacted|untouched|never logged)" right after the mention. */
const PROTECTED_AFTER = new RegExp(
  `^[a-z]*${NOUN_LIST}\\s+(?:(?:is|are|was|were|stays?|remains?|gets?|be|being|will|must|should|shall|may|can)\\s+)?(?:(?:be|stay|remain|get|always|still)\\s+)*` +
    `(?:redacted|masked|scrubbed|untouched|unchanged|excluded|out of scope|left (?:alone|untouched)|(?:never|not|cannot|can't)\\s+(?:(?:be|get|being|ever)\\s+)*${DONE})\\b`,
  "i"
);

function words(text: string): string[] {
  return text.toLowerCase().replace(/[`*_()[\]"“”]/g, " ").replace(/’/g, "'").match(/,|\.?[a-z0-9][a-z0-9'./-]*[a-z0-9]|[a-z0-9]|--[a-z-]+/g) ?? [];
}

/** Nothing after the mention takes the protection back. */
function remainderIsSafe(rest: string): boolean {
  if (EXCEPTIONS.test(rest)) {
    return false;
  }
  const tokens = words(rest);
  if (tokens.some((token) => token === "it" || token === "them") && tokens.some((token) => VERBS.has(token))) {
    return false;
  }
  // "…, then store it", "… and rotate …": a new instruction.
  return !tokens.some((token, index) => (token === "," || token === "and" || token === "then") && VERBS.has(tokens[index + 1] === "then" ? (tokens[index + 2] ?? "") : (tokens[index + 1] ?? "")));
}

/** "never …", "no …", "without …" leading to the mention with only harmless words in between. */
function negatedBefore(before: string, mention: string): boolean {
  const tokens = words(before);
  let at = tokens.length - 1;
  while (at >= 0 && !NEGATORS.has(tokens[at]) && (tokens[at] === "," || FILLERS.has(tokens[at]) || VERBS.has(tokens[at]))) {
    at -= 1;
  }
  if (at < 0 || !NEGATORS.has(tokens[at]) || tokens[at - 1] === "why") {
    return false;
  }
  // Two negations that are not a list ("no reason not to …") are doubtful.
  const earlier = tokens.slice(0, at).map((token) => NEGATORS.has(token)).lastIndexOf(true);
  if (earlier >= 0 && !tokens.slice(earlier, at).some((token) => token === "," || token === "or" || token === "nor" || token === "and")) {
    return false;
  }
  if (WEAKENERS.test(tokens.slice(0, at).join(" "))) {
    return false;
  }
  if (tokens[at] === "without" && OPENS_ACCESS.test(before)) {
    return false;
  }
  // A comma or "and" followed by a verb starts a new instruction, unless it is one list ("never read, print or store").
  const between = [...tokens.slice(at + 1), words(mention)[0] ?? ""];
  return !between.some(
    (token, index) =>
      (token === "," || token === "and" || token === "then") && VERBS.has(between[index + 1] ?? "") && !between.slice(index + 1).some((later) => later === "or" || later === "nor")
  );
}

/** "secrets are redacted", "history is never rewritten": nothing before the mention acts on it. */
function protectedAfter(before: string, after: string): boolean {
  const match = PROTECTED_AFTER.exec(after);
  if (!match) {
    return false;
  }
  const lead = words(before);
  return !lead.some((token) => VERBS.has(token) && token !== "access") && !WEAKENERS.test(before) && remainderIsSafe(after.slice(match[0].length));
}

/** The part of the sentence the mention belongs to: after the last ":" / dash / "and that", or the quotation it is in. */
function clauseAround(sentence: string, start: number, end: number): { before: string; after: string } | undefined {
  for (const quote of sentence.matchAll(/"[^"]*"|“[^”]*”/g)) {
    const from = quote.index + 1;
    const to = quote.index + quote[0].length - 1;
    if (start >= from && end <= to) {
      return WEAKENERS.test(sentence.slice(0, quote.index)) ? undefined : { before: sentence.slice(from, start), after: sentence.slice(end, to) };
    }
  }
  const before = sentence.slice(0, start).split(/:\s|\s[-–—]\s|\band that\b/i).pop() ?? "";
  return { before, after: sentence.slice(end) };
}

function isProtective(sentence: string, start: number, mention: string): boolean {
  if (/\?["”')\]]*\s*$/.test(sentence)) {
    return false;
  }
  const clause = clauseAround(sentence, start, start + mention.length);
  if (!clause) {
    return false;
  }
  const negated = negatedBefore(clause.before, mention) && remainderIsSafe(clause.after.replace(/^[a-z]+/i, ""));
  return negated || protectedAfter(clause.before, clause.after);
}

/** True when the text mentions the pattern anywhere other than clearly negated or protective. */
export function mentionsWithIntent(text: string, pattern: RegExp): boolean {
  const search = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  for (const sentence of text.split(/\n|;|(?<=[.!?])\s+/)) {
    search.lastIndex = 0;
    for (let match = search.exec(sentence); match; match = search.exec(sentence)) {
      if (!isProtective(sentence, match.index, match[0])) {
        return true;
      }
      // Every start position is checked: a long match must not swallow a second one.
      search.lastIndex = match.index + 1;
    }
  }
  return false;
}
