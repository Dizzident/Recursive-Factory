/**
 * An owner's words, and an owner's name, as the app's own text shows them (decision 0066): redacted, on one line, with no
 * quotation mark of their own, paths, file names and commit ids left to the details, and cut short.
 */
import { redactText } from "@/lib/playbooks/text";

/** At most this many characters of an owner's words in the question. */
export const OWNER_WORDS_CHARS = 240;

/**
 * An owner's words as the question quotes them: model output about an agent's work. Redacted, on one line, with no
 * quotation mark of its own (so it cannot end the quotation), paths, file names and commit ids left to the details,
 * and cut short.
 */
export function ownerWords(text: string, max = OWNER_WORDS_CHARS): string {
  const words = redactText(text)
    // Control and direction characters could hide or reorder what follows; line breaks could start a line of the app's own.
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ")
    .replace(QUOTE_MARKS, "")
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g, "[a version number, see Details]")
    .replace(/(?:\b(?:app|components|docs|lib|scripts|screens|tests|\.github)\/[\w./-]*|(?:[\w.-]+\/)+[\w-]*\.\w+)/g, "[a file name, see Details]")
    .replace(/\b[\w-]+\.(?:[cm]?[jt]sx?|json|md|ya?ml|sh|py|lock|env)\b/g, "[a file name, see Details]")
    .trim();
  return words.length > max ? `${words.slice(0, max - 1).trimEnd()}\u2026` : words;
}

/**
 * Every kind of quotation mark, removed from an owner's words so that none of them can seem to end the quotation:
 * opening and closing punctuation of any script, straight and full-width marks, and the CJK and ornamental ones.
 */
export const QUOTE_MARKS = /[\p{Pi}\p{Pf}"'`\u00b4\u02bb-\u02bd\u2018-\u201f\u2032-\u2037\u2039\u203a\u275b-\u2760\u276e\u276f\u2e42\u300c-\u300f\u301d-\u301f\ufe41-\ufe44\uff02\uff07\uff62\uff63]/gu;
