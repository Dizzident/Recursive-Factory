/**
 * Just enough TypeScript reading for the authorization scan, without a parser dependency. It is not a parser: what it
 * knows it cannot read comes back as `undefined`, so that the caller counts it as containing no check, but unusual
 * syntax can still be misread.
 */

const IDENTIFIER_CHAR = /[\p{ID_Continue}$\u200c\u200d]/u;
/** After these words a `/` starts a regular expression, not a division. */
const BEFORE_EXPRESSION = new Set(["return", "typeof", "case", "delete", "void", "throw", "new", "in", "instanceof", "yield", "await", "else", "do"]);
/** In a regular expression that could also be read as a division, these make the two readings differ. */
const AMBIGUOUS = /["'`(){}]|\/\/|\/\*/;

/** The last index of a regular expression literal that starts at `start`, or -1 if the line has none. */
function regexEnd(text: string, start: number): number {
  let inClass = false;
  for (let i = start + 1; i < text.length && text[i] !== "\n"; i += 1) {
    if (text[i] === "\\") i += 1;
    else if (inClass) inClass = text[i] !== "]";
    else if (text[i] === "[") inClass = true;
    else if (text[i] === "/") return i;
  }
  return -1;
}

/**
 * The source with the contents of comments, strings, template literals (their `${}` parts too) and regular
 * expressions replaced by spaces. Length and newlines are kept.
 */
export function blankNonCode(text: string): string | undefined {
  const out = text.split("");
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i += 1) if (out[i] !== "\n") out[i] = " ";
  };
  /** Open braces inside each `${` that is still open, innermost last. */
  const templates: number[] = [];
  let templateStart = 0;
  /** The last significant character, and the word it ends when it ends one. */
  let previous = "";
  let word = "";

  /** Reads template text from `from`. Returns the index of the closing backtick or of the `{` of a `${`. */
  const templateText = (from: number): number => {
    for (let i = from; i < text.length; i += 1) {
      if (text[i] === "\\") i += 1;
      else if (text[i] === "`") return i;
      else if (text[i] === "$" && text[i + 1] === "{") return i + 1;
    }
    return -1;
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const next = text[i + 1];
    if (/\s/.test(char)) continue;
    if (char === "/" && next === "/") {
      const end = text.indexOf("\n", i);
      blank(i, end < 0 ? text.length : end);
      i = (end < 0 ? text.length : end) - 1;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return undefined;
      blank(i, end + 2);
      i = end + 1;
      continue;
    }
    if (char === "'" || char === '"') {
      let end = i + 1;
      while (end < text.length && text[end] !== char && text[end] !== "\n") end += text[end] === "\\" ? 2 : 1;
      if (text[end] !== char) return undefined;
      blank(i + 1, end);
      i = end;
    } else if (char === "`" || (char === "}" && templates.length && templates[templates.length - 1] === 0)) {
      if (char === "`") {
        if (!templates.length) templateStart = i;
      } else {
        templates.pop();
      }
      const end = templateText(i + 1);
      if (end < 0) return undefined;
      if (text[end] === "{") templates.push(0);
      // The whole outermost template is blanked once it closes, so no brace of a `${}` part is left behind.
      else if (!templates.length) blank(templateStart + 1, end);
      i = end;
      previous = text[end] === "{" ? "{" : "`";
      word = "";
      continue;
    } else if (char === "/") {
      // Read from the blanked text, so a comment cannot look like an operator or hide one.
      const behind = out.slice(Math.max(0, i - 200), i).join("").trimEnd();
      // `x! / 2`, `i++ / 2`, `1. / 2`: these end an expression. `return !/x/` does not.
      const assertion = /([\p{ID_Continue}$]*)[)\]"'`]?\s*!+$/u.exec(behind);
      const postfix = (assertion !== null && /[\p{ID_Continue}$)\]"'`]\s*!+$/u.test(behind) && !BEFORE_EXPRESSION.has(assertion[1])) || /(\+\+|--|\d\.)$/.test(behind);
      // `of` is a keyword in `for (a of b)` and an ordinary name elsewhere.
      const mayDivide = previous === ")" || previous === "}" || word === "of";
      const divides = postfix || mayDivide || previous === "]" || previous === "`" || previous === '"' || previous === "'" || previous === "/" || (IDENTIFIER_CHAR.test(previous) && !BEFORE_EXPRESSION.has(word));
      const end = regexEnd(text, i);
      if (mayDivide && end >= 0 && AMBIGUOUS.test(text.slice(i + 1, end))) return undefined;
      if (!divides) {
        // A closing `/` that could open a comment means this may be a division in front of one.
        if (end < 0 || text[end + 1] === "/" || text[end + 1] === "*") return undefined;
        blank(i + 1, end);
        i = end;
      }
    } else if (IDENTIFIER_CHAR.test(char)) {
      let end = i + 1;
      while (end < text.length && IDENTIFIER_CHAR.test(text[end])) end += 1;
      // `value.return` is a property, not the keyword.
      word = previous === "." && !text.slice(0, i).trimEnd().endsWith("...") ? "" : text.slice(i, end);
      i = end - 1;
      previous = text[i];
      continue;
    } else if (templates.length && (char === "{" || char === "}")) {
      templates[templates.length - 1] += char === "{" ? 1 : -1;
    }
    previous = text[i];
    word = "";
  }
  return templates.length ? undefined : out.join("");
}

