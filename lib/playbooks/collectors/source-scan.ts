/**
 * Just enough TypeScript reading for the authorization scan, without a parser dependency. It is not a parser, and
 * everything it cannot read comes back as `undefined` so that the caller counts it as containing no check.
 */

const IDENTIFIER_CHAR = /[\p{ID_Continue}$\u200c\u200d]/u;
/** After these words a `/` starts a regular expression, not a division. */
const BEFORE_EXPRESSION = new Set(["return", "typeof", "case", "delete", "void", "throw", "new", "in", "of", "instanceof", "yield", "await", "else", "do"]);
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
      // `x! / 2`, `i++ / 2`: a postfix operator ends an expression.
      const postfix = (previous === "!" && /[\p{ID_Continue}$)\]]\s*!\s*$/u.test(text.slice(Math.max(0, i - 40), i))) || /(\+\+|--)\s*$/.test(text.slice(Math.max(0, i - 40), i));
      const mayDivide = previous === ")" || previous === "}";
      const divides = postfix || mayDivide || previous === "]" || previous === "`" || previous === '"' || previous === "'" || previous === "/" || (IDENTIFIER_CHAR.test(previous) && !BEFORE_EXPRESSION.has(word));
      const end = regexEnd(text, i);
      if (mayDivide && end >= 0 && AMBIGUOUS.test(text.slice(i + 1, end))) return undefined;
      if (!divides) {
        if (end < 0) return undefined;
        blank(i + 1, end);
        i = end;
      }
    } else if (IDENTIFIER_CHAR.test(char)) {
      let end = i + 1;
      while (end < text.length && IDENTIFIER_CHAR.test(text[end])) end += 1;
      // `value.return` is a property, not the keyword.
      word = previous === "." ? "" : text.slice(i, end);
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

export interface LocalFunction {
  /** Its body, or `undefined` when it has none that can be read. */
  body: string | undefined;
}

/**
 * The top-level `function` declarations of a blanked source, by name. A name is left out when anything else in the
 * file could be what a call to it reaches: another function, variable, parameter, method or value use of the name.
 * Returns `undefined` when the braces do not pair up.
 */
export function topLevelFunctions(code: string): Map<string, LocalFunction> | undefined {
  const depths = braceDepths(code);
  if (!depths) return undefined;
  const found = new Map<string, LocalFunction>();
  const declaration = /(?<![\p{ID_Continue}$.])function\b\s*\*?\s*([\p{ID_Continue}$]+)/gu;
  for (let match = declaration.exec(code); match; match = declaration.exec(code)) {
    if (depths[match.index] !== 0) continue;
    // A declaration starts a statement; `const a = function b` and `(function b` do not.
    if (!/(?:^|[;{}]|\bexport(?:\s+default)?)\s*(?:async\s+)?$/.test(code.slice(Math.max(0, match.index - 200), match.index))) continue;
    const body = functionBody(code, match.index);
    const earlier = found.get(match[1]);
    if (!earlier || !earlier.body) found.set(match[1], { body });
  }
  for (const name of [...found.keys()]) {
    if (!onlyDeclaredAndCalled(code, depths, name)) found.delete(name);
  }
  return found;
}

function onlyDeclaredAndCalled(code: string, depths: Int32Array, name: string): boolean {
  const uses = new RegExp(`(?<![\\p{ID_Continue}$])${name.replace(/\$/g, "\\$")}(?![\\p{ID_Continue}$])`, "gu");
  for (let match = uses.exec(code); match; match = uses.exec(code)) {
    const before = code.slice(Math.max(0, match.index - 40), match.index).trimEnd();
    // A property of something else (`service.guard`) is another thing; a spread (`...guard()`) is not.
    if (before.endsWith(".") && !before.endsWith("...")) continue;
    if (/\bfunction\s*\*?$/.test(before)) {
      if (depths[match.index] !== 0) return false;
      continue;
    }
    const open = skipSpace(code, match.index + name.length);
    if (code[open] !== "(") return false;
    const end = closing(code, open);
    if (end < 0) return false;
    const after = code[skipSpace(code, end + 1)];
    // `guard() {` and `{ guard(): void` are a method of that name, not a call.
    if (after === "{" || (after === ":" && /[{,;}]$/.test(before))) return false;
  }
  return true;
}
