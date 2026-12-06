import { applyMigrations, auditSchema } from "./audit-schema.mjs";
const dir = process.argv[2];
const { db } = applyMigrations(dir);
const { findings } = auditSchema(db);
const rnd = /random/i;
const tally = {};
const add = (k) => (tally[k] = (tally[k] ?? 0) + 1);
for (const f of findings) {
  if (f.kind === "default") add(`default:${rnd.test(f.expr) ? "random" : "time"}:${f.expr.replace(/\s+/g, " ").slice(0, 60)}`);
  else if (f.kind === "trigger") {
    const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(f.name).sql;
    const [, when = "", body = ""] = sql.match(/^([\s\S]*?)\bBEGIN\b([\s\S]*)$/i) ?? [];
    const whereNd = /\bWHEN\b[\s\S]*('now'|current_|random)/i.test(when);
    const raiseNd = /RAISE/i.test(body) && /(WHERE|CASE|WHEN)[^;]*('now'|current_|random)/i.test(body);
    const writesNd = /\b(UPDATE|INSERT)\b[^;]*('now'|current_|random)/i.test(body);
    add(`trigger:${[whereNd && "when-cond", raiseNd && "raise-cond", writesNd && "writes-value", rnd.test(sql) && "random"].filter(Boolean).join("+") || "other"}`);
  } else add(f.kind);
}
console.log(Object.entries(tally).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${String(v).padStart(4)} ${k}`).join("\n"));
