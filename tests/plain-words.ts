/**
 * What a sentence for a person who does not program must not hold (decision 0066): a name from the code (a constant, a
 * camelCase or snake_case name), a file or folder path, a branch name with a slash, or a commit id. Returns what it found.
 */
const CODE_WORDS: ReadonlyArray<[string, RegExp]> = [
  ["a constant", /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/g],
  ["a camelCase name", /\b[a-z]+(?:[A-Z][a-z0-9]*)+\b/g],
  ["a snake_case name", /\b[a-z0-9]+(?:_[a-z0-9]+)+\b/g],
  ["a path", /(?:[\w.-]+\/)+[\w.-]+/g],
  ["a file name", /\b[\w-]+\.(?:[cm]?[jt]sx?|json|md|ya?ml|sh|py|lock|env)\b/g],
  ["a commit id", /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/g]
];

export function codeWordsIn(text: string): string[] {
  return CODE_WORDS.flatMap(([kind, pattern]) => [...text.matchAll(pattern)].map(([match]) => `${kind}: ${match}`));
}
