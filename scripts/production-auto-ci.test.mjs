import test from 'node:test';import assert from 'node:assert/strict';
import {ProductionMainCI,REQUIRED_MAIN_JOBS,REQUIRED_OPS_TEST_STEPS,cloudflareBuildSource} from './production-auto-ci.mjs';
import {readFileSync} from 'node:fs';
const sha='a'.repeat(40),repo='ledgetoptechnologies/LedgeTop-Ops';
test('fixed CI read and admission refusals retain safe own codes without exposing details', async () => {
 const reader=new ProductionMainCI({fetchImpl:async()=>{throw TypeError('synthetic private transport data');}});
 await assert.rejects(reader.mainCommit(),error=>error.code==='production_auto_ci_read_failed'
   &&error.message==='Exact main CI read failed; automatic release held');
 await assert.rejects(reader.verify('invalid'),error=>error.code==='production_auto_ci_required'
   &&error.message==='Exact successful main CI is required; automatic release held');
});
function fixture(change=()=>{}) {
 const run={id:123,run_number:4,run_attempt:1,name:'CI',path:'.github/workflows/ci.yml',head_sha:sha,head_branch:'main',event:'push',status:'completed',conclusion:'success',repository:{full_name:repo},head_repository:{full_name:repo}};
 const jobs=REQUIRED_MAIN_JOBS.map(name=>({name,run_id:123,run_attempt:1,head_sha:sha,status:'completed',conclusion:'success',
  steps:[{name:'Set up job',status:'completed',conclusion:'success'},...(REQUIRED_OPS_TEST_STEPS[name]?[{name:REQUIRED_OPS_TEST_STEPS[name],status:'completed',conclusion:'success'}]:[])]}));
 const data={main:sha,runs:{total_count:1,workflow_runs:[run]},jobs:{total_count:jobs.length,jobs}};change(data);
 const calls=[];const client=new ProductionMainCI({fetchImpl:async(url,options)=>{calls.push({url,options});return Response.json(url.endsWith('/commits/main')?{sha:data.main}:url.includes('/jobs?')?data.jobs:data.runs);}});return{client,calls,data};
}
test('requires exact main push CI and every successful required job, then fresh main fence',async()=>{const f=fixture();assert.deepEqual(await f.client.verify(sha),{sourceCommit:sha,passed:true,runId:123,runAttempt:1});assert.equal(f.calls.length,4);assert.ok(f.calls.every(c=>c.url.startsWith('https://api.github.com/repos/'+repo+'/')&&c.options.method==='GET'&&c.options.redirect==='error'&&!c.options.headers.Authorization));});
for (const path of ['.github/workflows/ci.yml@main','.github/workflows/ci.yml@refs/heads/main'])
 test(`accepts the documented main-ref workflow path ${path}`,async()=>{const f=fixture(d=>{d.runs.workflow_runs[0].path=path;});assert.equal((await f.client.verify(sha)).passed,true);});
