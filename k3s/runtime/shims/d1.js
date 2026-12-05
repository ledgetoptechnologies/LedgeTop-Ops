// D1 binding whose backend is chosen when workerd starts: LTDS_D1_BACKEND=standin (default) | rqlite.
// standin: workerd's own D1 client over the stand-in's HTTP protocol.
// rqlite:  stream A's adapter (vendor/d1-rqlite.ts) over rqlite's /db/request, linearizable reads.
import makeStandinD1 from "cloudflare-internal:d1-api";
import { createRqliteD1 } from "ltds-internal:d1-rqlite";

export default function makeD1(env) {
  const backend = env.backend || "standin";
  if (backend === "standin") return makeStandinD1({ fetcher: env.standin });
  if (backend === "rqlite")
    // The host is ignored: the `rqlite` service binding routes to the rqlite-<db> external service.
    // pinClock needs stream A's rq_pin extension on every rqlite member; without it every query fails.
    return createRqliteD1({ url: "http://rqlite", authorization: env.authorization || undefined, pinClock: env.pinClock === "true",
      fetch: (url, init) => env.rqlite.fetch(url, init) });
  throw new Error(`LTDS_D1_BACKEND must be "standin" or "rqlite", not ${JSON.stringify(backend)}`);
}
