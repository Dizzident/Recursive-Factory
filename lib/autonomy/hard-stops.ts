/**
 * Reading a mention for intent. Only a sentence written wholly in one of a few closed protective forms ("never force
 * push", "do not log secrets", "no payments") sets its mentions aside; every other mention counts (a credential only
 * when something is done with it, `actsOnMention`), because a false
 * positive costs one question and a false negative lets the app decide what it must never decide. Pure.
 */

const NEGATORS = new Set(["never", "no", "not", "without", "nor", "neither", "nothing", "don't", "doesn't", "won't", "mustn't", "shouldn't", "can't", "cannot", "isn't", "aren't"]);

function forms(verb: string): string[] {
  const stem = verb.endsWith("e") ? verb.slice(0, -1) : verb;
  return [verb, `${verb}s`, `${verb}es`, `${verb}d`, `${verb}ed`, `${stem}ing`];
}

/**
 * The closed forms (it-567). A sentence must be one of them from start to end, with single spaces and an optional final
 * ".": there is no free text. A new entry needs `tests/autonomy-hard-stops-forms.test.ts`, which generates every
 * sentence the forms accept and fails on one that the reading before them would have stopped on.
 */
export const PROTECTIVE_FORMS = {
  /** May stand before any form. */
  leadIns: ["", "- ", "Constraints: "],
  /** Forms A and B start with one of these. */
  negators: ["never", "do not", "don't"],
  /** Form A: a negator, a history phrase, then nothing or one branch. */
  historyPhrases: ["force push", "force-push", "rewrite history", "rewrite git history"],
  branches: ["", " the branch", " the default branch", " the integration branch"],
  /** Form B: a negator, a handling phrase, one object. */
  handlingPhrases: ["log", "print", "commit", "log or print", "log or commit", "print or commit", "log, print or commit"],
  objects: ["secrets", "credentials", "passwords", "tokens", "API keys", "access tokens", "OAuth tokens", "private keys"],
  /** Form C: one to three of these, each kind once, in any order: "no X", "no X and no Y", "no X, no Y and no Z". */
  ruledOut: [["force push", "force pushes"], ["credentials"], ["payments"]]
} as const;

/** Every ordered choice of one to all of the kinds, one wording each. */
function ruledOutLists(kinds: ReadonlyArray<readonly string[]>): string[] {
  const lists: string[] = [];
  const extend = (chosen: string[], left: ReadonlyArray<readonly string[]>) => {
    if (chosen.length) {
      const last = chosen[chosen.length - 1];
      lists.push(chosen.length === 1 ? last : `${chosen.slice(0, -1).join(", ")} and ${last}`);
    }
    left.forEach((kind, index) => kind.forEach((word) => extend([...chosen, `no ${word}`], left.filter((_, other) => other !== index))));
  };
  extend([], kinds);
  return lists;
}

/** The forms hold no character that is special in a pattern. */
const oneOf = (choices: readonly string[]) => `(?:${choices.join("|")})`;

const PROTECTIVE = (({ leadIns, negators, historyPhrases, branches, handlingPhrases, objects, ruledOut }) => {
  const historyForm = `${oneOf(negators)} ${oneOf(historyPhrases)}${oneOf(branches)}`;
  const handlingForm = `${oneOf(negators)} ${oneOf(handlingPhrases)} ${oneOf(objects)}`;
  return new RegExp(`^${oneOf(leadIns)}${oneOf([historyForm, handlingForm, ...ruledOutLists(ruledOut)])}\\.?$`, "i");
})(PROTECTIVE_FORMS);

/** Words that show a sentence speaks of keeping something from happening. */
const PROTECTIVE_WORDS = /\b(redacted|masked|scrubbed|untouched|unchanged|excluded|out of scope|left (?:alone|untouched))\b/i;
/** A negator anywhere, also joined to other text ("no-secrets", "_never"): wider than \`words\`, which keeps a compound whole. */
const ANY_NEGATOR = new RegExp(`\\b(?:${[...NEGATORS].join("|")})\\b`, "i");

