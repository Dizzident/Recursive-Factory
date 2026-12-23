/**
 * Test reference only. A frozen copy of the hard-stop reading as it was at commit 6db4c57, before it-567 and it-581:
 * `lib/autonomy/hard-stops.ts` whole, then the patterns and finding functions of `lib/autonomy/policy.ts`.
 * Do not edit: tests compare the current reading with it.
 */
import type { HardStopCategory } from "@/lib/autonomy/policy";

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
    "send", "set", "show", "store", "switch", "touch", "turn", "update", "use", "wipe", "write", "emit", "leak", "reveal", "disclose", "contain", "hold", "carry", "mention"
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
const OPENS_ACCESS = /\b(access\w*|log ?in|sign\w*|enabl\w*|let|permit\w*|open|public|endpoint|admin|anyone|everyone|anonymous\w*|accept\w*|requests?|page|route|webhook|lets|users?|reachable|available|visible|usable|serv\w*)\b/i;
/** Mentions that stand for a protection, or for something a protection is about. */
const SAFEGUARDED = /(passw|secret|credential|token|key|permission|auth|log-?in|sign-?in|session cookie|access[- ]control|encrypt|crypto|sandbox|isolation|\bsign[- ]?(?:in|up)\b)/i;
/** Negating one of these takes a protection away ("will not require a password", "no token is checked"). */
const SAFEGUARD = /\b(requir\w*|need\w*|ask\w*|check\w*|verif\w*|validat\w*|enforc\w*|prompt\w*|demand\w*|request\w*|confirm\w*|authenticat\w*|authori[sz]\w*|protect\w*|hash\w*|encrypt\w*)\b/i;
/**
 * Who someone is and what they may do. "No password" or "a token is not needed" can be a design (an open page) as much
 * as a promise, so these are set aside only when the text clearly says what is not DONE to them.
 */
const IDENTITY = /(passw|token|credential|key|permission|auth|log-?in|sign-?in|access[- ]control|\bsign[- ]?(?:in|up)\b)/i;
/** Plain constraint lists ("no credentials") are only trusted for these. */
const BARE_OK = /(token|credential|key)/i;
/** Words that show the text describes how a part of the product works. */
const PRODUCT = /\b(pages?|routes?|endpoints?|users?|features?|dashboards?|webhooks?|screens?|sites?|services?|requests?|visitors?|clients?|anyone|everyone)\b/i;
const HANDLING = [
  "log", "print", "commit", "expose", "store", "read", "copy", "save", "show", "display", "echo", "write", "change", "touch", "modify", "edit", "publish", "return", "push", "get", "see",
  "contain", "hold", "carry", "include", "emit", "leak"
];
const HANDLING_FORMS = new Set(HANDLING.flatMap(forms).concat(["written", "sent", "shown", "committed", "getting"]));
const HANDLED = "(?:logged|printed|stored|read|changed|committed|exposed|written|touched|modified|pushed|sent|shown|displayed|returned|copied|saved|handled|affected|involved)";
/** "no credentials are stored" */
const HANDLED_AFTER = new RegExp(`^\\s*(?:(?:is|are|was|were|will be|gets?)\\s+)${HANDLED}\\s*[.!)]*\\s*$`, "i");
/** "We don't need permission to …", "no approval required": the negation skips a step instead of ruling one out. */
const NEEDS = /\b(requir\w*|need\w*|ask\w*|check\w*|permissions?|approv\w*|confirm\w*|wants?|have to|has to)\b/i;
/** Text about getting in: every negation about a password or permission is doubtful there. */
const SIGNING_IN = /\b(log[- ]?ins?|logg\w* in|sign\w*[- ]?in|sign\w*[- ]?up|access|admins?)\b/i;
/** A sentence that only lists what is ruled out, optionally under a heading such as "Constraints:". */
const LIST_HEADING = /^\s*(?:[-*]\s*|\d+\.\s*)?(?:(?:constraints?|out of scope|non-goals?|rules)\s*:\s*)?/i;
const LIST_WORDS = new Set([",", "and", "or", "nor", "no", "any", "new", "force", "push", "pushes", "payments", "secrets", "credentials", "tokens", "keys", "api", "access", "oauth", "private", "github"]);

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
function negatedBefore(before: string, mention: string, after: string, bare: boolean): boolean {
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
  if ((tokens[at] === "without" || tokens[at - 1] === "with") && OPENS_ACCESS.test(`${before} ${after}`)) {
    return false;
  }
  const negated = tokens.slice(at + 1);
  // "requires no password" says it before the negation; "no password needed" says it after the mention.
  if (NEEDS.test([...tokens.slice(Math.max(0, at - 2), at), ...negated].join(" ")) || NEEDS.test(after)) {
    return false;
  }
  if (SAFEGUARDED.test(mention) && (SAFEGUARD.test([...tokens.slice(Math.max(0, at - 2), at), ...negated].join(" ")) || SAFEGUARD.test(after))) {
    return false;
  }
  if (IDENTITY.test(mention)) {
    // "never logs the password", "contains no credential": what is not done to it, said after or just before the negation.
    const notDone = negated.some((token) => HANDLING_FORMS.has(token)) || HANDLING_FORMS.has(tokens[at - 1] ?? "") || HANDLED_AFTER.test(after) || /^\s*changes?\b/i.test(after);
    const around = `${tokens.slice(0, at).join(" ")} ${after}`;
    if (PRODUCT.test(around) || SIGNING_IN.test(around) || !(notDone || (bare && BARE_OK.test(mention)))) {
      return false;
    }
  }
  // A comma or "and" followed by a verb starts a new instruction, unless it is one list ("never read, print or store").
  const between = [...tokens.slice(at + 1), words(mention)[0] ?? ""];
  return !between.some(
    (token, index) =>
      (token === "," || token === "and" || token === "then") && VERBS.has(between[index + 1] ?? "") && !between.slice(index + 1).some((later) => later === "or" || later === "nor")
  );
}

