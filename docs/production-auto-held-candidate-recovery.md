# Recovering from a held zero-percent candidate (design, for review)

Status: proposal for review. No code yet.

## The state

On 2026-12-01, the Operations job of release run 46692969861 (`01cf2531`) held at `candidate-assets`. The live Operations state is now:

- deployment `bfdb60a4`: the parent `75e2b38f` at 100% and the held candidate `87eb603b` at 0%;
- newest version: `87eb603b`;
- Operations journal: the newest operation is held with `release_candidate_assets_failed`, and the bind step recorded its artifact.

Production traffic is unaffected, because the candidate takes 0%.

## Why every later release stops

1. **Client refuses it.** Each job captures all three Workers before any write. For a Worker other than its own, the capture refuses a newest version that is not the active one. The only exception is the pinned Sync `bc65f489` allowance. So the Client job holds at `initial` (run 46705943669), and Operations and Sync never run.
2. **The Operations takeover cannot run.** The Operations job already supports this exact staged case: its v5 owned-inactive takeover accepts `release_candidate_assets_failed` with a [parent 100, candidate 0] split. It only runs after a verified Client job for the same commit.
3. **Letting Client accept the candidate is not enough.** The takeover compares the live controls with the hash the held run recorded at its start (`controlsSHA256` in its `started` receipt). That hash includes the other Workers' active version, newest version and deployment. If Client releases first, Client's version changes, the hash no longer matches, and the Operations takeover refuses permanently.

A manual Cloudflare change does not clear the state either:
- Deploying `75e2b38f` alone at 100% still leaves `87eb603b` as the newest version, so (1) still refuses.
- Activating `87eb603b` would serve bytes whose verification failed.

## Proposal: the held lane goes first

When the Client job finds that Operations (or Sync) holds its own journal-owned inactive candidate, it defers instead of releasing.

**Read-only checks in the Client job.** These reuse the existing v5 functions unchanged, run for the other Worker:
- `readOwnedInactiveV5Custody` / `verifyJournalOwnedInactiveCustody` against that Worker's journal and held run;
- `verifyOwnedInactiveLiveState` against the Client job's own complete capture, with that Worker selected and its upload tag projected back.

Together these prove:
- the newest version is that lane's held candidate;
- the live deployment is exactly the split the held run verified;
- every protected control equals the held run's recorded start hash, so nothing else changed since.

**Outcome when every check passes.** The Client job writes nothing to Cloudflare. It records a `deferred` operation in the Client journal (audit trail below), then ends with a fixed outcome `deferred_to_held_lane` and a predecessor completion of kind `client-deferred`.

**Outcome when any check fails.** The job holds exactly as today.

**The Operations job:**
- It accepts a `client-deferred` predecessor only for the same source commit and run, and only after re-proving the same custody itself.
- It then runs its existing takeover: it builds, uploads, stages over the held split, verifies and activates. Client is unchanged, so the recorded controls still match.
- Sync follows as usual.

**Client** releases on the next main commit. That is one commit late, with no lost change: Client's journal has no operation for the deferred commit.

## Audit

- **Client journal.** The `deferred` operation holds the commit, CI run, and workflow run. It also holds the other Worker's name, journal head SHA, held `releaseId`, candidate and parent version ids, the staged deployment id, and the controls hash checked. No intents or responses are recorded, and `writesAttempted` is false.
- **Logs.** The CI log line names the deferral and the held lane, with no provider text.
- **Operations journal.** Its takeover is recorded the way it already is.
- **Hub.** The release task gets a note with the run ids.

## Fail-closed rules

- Only one held lane at a time, and only Operations or Sync. A held Client is handled by its own job, which runs first anyway.
- Any read error, any custody mismatch, or more than one candidate means hold, as today.
- No allowance is ever read from configuration; it is an in-memory proof, as in v5.
- The deferral never deploys, stages or deletes anything.
- Ops verifies a deferral the same way as a normal predecessor: same commit, same run, journal-bound.

## One-time production action

None. The next main commit after this ships recovers the current hold. That release also carries #875, which retries the transient verifier reads that likely caused it.

## Tests to write

- Unit:
  - deferral when the custody passes;
  - a hold for each failing custody check;
  - no writes or intents on deferral;
  - Ops accepts a `client-deferred` predecessor only for the same commit and run;
  - Ops refuses it if Client changed in between.
- End to end in the harness: the Ops held-at-`candidate-assets` fixture defers Client, then Ops supersedes, then Sync releases.
- A read-only diagnostic against live production before merging: Client would defer, and the Operations takeover's controls hash matches today.