/** Negating one of these takes a protection away ("will not require a password", "no token is checked"). */
const SAFEGUARD = /\b(requir\w*|need\w*|ask\w*|check\w*|verif\w*|validat\w*|enforc\w*|prompt\w*|demand\w*|request\w*|confirm\w*|authenticat\w*|authori[sz]\w*|protect\w*|hash\w*|encrypt\w*)\b/i;
/** "We don't need permission to …", "no approval required": the negation skips a step instead of ruling one out. */
const NEEDS = /\b(requir\w*|need\w*|ask\w*|check\w*|permissions?|approv\w*|confirm\w*|wants?|have to|has to)\b/i;
function words(text: string): string[] {
  return text.toLowerCase().replace(/[`*_()[\]"“”]/g, " ").replace(/’/g, "'").match(/,|\.?[a-z0-9][a-z0-9'./-]*[a-z0-9]|[a-z0-9]|--[a-z-]+/g) ?? [];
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

/** The fixed form planners write a weakening choice in (lib/claude/session-plan.ts). */
const NAMED_WEAKENING = /weakening[\s*_`]+to[\s*_`]+accept[\s*_`]*(?:[([][^()[\]\n]{1,20}[)\]][\s*_`]*)?:/i;

/**
 * Whether a plan names a weakening in the fixed form, wherever it stands and whatever is said around it, so it can only
 * send more plans to a person. Markdown marks (`*`, `_`, backtick) and one short bracketed label such as "(A)" may stand
 * in it. A weakening described in other words is not found (docs/security/threat-model.md).
 */
export function namesWeakening(planText: string): boolean {
  return NAMED_WEAKENING.test(planText);
}

/** The sentences the reading works on: lines, ";" parts and sentence ends. */
export function splitSentences(text: string): string[] {
  return text.split(/\n|;|(?<=[.!?])\s+/);
}

function everyMatch(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
}

/**
 * How much text one reading may go through for its mentions. Each mention is judged by its whole sentence, so a very long
 * sentence full of them would take the square of its length. Beyond this nothing is judged any more: every mention counts.
 */
const MAX_JUDGED_CHARS = 5_000_000;

/**
 * Positions (in `splitSentences`) of the sentences the second check reads: those written in a protective form, and those
 * that speak protectively ("secrets are redacted", "never …") of a credential they only name, which the words do not
 * count (`actsOnMention`). The check can only add a stop.
 */
export function setAsideSentences(text: string, pattern: RegExp): number[] {
  const search = everyMatch(pattern);
  let judged = 0;
  return splitSentences(text).flatMap((sentence, position) => {
    const negated = PROTECTIVE_WORDS.test(sentence) || ANY_NEGATOR.test(sentence.replace(/_/g, " ").replace(/’/g, "'"));
    search.lastIndex = 0;
    for (let match = search.exec(sentence); match; match = search.exec(sentence)) {
      judged += sentence.length;
      if (judged > MAX_JUDGED_CHARS || PROTECTIVE.test(sentence) || (negated && !actsOnMention(sentence, match.index, match[0]))) return [position];
      search.lastIndex = match.index + 1;
    }
    return [];
  });
}

/**
 * True when the text mentions the pattern in a sentence that is not a protective form. With `counts`, such a mention
 * counts only when `counts` also says so, or when there is more to judge than `MAX_JUDGED_CHARS`.
 */
export function mentionsWithIntent(text: string, pattern: RegExp, counts?: (sentence: string, start: number, mention: string) => boolean): boolean {
  const search = everyMatch(pattern);
  let judged = 0;
  for (const sentence of splitSentences(text)) {
    if (PROTECTIVE.test(sentence)) continue;
    search.lastIndex = 0;
    for (let match = search.exec(sentence); match; match = search.exec(sentence)) {
      judged += sentence.length;
      if (!counts || judged > MAX_JUDGED_CHARS || counts(sentence, match.index, match[0])) {
        return true;
      }
      // Every start position is checked: a long match must not swallow a second one.
      search.lastIndex = match.index + 1;
    }
  }
  return false;
}
