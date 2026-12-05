// rqlite determinism audit of the final schema: applies every migration in order to an in-memory
// SQLite, then lists schema-stored expressions rqlite does not rewrite (defaults, triggers, views,
// generated columns, CHECKs, index expressions) that contain time/random functions.
// Usage: node audit-schema.mjs <migrations-dir> [--json]
import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Zero-arg date functions and strftime(fmt) with no time value also mean 'now'.
export const ND = /'now'|\bcurrent_(timestamp|date|time)\b|\brandom(blob)?\s*\(|\b(unixepoch|datetime|date|time|julianday)\s*\(\s*\)|\bstrftime\s*\(\s*'[^']*'\s*\)/i;

export function applyMigrations(dir) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const files = readdirSync(dir).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
  for (const f of files) {
    try { db.exec(readFileSync(join(dir, f), "utf8")); } catch (e) { throw new Error(`${f}: ${e.message}`); }
  }
  return { db, files };
}

// Removes each DEFAULT clause (balanced parens, quoted strings or a bare token) so only CHECK/GENERATED text remains.
function stripDefaults(sql) {
  let out = "", i = 0;
  for (const m of sql.matchAll(/(?<!')\bDEFAULT\b\s*/gi)) {
    if (m.index < i) continue;
    out += sql.slice(i, m.index);
    let j = m.index + m[0].length;
    if (sql[j] === "(") {
      for (let depth = 0; j < sql.length; j++) {
        if (sql[j] === "'") j = sql.indexOf("'", j + 1);
        else if (sql[j] === "(") depth++;
        else if (sql[j] === ")" && --depth === 0) { j++; break; }
      }
    } else if (sql[j] === "'") j = sql.indexOf("'", j + 1) + 1;
    else while (j < sql.length && !/[\s,)]/.test(sql[j])) j++;
    i = j;
  }
  return out + sql.slice(i);
}

export function auditSchema(db) {
  const findings = [];
  const objects = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").all();
  for (const o of objects) {
    if (o.type === "table") {
      for (const c of db.prepare(`SELECT name, dflt_value, hidden FROM pragma_table_xinfo(?)`).all(o.name)) {
        if (c.dflt_value && ND.test(c.dflt_value)) findings.push({ kind: "default", table: o.name, column: c.name, expr: c.dflt_value });
      }
      // CHECK/GENERATED with 'now' or random are rejected by SQLite at write time, so a hit here is a latent error, not drift.
      const body = stripDefaults(o.sql);
      if (ND.test(body)) findings.push({ kind: "check-or-generated", table: o.name, expr: body.match(ND)[0] });
    } else if (ND.test(o.sql)) {
      findings.push({ kind: o.type, name: o.name, table: o.tbl_name, expr: o.sql.match(ND)[0] });
    }
  }
  return { findings, counts: Object.fromEntries(["table", "trigger", "view", "index"].map((t) => [t, objects.filter((o) => o.type === t).length])) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const { db, files } = applyMigrations(process.argv[2]);
  const { findings, counts } = auditSchema(db);
  if (process.argv.includes("--json")) console.log(JSON.stringify({ migrations: files.length, counts, findings }, null, 1));
  else {
    console.log(`${files.length} migrations; objects ${JSON.stringify(counts)}; ${findings.length} findings`);
    const by = {}; for (const f of findings) by[f.kind] = (by[f.kind] ?? 0) + 1; console.log(by);
  }
}
