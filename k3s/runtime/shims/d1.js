// D1 binding whose backend is chosen when workerd starts: LTDS_D1_BACKEND=standin (default) | rqlite.
// standin: workerd's own D1 client over the stand-in's HTTP protocol.
// rqlite:  stream A's adapter (vendor/d1-rqlite.ts) over rqlite's /db/request, linearizable reads.
import makeStandinD1 from "cloudflare-internal:d1-api";
import { createRqliteD1 } from "ltds-internal:d1-rqlite";

const MEMBERS = ["rqlite0", "rqlite1", "rqlite2"]; // gen-config.mjs RQ_MEMBERS

export default function makeD1(env) {
  const backend = env.backend || "standin";
  if (backend === "standin") return makeStandinD1({ fetcher: env.standin });
  if (backend === "rqlite")
    // One URL per member (http://rqlite0 ...); the host picks the service binding of that member's external
    // service (gen-config.mjs). pinClock needs stream A's rq_pin extension on every member, or every query fails.
    return createRqliteD1({ url: MEMBERS.map((m) => `http://${m}`), authorization: env.authorization || undefined,
      pinClock: env.pinClock === "true", fetch: (url, init) => env[new URL(url).hostname].fetch(url, init) });
  throw new Error(`LTDS_D1_BACKEND must be "standin" or "rqlite", not ${JSON.stringify(backend)}`);
}
