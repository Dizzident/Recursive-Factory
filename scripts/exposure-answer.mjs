#!/usr/bin/env node
// Prints `yes <id>` when a person allowed exactly this change of who can reach the app (scripts/exposure-guard.mjs).
// Runs inside the app container and only reads. The kind of account is the one the app stored with the answer.
import { resolve } from "node:path";
import Database from "better-sqlite3";

const id = process.argv[2] ?? "";
if (!/^[0-9a-f]{32}$/.test(id)) process.exit(2);
const db = new Database(resolve(process.cwd(), process.env.RF_DB_PATH || "/srv/recursive-factory/data/recursive-factory.sqlite"), { readonly: true, fileMustExist: true });
const items = db.prepare("SELECT json FROM records WHERE type = 'attention_item' AND json LIKE ?").all(`%${id}%`).map(({ json }) => JSON.parse(json));
db.close();
const allowed = items.some(({ status, decision }) => status === "answered" && decision?.answer?.answeredByKind === "person" && decision.answer.optionId === "allow" && decision.mustAsk?.some((effect) => effect.key === "exposure:deploy" && effect.fingerprint === id));
console.log(allowed ? `yes ${id}` : "no");