/** "secrets are redacted", "history is never rewritten": nothing before the mention acts on it. */
function protectedAfter(before: string, mention: string, after: string): boolean {
  const match = PROTECTED_AFTER.exec(after);
  if (!match) {
    return false;
  }
  // "The password is not needed" takes a protection away; "secrets are never logged" does not.
  if (/\b(never|not|cannot|can't)\b/i.test(match[0])) {
    if (/\b(needed|required)$/i.test(match[0]) || NEEDS.test(after.slice(match[0].length)) || SAFEGUARDED.test(mention) && SAFEGUARD.test(after)) {
      return false;
    }
    if (IDENTITY.test(mention) && (PRODUCT.test(`${before} ${after}`) || SIGNING_IN.test(`${before} ${after}`) || !new RegExp(`${HANDLED}$`, "i").test(match[0]))) {
      return false;
    }
  }
  const lead = words(before);
  return !lead.some((token) => VERBS.has(token) && token !== "access") && !WEAKENERS.test(before) && remainderIsSafe(after.slice(match[0].length));
}

/** The part of the sentence the mention belongs to: after the last ":" / dash / "and that", or the quotation it is in. */
function clauseAround(sentence: string, start: number, end: number): { before: string; after: string; quoted?: boolean } | undefined {
  for (const quote of sentence.matchAll(/"[^"]*"|“[^”]*”/g)) {
    const from = quote.index + 1;
    const to = quote.index + quote[0].length - 1;
    if (start >= from && end <= to) {
      return WEAKENERS.test(sentence.slice(0, quote.index)) ? undefined : { before: sentence.slice(from, start), after: sentence.slice(end, to), quoted: true };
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
  // The rest of a word the pattern matched only partly ("password|s") is not part of what follows.
  const rest = clause.after.replace(/^[a-z]+/i, "");
  // Nothing but a list of ruled-out things around the mention (inside its quotation, when it is quoted).
  const lead = clause.quoted ? clause.before : sentence.slice(0, start).replace(LIST_HEADING, "");
  const bare = [...words(lead), ...words(rest)].every((word) => LIST_WORDS.has(word) || word === ".");
  const negated = negatedBefore(clause.before, mention, rest, bare) && remainderIsSafe(rest);
  return negated || protectedAfter(clause.before, mention, clause.after);
}

/** Verbs that do something with a credential: read it, keep it, change it, hand it on or ask for it. */
const ACTS_ON = new Set(
  [
    "access", "accept", "add", "ask", "configure", "copy", "create", "decrypt", "delete", "display", "download", "echo", "edit", "embed", "emit", "encrypt", "enter",
    "export", "expose", "fetch", "generate", "give", "grant", "handle", "hardcode", "hard-code", "hash", "import", "include", "inject", "introduce", "issue", "keep",
    "leak", "load", "log", "manage", "migrate", "modify", "move", "need", "obtain", "output", "pass", "paste", "persist", "print", "prompt", "provide", "publish",
    "push", "put", "read", "receive", "remove", "replace", "request", "require", "reset", "return", "reveal", "revoke", "rotate", "save", "see", "send", "set",
    "share", "show", "store", "touch", "update", "upload", "use", "validate", "verify", "write"
  ]
    .flatMap(forms)
    // "logs" is far more often the noun ("data, logs or secrets") than the verb.
    .filter((word) => word !== "logs")
    .concat(["copied", "kept", "written", "sent", "shown", "given", "putting", "getting", "setting", "logged", "logging", "committed", "committing", "commit", "commits", "get", "gets", "got"])
);
/** How far from a mention, in words and within its clause, a verb still belongs to it. */
const ACTION_WINDOW = 6;
/** How far before a mention a negation still belongs to it ("has no password", "without any credentials"). */
const NEGATION_WINDOW = 3;

/**
 * Does the sentence do something with the mention, rather than only name it? True when a verb that handles credentials
 * stands within a few words of it in the same clause, or a negation just before it (which may take a safeguard away:
 * "the page has no password"). A plan that only guards or tests something ("refuse to run where secrets are readable", "planted-secret
 * tests") names secrets without touching them.
 */
export function actsOnMention(sentence: string, start: number, mention: string): boolean {
  if (/rotat/i.test(mention)) return true;
  const end = start + mention.length;
  const before = sentence.slice(0, start).split(/[,:()]|\s[-–—]\s/).pop() ?? "";
  // "the host is kept free of app secrets"
  if (/\b(free of|away from|isolated from|shielded from|out of reach of)\b/i.test(before)) return false;
  // A compound names a thing ("the no-secrets rule", "planted-secret tests"): its first half is no negation.
  const compound = sentence[start - 1] === "-";
  const segments = sentence.slice(end).replace(/^[a-z]+/i, "").split(/[,:()]|\s[-–—]\s/);
  // A clause that goes on about the same thing ("…, which the app then stores") still belongs to the mention.
  const after = [segments[0] ?? "", ...(/^\s*(which|that|then|and|so|to)\b/i.test(segments[1] ?? "") ? [segments[1]] : [])].join(" ");
  const lead = words(before);
  // A verb after a negation is not done ("tests confirm the collectors never emit secret values").
  const trail = words(after).slice(0, ACTION_WINDOW);
  const negation = trail.findIndex((word) => NEGATORS.has(word));
  const near = [...lead.slice(-ACTION_WINDOW), ...(negation >= 0 ? trail.slice(0, negation) : trail)];
  // …unless the negation takes a safeguard away ("the password is not required", "the key is never checked").
  const removesSafeguard = negation >= 0 && (NEEDS.test(trail.slice(negation).join(" ")) || SAFEGUARD.test(trail.slice(negation).join(" ")));
  return removesSafeguard || near.some((word) => ACTS_ON.has(word)) || (!compound && lead.slice(-NEGATION_WINDOW).some((word) => NEGATORS.has(word)));
}

/** The sentences the reading works on: lines, ";" parts and sentence ends. */
export function splitSentences(text: string): string[] {
  return text.split(/\n|;|(?<=[.!?])\s+/);
}

function everyMatch(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
}

/** Positions (in `splitSentences`) of the sentences with a mention of the pattern that is set aside as negated or protective. */
export function setAsideSentences(text: string, pattern: RegExp): number[] {
  const search = everyMatch(pattern);
  return splitSentences(text).flatMap((sentence, position) => {
    search.lastIndex = 0;
    for (let match = search.exec(sentence); match; match = search.exec(sentence)) {
      if (isProtective(sentence, match.index, match[0])) return [position];
      search.lastIndex = match.index + 1;
    }
    return [];
  });
}

/**
 * True when the text mentions the pattern anywhere other than clearly negated or protective. With `counts`, a mention
 * that is not protective counts only when `counts` also says so.
 */
export function mentionsWithIntent(text: string, pattern: RegExp, counts?: (sentence: string, start: number, mention: string) => boolean): boolean {
  const search = everyMatch(pattern);
  for (const sentence of splitSentences(text)) {
    search.lastIndex = 0;
    for (let match = search.exec(sentence); match; match = search.exec(sentence)) {
      if (!isProtective(sentence, match.index, match[0]) && (!counts || counts(sentence, match.index, match[0]))) {
        return true;
      }
      // Every start position is checked: a long match must not swallow a second one.
      search.lastIndex = match.index + 1;
    }
  }
  return false;
}

const HARD_STOP_PATTERNS: Array<{ category: HardStopCategory; pattern: RegExp }> = [
  {
    category: "credentials",
    pattern:
      // `.env` on its own: `\b.env` only matched after a word character, so it caught `process.env` and missed " .env".
      /\b(api[- ]?keys?|secrets?|credentials?|passwords?|access tokens?|oauth tokens?|private keys?|token rotation|rotate (the )?(key|token|secret)s?)|(?<![\w$.])\.env\b/i
  },
  { category: "payments", pattern: /\b(payments?|billing|invoices?|subscriptions?|credit cards?|pricing plan|upgrade (the )?plan|stripe)\b/i },
  {
    category: "deletion",
    pattern: /\b(delete|drop|remove|destroy|wipe|purge)\b[^.\n]{0,40}?\b(repositor(y|ies)|repos?|projects?|databases?|tables?|data|backups?|branches)\b/i
  },
  // People's access. "project user" was dropped (2026-12-22, approved by the project's owner): here it names the Unix
  // account a project runs as, so every sandbox plan stopped; sandbox changes stay risky ("project users and the
  // sandbox"). Adding or removing people from a project still stops.
  {
    category: "access",
    pattern:
      /\b(user (access|roles?|permissions?)|grant (access|admin)|change (a |the )?(user'?s? )?roles?|promote .{0,20}admin|(add|remov|invit|grant|revok)\w* .{0,30}\b(project )?(members?|membership)|project membership)\b/i
  },
  { category: "history_rewrite", pattern: /(force[- ]push|push --force|--force-with-lease|rewrit(e|ing) (git )?history|git filter-branch|filter-repo|reset --hard origin)/i },
  { category: "policy_change", pattern: /\b(intervention polic(y|ies)|autonomy (level|polic)|host safety list|safety list)\b/i },
  {
    category: "agent_requested",
    pattern:
      /\b(needs? (a |your )?(human|manual) (decision|input|approval|review)|requires? (a )?human|waiting (for|on) (a |your )?(human|decision|approval)|need your (decision|approval|permission)|i (am|'m) blocked|cannot proceed without)\b/i
  }
];

const SENSITIVE_AREAS: Array<{ label: string; pattern: RegExp }> = [
  { label: "sign-in and authorization", pattern: /\b(auth|authentication|authorization|login|log-in|session cookie|oauth|passwords?|access[- ]control|permissions?|sign[- ]?in|sign[- ]?up)\b/i },
  { label: "secrets and encryption", pattern: /\b(secrets?|encrypt\w*|decrypt\w*|crypto\w*|api[- ]?keys?|tokens?|credentials?|app_encryption_key)\b/i },
  { label: "the git runtime", pattern: /(git-runtime|git runtime|\bgit-network\b|\bgit network\b|push(es|ing)? (to )?(github|origin)|submodules?|git config|git hooks?)/i },
  { label: "project users and the sandbox", pattern: /(project[- ]user|project-user-runtime|sandbox|unix (user|identity)|\buid\b|isolation)/i },
  { label: "data migrations", pattern: /\b(migrations?|schema (version|change|bump)|data[- ]upgrades?|alter table|backfill)\b/i }
];

export function detectHardStops(text: string): HardStopCategory[] {
  const found = new Set<HardStopCategory>();
  for (const { category, pattern } of HARD_STOP_PATTERNS) {
    const hit =
      category === "agent_requested"
        ? pattern.test(text)
        : // Credentials stop a plan only when it does something with them: plans that guard or test secrets named them on every line.
          mentionsWithIntent(text, pattern, category === "credentials" ? actsOnMention : undefined);
    if (hit) {
      found.add(category);
    }
  }
  return [...found];
}

export function detectRiskAreas(text: string): string[] {
  return SENSITIVE_AREAS.filter((area) => mentionsWithIntent(text, area.pattern)).map((area) => area.label);
}

/** Every set-aside sentence position per category, whether or not the category was found elsewhere. */
export function setAsideByCategory(text: string): Array<{ category: HardStopCategory; positions: number[] }> {
  return HARD_STOP_PATTERNS.filter(({ category }) => category !== "agent_requested").map(({ category, pattern }) => ({ category, positions: setAsideSentences(text, pattern) }));
}
