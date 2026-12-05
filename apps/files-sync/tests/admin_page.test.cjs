// The owner grant page's script (from files_sync/admin.py) in a synthetic DOM with a held PUT. Run: node --test <this file>
const test = require("node:test"), assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "..", "files_sync", "admin.py"), "utf8");
const script = source.slice(source.indexOf("<script>") + 8, source.indexOf("</script>"));
assert.ok(!script.includes("\\"), "the page is a plain Python string; a backslash would change in Python");

class El {
  constructor(tag = "div") { Object.assign(this, { tag, children: [], hidden: false, disabled: false, checked: false, textContent: "" }); }
  append(...xs) { this.children.push(...xs); }
  replaceChildren(...xs) { this.children = xs; }
  setAttribute() {} removeAttribute() {} addEventListener() {}
  *all() { for (const c of this.children) if (c instanceof El) { yield c; yield* c.all(); } }
  click() { if (this.disabled) return; if (this.tag === "input") { this.checked = !this.checked; return this.onchange?.(); } return this.onclick?.(); }
}

function page(putAnswer) {
  const ids = Object.fromEntries(["grants", "gc", "folder", "fp", "inh", "people", "q", "hits"].map(k => [k, new El()]));
  ids.folder.hidden = true;
  const puts = [], held = [];
  let server = [{ path: "Clients/Fixture", staff: ["alpha", "beta"] }];
  const ok = data => ({ ok: true, status: 200, json: async () => data });
  const context = {
    setTimeout, clearTimeout, alert: () => {},
    document: {
      body: new El("body"), getElementById: k => ids[k], createElement: t => new El(t),
      querySelectorAll: () => [...[...ids.people.all()].filter(e => e.tag === "input"), ...[...ids.grants.all()].filter(e => e.tag === "button")],
    },
    fetch: async (url, o = {}) => {
      if (o.method === "PUT") {
        const body = JSON.parse(o.body); puts.push(body);
        return new Promise(resolve => held.push(() => resolve(putAnswer(body, server, s => { server = s; }))));
      }
      if (url === "/v1/admin/staff") return ok([{ id: "alpha", name: "Alpha", owner: false }, { id: "beta", name: "Beta", owner: false }]);
      if (url === "/v1/admin/grants") return ok(server);
      throw new Error("unexpected request " + url);
    },
  };
  vm.createContext(context);
  vm.runInContext(script, context);
  const boxes = () => ids.people.children.map(label => label.children[0]);
  const removes = () => [...ids.grants.all()].filter(e => e.textContent === "Remove");
  return { context, ids, puts, held, boxes, removes };
}
const tick = () => new Promise(setImmediate);
const accept = (body, server, set) => { set([{ path: body.path, staff: body.staff }]); return { ok: true, status: 200, json: async () => [{ path: body.path, staff: body.staff }] }; };

test("a pending save disables every control on screen, and a second edit cannot change it", async () => {
  const p = page(accept);
  await tick(); p.context.open("Clients/Fixture");
  p.boxes()[0].click();                                   // revoke Alpha; the PUT is held
  assert.ok(p.boxes().every(b => b.disabled) && p.removes().every(b => b.disabled));
  const before = p.boxes()[1].checked;
  p.boxes()[1].click(); p.removes()[0].click();             // both ignored: disabled
  assert.equal(p.boxes()[1].checked, before);
  assert.equal(p.puts.length, 1);
  p.held[0](); await tick(); await tick();
  assert.deepEqual(p.boxes().map(b => [b.checked, b.disabled]), [[false, false], [true, false]]);
  assert.ok(p.removes().every(b => !b.disabled));
  assert.deepEqual(p.puts[0], { path: "Clients/Fixture", staff: ["beta"], base: ["alpha", "beta"] });
});

test("a refused save (409) re-enables the controls and shows the server's current access", async () => {
  const p = page((body, server, set) => { set([{ path: body.path, staff: ["beta"] }]); return { ok: false, status: 409, json: async () => ({}) }; });
  await tick(); p.context.open("Clients/Fixture");
  p.boxes()[1].click();
  assert.ok(p.boxes().every(b => b.disabled));
  p.held[0](); for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(p.boxes().map(b => [b.checked, b.disabled]), [[false, false], [true, false]]);
  assert.ok(p.removes().every(b => !b.disabled));
});