/** The index of the bracket that closes the one at `open`, or -1. */
function closing(code: string, open: number): number {
  const pair = { "(": ")", "{": "}", "<": ">" }[code[open]];
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === "=" && code[i + 1] === ">") i += 1;
    else if (code[i] === code[open]) depth += 1;
    else if (code[i] === pair && --depth === 0) return i;
  }
  return -1;
}

function skipSpace(code: string, from: number): number {
  let i = from;
  while (i < code.length && /\s/.test(code[i])) i += 1;
  return i;
}

/** The end of the code in front of `index`, without the white space and blanked comments between them. */
function codeBefore(code: string, index: number): string {
  let end = index;
  while (end > 0 && /\s/.test(code[end - 1])) end -= 1;
  return code.slice(Math.max(0, end - 40), end);
}

/**
 * Whether `name(` at `index`, `length` characters long, is a call and not the signature of a method or type member of
 * that name (`guard() {`, `guard(): void`).
 */
export function isCall(code: string, index: number, length: number): boolean {
  const open = skipSpace(code, index + length);
  if (code[open] !== "(") return false;
  const end = closing(code, open);
  if (end < 0) return false;
  const after = code[skipSpace(code, end + 1)];
  const before = codeBefore(code, index);
  if (after === "{") return false;
  // In front of a `:` only the middle of a ternary or a `case` is a call.
  if (after === ":") return /(?:[?!(&|.]|=>|\b(?:await|case))$/.test(before);
  return true;
}

/** A `{` after one of these, in a return type, opens a type and not the function body. */
const TYPE_FOLLOWS = /(?:[:|&?]|=>|\b(?:is|extends|keyof|readonly|asserts|typeof|infer))\s*$/;

/**
 * The body of the function whose `function` keyword is at `index` of the blanked source, braces included.
 * `undefined` when there is none (an overload) or it cannot be delimited.
 */
export function functionBody(code: string, index: number): string | undefined {
  const head = /^function\b\s*\*?\s*[\p{ID_Continue}$]*\s*/u.exec(code.slice(index));
  if (!head) return undefined;
  let i = index + head[0].length;
  if (code[i] === "<") {
    const end = closing(code, i);
    if (end < 0) return undefined;
    i = skipSpace(code, end + 1);
  }
  if (code[i] !== "(") return undefined;
  const parameters = closing(code, i);
  if (parameters < 0) return undefined;
  i = skipSpace(code, parameters + 1);
  if (code[i] === ":") {
    const typeStart = i;
    let depth = 0;
    for (i += 1; i < code.length; i += 1) {
      const char = code[i];
      if (char === "=" && code[i + 1] === ">") i += 1;
      else if (char === "(" || char === "[" || char === "<") depth += 1;
      else if (char === ")" || char === "]" || char === ">") depth -= 1;
      else if (char === "{") {
        if (depth <= 0 && !TYPE_FOLLOWS.test(code.slice(typeStart, i))) break;
        const end = closing(code, i);
        if (end < 0) return undefined;
        i = end;
      } else if (char === ";" && depth <= 0) return undefined;
    }
    // A return type that runs into another declaration belongs to a function without a body.
    if (/\bfunction\b/.test(code.slice(typeStart, i))) return undefined;
  }
  if (code[i] !== "{") return undefined;
  const end = closing(code, i);
  return end < 0 ? undefined : code.slice(i, end + 1);
}

/** Whether every brace in the blanked source has its partner. */
function braceDepths(code: string): Int32Array | undefined {
  const depths = new Int32Array(code.length);
  let depth = 0;
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === "}") depth -= 1;
    if (depth < 0) return undefined;
    depths[i] = depth;
    if (code[i] === "{") depth += 1;
  }
  return depth === 0 ? depths : undefined;
}