for(const [name,change]of Object.entries({pending:d=>d.runs.workflow_runs[0].status='in_progress',failed:d=>d.runs.workflow_runs[0].conclusion='failure',pr:d=>d.runs.workflow_runs[0].event='pull_request',branch:d=>d.runs.workflow_runs[0].head_branch='feature',fork:d=>d.runs.workflow_runs[0].head_repository.full_name='fork/repo',wrongsha:d=>d.runs.workflow_runs[0].head_sha='b'.repeat(40),wrongworkflow:d=>d.runs.workflow_runs[0].path='.github/workflows/other.yml',wrongpathref:d=>d.runs.workflow_runs[0].path='.github/workflows/ci.yml@feature',missing:d=>d.jobs.jobs.pop(),skipped:d=>d.jobs.jobs[0].conclusion='skipped',duplicate:d=>d.jobs.jobs[1].name=d.jobs.jobs[0].name,latestfailed:d=>{d.runs.total_count=2;d.runs.workflow_runs.push({...d.runs.workflow_runs[0],id:124,run_number:5,conclusion:'failure'});},superseded:d=>d.main='b'.repeat(40)})) test('holds '+name,async()=>assert.rejects(fixture(change).client.verify(sha)));
test('holds when main advances during CI verification',async()=>{const f=fixture();const get=f.client.get.bind(f.client);let reads=0;f.client.get=async suffix=>{if(suffix==='/commits/main'&&++reads===2)f.data.main='b'.repeat(40);return get(suffix);};await assert.rejects(f.client.verify(sha));});
test('does not follow redirect or leak provider response',async()=>{let calls=0;const c=new ProductionMainCI({token:'secret-do-not-print-token-value',fetchImpl:async()=>{calls++;return new Response('sensitive-provider-body',{status:302,headers:{Location:'https://evil.example'}});}});await assert.rejects(c.verify(sha),e=>!e.message.includes('sensitive')&&!e.message.includes('secret'));assert.equal(calls,1);});
test('rejects oversized or paginated API bodies without retries',async()=>{for(const response of [new Response('x'.repeat(5*1024*1024+1),{headers:{'Content-Type':'application/json'}}),Response.json({sha},{headers:{Link:'next-page'}})]){let calls=0;const c=new ProductionMainCI({fetchImpl:async()=>{calls++;return response;}});await assert.rejects(c.verify(sha));assert.equal(calls,1);}});
test('requires genuine clean checkout matching main-only provider build identity',()=>{const env={WORKERS_CI:'1',WORKERS_CI_BRANCH:'main',WORKERS_CI_COMMIT_SHA:sha,WORKERS_CI_BUILD_UUID:'11111111-2222-4333-8444-555555555555'};assert.equal(cloudflareBuildSource({env,readSource:()=>sha}),sha);for(const values of [{WORKERS_CI_BRANCH:'feature'},{WORKERS_CI:'0'},{WORKERS_CI_COMMIT_SHA:'b'.repeat(40)},{WORKERS_CI_BUILD_UUID:'invalid'}])assert.throws(()=>cloudflareBuildSource({env:{...env,...values},readSource:()=>sha}));assert.throws(()=>cloudflareBuildSource({env,readSource:()=>{throw Error('dirty');}}));});
test('full deadline bounds stalled fetch and body, including nonsettling cancellation',async()=>{
 for(const kind of ['fetch','body']){let calls=0,cancelled=false;const client=new ProductionMainCI({timeoutMs:10,fetchImpl:async()=>{
  calls++;if(kind==='fetch')return new Promise(()=>{});
  return new Response(new ReadableStream({pull(){return new Promise(()=>{});},cancel(){cancelled=true;return new Promise(()=>{});}}),{headers:{'Content-Type':'application/json'}});
 }});const started=Date.now();await assert.rejects(client.verify(sha),/held/);assert.ok(Date.now()-started<1000);assert.equal(calls,1);if(kind==='body')assert.equal(cancelled,true);}
});
test('optional credential cannot be serialized or read as a public field',()=>{const token='private-credential-not-for-receipts';const client=new ProductionMainCI({token});assert.equal(client.token,undefined);assert.equal(JSON.stringify(client).includes(token),false);});
test('CI reader accepts and forwards a dotted opaque stateless GitHub credential', async () => {
 const token = `ghs_${'A'.repeat(260)}.${'B'.repeat(180)}.${'C'.repeat(80)}`;
 const client = new ProductionMainCI({ token, fetchImpl: async (_url, init) => {
  assert.equal(init.headers.Authorization, `Bearer ${token}`); return Response.json({ sha });
 } });
 assert.equal(await client.mainCommit(), sha);
});

const step=(d,job)=>d.jobs.jobs.find(j=>j.name===job).steps.find(s=>s.name===REQUIRED_OPS_TEST_STEPS[job]);
for(const [name,change]of Object.entries({
  'a skipped Ops unit test step':d=>{step(d,'operations-2').conclusion='skipped';},
  'a missing Ops unit test step':d=>{const j=d.jobs.jobs.find(j=>j.name==='operations-4');j.steps=j.steps.filter(s=>s.name!=='Test');},
  'a skipped Ops browser step':d=>{step(d,'operations-browser-mobile-edge').conclusion='skipped';},
  'an unfinished Ops test step':d=>{step(d,'operations-1').status='in_progress';},
  'a duplicated Ops test step':d=>{const j=d.jobs.jobs.find(j=>j.name==='operations-3');j.steps.push({...j.steps.at(-1),conclusion:'skipped'});},
  'jobs without steps':d=>{delete d.jobs.jobs.find(j=>j.name==='operations-1').steps;},
  'a job from another attempt':d=>{d.runs.workflow_runs[0].run_attempt=2;},
}))test('holds on '+name+' even when every job reports success',async()=>assert.rejects(fixture(change).client.verify(sha),e=>e.code==='production_auto_ci_required'));
test('the required Ops test steps are the ones the CI workflow runs',()=>{
  assert.deepEqual(Object.keys(REQUIRED_OPS_TEST_STEPS).sort(),['operations-1','operations-2','operations-3','operations-4','operations-browser-desktop-edge','operations-browser-mobile-edge']);
  for(const name of Object.keys(REQUIRED_OPS_TEST_STEPS))assert.ok(REQUIRED_MAIN_JOBS.includes(name),name);
  const workflow=readFileSync(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
  for(const stepName of new Set(Object.values(REQUIRED_OPS_TEST_STEPS)))assert.match(workflow,new RegExp(`\n      - name: ${stepName}\n`),stepName);
});
