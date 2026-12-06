// Writes the schema inventory (JSON) for both D1 databases. Usage: node audit-report.mjs <out-dir>
import { applyMigrations, auditSchema } from "./audit-schema.mjs";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const root = resolve(import.meta.dirname, "../../..");
const dbs = { "ltds-ops (OPS_DB)": "apps/operations/migrations", "client-data (DELIVERY_DB)": "apps/client/migrations" };
const out = {};
for (const [name, dir] of Object.entries(dbs)) {
  const { db, files } = applyMigrations(join(root, dir));
  const { findings, counts } = auditSchema(db);
  const sqlOf = (n) => db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(n).sql;
  const ndViews = findings.filter((f) => f.kind === "view").map((f) => f.name);
  const allTriggers = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type='trigger'").all();
  const triggers = findings.filter((f) => f.kind === "trigger").map((f) => {
    const sql = sqlOf(f.name), [, head = "", body = ""] = sql.match(/^([\s\S]*?)\bBEGIN\b([\s\S]*)$/i) ?? [];
    const cls = [];
    if (/\bWHEN\b[\s\S]*('now'|current_|random|\w+\s*\(\s*\))/i.test(head)) cls.push("when-condition");
    if (/\b(UPDATE|INSERT)\b/i.test(body) && /'now'|current_/i.test(body)) cls.push("writes-time");
    if (/random/i.test(sql)) cls.push("random");
    if (/RAISE/i.test(body)) cls.push("raises");
    return { name: f.name, table: f.table, class: cls };
  });
  const viewUsers = Object.fromEntries(ndViews.map((v) => [v, allTriggers.filter((t) => new RegExp(String.raw`\b${v}\b`).test(t.sql)).map((t) => t.name)]));
  const defaults = {};
  for (const f of findings.filter((f) => f.kind === "default")) (defaults[f.table] ??= []).push(`${f.column}=${f.expr}`);
  out[name] = { migrations: files.length, lastMigration: files.at(-1), objects: counts,
    summary: Object.fromEntries(["default", "trigger", "view", "check-or-generated"].map((k) => [k, findings.filter((f) => f.kind === k).length])),
    triggers, ndViews: viewUsers, defaultsByTable: defaults };
}
writeFileSync(join(process.argv[2], "schema-inventory.json"), JSON.stringify(out, null, 1) + "\n");
for (const [n, v] of Object.entries(out)) {
  const tc = {}; for (const t of v.triggers) for (const c of t.class.length ? t.class : ["other"]) tc[c] = (tc[c] ?? 0) + 1;
  console.log(n, v.migrations, v.lastMigration, JSON.stringify(v.objects), JSON.stringify(v.summary), JSON.stringify(tc),
    "tables-with-nd-defaults", Object.keys(v.defaultsByTable).length, "nd-views-used-by-triggers", Object.values(v.ndViews).filter((u) => u.length).length,
    "random-triggers", v.triggers.filter((t) => t.class.includes("random")).map((t) => t.name).join(","));
}
