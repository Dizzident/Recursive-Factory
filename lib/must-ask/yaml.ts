/**
 * The settings of a compose file as a flat list, each with the keys that lead to it. Covers what compose files use:
 * nested blocks, lists, one-line lists and maps, quotes, comments. Anything else (anchors, merges, tabs, several documents)
 * makes the whole file unreadable, so a caller can treat it as changed.
 */
import { worked } from "./source";

export interface Setting {
  /** An entry of a list has its place in it as a key of its own: `#0`, `#1`. */
  keys: string[];
  value: string;
}

interface Line {
  indent: number;
  text: string;
}

export function readSettings(source: string): Setting[] | undefined {
  worked(source.length * 4);
  const lines: Line[] = [];
  let blockIndent: number | undefined;
  let block: Line | undefined;
  for (const raw of source.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const indent = raw.length - raw.trimStart().length;
    // The text of a `|` or `>` value belongs to the line that opened it, comments and all.
    if (blockIndent !== undefined && block) {
      if (!raw.trim() || indent > blockIndent) {
        block.text += ` ${raw.trim()}`;
        continue;
      }
      blockIndent = undefined;
    }
    const text = withoutComment(raw).trim();
    if (!text) continue;
    if (/^\s*\t/.test(raw) || /^(---|\.\.\.|%)/.test(text)) return undefined;
    const line = { indent, text };
    lines.push(line);
    if (/(^|[:\s-])[|>][+-]?\d*$/.test(text)) {
      blockIndent = indent;
      block = line;
    }
  }
  const settings: Setting[] = [];
  return readBlock(lines, 0, lines[0]?.indent ?? 0, [], settings) === lines.length ? settings : undefined;
}

/** Reads the lines at `indent` from `at` on; returns where it stopped, or -1 when something was not understood. */
function readBlock(lines: Line[], at: number, indent: number, keys: string[], settings: Setting[]): number {
  let entry = 0;
  while (at >= 0 && at < lines.length && lines[at].indent >= indent) {
    const line = lines[at];
    if (line.indent !== indent) return -1;
    if (line.text === "-" || line.text.startsWith("- ")) {
      const rest = line.text.slice(1).trimStart();
      const inner = indent + line.text.length - rest.length;
      const own = [...keys, `#${entry}`];
      entry += 1;
      if (!rest) at = nested(lines, at + 1, indent + 1, own, settings);
      else if (splitKey(rest)) {
        lines[at] = { indent: inner, text: rest };
        at = readBlock(lines, at, inner, own, settings);
      } else {
        if (!readValue(rest, own, settings)) return -1;
        at += 1;
      }
      continue;
    }
    const pair = splitKey(line.text);
    if (!pair || !isName(pair.key)) return -1;
    const own = [...keys, pair.key];
    if (pair.value) {
      if (!readValue(pair.value, own, settings)) return -1;
      at += 1;
    } else {
      const next = lines[at + 1];
      // A list may stand at its key's own indent.
      if (next && next.indent === indent && /^-(\s|$)/.test(next.text)) at = readList(lines, at + 1, indent, own, settings);
      else if (next && next.indent > indent) at = readBlock(lines, at + 1, next.indent, own, settings);
      else {
        settings.push({ keys: own, value: "" });
        at += 1;
      }
    }
  }
  return at;
}

function nested(lines: Line[], at: number, least: number, keys: string[], settings: Setting[]): number {
  return lines[at] && lines[at].indent >= least ? readBlock(lines, at, lines[at].indent, keys, settings) : at;
}

/** Only the items of a list at `indent`: the next key at the same indent belongs to the block around it. */
function readList(lines: Line[], at: number, indent: number, keys: string[], settings: Setting[]): number {
  let end = at;
  while (end < lines.length && (lines[end].indent > indent || (lines[end].indent === indent && /^-(\s|$)/.test(lines[end].text)))) end += 1;
  worked(end - at);
  const items = lines.slice(at, end);
  return readBlock(items, 0, indent, keys, settings) === items.length ? end : -1;
}

/** Not a merge of another block, nor a key that reads like a place in a list. */
const isName = (key: string) => key !== "<<" && !key.startsWith("#");

function withoutComment(raw: string): string {
  let quote = "";
  for (let at = 0; at < raw.length; at += 1) {
    const char = raw[at];
    if (quote) {
      if (char === "\\" && quote === '"') at += 1;
      else if (char === quote) quote = "";
    } else if ((char === '"' || char === "'") && (at === 0 || /[\s[{,:-]/.test(raw[at - 1]))) quote = char;
    else if (char === "#" && (at === 0 || /\s/.test(raw[at - 1]))) return raw.slice(0, at);
  }
  return raw;
}

function splitKey(text: string): { key: string; value: string } | undefined {
  const match = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'[\]{},&*!|>%@`#-](?:[^:#]*?[^:#\s])?|-[^\s:](?:[^:]*?[^:\s])?)\s*:(?:\s+([\s\S]*))?$/.exec(text);
  return match ? { key: scalar(match[1]) ?? match[1], value: (match[2] ?? "").trim() } : undefined;
}

/** One value: a plain or quoted text, or a one-line list or map. False when it was not understood. */
function readValue(text: string, keys: string[], settings: Setting[]): boolean {
  if (/^[&*!%@`]/.test(text)) return false;
  if (/^[[{]/.test(text)) {
    const parts = splitFlow(text);
    if (!parts) return false;
    return parts.every((part, index) => {
      const pair = text.startsWith("{") ? splitKey(part) ?? { key: part, value: "" } : undefined;
      if (!pair) return readValue(part, [...keys, `#${index}`], settings);
      if (!isName(pair.key)) return false;
      if (pair.value) return readValue(pair.value, [...keys, pair.key], settings);
      settings.push({ keys: [...keys, pair.key], value: "" });
      return true;
    });
  }
  const value = scalar(text);
  if (value === undefined) return false;
  settings.push({ keys, value });
  return true;
}

function scalar(text: string): string | undefined {
  if (text.startsWith('"')) {
    try {
      return /^"(?:[^"\\]|\\.)*"$/.test(text) ? (JSON.parse(text) as string) : undefined;
    } catch {
      return undefined;
    }
  }
  if (text.startsWith("'")) return /^'(?:[^']|'')*'$/.test(text) ? text.slice(1, -1).replaceAll("''", "'") : undefined;
  return text;
}

/** The parts of `[a, b]` or `{a: 1}`; undefined when it does not end on its own line. */
function splitFlow(text: string): string[] | undefined {
  worked(text.length);
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 1;
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (quote) {
      if (char === "\\" && quote === '"') at += 1;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "[" || char === "{") depth += 1;
    else if ((char === "," && depth === 1) || char === "]" || char === "}") {
      if (char !== ",") depth -= 1;
      if (char === "," || depth === 0) {
        parts.push(text.slice(start, at).trim());
        start = at + 1;
      }
      if (depth === 0) return at === text.length - 1 ? parts.filter(Boolean) : undefined;
    }
  }
  return undefined;
}
