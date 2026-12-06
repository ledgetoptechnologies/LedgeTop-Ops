# Recovering from a held zero-percent Operations candidate

Status: implemented for one case only: an Operations candidate held at 0%. A held Sync candidate, or more than one held Worker, still holds the release as before.

## The state

On 2026-12-01, the Operations job of release run 46692969861 (`01cf2531`) held at `candidate-assets`. The live Operations state is now:

- deployment `bfdb60a4`: the parent `75e2b38f` at 100% and the held candidate `87eb603b` at 0%;
- newest version: `87eb603b`;
- Operations journal: the newest operation is held with `release_candidate_assets_failed`, and the bind step recorded its artifact.

Production traffic is unaffected, because the candidate takes 0%.

## Why every later release stopped

1. **Client refuses it.** Each job captures all three Workers before any write. For a Worker other than its own, the capture refuses a newest version that is not the active one. The only exception is the pinned Sync `bc65f489` allowance. So the Client job holds at `initial`, as in runs 46705943669, 46730117026 and 46747833591, and Operations and Sync never run.
2. **The Operations takeover cannot run.** The Operations job already supports this staged case through its v5 owned-inactive takeover. That takeover accepts `release_candidate_assets_failed` with a [parent 100, candidate 0] split, but it only runs after a verified Client job for the same commit.
3. **Letting Client release first breaks the takeover.** The takeover compares the live controls with the hash the held run recorded at its start (`controlsSHA256` in its `started` receipt). That hash includes the other Workers' active version, newest version and deployment. If Client releases first, Client's version changes, the hash no longer matches, and the Operations takeover refuses permanently.

A manual Cloudflare change does not clear the state either:
- Deploying `75e2b38f` alone at 100% still leaves `87eb603b` as the newest version, so (1) still refuses.
- Activating `87eb603b` would serve bytes whose verification failed.

## The fix: the held lane goes first

### Client job (`proveHeldOperationsDeferral`, then `deferToHeldOperations`)

The Client job runs this before the coordinator.

**When it applies.** Operations must show exactly [some version at 100%, its newest version at 0%]. In any other state the function returns null and the ordinary Client release runs unchanged.

**Read-only checks.** Every Cloudflare request is a GET. The checks are:
- the checkout and main CI are this exact source and CI run;
- the Operations journal holds custody of that 0% candidate (`readOwnedInactiveV5Custody`, unchanged), for its staged case only;
- one complete capture of all three Workers passes the strict check, with only the held Operations candidate admitted. A held Client or any held Sync refuses. The pinned Sync `bc65f489` allowance that ordinary releases still use does not apply here, so a deferral covers exactly one held Worker;
- `verifyOwnedInactiveLiveState` passes for Operations against that capture. This proves:
  - the candidate's upload annotations, resources and module and ledger hashes;
  - the exact staged deployment;
  - that every protected control still equals the held run's recorded start hash, which covers Client's and Sync's versions and deployments.

**The one write.** The job appends one `deferred` operation to the Client journal (audit below). It writes the step outputs `deferred_to=ledgetop-ops` and `deferred_release_id=<Client release id>`, then ends successfully without starting the coordinator.

**Fail-closed.** Any failed check throws, and the job holds exactly as before.

### Workflow

- **Client job:**
  - `release_id` falls back to `deferred_release_id`;
  - the artifact upload and bind steps do not run, because no release id was emitted;
  - "Require durable release artifact association" is skipped only when `deferred_to` is set;
  - the completion output becomes `client-deferred`.
- **Operations job:** it accepts `completion == 'success' || completion == 'client-deferred'`.
- **Sync job:** unchanged. It still requires `success` from Operations.

### Operations job

- `parseProductionAutoPredecessorHandoff` accepts `client-deferred` only for Operations.
- Instead of a verified Client release, `verifyPredecessor` checks three things, and repeats them at every fence:
  - it reads the Client journal's deferral for exactly this source, CI run and workflow run attempt;
  - its own custody of the held candidate, from the v5 read before any capture, must match every field of the deferral: release, source, run, journal head, operation hash, parent, candidate, staged deployment and controls hash;
  - Client's live version, newest version and deployment must equal what the deferral recorded.
- It then runs its existing v5 takeover: it builds, uploads, stages over the held split, verifies the bytes and activates. The takeover re-proves custody, live state and the controls hash itself.
- Sync follows as usual.

### Held-run custody fix

`verifyJournalOwnedInactiveCustody` required every other job of the held run to be skipped. Operations only runs after a successful Client job, so an Operations held run could never pass that check. Now, for Operations, the held run's Client job must have succeeded and its Sync job must have been skipped. For Client, every other job must still have been skipped.

**Client itself** releases on the next main commit. The deferral claims this commit's Client release id, so this commit never releases Client. Nothing is lost: Client's next release carries every change.

## Audit

- **Client journal.** One `deferred` operation. It has state `deferred`, runtime `null`, no intents, responses or artifact, and exactly one receipt: `{ status: 'deferred', phase: 'initial', writesAttempted: false, deferral, recordedAt }`.
  - The `deferral` has exactly these fields: `heldWorkerName` (always `ledgetop-ops`), `heldReleaseId`, `heldSourceCommit`, `heldWorkflowRunId`, `heldJournalHead`, `heldOperationSHA256`, `parentVersionId`, `candidateVersionId`, `stagedDeploymentId`, `controlsSHA256`, `clientVersionId`, `clientDeploymentId`.
  - The journal validator refuses any other shape, and refuses a deferral that names the deferring commit itself.
  - The record is one-shot. A rerun can neither defer again nor release this commit.
- **Logs.** The CI log shows `{"status":"deferred","deferredTo":"ledgetop-ops",...}` with ids only, and no provider text.
- **Operations journal.** Its takeover is recorded the way it already is.
- **Hub.** The release task gets a note with the run ids.

## One-time production action

None. The first main commit after this merges recovers the current hold: Client defers, then Operations supersedes `87eb603b`, then Sync releases.

## Tests

- **Journal:** the deferral record shape, one CAS write, exact-run reads, one-shot behaviour, and refusals before any write.
- **Predecessor:** a deferral is accepted only for Operations; every custody field must match; any Client drift refuses.
- **v5 custody:** an Operations held run is accepted only beside a successful Client job.
- **v5 lanes:**
  - non-staged Operations states release normally;
  - each failed proof holds with no provider write and no Client journal write;
  - the entry point writes exactly two outputs and never starts the coordinator.
- **Workflow policy:** the Client deferral wiring, and that Sync never accepts a deferral.
- **Live check before merging.** `proveHeldOperationsDeferral` is run read-only against production. All writes are refused at the transport, and it must return the expected deferral for the current hold.