export interface LocalFunctions {
  /** Every name a `function` in the file has, at any depth. Such a name never counts as a check by itself. */
  declared: Set<string>;
  /**
   * The bodies of the top-level declarations a call can be credited to. A name is left out when anything else in the
   * file could be what a call to it reaches: another function, variable, parameter, method or value use of the name.
   * Generators are left out too, because calling one does not run its body.
   */
  helpers: Map<string, string>;
}

/** The `function`s of a blanked source. Returns `undefined` when the braces do not pair up. */
export function localFunctions(code: string): LocalFunctions | undefined {
  const depths = braceDepths(code);
  if (!depths) return undefined;
  const declared = new Set<string>();
  const helpers = new Map<string, string>();
  const declaration = /(?<![\p{ID_Continue}$.])function\b(\s*\*)?\s*([\p{ID_Continue}$]+)/gu;
  for (let match = declaration.exec(code); match; match = declaration.exec(code)) {
    const [, generator, name] = match;
    declared.add(name);
    if (generator || depths[match.index] !== 0) continue;
    // A declaration starts a statement; `const a = function b` and `(function b` do not.
    if (!/(?:^|[;{}]|\bexport(?:\s+default)?)(?:\s*\basync)?$/.test(codeBefore(code, match.index))) continue;
    const body = functionBody(code, match.index);
    if (body !== undefined) helpers.set(name, body);
  }
  for (const name of [...helpers.keys()]) {
    if (!onlyDeclaredAndCalled(code, depths, name)) helpers.delete(name);
  }
  return { declared, helpers };
}

function onlyDeclaredAndCalled(code: string, depths: Int32Array, name: string): boolean {
  const uses = new RegExp(`(?<![\\p{ID_Continue}$])${name.replace(/\$/g, "\\$")}(?![\\p{ID_Continue}$])`, "gu");
  for (let match = uses.exec(code); match; match = uses.exec(code)) {
    const before = codeBefore(code, match.index);
    // A property of something else (`service.guard`) is another thing; a spread (`...guard()`) is not.
    if (before.endsWith(".") && !before.endsWith("...")) continue;
    if (/\bfunction\s*\*?$/.test(before)) {
      if (depths[match.index] !== 0) return false;
      continue;
    }
    // Only where an expression can start: not after a modifier (`async`, `get`, `#`) or the type of another member.
    if (!/(?:^|[;{}(,=?:!&|[+>]|\.\.\.|\b(?:await|return|void|else|do|case|throw))$/.test(before)) return false;
    if (/(?<!=)>$/.test(before) || !isCall(code, match.index, name.length)) return false;
    // `{ guard() }` alone may be a type member without a return type.
    const end = closing(code, skipSpace(code, match.index + name.length));
    if (/[{,;]$/.test(before) && code[skipSpace(code, end + 1)] === "}") return false;
  }
  return true;
}
