/**
 * Reads JavaScript and TypeScript just far enough to compare what a file does: tokens without comments and spacing, the
 * text of one top-level declaration, and what it uses in the same file. No parser is in the shipped image, so this is a
 * small reader of its own; what it cannot follow is reported as changed, never as unchanged.
 */

export interface Token {
  kind: "word" | "number" | "string" | "template" | "regex" | "sign";
  /** As written. */
  text: string;
  line: number;
}

const SIGNS = ["===", "!==", "**=", "...", "<<=", ">>=", "&&=", "||=", "??=", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "|=", "&=", "^=", "**", "<<"];
const WORD = /[\p{ID_Start}$_#@]/u;
const WORD_PART = /[\p{ID_Continue}$\u200c\u200d]/u;
/** Words after which a `/` starts a regular expression. */
const BEFORE_REGEX = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "await", "yield"]);

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  let line = 1;
  const push = (kind: Token["kind"], end: number) => {
    const text = source.slice(at, end);
    tokens.push({ kind, text, line });
    line += text.split("\n").length - 1;
    at = end;
  };
  while (at < source.length) {
    const char = source[at];
    if (char === "\n") line += 1;
    if (/\s/.test(char) || char === "\uFEFF") {
      at += 1;
    } else if (source.startsWith("//", at) || (at === 0 && source.startsWith("#!"))) {
      const end = source.indexOf("\n", at);
      at = end < 0 ? source.length : end;
    } else if (source.startsWith("/*", at)) {
      const close = source.indexOf("*/", at + 2);
      const end = close < 0 ? source.length : close + 2;
      line += source.slice(at, end).split("\n").length - 1;
      at = end;
    } else if (char === '"' || char === "'") {
      push("string", endOfString(source, at));
    } else if (char === "`") {
      push("template", endOfTemplate(source, at));
    } else if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(source[at + 1] ?? ""))) {
      push("number", at + /^[0-9a-zA-Z_.]+(?:(?<=[eE])[+-][0-9_]+)?/.exec(source.slice(at, at + 80))![0].length);
    } else if (char === "/" && startsRegex(tokens.at(-1))) {
      push("regex", endOfRegex(source, at));
    } else if (WORD.test(char)) {
      let end = at + 1;
      while (end < source.length && WORD_PART.test(source[end])) end += 1;
      push("word", end);
    } else {
      push("sign", at + (SIGNS.find((sign) => source.startsWith(sign, at))?.length ?? 1));
    }
  }
  return tokens;
}

function startsRegex(before: Token | undefined): boolean {
  if (!before) return true;
  if (before.kind === "word") return BEFORE_REGEX.has(before.text);
  return before.kind === "sign" && ![")", "]", "}", "++", "--"].includes(before.text);
}

function endOfString(source: string, start: number): number {
  for (let at = start + 1; at < source.length; at += 1) {
    if (source[at] === "\\") at += 1;
    else if (source[at] === source[start]) return at + 1;
    else if (source[at] === "\n") return at;
  }
  return source.length;
}

/** A template literal is one token, its `${…}` parts included. */
function endOfTemplate(source: string, start: number): number {
  for (let at = start + 1; at < source.length; at += 1) {
    if (source[at] === "\\") at += 1;
    else if (source[at] === "`") return at + 1;
    else if (source.startsWith("${", at)) {
      let depth = 1;
      at += 2;
      while (at < source.length && depth > 0) {
        const char = source[at];
        if (char === "`") at = endOfTemplate(source, at);
        else if (char === '"' || char === "'") at = endOfString(source, at);
        else {
          if (char === "{") depth += 1;
          if (char === "}") depth -= 1;
          at += 1;
        }
      }
      at -= 1;
    }
  }
  return source.length;
}

function endOfRegex(source: string, start: number): number {
  let inClass = false;
  for (let at = start + 1; at < source.length; at += 1) {
    const char = source[at];
    if (char === "\\") at += 1;
    else if (char === "\n") return start + 1; // a division after all
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) {
      let end = at + 1;
      while (/[a-z]/i.test(source[end] ?? "")) end += 1;
      return end;
    }
  }
  return start + 1;
}

