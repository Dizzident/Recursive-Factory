/**
 * The format of the files only the app writes (decision 0060). Every line is one the app makes from fixed words and its
 * own values; whatever a person, an owner or an agent wrote appears only inside a code span as a JSON string, with every
 * character that could end the span, the line or the string escaped. So no such text can add a line, a heading, a field,
 * an entry, a verdict or an acceptance, or break the file's format. `parseLog` reads a file back the same way, and a test
 * renders hostile text and parses it again.
 */

/**
 * Characters escaped beyond what JSON escapes: the backtick (it would end the code span), DEL and the C1 controls, the
 * line and paragraph separators, and the invisible format characters (bidirectional controls, zero-width marks), which
 * could make a value look like something else.
 */
const EXTRA_ESCAPES = /[`\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\ud800-\udfff]/g;

/** Text as a code span that holds a JSON string: one line, nothing in it read as markdown. */
export function encodeValue(text: string): string {
  const json = JSON.stringify(text).replace(EXTRA_ESCAPES, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `\`${json}\``;
}

/** The text an encoded value holds; undefined when it is not one. */
export function decodeValue(span: string): string | undefined {
  if (!/^`"[^`]*"`$/.test(span)) return undefined;
  try {
    const value = JSON.parse(span.slice(1, -1)) as unknown;
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** App words that are written as they are: labels, ids, commit ids, dates and counts. Anything else must be encoded. */
const PLAIN = /^[A-Za-z0-9 .,:;()'/_+#=-]*$/;

export function isPlain(text: string): boolean {
  return PLAIN.test(text) && !/^\s|\s$/.test(text);
}

/** A field's value: app words as they are, anything else encoded, or a list of fields one level down. */
export type FieldValue = { plain: string } | { text: string } | { list: Field[] };

export interface Field {
  /** An app label: fixed words, never text from a record. A list item may have none. */
  label?: string;
  value: FieldValue;
}

export interface LogEntry {
  /** `r-` and the app's own characters only. */
  id: string;
  fields: Field[];
}

const ENTRY_ID = /^r-[0-9a-z-]{1,80}$/;
const LABEL = /^[A-Za-z][A-Za-z0-9 ,()'/-]{0,80}$/;
const MAX_DEPTH = 3;

function renderField(field: Field, depth: number): string[] {
  if (depth > MAX_DEPTH) throw new Error("fields nest too deep");
  if (field.label !== undefined && !LABEL.test(field.label)) throw new Error("a label holds characters that are not the app's");
  const head = `${"  ".repeat(depth)}- ${field.label !== undefined ? `${field.label}:` : ""}`;
  const value = field.value;
  if ("list" in value) {
    if (field.label === undefined) throw new Error("a list needs a label");
    return [head, ...(value.list.length ? value.list.flatMap((item) => renderField(item, depth + 1)) : [`${"  ".repeat(depth + 1)}- (none)`])];
  }
  let shown: string;
  if ("plain" in value) {
    if (!isPlain(value.plain)) throw new Error("an app value holds characters that must be encoded");
    shown = value.plain || "(none)";
  } else shown = encodeValue(value.text);
  return [`${head}${field.label !== undefined ? " " : ""}${shown}`];
}

/** One entry as the lines of the file, with a blank line after it. Throws on an id, label or value that is not the app's. */
export function renderEntry(entry: LogEntry): string {
  if (!ENTRY_ID.test(entry.id)) throw new Error("an entry id holds characters that are not the app's");
  return `${[`## ${entry.id}`, "", ...entry.fields.flatMap((field) => renderField(field, 0))].join("\n")}\n\n`;
}

/** The fixed start of a file only the app writes. */
export function filePrelude(title: string, about: readonly string[]): string {
  return [`# ${title}`, "", ...about.map((line) => `> ${line}`), "", ""].join("\n");
}

export interface ParsedLog {
  entries: Array<{ id: string; text: string; values: string[] }>;
  /** Lines that are none of the app's forms, with their line numbers. */
  problems: string[];
}

const FIELD_LINE = /^( *)- ([A-Za-z][A-Za-z0-9 ,()'/-]{0,80}):(?: (.+))?$/;
const ITEM_LINE = /^( +)- (.*)$/;

/**
 * Reads a file the app wrote. Every line must be the prelude, a heading, a blank line, a field or a list item whose value
 * is plain app words or one encoded value. `values` are the decoded texts, for tests.
 */
export function parseLog(content: string): ParsedLog {
  const entries: ParsedLog["entries"] = [];
  const problems: string[] = [];
  const lines = content.split("\n");
  let current: ParsedLog["entries"][number] | undefined;
  let inPrelude = true;
  const value = (raw: string | undefined, at: number) => {
    if (raw === undefined || raw === "") return;
    if (raw.startsWith("`")) {
      const decoded = decodeValue(raw);
      if (decoded === undefined) problems.push(`line ${at + 1}: a value that is not one encoded text`);
      else current?.values.push(decoded);
    } else if (!isPlain(raw)) problems.push(`line ${at + 1}: a value with characters the app encodes`);
  };
  lines.forEach((line, at) => {
    if (inPrelude) {
      if (/^## /.test(line)) inPrelude = false;
      else {
        if (!(line === "" || /^# [^\n]*$/.test(line) || line.startsWith("> "))) problems.push(`line ${at + 1}: not part of the file's start`);
        return;
      }
    }
    if (line === "") return;
    const heading = /^## (.*)$/.exec(line);
    if (heading) {
      if (!ENTRY_ID.test(heading[1])) problems.push(`line ${at + 1}: a heading that is not an entry id`);
      current = { id: heading[1], text: "", values: [] };
      entries.push(current);
      current.text += `${line}\n`;
      return;
    }
    if (!current) {
      problems.push(`line ${at + 1}: outside an entry`);
      return;
    }
    current.text += `${line}\n`;
    const field = FIELD_LINE.exec(line);
    if (field && field[1].length % 2 === 0) {
      value(field[3], at);
      return;
    }
    const item = ITEM_LINE.exec(line);
    if (item && item[1].length % 2 === 0) {
      value(item[2], at);
      return;
    }
    problems.push(`line ${at + 1}: not a field of an entry`);
  });
  return { entries, problems };
}
