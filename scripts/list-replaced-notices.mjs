// Lists the open notices that the app's own notices replace, for a person who closes old duplicates by hand. Read-only:
//   docker compose exec -T app node scripts/list-replaced-notices.mjs
//
// One line for each: the old notice, then the app's notice for the same condition. The match is by words, so read an old
// notice before closing it: it may say something the app's notice does not. Without an open notice of the app nothing is
// listed. A title stored before the app redacted what it stores is not printed.
import { pathToFileURL } from "node:url";

import Database from "better-sqlite3";

/** By the start of the app's key: what an older notice about the same condition says. */
const SAME_CONDITION = [
  ["secret/", /\bAPP_ENCRYPTION_KEY\b|\b(?:secrets?|credentials?|tokens?|settings?)\b[^\n]{0,80}\b(?:unreadable|undecryptable|decrypt\w*|cannot be read|could not be read)\b|\b(?:unreadable|undecryptable|cannot (?:be )?decrypt\w*|cannot read)\b[^\n]{0,80}\b(?:secrets?|credentials?|tokens?|settings?)\b/i],
  ["disk/", /\b(?:disks?|volumes?|filesystems?)\b[^\n]{0,80}(?:\d+ ?%|\bfull\b|\bfilling\b|\bspace\b)|(?:\d+ ?%|\bfull\b|\bspace\b)[^\n]{0,80}\b(?:disks?|volumes?|filesystems?)\b/i],
  ["agent-host/", /\bagent[- ]host\b[^\n]{0,80}\b(?:unreachable|not reachable|cannot be reached|down|lost|outage|no answer)\b/i],
  ["claude/login", /\bclaude\b[^\n]{0,80}\b(?:not (?:signed|logged) in|log-?in (?:is |was )?(?:missing|unavailable|failed)|sign-?in failed)\b/i]
];

/** The app raises its own notices about the server in this project; a login belongs to the project it is about. */
export function replacedNotices(database) {
  const open = database
    .prepare("SELECT json FROM records WHERE type = 'attention_item' AND json_extract(json, '$.status') = 'open' AND COALESCE(json_extract(json, '$.kind'), 'info') <> 'decision' ORDER BY created_at, id")
    .all()
    .map((row) => JSON.parse(row.json));
  const own = open.filter((item) => item.key && !item.sourcePlaybookId);
  return open
    .filter((item) => !item.key && !item.membersOnly && !item.appNotice)
    .flatMap((item) => {
      const text = `${item.title}\n${item.detail}`;
      const by = own.filter((notice) => notice.projectId === item.projectId && SAME_CONDITION.some(([start, says]) => notice.key.startsWith(start) && says.test(text)));
      return by.length ? [{ id: item.id, projectId: item.projectId, title: item.textRedacted ? item.title : "(title not shown: stored before redaction)", replacedBy: by.map(({ id, title }) => ({ id, title })) }] : [];
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.env.RF_DB_PATH || "/srv/recursive-factory/data/recursive-factory.sqlite";
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const found = replacedNotices(database);
    for (const item of found) {
      process.stdout.write(`${item.id}  ${item.title}\n${item.replacedBy.map((notice) => `    replaced by ${notice.id}  ${notice.title}\n`).join("")}`);
    }
    process.stdout.write(`${found.length} open notices are replaced by a notice of the app. Read each one before closing it.\n`);
  } finally {
    database.close();
  }
}
