"""Owner-only grant page: search a folder, tick people. One static page plus three JSON calls."""
from __future__ import annotations

import os
import stat
import threading
import time

from .store import RESERVED, hidden

SEARCH_DEPTH, SEARCH_LIMIT = 3, 30


class FolderIndex:
    """Folder paths up to depth 3 (for example Clients/<Client>/<Project>), rebuilt at most once a minute."""

    def __init__(self, root: str, ttl=60):
        self.root, self.ttl = root, ttl
        self.lock = threading.Lock()
        self.built, self.paths = 0.0, []

    def _walk(self):
        paths, stack = [], [((), self.root)]
        while stack:
            parts, directory = stack.pop()
            try:
                names = os.listdir(directory)
            except OSError:
                continue
            for name in names:
                if hidden(name, not parts) or (not parts and name == RESERVED):
                    continue
                full = os.path.join(directory, name)
                if not stat.S_ISDIR(os.lstat(full).st_mode):  # lstat: links are not followed
                    continue
                child = parts + (name,)
                paths.append("/".join(child))
                if len(child) < SEARCH_DEPTH:
                    stack.append((child, full))
        return sorted(paths, key=str.lower)

    def search(self, query: str):
        words = query.lower().split()
        if not words or len(query) > 200:
            return []
        with self.lock:
            if time.monotonic() - self.built > self.ttl:
                self.paths, self.built = self._walk(), time.monotonic()
            paths = self.paths
        return [p for p in paths if all(w in p.lower() for w in words)][:SEARCH_LIMIT]


PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Files access</title><style>
body{font:14px system-ui,sans-serif;margin:16px;max-width:900px;color:#1d1d1f}h1{font-size:16px;margin:0 0 12px}
input[type=search]{width:100%;box-sizing:border-box;padding:6px 8px;font:inherit}
ul{list-style:none;padding:0;margin:4px 0}li button{all:unset;cursor:pointer;display:block;padding:3px 6px;border-radius:4px}
li button:hover,li button:focus-visible{background:#eef}table{border-collapse:collapse;width:100%;margin-top:12px}
td,th{text-align:left;padding:4px 6px;border-bottom:1px solid #ddd;font-weight:normal}th{color:#666;font-size:12px}
#folder{margin-top:12px}#folder h2{font-size:14px;margin:0 0 6px}label{display:inline-block;margin:2px 12px 2px 0}
.muted{color:#666}button.small{font:inherit;font-size:12px}
</style></head><body><h1>Files access</h1>
<input type="search" id="q" placeholder="Find a folder" aria-label="Find a folder" autocomplete="off"><ul id="hits"></ul>
<section id="folder" hidden><h2 id="fp"></h2><div id="inh" class="muted"></div><div id="people"></div></section>
<table><thead><tr><th id="gc">Grants</th><th>People</th><th></th></tr></thead><tbody id="grants"></tbody></table>
<script>
const H={"X-Files-Admin":"1"};let staff=[],grants=[],timer,busy=false;const name=id=>(staff.find(s=>s.id===id)||{name:id}).name;
async function api(p,o={}){const r=await fetch(p,{...o,headers:{...H,...(o.headers||{})}});if(!r.ok)throw new Error(r.status);return r.status===204?null:r.json()}
function el(t,props={},kids=[]){const e=document.createElement(t);Object.assign(e,props);e.append(...kids);return e}
function render(){const b=document.getElementById("grants");b.replaceChildren(...grants.map(g=>el("tr",{},[el("td",{},[el("button",{className:"small",textContent:g.path,onclick:()=>open(g.path)})]),
el("td",{textContent:g.staff.map(name).join(", ")}),el("td",{},[el("button",{className:"small",textContent:"Remove",disabled:busy,onclick:()=>save(g.path,[])})])])));
document.getElementById("gc").textContent=`Grants (${grants.length})`}
async function load(){[staff,grants]=await Promise.all([api("/v1/admin/staff"),api("/v1/admin/grants")]);render()}
const seen=path=>(grants.find(g=>g.path===path)||{staff:[]}).staff;
function paint(){render();if(!document.getElementById("folder").hidden)open(document.getElementById("fp").textContent)}
// One save at a time: every control on screen is disabled until it finishes, then everything is redrawn from the server's answer.
async function save(path,ids){if(busy)return;busy=true;document.body.setAttribute("aria-busy","true");
for(const c of document.querySelectorAll("#people input,#grants button"))c.disabled=true;
try{grants=await api("/v1/admin/grants",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({path,staff:ids,base:seen(path)})})}
catch(e){alert(e.message==="409"?"Someone else changed this folder. Showing the current access.":"Not saved ("+e.message+").");try{await load()}catch{}}
finally{busy=false;document.body.removeAttribute("aria-busy");paint()}}
function open(path){document.getElementById("folder").hidden=false;document.getElementById("fp").textContent=path;
const own=seen(path);const above=grants.filter(g=>path.startsWith(g.path+"/"));
document.getElementById("inh").textContent=above.length?"Also from "+above.map(g=>g.path+": "+g.staff.map(name).join(", ")).join("; "):"";
document.getElementById("people").replaceChildren(...staff.filter(s=>!s.owner).map(s=>{const c=el("input",{type:"checkbox",checked:own.includes(s.id),
disabled:busy,onchange:()=>save(path,staff.filter(x=>x.id===s.id?c.checked:own.includes(x.id)).map(x=>x.id))});return el("label",{},[c," "+s.name])}))}
document.getElementById("q").addEventListener("input",e=>{clearTimeout(timer);const q=e.target.value.trim();timer=setTimeout(async()=>{
const hits=q.length<2?[]:await api("/v1/admin/search?q="+encodeURIComponent(q));
document.getElementById("hits").replaceChildren(...hits.map(p=>el("li",{},[el("button",{textContent:p,onclick:()=>open(p)})])))},200)});
load();
</script></body></html>"""
