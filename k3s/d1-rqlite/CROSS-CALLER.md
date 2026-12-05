# Cross-caller clock review (production gate 4)

Flow-by-flow review of the sites that write a time stamp in one request and compare it with 'now' or another stamp in a
later request, for D1 on rqlite. It covers the site list from go/no-go v3, plus representative leases.
**Read-only static review by stream A, not independent.** Paths are relative to `apps/`.

## How each site is covered
- **Pinning (same caller).** rq_pin v4 makes every SQL 'now' in a request equal the calling pod's clock at dispatch. A
  JS stamp (`new Date()`, `Date.now()`) is that pod's clock too. So a stamp written and compared by one caller agrees
  exactly, as on D1. One condition: a JS stamp taken just before the pin is earlier than or equal to the pin only if
  the pod clock never steps backwards. chrony slews; a `makestep` at boot could step it.
- **chrony bound (cross-caller).** A stamp from one pod compared on another pod can be off by ε. Each node is within
  5 ms of the time source, so any two pods are within ε ≤ 10 ms (Hub dbf5847a; `staging/clock/`). The effect lasts at
  most ε.

## Flows

| # | Site | Writer of the stamp | Comparer | Covered by | If ε is hit | Acceptable? |
|---|---|---|---|---|---|---|
| 1 | Ops `operations/src/worker/client-onboarding-shared-company-plan.ts:137` `receipt.observed_at<=now`, `>=now-5 min` | receipt insert (`project-alpha-v2-sync.ts:152`), `observed_at` DEFAULT SQL now (`0161:27`), sync / observation / recovery requests | `approvalAvailable` (`:105`), prepare request | chrony | a receipt younger than ε looks "future" → approval shown unavailable; the 5-min edge moves by ε | yes: advisory, "confers no authority"; approve revalidates |
| 2 | Ops `native-directory-existing-import-renewal.ts:13,21` `renewal.created_at<=now` | JS `now()` in `native-directory-existing-import.ts:259-262` (+4 h expiry) | `acquisition-coordinator.ts:147,516`, `binding-review-consumer.ts:261` (later requests) | chrony (readers); pinning (its insert trigger `0206:332`) | renewal invisible for ≤ ε (fails closed); 4 h expiry moves by ε | yes: user retries |
| 3 | Ops `0184:244` `NEW.authorized_at<=now` | JS `authorized` in `recovery-service.ts:295`, inserted in the same batch (`:322`) | the trigger | pinning | — | yes |
| 3b | same trigger, `NEW.authorized_at>=review.created_at` | review created in an earlier request (`:179,197`) | authorize request | chrony | aborts only if authorize lands within ε of the review's creation | yes |
| 4 | Ops `0191:65,290,422` `NEW.observed_at<=now` | JS `new Date()` in the same request (`billing-permission-issuer.ts:112-119`, `billing-authority-issuer.ts:91/205→137/149`) | insert triggers in that batch | pinning | — | yes |
| 5a | invite mail `inviteMailWindowsAllowSend` (`client-onboarding-invite-mail-dispatch.ts:53`) `attempted>observed → refuse` | `attempted_at` SQL now (`:128-129`) in `dispatchInviteMailOnce` | `read()` (`:63-71`), same invocation (`:140-146`) | pinning | — | yes |
| 5b | invite lease `lease_until=now+2 min` (`:108`) vs `lease_expired` (`:71,99`) | claimer's SQL now | another dispatcher | chrony | lease taken over ≤ ε early; attempt UPDATE checks `lease_token` and `version` (`:128-131`), so no double send | yes |
| 5c | `recoverInviteMailAttempt` (`:169`) `attempted_at<=now-2 min` | dispatcher's SQL now | the recoverer | chrony | may mark `unknown` ≤ ε before the 120 s window (`:21`) ends; dispatcher's settle then returns `unknown` (never retried, by design) | yes. Nothing in `src` calls it today, only tests |
| 6a | Ops `0188:47` (and CHECK `:26`) `transmission_started_at<created_at` aborts | `created_at` DEFAULT SQL now, prepare request (`client-hub-native-project-management.ts:409`); `transmission_started_at` SQL now, transmit request (`:495,506`) | the trigger | chrony | transmit within ε of prepare on a slower pod aborts; batch rolls back or the user gets a 500 | yes: practically unreachable, retry works |
| 6b | Ops `0087:65` `last_probe_started_at` must not go backwards | health cron's JS clock, forced to `previous+1` (`health-cycle.ts:47-54`) | trigger; policy ignores stale stamps (`incident-policy.ts:136`) | neither needed: the code keeps the stamp monotonic | an alert older than the last probe (`alert-store:167`) is refused and resent next tick | yes |
| 7a | Client `0230:13` `NEW.cancelled_at>now` | DEFAULT now in the same insert (`operations-portal-native-delivery-authority.ts:170-173`) | same statement | pinning (equal) | — | yes |
| 7a′ | Client `0230:25` `expiresAt>=julianday('now')` | Ops' JS clock; Ops pre-checks at `issuer.ts:661` | Client pod | chrony | Client aborts (caught) → not-found → Ops denies; intent stays pending | yes: retry works |
| **7b** | **Ops `0194:134` `NEW.cancelled_at>strftime(…,'now')`** | `cancelledAt` from the **Client** DB clock, returned over RPC | Ops receipt insert (`operations-portal-native-delivery-authority-issuer.ts:716-718`) | chrony | **the one site where ε is reachable in normal use** (the gap is one RPC plus about 2 reads, a few ms). The Ops batch aborts (receipt, head delete, intent completion); the owner sees an error although the Client cancel committed. Retrying with the same `operationId` replays "cancelled" and succeeds. No corruption. | works, **recommend a tolerance** (`'now','+1 second'`) or one automatic retry. The same skew exists between the two D1 databases today |
| 7c | Ops `0206:229` `NEW.created_at>now` | JS `now` in `existing-import-writer.ts:39`, same batch (`:50`) | trigger | pinning | — | yes |
| 7d | Ops `0206:332` | as row 2 (JS, same request) | trigger | pinning | — | yes |
| 8a | Client part tickets, `request-attachments.ts` (`expires_at`) | JS +300 s at issue | checkpoint `datetime(expires_at)>datetime('now')` (later requests) | chrony | ticket lives ε longer or shorter (fails open ≤ ε); the presigned URL has its own `X-Amz-Expires` | yes: `datetime()` already rounds to whole seconds |
| 8b | Ops thumbnail render claim, `image-thumbnails.ts:562-573` | SQL now +5 min | other queue consumers | chrony | lease taken over ≤ ε early; the `ready` write checks `attempt_count` (`:607`) | yes. The cleanup claim (`:319-326`) has no token check, as on D1 |
| 8c | Client authority outbox claim, `client-portal-authority-v2-outbox.ts:63` | SQL now +2 min | other dispatchers | chrony | ≤ ε early takeover; ack needs the matching `claim_token` (`:86`) | yes |
| 8d | `actor_verified_until>now` (many triggers) | minted at authentication | triggers on other pods | chrony | auth window moves by ≤ ε | yes (inferred) |

## Result
- **Nothing silently corrupts data, and nothing fails open by more than ε.** Every cross-caller site either fails
  closed for up to ε (a refusal, an `unknown`, or a trigger abort the caller can retry) or shifts a TTL or lease by
  ≤ ε. Every lease whose early takeover could double a side effect (mail, render, outbox) is checked against a token or
  version when it completes.
- **One recommended app change before production: Ops `0194:134`.** It is a Client→Ops RPC, so the two clocks are a
  few ms apart in normal use. Add a ~1 s tolerance to the trigger, or retry once automatically, or owners will
  occasionally see a cancel error on a cancel that succeeded. This is an app decision; not changed here.

## Limits
- **Read on both sides:** rows 1–7c, 8a, 8b, and 8c's claim plus ack.
- **Inferred, not traced:** whether some entry points run as cron, queue or HTTP (row 1's writers, row 2's readers);
  that one invocation stays on one pod; how `verifiedUntil` is minted (8d); and the HTTP status row 7b returns.
  Row 7b's trigger and insert were re-read by the author.
- **Not covered:** every `expires_at` site beyond the representative leases, and other Client cancellation-receipt
  readers. The site list comes from a static grep (go/no-go v3) and is not exhaustive.
