// Gate 3: seed the synthetic staff member with its Access subject already bound, so staging never depends on
// the app's first-sign-in bind (which races when two replicas see the first sign-in at once).
//   kubectl -n ltops-staging port-forward svc/rqlite-ops 4001:4001 &
//   RQLITE_AUTH_FILE=<file holding "Basic base64(app:<synthetic>)"> \
//     node k3s/deploy/seed-staff.mjs --email tester@ltops-staging.test --sub <tester's synthetic sub (UUID)>
// Writes through stream A's adapter with the clock pin on, exactly as the Workers do (Node 24: .ts imports).
// Idempotent: re-running with the same email and subject changes nothing. It refuses (exit 1) if that email or
// subject is already bound to someone else, and never prints the auth header.
import { readFileSync } from "node:fs";
import { createRqliteD1 } from "../runtime/vendor/d1-rqlite.ts";

const arg = (name, fallback) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : fallback; };
const url = arg("url", "http://127.0.0.1:4001"), email = arg("email", ""), sub = arg("sub", ""), name = arg("name", "Synthetic Staging Staff");
// Throw, not process.exit: exiting with a fetch socket still open aborts Node on Windows.
const fail = (msg) => { throw Object.assign(new Error(msg), { seedStaff: true }); };
async function main() {
// Synthetic only: a reserved test domain and a UUID subject from the synthetic issuer.
if (!/^[a-z0-9._+-]+@([a-z0-9-]+\.)*(test|invalid|example)$/.test(email)) fail("--email must be lowercase and end in .test, .invalid or .example");
if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(sub)) fail("--sub must be the synthetic subject, a lowercase UUID");
const authorization = process.env.RQLITE_AUTH_FILE ? readFileSync(process.env.RQLITE_AUTH_FILE, "utf8").trim() : undefined;
const db = createRqliteD1({ url, authorization, timeoutMs: 10000, pinClock: process.env.RQLITE_PIN_CLOCK !== "false" });

const id = `synthetic-staff-${sub}`;
try {
  // ON CONFLICT DO NOTHING: an existing row (same id, email or subject) is left alone and checked below.
  await db.prepare("INSERT INTO staff_users(id,email,display_name,status,access_subject) VALUES (?,?,?,'active',?) ON CONFLICT DO NOTHING")
    .bind(id, email, name, sub).run();
} catch (e) {
  // "write outcome unknown" means it may have committed: the read below decides. Anything else is a refusal.
  if (!/outcome unknown/.test(e.message)) fail(`insert refused: ${e.message}`);
}
const rows = (await db.prepare("SELECT id,email,status,access_subject FROM staff_users WHERE email=? OR access_subject=?").bind(email, sub).all()).results;
if (rows.length !== 1 || rows[0].email !== email || rows[0].access_subject !== sub || rows[0].status !== "active")
  fail(`not bound as asked: ${JSON.stringify(rows.map((r) => ({ id: r.id, email: r.email, status: r.status, subject_matches: r.access_subject === sub })))}`);
console.log(`seed-staff: ${email} is active staff ${rows[0].id}, bound to the synthetic subject`);
}
await main().catch((e) => { console.error(`seed-staff: ${e.message}`); process.exitCode = 1; });