export const OPEN = new Set(["(", "[", "{"]);
export const CLOSE = new Set([")", "]", "}"]);

/** What the text of the tokens says, whatever its layout and comments. A comma before a closing bracket is layout too. */
export function plainText(tokens: readonly Token[]): string {
  return tokens
    .filter((token, index) => !(token.text === "," && CLOSE.has(tokens[index + 1]?.text ?? "")))
    .map((token) => (token.kind === "string" ? JSON.stringify(stringValue(token)) : token.text))
    .join(" ");
}

/** What a string token stands for; undefined for anything else. A template with parts filled in has none. */
export function stringValue(token: Token | undefined): string | undefined {
  if (token?.kind === "template" && !token.text.includes("${")) return unescapeText(token.text.slice(1, -1));
  return token?.kind === "string" ? unescapeText(token.text.slice(1, -1)) : undefined;
}

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", "0": "\0", "\n": "" };

function unescapeText(text: string): string {
  return text.replace(/\\(?:u\{([0-9a-fA-F]+)\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g, (_, point, unit, byte, other: string) => {
    const code = point ?? unit ?? byte;
    if (!code) return ESCAPES[other] ?? other;
    const value = parseInt(code, 16);
    return value <= 0x10ffff ? String.fromCodePoint(value) : "";
  });
}

/** One statement at the top level of a file: its tokens, the names it declares and whether it only imports. */
export interface Statement {
  tokens: Token[];
  names: string[];
}

const DECLARES = new Set(["function", "const", "let", "var", "class", "enum", "type", "interface", "namespace"]);
const STARTS = new Set([...DECLARES, "import", "export", "async", "abstract", "declare", "if", "for", "while", "try", "switch", "return", "throw"]);

/** Splits a file at its top level. A `;`, or a closed bracket followed by a word that starts a statement on a new line, ends one. */
export function statements(tokens: readonly Token[]): Statement[] {
  const found: Statement[] = [];
  let current: Token[] = [];
  let depth = 0;
  const end = () => {
    if (current.length) found.push({ tokens: current, names: declaredNames(current) });
    current = [];
  };
  for (const [index, token] of tokens.entries()) {
    const before = tokens[index - 1];
    if (depth === 0 && current.length && token.kind === "word" && STARTS.has(token.text) && before && token.line > before.line && endsStatement(before)) end();
    current.push(token);
    if (token.kind === "sign") {
      if (OPEN.has(token.text)) depth += 1;
      if (CLOSE.has(token.text)) depth = Math.max(0, depth - 1);
      if (depth === 0 && token.text === ";") end();
    }
  }
  end();
  return found;
}

function endsStatement(token: Token): boolean {
  return token.kind !== "sign" ? !["export", "default", "async", "declare", "abstract", "extends", "implements"].includes(token.text) : CLOSE.has(token.text) || token.text === ">";
}

function declaredNames(tokens: readonly Token[]): string[] {
  const first = tokens.findIndex((token) => token.kind === "word" && !["export", "default", "async", "declare", "abstract"].includes(token.text));
  const head = tokens[first];
  if (!head) return [];
  if (head.text === "import") return importedNames(tokens);
  // `export { a as b }`, with or without a module.
  if (tokens[0].text === "export" && tokens[1]?.text === "{") return importedNames(tokens);
  if (!DECLARES.has(head.text)) return [];
  const names: string[] = [];
  if (["const", "let", "var"].includes(head.text) && tokens[first + 1]?.text !== "enum") {
    let depth = 0;
    let naming = true;
    for (const token of tokens.slice(first + 1)) {
      if (naming && token.kind === "word") names.push(token.text);
      if (OPEN.has(token.text)) depth += 1;
      if (CLOSE.has(token.text)) depth -= 1;
      if (depth === 0 && (token.text === "=" || token.text === ":")) naming = false;
      if (depth === 0 && token.text === ",") naming = true;
    }
    return names;
  }
  const name = tokens.slice(first + 1).find((token) => token.kind === "word" && token.text !== "enum");
  return name ? [name.text] : [];
}

/** `a`, `b as c` (both names) and `* as d` of an import or export list. */
function importedNames(tokens: readonly Token[]): string[] {
  const from = tokens.findIndex((token) => token.text === "from");
  return tokens
    .slice(1, from < 0 ? undefined : from)
    .filter((token) => token.kind === "word" && !["as", "type"].includes(token.text))
    .map((token) => token.text);
}

/**
 * Everything in the file that the named top-level things are made of: their own statements, those of the same file they
 * use, and so on, as one comparable text. An import counts with the module it names, so pointing a name at another module
 * shows. Undefined when none of the names is declared.
 */
export function definitionOf(file: readonly Statement[], names: readonly string[], options: { follow?: boolean } = {}): string | undefined {
  const byName = new Map<string, Statement[]>();
  for (const statement of file) for (const name of statement.names) byName.set(name, [...(byName.get(name) ?? []), statement]);
  if (!names.some((name) => byName.has(name))) return undefined;
  const taken = new Map<Statement, string>();
  const waiting = [...names];
  const seen = new Set(waiting);
  while (waiting.length) {
    const name = waiting.shift()!;
    for (const statement of byName.get(name) ?? []) {
      if (isImport(statement)) {
        // Only this name of the list: other names of the same import are not part of it.
        const from = stringValue(statement.tokens.filter((token) => token.kind === "string").at(-1)) ?? "?";
        taken.set({ tokens: [], names: [name] }, `import ${localImport(statement, name)} from ${from}`);
        continue;
      }
      if (taken.has(statement)) continue;
      taken.set(statement, plainText(statement.tokens));
      if (options.follow === false && !names.includes(name)) continue;
      statement.tokens.forEach((token, index) => {
        // A property (`x.name`, `name:`) is not a use of the top-level name.
        if (token.kind === "word" && !["." , "?."].includes(statement.tokens[index - 1]?.text ?? "") && !seen.has(token.text) && byName.has(token.text)) {
          seen.add(token.text);
          waiting.push(token.text);
        }
        if (token.kind === "template") {
          for (const [word] of token.text.matchAll(/[\w$]+/g)) {
            if (!seen.has(word) && byName.has(word)) {
              seen.add(word);
              waiting.push(word);
            }
          }
        }
      });
    }
  }
  return [...new Set(taken.values())].sort().join("\n");
}

function isImport(statement: Statement): boolean {
  return statement.tokens[0]?.text === "import";
}

function localImport(statement: Statement, name: string): string {
  const at = statement.tokens.findIndex((token) => token.text === name);
  const as = statement.tokens[at - 1]?.text === "as" ? `${statement.tokens[at - 2]?.text} as ` : "";
  return `${as}${name}`;
}

/** The tokens of the top-level declaration of a name; undefined when the file has none. */
export function declarationOf(file: readonly Statement[], name: string): Token[] | undefined {
  const own = file.filter((statement) => statement.names.includes(name));
  return own.length ? own.flatMap((statement) => (isImport(statement) ? importOf(statement, name) : statement.tokens)) : undefined;
}

/** Only this name of an import and where it comes from. */
function importOf(statement: Statement, name: string): Token[] {
  const word = (text: string): Token => ({ kind: "word", text, line: statement.tokens[0].line });
  return [word(definitionOf([statement], [name]) ?? name)];
}

/** Where the bracket that `at` opens is closed; the last token when it never is. */
export function closingOf(tokens: readonly Token[], at: number): number {
  let depth = 0;
  for (let index = at; index < tokens.length; index += 1) {
    if (tokens[index].kind !== "sign") continue;
    if (OPEN.has(tokens[index].text)) depth += 1;
    if (CLOSE.has(tokens[index].text) && (depth -= 1) === 0) return index;
  }
  return tokens.length - 1;
}
