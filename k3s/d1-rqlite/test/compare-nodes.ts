// Multi-node check: reads every table from each rqlite node locally (level=none) and reports differences.
// Followers may still be applying the newest entries, so a difference must persist across retries.

const realFetch = globalThis.fetch.bind(globalThis); // tests may stub global fetch

async function nodeQuery(node: string, sql: string): Promise<{ columns: string[]; values: unknown[][] }> {
  const res = await realFetch(`${node}/db/request?level=none&blob_array`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify([sql]) });
  const r = ((await res.json()) as any).results?.[0];
  if (!r || r.error) throw new Error(`${node}: ${r?.error ?? "no result"} for ${sql}`);
  return { columns: r.columns ?? [], values: r.values ?? [] };
}

/** One string per table: all rows, sorted, as JSON. */
export async function snapshot(node: string): Promise<Map<string, string>> {
  const tables = (await nodeQuery(node, "SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")).values.map((v) => v[0] as string);
  const out = new Map<string, string>();
  for (const t of tables) {
    const { values } = await nodeQuery(node, `SELECT * FROM "${t.replace(/"/g, '""')}"`);
    out.set(t, JSON.stringify(values.map((v) => JSON.stringify(v)).sort()));
  }
  const schema = await nodeQuery(node, "SELECT type, name, sql FROM sqlite_schema ORDER BY type, name");
  out.set("<schema>", JSON.stringify(schema.values));
  return out;
}

export async function compareNodes(nodes: string[], attempts = 10): Promise<string[]> {
  let diff: string[] = [];
  for (let i = 0; i < attempts; i++) {
    // A table can be dropped between listing and reading it while the cluster is still applying entries: retry.
    let snaps: Map<string, string>[];
    try { snaps = await Promise.all(nodes.map(snapshot)); }
    catch (e) { diff = [String((e as Error).message)]; await new Promise((r) => setTimeout(r, 300)); continue; }
    diff = [];
    const names = new Set(snaps.flatMap((s) => [...s.keys()]));
    for (const n of names) {
      const vals = snaps.map((s) => s.get(n));
      if (new Set(vals).size > 1) diff.push(`${n}: ${vals.map((v, k) => `${nodes[k]}=${(v ?? "<missing>").slice(0, 160)}`).join(" | ")}`);
    }
    if (!diff.length) return diff;
    await new Promise((r) => setTimeout(r, 300));
  }
  return diff;
}
