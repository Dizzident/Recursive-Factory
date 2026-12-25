/**
 * Near-duplicate detection for improvement tasks. Reflections re-filed the same idea in different words ("Give owner
 * reviewers the whole change" twice), and every finished session added about three tasks while a batch took two, so the
 * queue only grew. Pure: compares the words of two one-line descriptions.
 */

const STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "to", "in", "on", "for", "with", "when", "that", "this", "it", "its", "is", "are", "be", "by", "as", "at",
  "from", "so", "not", "no", "do", "does", "should", "instead", "before", "after", "into", "than", "then", "each", "every", "all", "any", "only",
  "make", "add", "use", "let", "also", "more", "new"
]);

/** The meaningful words of a description, lightly stemmed so "reviewers"/"reviewer" and "sessions"/"session" match. */
export function descriptionWords(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[`'"“”’()[\]{}:;,.!?]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2 && !STOPWORDS.has(word))
    .map((word) => word.replace(/(ies)$/, "y").replace(/(?<=[a-z]{3})(es|s)$/, ""));
  return new Set(words);
}

/** Share of the shorter description's words that the other one also has (0..1). */
export function descriptionOverlap(a: string, b: string): number {
  // "Record security change from s-1240" and "… from s-1246" (or one without an id) are separate tasks: a description
  // that names a session, task or decision is one idea only with another that names the same one.
  const ids = (text: string) => new Set(text.toLowerCase().match(/\b(?:s|it|dec|pr)-[0-9a-z]+\b/g) ?? []);
  const leftIds = ids(a);
  const rightIds = ids(b);
  if ((leftIds.size || rightIds.size) && ![...leftIds].some((id) => rightIds.has(id))) return 0;
  // Each instruction proposal (ip-N) adds a different rule, so it is checked on its own: a shared task or session id
  // must not make two proposals match. Digits only, so "ip-based" or "ip-10-0-0-1" are not read as ids.
  const proposals = (text: string) => new Set(text.toLowerCase().match(/\bip-\d+(?![\w-])/g) ?? []);
  const leftProposals = proposals(a);
  const rightProposals = proposals(b);
  if ((leftProposals.size || rightProposals.size) && ![...leftProposals].some((id) => rightProposals.has(id))) return 0;
  const left = descriptionWords(a);
  const right = descriptionWords(b);
  const smaller = left.size <= right.size ? left : right;
  const larger = smaller === left ? right : left;
  if (smaller.size < 3) return 0;
  let shared = 0;
  for (const word of smaller) if (larger.has(word)) shared += 1;
  return shared / smaller.size;
}

/** Above this overlap two descriptions are taken as the same idea. */
export const DUPLICATE_OVERLAP = 0.7;

export function findDuplicate<T extends { description: string }>(description: string, candidates: readonly T[]): T | undefined {
  return candidates.find((candidate) => descriptionOverlap(description, candidate.description) >= DUPLICATE_OVERLAP);
}
