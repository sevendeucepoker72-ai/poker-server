# Poker-server (Railway) — AGENT.md

> Per-app rules for the Socket.io game server backing americanpubpoker.online.
>
> Standalone GitHub repo: `sevendeucepoker72-ai/poker-server`. Not part of
> the mono-repo.

## Identity

- **Purpose:** Real-time game server — socket.io for poker tables, REST for fairness verification (in-progress hands do NOT survive a restart — hard rule 1)
- **Live URL:** https://poker-server-production-60c0.up.railway.app
- **Source:** `C:/Users/josh2/Downloads/developer setup/poker-server/`
- **Stack:** Node.js + TypeScript + Socket.io + Express (for REST)
- **Hosting:** Railway service `poker-server` (project ID `64b09936-5cd3-4bc8-834c-b77acb5d7605`)
- **Region:** **US East (Virginia)** since 2026-05-20. Was EU West (Amsterdam) before. Volume-attached services (`Postgres-dCcH`, `Redis-8Erh`) live in the same region. See SITES.md §2 for the deprecated EU services kept for 24h rollback.
- **Plan:** Railway **Pro** since 2026-05-20 (was Hobby; Hobby plan was the first to be paused during platform incidents and Hobby's deploy queue blocked our same-day hotfix path).
- **Database:** Postgres 18 SSL via `DATABASE_URL` env var. Currently references `${{Postgres-dCcH.DATABASE_URL}}`. (The poker-server in-memory state IS still ephemeral; "Database" here refers to the master-API-shared `users` table + per-user progression in Postgres, NOT a per-process SQLite.)
- **Cache:** Redis via `REDIS_URL` env var. Currently references `${{Redis-8Erh.REDIS_URL}}`. What it really keeps across a restart: the provably-fair revealed-commitment buffers (`/api/fairness/<old tableId>` still answers for the previous process's hands) and, since 2026-11-26, the finished tournament rosters the lobby's Results lists read (`poker:finishedStandings:*`, 25 h TTL — hard rule 38 e). Hand-state snapshots are WRITTEN on every broadcast but can never be restored — see hard rule 1 (2026-10-11, GAME-P3-9 / OPS-P3-8).

## Files an agent must read before editing

1. This file
2. `CLAUDE.md` (workspace root) — Pattern hard rules + chip-mutation rules
3. `SITES.md` §2 (Backend subsection)
4. `CONTRACTS.md` for fairness REST + socket contracts
5. `poker-server/.github/workflows/ci.yml` — what CI runs

## Build + deploy

```
railway up --service poker-server
```

CI on push/PR runs `npm run lint` (tsc --noEmit) + `npm test` (Jest) +
`npm run build` + the canonical-features.txt grep of `dist/`. There is NO
`poker-server` target in the workspace `ship.sh` (2026-10-11, OPS-3: this file
used to claim one) and Railway builds the pushed commit without waiting for CI,
so a red CI run does not block a deploy — check CI before `railway up`.
Run `npm ci` before testing locally: CI uses the LOCKFILE's TypeScript (6.x,
strict "use strict" emit); a stale local node_modules (TS 5.x) hid a red suite
for four deploys (tests that slice index.ts must declare every module-level
binding the slice assigns).

**Node 22 LTS everywhere (2026-10-11, OPS-4):** `nixpacks.toml` (`nodejs_22`,
the Railway build), `Dockerfile` (`node:22-alpine`), CI (`22.x`) and
`package.json` `engines` (`^22.12.0`) move together — change all four or none.
The floor is real: `jose` 6 is ESM-only and is loaded through `require(esm)`,
which Node 22 has unflagged only from 22.12 (Node 20 from 20.19). After a
deploy, the boot line `Poker server running on port … (Node v22.x.y)` names
the runtime (a nixpkgs `nodejs_22` older than 22.12 would crash at boot on the
jose import — the deploy healthcheck below then keeps the old deployment live).

**Railway deploy health (2026-10-11, OPS-5, `railway.json`):** a deployment
goes live only after `GET /api/health` answers 200 (`healthcheckPath`, within
`healthcheckTimeout` 120 s — the route answers as soon as the HTTP server
listens and a `SELECT 1` (+ a Redis PING once connected) returns under 1.5 s;
it answers 503 while the DB cannot, so a deploy whose DB is unreachable never
replaces the running one). Railway only uses it at deploy time — it is not a
liveness monitor. Fix round 2 (2026-11-05): a throw while building the body
used to answer 503 too, so the bots-review sections (crashSafety.gameTimers,
economy.botFlow / handRewards, engine.seatTeardown / botStacks / joinSeats /
commentary, r2Play.quickGames / clubTables) are built by `healthSection`: a
throw or a value JSON cannot carry answers `{ error }` for that section only
(logged `[health-section-error]` once per section, counted in
`healthSectionErrors`); the 200 stands. Build any new section the same way. `restartPolicyType: ALWAYS`: a crash (the processGuards
flush exits 1) is restarted every time — `ON_FAILURE` with 3 retries left the
room down after a third crash. Crash notifications are an owner setting in
Railway (not in this repo).

## Hard rules (earned)

| # | Rule | Earned |
|---|---|---|
| 1 | **A redeploy / restart ENDS every hand in progress — nothing is rehydrated.** Table ids are new `uuidv4()`s on every boot (`TableManager` creates the default tables in its constructor; quick / private / club / tournament tables are created at runtime), so a Redis hand snapshot (`snapshotHand`, written every broadcast, flushed at shutdown) never matches a table of the new process, and the boot rehydrate (`scanHands` → `rehydrateFromSnapshot`) restores nothing. What protects players is the shutdown / crash flush (row 2, row 28 d): every seat's stack is credited once, what dies with the process is refunded. Do NOT "fix" rehydration by giving tables stable ids without first removing that flush's credit — a seat both credited at shutdown AND restored would be paid twice. **Set `REDIS_URL` anyway:** it keeps the provably-fair commitment buffers (`/api/fairness/*` for the previous process's hands) and, since 2026-11-26, the finished tournament rosters behind the lobby's Results / Last results lists (`poker:finishedStandings:<id>`, TTL = the rest of 25 h, read back at boot; hard rule 38 e) - unset, every restart loses them. (Corrected 2026-10-11, GAME-P3-9 / OPS-P3-8 — this row used to promise that in-progress hands survive a redeploy; the snapshot writes are kept, unused.) | Convention; corrected .online R3 2026-10-11 |
| 2 | **Graceful shutdown (`SIGTERM`/`SIGINT`) MUST flush state to DB.** Cash out seated chip stacks, flush in-memory XP/level/achievements. Don't hope hand-complete handlers have fired recently. | 2026-04-22 |
| 3 | **Chip mutations server-authoritative.** Only paths: `addChipsToUser` (additive SQL `chips = chips + $1`), `deductChips` (atomic), pot distribution at hand-complete, admin grants (audited). NEVER accept `chips` from a client socket payload. | 2026-04-22 (saveProgress mint vector) |
| 4 | **Player action nonces are deduped** (`actionNonces` Map, keyed `tableId:seat`) at `src/index.ts:~5700-5708`. Replay of same nonce returns "Duplicate action" error — clients treat as success (idempotent retry). | Convention |
| 5 | **Pino logger via `LOG_LEVEL` env** (default `info` in prod, `debug` in dev). | Convention |
| 6 | **Provably-fair deck commitments emit BEFORE hand starts**, seed reveal emits AFTER hand ends. Buffer 50 commitments per table in `ensureTableProgressListener`. REST `/api/fairness/*` reads from buffer + computes verification. **2026-10-24 (owner "Fix both"): a RUNNING qualifier's seeds are WITHHELD** — its entries are stamped `holdForTournamentId` and served `seed: null, seedHeld: true` (single route: no computedHash / verified) until that tournament is no longer running; then every seed is served and verifies. A NEW place that serves or emits a seed must go through `publicFairnessEntry` / `fairnessSeedIsHeld` (the seed rebuilds every folded hand; the repo is public). The per-hand `deckSeedRevealed` still reaches no client (F162). **Review fix-up: a qualifier's hands (stamped entries) are EXEMPT from the 50 cap** (7 days, up to 2000 per table) in memory (`trimFairnessBuffer`), in Redis (`appendFairnessCommitment` keep / `FAIRNESS_LIST_MAX`) and at boot (`restoreFairnessBuffer`) — a new trim of the buffer must keep them, or the event's early hands can never be verified. **2026-12-22 (owner, platform sweep question 8: "yes", hide the cash-hand decks): a hand played OUTSIDE any event (cash, private, club cash, Heads-Up / All-in-or-Fold / career / club-challenge quick tables) is NEVER served its seed** — both routes answer `{handNumber, hash, revealedAt, seed: null, seedPrivate: true}` (single route + `tableId`, no computedHash / verified; `fairnessSeedIsPrivate` = no stamp, `privateFairnessEntry`, health `fairnessHold.privateEntriesServed`). Only a STAMPED hand's seed is ever served, after its event ends; `recordRevealedCommitment` stamps EVERY event hand, running or not (`fairnessEventKeyOf`: tournament table live or broken, or a Spin & Go table ended or not) so the hand that ends an event (recorded after its status changed) still verifies. An unstamped entry restored from Redis is private too. The seed is still recorded server-side (memory + private Redis). Do not serve a cash seed or emit `deckSeedRevealed` to a room without a new owner call. Pinned by tests/cashSeedsPrivate.test.ts. | 2026-04-22; 2026-10-24; 2026-12-22 |
| 7 | **Admin socket handlers MUST gate on the per-action .online admin decision BEFORE mutating state** — `const adminGate = await onlineAdminGate(auth); if (!auth \|\| !adminGate.allowed) { …'Access denied', code: adminGate.reason… }` (since 2026-11-26, hard rule 40; it was `await isUserAdmin(auth.userId)`, the local column). Client-side route hiding is UX, not security. | 2026-04-22 (amended 2026-11-26, ON-2) |
| 8 | **`package.json` + `package-lock.json` commit together.** Mismatched lockfile breaks Railway's `npm ci`. Pre-push: `npm ci --dry-run`. | 2026-04-22 |
| 9 | **Regression-guard tests in `tests/PokerTable.test.ts`** — every state-machine fix gets a test that reproduces the bad state and asserts the fix. Wired into CI. | Convention |
| 10 | **Every play-entry handler calls `assertPlayable(socket, '<event>')` FIRST** — before leaving a table, standing up an AI, a buy-in, a seat or a credit consume. No master id → `login_required`; suspended master id (master `GET /users/:id/play-status/internal`, cached 60s, FAIL-OPEN) → `player_suspended` with the owner's exact sentence. Guest `register` is refused (`guest_disabled`). Spectating is never gated; nothing is pushed to a suspended player unprompted. A NEW seat/registration handler must be gated and added to the `GATED` list in `tests/playGate.test.ts`, which scans `src/index.ts` for the ordering (2026-10-10: `returnToTournamentSeat`, S2, is on it). Logic: `src/auth/playGate.ts`. | 2026-10-07 (owner: 86'd player + guest play off) |
| 11 | **Every login handler registers with `loginTracker`; the seat restore is gated.** `oauthLogin` / `tokenLogin` / `authWithTicket` (the password `login` was removed 2026-10-11, AUTH-8) are registered via `trackLogin(socket, '<event>', async …)` and the waitlist auth bootstrap via `loginTracker.begin/release`, so a play tap racing a reconnect's login WAITS for it (bounded 6s, under poker-3d's 8s join watchdog) instead of getting `login_required`; disconnect calls `loginTracker.forget`. A NEW login path must do the same. Every reserved/orphan seat restore runs `refuseSeatRestoreIfBarred(...)` first (with `waitForLogin:false` — it runs inside the login), SKIPS its `playerSessions.set` on a non-null refusal, and sends the refusal AFTER `loginResult`. Suspended → seat stood up (`seat_restore_refused`); no account behind the session → seat HELD on its reservation, never destroyed (`seat_restore_held` — a retried oauthLogin can still claim it). Pinned by `tests/playGate.test.ts`. | 2026-10-07 (review: reconnect race + seat restore) |
| 12 | **Side features, tournament starts and live seats are gated too (2026-10-09).** `createStake` / `buyStake` / `placePredictionBet` / `placeSocialSideBet` / `redeemEntryCode` / `createPrivateTable` call `assertPlayable` first (listed in `GATED`); `buyStake` also refuses to pay a SUSPENDED seller ("Offer unavailable"), and EVERY `buyStakeResult` frame echoes the request's `offerId` (D3 — StakingMarketplace drops frames without one). Every free-chip tournament start goes through `screenAndStartTournament` (re-checks registrants, refunds + silently removes the suspended via `removeSuspendedRegistrants`, which re-reads each one from the LIVE field and refunds only on a real removal — `TournamentManager.unregisterPlayer` returns true ONLY when it removed a row, so a registrant who left during the screen's await is never refunded twice, D5); when those removals leave FEWER THAN 2 registrants the tournament is CANCELLED and the rest refunded through the one cancel-refund path (`cancelIfTooFewEligibleAfterScreen` + `refundCancelledTournamentEntrants`, shared with the stall sweep — S4) — never call `startTournamentGame` directly. A seated player found suspended is stood up at PokerTable `beforeHandStart` (before blinds: whole stack credited) from the CACHED play status only (`playStatusClient.peek` — the hand loop must never `await` the master); tournament seats are DISQUALIFIED first, ALL of a boundary's suspended entrants in ONE batch (`TournamentManager.disqualifyPlayers` flags every one before eliminating any — one at a time, the first elimination could finish the tournament and pay the next suspended player 1st place; S4) or the tournament can never finish; `payTournamentPrizes` gives a `disqualified` result no prize, no progression credit and no winner ticker. A main-seat stand-up then re-adds the socket as a SPECTATOR of that table (same steps as the `spectate` handler, including the P-g `detachSocketFromOtherTables` first — row 23) so the client does not freeze on a seated view. | 2026-10-09 (owner: "Fix all of it") |
| 13 | **Resume tokens + guest carry-over (2026-10-09, decisions D1/D2).** ONLY `authWithTicket` and the waitlist bootstrap (a session the bootstrap itself created) put a 12h `resumeToken` on their success `loginResult` (key DERIVED from JWT_SECRET, `src/auth/resumeToken.ts`) — NEVER `oauthLogin` / `tokenLogin` (OIDC has its own refresh flow), the password `login`, or an `is_admin` row (`resumeFieldsFor` takes `isAdmin`; `checkResumeRow` refuses `admin_row`). Claims carry `orig_iat` (the ORIGINAL ticket login, passed through every resume unchanged) and the session `phone`; exp slides 12h per resume but is clamped to orig_iat + 24h (S4 — `resumeExpiresAt` never promises more) and a resume is refused `resume_invalid` once now - orig_iat > 24h (`session_too_old`). The explicit Sign Out is the socket `revokeSignInTokens` (T2 — a DEDICATED event: the live HEAD 5ea0f80 deletes the session on `logout`, so a client must never emit `logout`; a server that lacks `revokeSignInTokens` ignores it, so no deploy/rollback order can lose chips); the old `logout` is kept, same body, for COMPATIBILITY ONLY — no poker-3d bundle has ever emitted it, and poker-3d locks that (`blocked a socket logout emit`, U7); `resumeSessions.signOut.legacyLogoutEvents` should stay 0. Both ONLY bump `users.token_version` (revokes resume + legacy tokens everywhere) EXCEPT for a claimable guest row (its legacy token is the carry-over proof), AWAITED, then ack `{success, revoked}` | `{success:false, code: not_signed_in|revoke_failed|rate_limited}` (`revokeSignInTokensForSocket`): ONE per socket per 5s across both events; a sign-in in flight on the socket is waited for (`loginTracker.waitFor`, `DEFAULT_LOGIN_WAIT_MS`) before `not_signed_in` (T3). They must NEVER delete `authSessions` or stand anyone up (S1: that made the following disconnect stand a seated player up without crediting his stack; the disconnect handler owns the teardown, pinned by `tests/logoutSeatTeardown.test.ts`). `adminKickPlayer` bumps the kicked row the same way BEFORE dropping sockets (S4). `resumeSession` sets the session exactly like the original (incl. `masterUserId`, `phone` from the token), is a `trackLogin` login, gates its seat restore like `oauthLogin`, and restores ONLY the reservation keyed by the LOCAL userId — never a display-name scan (names collide), never a VOLUNTARY tournament reservation (S2 P-b, row 23). `resume_invalid` = definitive; DB/maintenance/rate-limit failures keep their own codes so the client never drops a good token. `claimGuestProgress` (`src/auth/guestClaim.ts`) needs an ATTESTED master id; a guest row is a `GuestNNNN` username with NO master stamp AND `created_at` < `2026-10-09T16:00:00Z` (rows made later — e.g. `register` under the guest-play rollback flag, 50k starting chips — are never claimable); the guest token may be EXPIRED but must be correctly signed, carry the row's exact `token_version` AND a `username` claim equal to the row's; locks the guest row `FOR UPDATE` first; ONE carry-over per caller ACCOUNT (local id or master id, checked at peek and again with the caller row locked → `already_claimed_by_account`, S4); chips move ONLY through `authManager.deductChips` / `addChipsToUser` on the transaction client (never a client value), stars additively, level/xp by ratchet (xp clamped to its level), achievements unioned PLUS every level achievement the raise newly unlocks written as already earned (never re-paid: `lifetimeAchievementsUnlockedByLevel`); retires (never deletes) the guest row; afterwards the GUEST's in-memory entry re-hydrates (persistStars is a GREATEST write) but the CALLER's is MERGED (`applyCarriedProgress`) — never reloaded, which would drop progress ahead of the row and skip rewards while un-hydrated. `users.stats`/`achievements` are TEXT on prod — no jsonb operators in that SQL. | 2026-10-09 (owner: "Fix all of it"; decisions D1/D2) |
| 14 | **The client never writes anything that pays out (D4).** The socket `saveProgress` handler passes ONLY `stats.clientData` to `authManager.saveProgress` (`src/progression/clientProgressSave.ts` `sanitizeClientProgressSave`). A client `level` / `xp` / `achievements` / `chips` or any other `stats` key is dropped (first occurrence per socket logged `client_payout_fields_dropped`): a client level ratcheted `users.level` and the next hand paid every level achievement (~14M chips); a client xp walked the paying level-up loop; client stats keys are read back by `hydrateFromDB` as server counters, `activeBoosters`, `vipExpiresAt` and the identity stamp. Server paths (hand-complete, `commitLevelUpReward`, disconnect, shutdown) persist real progression. Pinned by `tests/clientProgressSave.test.ts`. | 2026-10-09 (pre-existing hole since b5476ea6, closed per decision D4) |
| 15 | **A reserved TOURNAMENT seat is never cashed out and never bare-stood-up (T1).** When a disconnected player's reservation ends — `tickReservedSeatHands` at `DISCONNECT_HANDS_LIMIT`, or the `SEAT_RESERVE_MS` timer in the disconnect handler — a CASH seat is credited to the wallet and stood up; a TOURNAMENT seat (`isTournamentReservation`: the reservation's `tournament` snapshot OR `tournamentTables`) is only audited `TOURNAMENT_STACK_NOT_CASHED` (`reserve_hand_limit` / `reserve_expiry`, `seatKept:true`) and stays in play, blinded out by the turn timer (row 23 P-i: check, a ≤ 1 BB pre-flop limp only when every seat in the hand is absent, else fold) until the hand-complete bust check eliminates it through TournamentManager. Crediting it minted tournament chips (never deducted from the wallet); a bare `standUp` left TournamentManager counting him alive, so the tournament could never finish. The snapshot exists because a table break deletes the id from `tournamentTables` (and the table 5s later) — the SIGTERM reserved-seat flush uses the same guard. Any NEW path that ends a reservation must do the same: decide "tournament?" by `isTournamentReservation(reserved)`, never by `tournamentTables.has(tableId)` alone; and ANY other "is this a tournament seat?" chip decision by `isTournamentTable(tableId)` (F2, 2026-10-10: a live tournament table OR one a rebalance broke — `brokenTournamentTables`, kept SEAT_RESERVE_MS + 1h; the disconnect snapshot itself, `handlePlayerLeave`, `creditSeatStackToWallet`, the guest pre-step, the SIGTERM flush, admin force-close, rebuy/moveSeat gates, the cash heartbeat; a broken table never deals again — `autoStartNextHand` returns, the socket `startHand` refuses it (`table_closed`, P5) and no cash buy-in can seat anyone on it (P5). Before F2 a player the rebalance did not move — it moved a session only via the REGISTRATION socket (P6 now moves every live session at the seat + the reservation; a session on a dying socket can still be left there) — who disconnected in the ≤5s window was reserved as CASH and the 6h expiry minted his stack; pinned by `tests/brokenTableWindow.test.ts`, whose wiring test fails on any new `tournamentTables.has(` chip decision) (U3 — the tick, the expiry, the SIGTERM flush, the guest carry-over pre-step, the seat-restore gate and `clearGhostSeatsForUser` step 2 all do; the seat-restore gate never stands a tournament reservation up at all, it leaves it to the hand-start gate). S2 (row 23): a voluntary leave's reservation is this same reservation, started past its hand limit and flagged `voluntary` (no sign-in restores it). After the hand limit the absent seat's turns use `ABSENT_TOURNAMENT_SEAT_TURN_MS` (3s) instead of the 30s clock (U4, `isAbsentTournamentSeatPastHandLimit` in `armTurnTimer`; a reconnect during it gets the rest of the 30s). Round 6 (row 23 P-j): so does a tournament seat whose session sits out (`tournamentSeatSitsOut` — dealt in, blinds posted live); sitting back in during it gets the rest of the 30s too. Pinned by `tests/logoutSeatTeardown.test.ts` (real disconnect handler + tick + bust check + TournamentManager; control shows the HEAD mint) and `tests/absentSeat.test.ts` (U2-U4). | 2026-10-09 (pre-existing since the reserve cash-outs were added) |
| 16 | **`createStake` failure frames carry STABLE codes (T4)** — `error {message, code}` with `stake_sign_in_required` / `stake_invalid_offer` / `stake_invalid_price` / `stake_create_failed` (CONTRACTS.md C5, locked in canonical-features.txt). poker-3d StakingMarketplace settles a pending sell on the code, never the text — change a code only together with the client. | 2026-10-09 |
| 17 | **A login never finishes on a dead socket (U1).** A login handler awaits (token check, DB, the master, the seat-restore gate); if its socket drops meanwhile, the `disconnect` handler has ALREADY run (finding nothing to reserve) and never runs again, so anything the login then does on that socket is never cleaned up — a restored seat was bound to the dead socket, its reservation AND cash-out timer consumed, the stack never cashed out. Every login (`resumeSession`, `oauthLogin`, `tokenLogin` both branches, `authWithTicket`; since F3 also the `joinWithWaitlistContext` auth bootstrap) calls `loginSocketGone(socket, via, stage, …)` after EACH await, before `authSessions.set` and before consuming a reservation, and returns on true; `refuseSeatRestoreIfBarred` returns right after its own await (`if (!socket.connected) return refusal;`) without touching any seat or reservation. A REAL reservation (timer + hand count) is never touched by the bail-out; only a SYNTHETIC one the login's own orphan scan built (`dropSyntheticReservationOf`). socket.io sets `connected=false` before emitting `disconnect`. A NEW login path, or a new await in one, must do the same — `tests/absentSeat.test.ts` scans every login handler: no session set / seat bound after an await without a check in between. (A LIVE socket another account's login took during those awaits is row 21's Q3 check, `loginSessionReplaced`.) `/api/health` `playGate.loginsAbandonedSocketGone`. | 2026-10-09 (review: resume finishing after disconnect; same pattern pre-existing in oauthLogin/tokenLogin) |
| 18 | **A suspended player's ABSENT tournament seat is disqualified at the hand-start gate (U2).** `standUpSuspendedSeatsBeforeDeal` screens, on a TOURNAMENT table, every occupied seat with no live socket behind it (reserved, past its reservation, post-restart orphan, stale session): identity from the TournamentManager entrant (`userId`), master id from the reservation's `masterUserId` snapshot, else `absentSeatMasterId` (row stats stamp, resolved in the BACKGROUND — the gate never awaits — and acted on at a later boundary). F4 (2026-10-10): a QUALIFIER entrant has NO local userId — he is identified by the master id his qualifier registration holds (`TournamentPlayer.masterUserId`, set by `startQualifierTournament` from `masterPlayerId`; else looked up in `qualifierTournaments`) via `absentEntrantIdentity`; his local id is the reservation holder at that seat or null. Before F4 he was skipped and a suspended qualifier entrant who was away got a qualifier result (`tests/handStartRebalance.test.ts`). It joins the same `disqualifyPlayers` batch as the live seats; `standUpAbsentTournamentSeat` stands it up ONLY if that disqualification succeeded, ends its reservation + timer, credits nothing (`suspended_absent_disqualified`), pushes nothing. Cash-table absent seats are still left to their reservation. | 2026-10-09 (T1 corollary: kept in play to the end, a player suspended while away could be paid) |
| 19 | **A hand is never started twice; a hand-start disqualification never leaves anyone seatless (F1).** The hand-start gate runs INSIDE `PokerTable.startNewHand`; its disqualifications eliminate entrants and (multi-table) trigger `handleTableRebalance`. That rebalance is HELD (`holdTournamentRebalance` / `tournamentRebalanceIsHeld` at the top of `handleTableRebalance`) until the boundary's suspended seats are stood up, then run by `releaseTournamentRebalance` before the deal; if it broke the starting table, `table.vetoHandStart('tournament_table_broken')` makes `startNewHand` return false before anything is reset or posted. `PokerTable.startNewHand` refuses a NESTED call on the same table (`start_new_hand_reentrant_refused`; FiveCardDraw/SevenStud overrides defer to it before resetting variant state); the rebalance restart loop skips `isStartingHand()` tables; the rebalance relocates stacks with `sitDown(…, allowBelowMin=true)` (tournament `minBuyIn` = the STARTING stack — short stacks were refused by every seat and left seatless). A NEW `beforeHandStart` listener must never start a hand itself. `/api/health` `tournamentSafety` (`reentrantStartsRefused` should stay 0). Pinned by `tests/handStartRebalance.test.ts` (real PokerTable + TournamentManager + gate + rebalance + event wiring; controls show the seatless player and the nested start). **P1 (2026-10-10):** `TournamentManager.checkRebalance(tid, freeSeatsOf)` breaks a table only when the other tables' free seats (index.ts `tournamentFreeSeats`: empty + BUSTED seats — eliminated, 0 chips, entrant out) hold every player it moves; ALWAYS call it through `planTournamentRebalance` (never bare). Busted seats are stood up just before reuse (`vacateBustedTournamentSeat` — the busted entrant's session/reservation/pending-removal pointers are dropped, he spectates); the placement is planned first and the break aborted if seats are missing (`breaksAbortedNoSeats`, should stay 0); a table is never broken MID-HAND (`tournamentBreaksAwaitingHandEnd`, run at its `autoStartNextHand`); a 0-chip pending bust is never moved (it was resurrected with its starting stack) — **Q1 (2026-10-10): the break WAITS for that table's bust check instead of skipping him.** The P1 skip assumed the rebalance runs from inside the broken table's OWN bust loop; ANOTHER table's bust (or the 5s sweep) could break a table while its `handleHandComplete` was still in its per-player DB awaits — the 0-chip entrant was not moved and, the table having left `tournamentTables`, never eliminated: the tournament could never finish. Now a break table holding an occupied, NOT eliminated, 0-chip seat of an entrant TournamentManager still counts alive (`pendingTournamentBustSeat`) is not at its hand boundary: the break is DEFERRED like a mid-hand one (`tournamentBreaksAwaitingHandEnd`, `tournamentSafety.breaksDeferredPendingBust`, log `rebalance_pending_bust_not_moved` with `outcome:'break_deferred'`), and re-run by that table's own bust check (`playerEliminated`), its `autoStartNextHand` and the 5s sweep (corrected by row 23 / S1: before S1 that `autoStartNextHand` still DEALT a break table with 5+ alive, and the socket `startHand` dealt regardless — S1 now holds every deal of a table whose bust check is pending) (`sweepTournamentRebalances` — now services EVERY tournament each tick, `continue` not `break`). Second lock: `handleHandComplete` resolves the tournament as `tournamentTables.get(tableId) ?? brokenTournamentTables.get(tableId)?.tournamentId` AFTER its awaits (a bust on a just-broken table is still eliminated, exactly once, with its eliminator; `bust_check_on_broken_table`), and each player's progress persistence there is isolated (try/catch) so the bust check always runs. **Q2:** every per-entrant seat lookup is his LIVE seat — `tournamentLiveSeatIndex` / `tournamentLiveSeatOf` (occupied, NOT eliminated, his playerId): the mover's `breakSeatIdx` (and so P6), the bounty credit (M2, 2026-10-10: read AFTER the elimination — a bust that breaks the eliminator's own table pays his NEW live seat), and placeability (a qualifier RE-ENTRY reuses the playerId and leaves the old busted seat occupied — a playerId-only lookup took the mover for a pending bust and stranded him; that dead seat now counts as free capacity). A qualifier re-entry whose socket has no session (its busted seat was vacated for a mover) gets one created (`reentrySessionsCreated`); a short table that cannot be broken DEALS when it has 4 or more alive (`autoStartNextHand` waits for a break only when `planTournamentRebalance` returns one) — **FIX 1 (owner 2026-11-25): while 2+ tables play, a table with fewer than 4 alive (present or away) is HELD at every deal path until the short-table fill brings it to 4 or a break takes it; the final table / single-table events play with any number** (see "Short tables (FIX 1)" below; never the P1 stall: the fill always exists, proof in the code comment). **P2:** the restart step (`restartWaitingTournamentTables`) never calls `startNewHand` on a HandComplete table — `scheduleAutoStart` instead (it runs inside a table's own `handResult` emit); `PokerTable` refuses `startNewHand` while a hand is completing (`_completingHand` around every `handResult`/`handHistory` emit — `start_new_hand_while_completing_refused`, `completingHandStartsRefused` should stay 0) and `determineWinners` reveals the commitment read BEFORE its listeners ran — the published seed is always the finished hand's. Every determineWinners — the base AND the Omaha / Stud HI-LO overrides — ends through `PokerTable.emitHandCompletion(results, handHistory|null)` (the hi-lo overrides emitted `handResult` themselves and never revealed their seed: no hi-lo hand could be verified on `/api/fairness`); a variant must never emit `handResult` itself. Pinned by `tests/rebalanceSafety.test.ts` (controls: seatless TA 6/TB 5, busted seats, stall, mid-hand pot loss, zombie stack, nested start, pre-P6 stuck session; Q1 e1 race with real awaits — pre-Q1 control strands b3 forever, (a) and (b) each fix it alone; Q2 e3 re-entry, dead-seat capacity, bounty to the live seat; hi-lo seed reveal; sweep starvation). | 2026-10-10 (review fin6: re-entrant start destroyed blinds, moved player seatless; fu review: capacity, busted seats, seed reveal; pe review: Q1/Q2) |
| 20 | **A buy-in never finishes on a dead socket (F3).** Every seat-buying handler calls `buyInSocketGone(socket, via, stage, refund?)` after EACH await and before it seats / registers / tops up; once the deduct has succeeded it passes `refund`, so a dropped socket gets the buy-in back EXACTLY ONCE through `addChipsToUser` (audited `socket_gone`) and nothing is seated (the `disconnect` already ran with no seat to reserve, and never runs again — before F3 the stack was seated on the dead socket and never cashed out). Covered: `joinTable` (+ `joinClubTable` / club challenges), `quickPlay`, `joinWithWaitlistContext`, `rebuy`, `quickHeadsUp`, `quickSpinGo`, `quickAllInOrFold`, `startCareerGame`, `joinAdditionalTable`, `joinByInviteCode`, `registerTournament`, the qualifier re-entry (chips + the credit refunded). A NEW buy-in path must do the same — `tests/buyInSocketGone.test.ts` drives every one of them on a dead socket (refunded once, not seated) and its wiring test fails on a deduct without a check before the next await. `/api/health` `playGate.buyInsAbandonedSocketGone`. **P3 (2026-10-10): a LIVE socket too** — each path passes the state it was priced against as `buyInSocketGone(…, refund?, expect)` (`userId`, `mainSession` — null for a join, the same object for a rebuy — `table`, and for a top-up the `seat` object); a change → refunded once (reason `user_changed` / `session_changed` / `table_gone` / `seat_gone`), nothing seated, the socket answered (`buy_in_cancelled`). A NEW buy-in path passes its expectation too (the wiring test checks every deduct). `playGate.buyInsAbandonedStateChanged`. | 2026-10-10 (review fin6, pre-existing since the buy-in deducts; fu review: rebuy lost the top-up on a live socket) |
| 21 | **A login never inherits another account's seat (P4).** Every handler that sets `authSessions` for a socket (`login`, `register`, `oauthLogin`, `tokenLogin` ×2, `authWithTicket`, `resumeSession`, the waitlist bootstrap) calls `releaseSocketForAccountSwitch(socket, nextUserId, via)` immediately before the set (nothing awaited between): a DIFFERENT previous account's main seat is reserved for it (`reserveSeatForDeparture` — the disconnect handler's own reservation code, extracted, so cash → credited to that account at expiry, tournament → T1), its extra-table seats cashed out to it (`cashOutAdditionalSeatsOnDeparture`), an unreservable session left normally, an account-less seat stood up with no credit (S2: an account-less LIVE TOURNAMENT seat is kept in play, absent, instead — never adopted either). `joinWithWaitlistContext` refuses `account_mismatch` when the socket's existing session is not provably the ticket's master account, and its bootstrap never overwrites a session that landed during its awaits. A NEW login path must call the release before its `authSessions.set` (absentSeat.test wiring counts them). `playGate.accountSwitches`, `playGate.waitlistAccountMismatches`. **Q3 (2026-10-10) — a login can be OVERTAKEN on a live socket.** Every login that restores a seat (`oauthLogin`, `tokenLogin` both branches, `resumeSession`) keeps the session object it set (`authSessions.get(socket.id)!` right after the set) and passes it to the seat-restore gate (`refuseSeatRestoreIfBarred(…, mine)` acts on nothing once overtaken); right after the gate (after its `loginSocketGone` check) it calls `loginSessionReplaced(socket, mine, …)`: if ANOTHER account's login took the socket meanwhile (`socketSessionOvertaken` — a newer session of the SAME local user is not an overtake), the login stops: no seat restored, no `reconnectedToTable`, no `loginResult`, a REAL reservation + its timer left intact (cash: credited to its owner once at expiry), a SYNTHETIC one dropped, the other account's session untouched (`playGate.loginsAbandonedSessionReplaced`). Before Q3 the overtaken login restored its seat under the other account and every later cash-out credited that account. A NEW await between a login's `authSessions.set` and its restore needs both checks. The post-restart orphan-seat scans (oauthLogin by display NAME, tokenLogin by playerId) skip a seat RESERVED for another account (`seatReservedByOtherAccount` — ticket names collide) and never scan a TOURNAMENT table at all (`isTournamentTable`, pe3 minor — a name is not an account; a tournament seat comes back only by its reservation or by account, row 23). Tournament starts (`startTournamentGame`, `startQualifierTournament`) bind a registrant's seat only to a socket still signed in as HIM (`bindRegistrantSocket`: local userId, or a qualifier entrant's master id; else his own other live seat-less socket; else none — the seat is dealt in absent; `TournamentPlayer.socketId` follows, `''` = none; `tournamentSafety.registrantSockets`; M5: such an absent seat is found by every seat-restoring sign-in BY ACCOUNT — never one he left voluntarily, P-b — row 23). **M3:** the release also moves the previous account's tournament records off the socket (`detachTournamentEntrantSockets` — his own other live socket, else `''`), and the bust check tells an elimination only to a socket signed in as that entrant (`tournamentEntrantSocket`; P-e': made a spectator only if that socket holds the player session AT that table — read before the elimination — and none at another table; an away entrant's socket only gets the plain `playerEliminated` notice — round 6: ONE notice, the room's copy skips it — row 23). | 2026-10-10 (fu review: shared-browser deep-link race credited A's stack to B / charged B for A's link; pe review: Q3 + minors) |
| 22 | **A cash buy-in never lands on a tournament table (P5).** `joinTable` (+ clubs), `joinAdditionalTable`, `joinByInviteCode` refuse `isTournamentTable(tableId)` before any side effect (`refuseCashJoinAtTournamentTable`, code `tournament_table`); `quickPlay` and the waitlist deep link filter tournament tables out of their candidates (`getTableList` still lists them — spectating). Every cash-out path treats such a seat as a tournament seat, so the buy-in was never returned. `playGate.cashJoinsRefusedAtTournamentTable`. | 2026-10-10 (fin7 open issue #1) |
| 23 | **A tournament table never deals before the LAST hand's bust check has run, and a bust check never takes a seat that is in a hand in progress; a leave never stands a live tournament seat up (S1/S2, 2026-10-10; V1 + the S2 protocol P-a..P-l, pe3, amended after pe4 — round 5: P-c', P-e', P-g, P-h, the P-f away gap — and SIMPLIFIED after pe5 — round 6: P-c'', P-h', P-i, P-j, P-k, P-l, the dead-seat detach, one elimination notice).** S1/V1: `handleHandComplete` CAPTURES its bust check synchronously (`captureTournamentBustCheck`, before its first await) and registers it as PENDING for EVERY completed tournament hand — a no-bust hand too (V1 a: before, only a hand that left a 0-chip seat was pending, so a no-bust hand's check ran during the NEXT, already dealt hand) — and runs it after its awaits (`runTournamentBustCheck`, then `rekickTournamentDealAfterBustCheck`); `autoStartNextHand` holds a tournament table's deal while ANY capture is pending or a 0-chip entrant still alive sits there (`tournamentDealWaitsForBustCheck` → `holdTournamentDealForBustCheck`; a capture older than `TOURNAMENT_BUST_CHECK_STALE_MS` (20s) is run by the guard, an uncovered bust is checked there, a THROWING handler's capture is run by the `handResult` listener's `.catch` — `runPendingTournamentBustChecks`); the socket `startHand` on a LIVE tournament table is `autoStartNextHand` at a hand end and otherwise deals only when `tournamentDealHoldReason` is null (`tournament_hand_held`). V1 b: a bust check (any capture, the stale / uncovered runs) settles its capture's `bustedThisHand` (credited to that hand's pot winners) plus leftovers, and NEVER a seat with chips invested in a hand IN PROGRESS (`inHandInProgress` — an all-in of the next hand; that hand's own capture settles him). Second lock: it also eliminates a 0-chip seat PokerTable already flagged while the entrant is alive with no other live seat (`bust_check_leftover_eliminated`). NEVER add a tournament deal path that skips these. **P-l** (round 6, pe5 nit): the per-player DB writes `handleHandComplete` awaits before the check (`mergeUserStats` → `saveProgress` → `tickScratchProgress`) run SERIALLY, one player at a time — the loop is the same as at HEAD 4666417 (round 5 fanned them out in parallel, which asked the 10-connection pool for one connection per human at once on every table, cash included; reverted — do not fan them out again); the check still runs only after ALL of them — never move it ahead of the writes (S1 / Q1 / V1 rely on that order). M1: a break mover with no LIVE seat is never seated (`settleTournamentEntrantWithoutLiveSeat`, `TOURNAMENT_ENTRANT_ELIMINATED_NO_LIVE_SEAT`). S2 — THE PROTOCOL (poker-3d implements the same names; CONTRACTS C5; the header comment above `tournamentSeatKeep` lists P-a..P-k): **P-a** `handlePlayerLeave(socket, kind)` asks `keepTournamentSeatOnLeave` FIRST; a live entrant's seat stays in play, absent (reserved like a disconnect's T1 reservation but past its hand limit → short clock; an existing reservation of ANOTHER seat is never overwritten). The socket's session ends FIRST — `socket.leave(room)`, session deleted, delta baseline dropped — BEFORE the keep's fold / broadcast, so the leaving socket gets NO further gameState for that table. kind `'voluntary'` (default: `leaveTable`, and joinTable / quickPlay / joinWithWaitlistContext / spectate / quickHeadsUp / quickSpinGo / quickAllInOrFold / startCareerGame leaving first; round 5: `joinByInviteCode` — it used to OVERWRITE the session, the seat left absent with no reservation / mark / notice — and `spectateTournament`, a LIVE seat only): reservation `voluntary: true` + `voluntarilyAbsentTournamentEntrants` (by entrant — survives a move and the reservation's end; ended by a return; pruned on read and by the 5s sweep once the entrant is out / the tournament over; MEMORY ONLY — after a restart every absent seat is non-voluntary again and is auto-restored by account), audit `TOURNAMENT_STACK_NOT_CASHED` reason `voluntary_leave_seat_kept`, `tournamentSeatKept {tournamentId, tableId, seatIndex, tournamentName, chips}` to the socket (signed-in sockets only) with the seat's position AFTER the keep (`tournamentSeatLocationNow`; round 5: the keep's fold can end the hand and its bust check break the table synchronously — V4 skips a socket inside its own keep (`keepingTournamentSeatOnLeave`) and the keep tells it the FINAL seat once; nothing if the seat is no longer in play). kind `'kept'` (a suspended — or, P-k, banned — own seat at a re-login, a hand-start stand-up whose DQ failed, an account switch, the disconnect fall-through, every admin kick / IP-ban leave — after its DQ, or a kick that does not target this seat's tournament): kept the same, unflagged, untold (`leave_seat_kept_absent`). **P-b** no sign-in (oauthLogin, tokenLogin ×2, resumeSession, authWithTicket, the waitlist bootstrap) ever restores a VOLUNTARY seat: the reservation paths skip `reserved.voluntary` (left intact), `refuseSeatRestoreIfBarred` does not count it, `restoreAbsentTournamentSeat` (by account) excludes it; after the normal answer (`loginResult`, then any C5 refusal frame; the waitlist bootstrap: after its successful seat) `tellKeptTournamentSeats` sends `tournamentSeatKept` per voluntary seat (current table/seat; only while the socket is still signed in as that account; try/catch — never breaks a login; authWithTicket: `'all'` — a disconnect's absent seat too; secondary `skipSeatRecovery` sockets: nothing). A DISCONNECT's reservation keeps its auto-restore and every reservation-path `reconnectedToTable` carries `tournamentId` (`reconnectTournamentFields`). The display-name orphan scan (oauthLogin) and the playerId scan (tokenLogin) skip tournament tables. A sign-in NEVER takes a seat another LIVE socket plays — not even one of the same account (only a Return does, P-c''); a locally banned account's restore is refused `player_suspended` (P-k). **P-c** `returnToTournamentSeat [{tournamentId?}] [ack]` (gated — `assertPlayable` first, then `bannedAccountRefusal` (P-k: a locally BANNED account → `player_suspended`, fails open on a DB error), GATED list) is the only way back to a voluntary seat: ack AND `returnToTournamentResult` (same object) — success `{success:true, tournamentId, tableId, seatIndex}`, emitted AFTER `reconnectedToTable {tableId, seatIndex, tournamentId}` + a full gameState (+ the table broadcast); failure `{success:false, code, error}`, code ∈ `player_suspended` / `login_required` / `not_signed_in` / `already_seated` (a live seat at ANOTHER table, main or extra — authoritative) / `session_changed` (another account signed in during the gate or the ban check) / `no_tournament_seat`; a tap for the seat the socket already holds is success again (`returnAlreadyThere`) — a repeated Return is idempotent; a session on a dead seat is cleared first (the restore's P-g detach ends any spectating); a socket that dropped during the gate is never answered and binds nothing (P-c' server half: the reconnect's sign-in re-announces the voluntary seat and poker-3d's one retry restores it). **P-c''** (round 6 — LATEST CONNECTION WINS; replaces round 5's `held_elsewhere` / `seatHeldElsewhere` refusal, pe5 X1: a Return processed on a connection that then died locked the new connection out and the client dropped the seat): `absentTournamentSeatsOf(…, {takeOver:true})` (the Return only) also finds a seat played by live sockets of the SAME account (`heldBy` — another tab or device, or his own stale connection the server still counts as connected, up to ~65s) and `restoreAbsentTournamentSeat(…, 'any', true)` moves it to the asking socket like a reconnect restore: each old socket's session ends (seated slot released, delta baseline dropped), it leaves the table room and gets `tournamentSeatTakenOver {tournamentId, tableId, seatIndex}` (`returnTakeOvers`, log `tournament_seat_taken_over`); a seat any OTHER account's live socket plays is never taken; never answer "held elsewhere" again. A `no_tournament_seat` for a NAMED tournament (`returnNoSeatAnswer` ← `tournamentEntryOutcomeOfAccount(auth, tournamentId)`) echoes `tournamentId` and adds ONE of `tournamentFinished:true` + `position` (the tournament ended — TournamentManager, else `finishedTournamentRecords`; `returnAfterFinish`) or `eliminated:true` + `position` (out of a running one) — additive, the code unchanged; a Return with no tournamentId never guesses. **P-d** every full gameState carries `isTournament` + `tournamentId` (`false` / `null` on a cash table — always present so a delta clears them; `tournamentIdOfTable`). **P-e / P-e'** the bust check reads, BEFORE the elimination (its rebalance may vacate the busted seat for a mover and drop that session), the entrant's socket (`tournamentEntrantSocket`) and whether its MAIN session is at THIS table (`bustSidPlaysHere`); only that socket, and only if it holds no player session (main or extra-table) at another table (`socketHoldsPlayerSessionElsewhere`), is made a spectator / told `eliminatedToSpectator` (after `detachSocketFromOtherTables`; a broken table → one of the tournament's live tables). An AWAY entrant's socket (no session at that table — the lobby, watching another table, about to start a quick game) is NEVER made a spectator and NEVER joined to that table's room (`eliminationsToAwaySocket`; seated elsewhere: `eliminationsToSocketSeatedElsewhere`) — pe4 W2: round 4 made a lobby socket a spectator and re-joined it to the room, and its next quick game / invite seat got that table's frames interleaved. Every live socket of his except the one switched to spectator — one in that table's room included (round 5: the room broadcast carries no tournamentId, so it could never end his away seat) — gets the plain notice `playerEliminated {tournamentId, playerId, playerName, position}` (`noticeTournamentEliminationToEntrant`). Round 6 (pe5 nit — ONE notice per socket): those sockets are decided BEFORE the elimination together with the switch (`tournamentEliminationNoticeSockets`) and held in `eliminationDirectNotice` while `eliminatePlayer` runs; the table-room `playerEliminated` broadcasts of that elimination (single-table and multi-table event handlers) skip them (`roomEliminationNoticeExcept` → `.except(…)`) — round 5 gave an away entrant watching his own table the room's generic copy too (two toasts); the switched socket still gets the room copy. **P-g** one socket, one table view (round 5): every path that seats a socket or makes it a spectator at X calls `detachSocketFromOtherTables(socket, X|null, 'seat'|'spectate', via)` BEFORE it binds the session / spectator view — it ends the socket's spectating of every other table (`'seat'`: X too), leaves every other `table:*` room except its main and extra-table seats' tables, drops the delta baseline when anything was detached (log `table_view_detached`, `tableViewDetaches {calls, spectatorViewsEnded, roomsLeft, deadSeatSessionsEnded}`). Round 6 (pe5 X5): a main session on a DEAD tournament seat (eliminated, stood up, or its table gone) at another table than X is ended there too (session, seated slot, room — `deadSeatSessionsEnded`, log field `deadSeatSessionEnded`; the seat itself untouched): `broadcastGameState` sends player-view frames to every session at a table whatever its rooms, so a busted player's `spectateNextTable` / spectate / Watch Live interleaved two tables' frames; a dead-seat session at the SAME table he then watches stays (open). Callers: joinTable / quickPlay / joinWithWaitlistContext / joinByInviteCode (before the buy-in and again at the commit), quickHeadsUp / quickSpinGo / quickAllInOrFold / startCareerGame, joinAdditionalTable, spectate / spectateTournament / spectateNextTable, returnToTournamentSeat (seat already held), restoreAbsentTournamentSeat (Return + every by-account restore), the four reservation restores (oauthLogin, tokenLogin ×2, resumeSession), startTournamentGame / startQualifierTournament / the multi-table start, the qualifier re-entry, the hand-start suspension stand-up, the bust switch, a vacated busted seat (a holder already watching ANOTHER table keeps it and only leaves this room). The old spectator-only scrubs (and the Return's own) are gone. NEVER add a seat / spectate path without it (rebalanceSafety wiring test). Not covered: voice rooms (`voice_<tableId>`). **P-h / P-h'** `tournamentFinished` goes to the table rooms UNCHANGED — except a QUALIFIER (R2 C3, 2026-10-11): one frame PER SOCKET in those rooms, the same `data` plus `isQualifier`, `qualifierId`, `seatsForTop` and that socket's own `myResult {place, wonSeat} | null` (a qualifier pays seats, not chips — never broadcast one shared frame for it); `emitTournamentFinishedToEntrants` then sends every live socket signed in as an entrant (local userId; a qualifier entrant by master id) that is in none of them its OWN event `tournamentFinishedForEntrant {tournamentId, position, prize?, tournamentName}` (P-h', round 6: `prize` = his payout, only when > 0; `tournamentName` = the tournament's name, else 'Tournament') — never a second `tournamentFinished` (round 5's copy made a client draw its full-screen result overlay over a cash table; older clients ignore the new name) (`tournamentFinishedNotices {roomBroadcasts, entrantSockets}`); the result is kept per entrant in memory for a late Return (`finishedTournamentRecords` — now with `prize` —, 6h, ≤500 tournaments, pruned by the 5s sweep — TournamentManager drops a template tournament 10s after it ends). **P-i** (round 6; replaces round 5's unbounded all-absent call, pe5 X2: a shove followed by Back to Lobby called the other absent stack all-in): `autoActForSeat` is the ONLY auto-action — the turn-timer timeout, the 500ms orphan auto-act and a `sitOut` / `playerAFK` on his own turn at a tournament table: CHECK when nothing is owed; CALL only when `absentTournamentSeatMayLimp` allows (tournament table, PRE-FLOP, `currentBetToMatch ≤ bigBlind` — never a raise, even the 1 BB a big blind owes facing a min-raise —, ≤ 1 BB to call, chips left behind — never all-in by a call —, and every seat still in the hand absent: no AI, no `seatHasPlayingSession`); else FOLD (a refused call folds). Cash tables: check-or-fold. An all-absent hand limps / checks down to showdown, so the blinds still bust someone. `allAbsentAutoCalls` counts the limps (log `all_absent_hand_auto_call`). Never add an auto-action that bypasses `autoActForSeat`. **P-j** (round 6; pe5 X3, pre-existing): on a TOURNAMENT table `syncSitOutToTable` gives the engine NO sitting-out seat (`setSittingOutSeats([])`) — a sitting-out or away seat is dealt in and posts its blinds / antes live (no dead-blind debt; `sitOutTracker` still records the player's Sit Out); a seat whose session sits out is ABSENT (`tournamentSeatSitsOut` → the 3s short clock, acted per P-i; sitting back in gets the rest of the normal clock); cash tables unchanged. Before, a sitting-out seat was never dealt or blinded: a heads-up with one never dealt again (Back to Lobby while sitting out made it permanent). Street re-arm (round 6, beyond the listed surface; also a HEAD gap): `armTurnTimer` re-arms on a new STREET too (`turnStartedPhaseMap`) — heads-up the big blind acts last pre-flop and first on the flop and was never re-armed (absent: the 20-35s wedge watchdog; present: the rest of his pre-flop clock); every table, cash too. **V4** a rebalance moving an ABSENT seat (`moveTournamentSeatPointers` — the reservation and its `voluntary` flag move with it) sends an updated `tournamentSeatKept` (new table/seat) to his live sockets that do not play it, except a socket inside its own keep (`noteAbsentTournamentSeatMoved`; never `playerMoved`, which still goes only to sessions at the old seat). **P-f / P-k** seated: `leaveTournamentSeatOnAdminRemoval(socket, via, actor, onlyTournamentId?)` disqualifies a LIVE tournament seat the removal TARGETS first (`disqualifyPlayer`, no eliminator / prize, audit `TOURNAMENT_ENTRANT_DISQUALIFIED_BY_ADMIN` `credited: 0`, rebalance held until the seat is gone), then the normal leave (`'kept'`) stands it up — at the hand's end if his chips are in a live pot — never cashed; a seat not disqualified (DQ failed, or not targeted — P-k) is kept absent, unflagged (never a live entrant stood up). Away (round 5, the P-f gap — an AWAY entrant was disqualified nowhere and could sign in and Return): `disqualifyAwayTournamentEntriesOnAdminRemoval` — the account (`adminRemovalTargetAccount` — local userId + master id from one of his live sockets' sessions, else his row's stats stamp) is read BEFORE his sockets are dropped and the pass runs AFTER the socket loop; each: rebalance held, `disqualifyPlayer` (no prize), audit `{away:true, credited:0}`, then `standUpAdminDisqualifiedAbsentSeat` (reservation + timer, gone sockets' sessions, sit-out, dead-blind debt, voluntary mark end; folded and left for the hand's end if his chips are in a live pot — `processPendingSeatRemovals` never credits a tournament table — else stood up now, `TOURNAMENT_STACK_NOT_CASHED` `<via>_away_disqualified`), never credited. Scope — **P-k** (round 6, pe5 X4: round 5's dashboard kick disqualified EVERY away entry, even for a kick from a cash table): KICK `target` = the request's `tournamentId`, else the tournament of its `tableId` (a cash table → none), else (the dashboard sends only `{userId}`) each kicked socket's MAIN seat's table — no target: that socket's own live tournament seat only, NO away pass (a kick while he is away disqualifies nothing); a named tournament: that tournament's seat + his away entry in it; a named cash table: nothing (a tournament seat on the socket is kept absent). IP-BAN: each of his sockets' live main tournament seat + EVERY away entry. `banUser`: reads the account first, disqualifies EVERY away entry (`via:'admin_ban'`), audits `BAN_USER {targetUserId, awayTournamentEntriesDisqualified}`, then AWAITS the ban write; `userBanned` unchanged; it still never kicks. `bannedAccountRefusal` (`isUserBanned`, logs `banned_account_refused` / `ban_check_failed_open`) refuses the Return and the seat-restore gate (`refuseSeatRestoreIfBarred`: oauthLogin, tokenLogin ×2, resumeSession) with `player_suspended` (cash stood up and credited, tournament kept absent, never credited; fails open). `awayTournamentEntriesDisqualified` on `adminKickResult` / `adminIPBanResult` (+ the `ADMIN_IP_BAN` and `BAN_USER` audit rows — not `ADMIN_KICK`, written before the passes), `adminRemovalsAwayDisqualified`. Waitlist buy-in cancellation: `cancelCode: 'buy_in_cancelled'` on `error` + `loginResult` (`WAITLIST_BUY_IN_CANCEL_CODE`; `failLogin` `extra`). `/api/health` `tournamentSafety` (`dealsHeldForBustCheck`, `bustChecksRunLate`, `bustLeftoversEliminated`, `clientHandStartsRouted`, `moversWithoutLiveSeat`, `entrantSocketsDetached`, `eliminationsToSocketSeatedElsewhere`, `eliminationsToAwaySocket`, `absentSeatsMovedNotified`, `adminRemovalsDisqualified`, `adminRemovalsAwayDisqualified`, `allAbsentAutoCalls` (P-i limps), `tableViewDetaches` {calls, spectatorViewsEnded, roomsLeft, deadSeatSessionsEnded}, `tournamentFinishedNotices` {roomBroadcasts, entrantSockets}, `seatsKeptOnLeave` {kept, keptVoluntary, keptUnreserved, returned, returnRefused, signInNotices, returnAlreadyThere, returnAfterFinish, returnTakeOvers}). Still open: a reservation-path restore sets the session playerId to `user_<id>` and overwrites a live seat the socket still holds elsewhere; `startTournamentGame` and the qualifier re-entry can overwrite an existing same-account session; `banUser` never kicks (a banned player seated live keeps playing; his kept seat is then refused at every restore but NOT disqualified — the hand-start gate screens only the master suspension); the local ban is checked only in joinTable, the Return and the sign-in seat restores (not quick games, the waitlist, registration); a busted player watching his OWN former table keeps that table's dead-seat session (one table's frames); voice rooms (`voice_<tableId>`) are outside P-g. Pinned by `tests/rebalanceSafety.test.ts` (S1, V1 E1/E1c + controls, P-l serial writes + a no-fan-out wiring check, S2, P-a ordering and the final-seat-only keep, P-e/V2 and P-e' (lobby, watching another table, watching his own table — one notice via `.except` —, the seat's player read before the elimination, W2 end to end with a real quickHeadsUp), P-g (detach rules, the X5 dead-seat detach via spectateNextTable, by-account restore, vacated seat, invite join, wiring), P-h / P-h', P-c'' (two-tab ping-pong, idempotent repeat, X1 stale connection, another account's seat never taken, sign-ins never take a played seat), V4, P-c, P-b tell, P-f + the away gap + P-k (dashboard kick while away, a kick naming a cash table, banUser's away pass + refused Return), P-d, M1-M4 — each with a control), `tests/absentSeat.test.ts` (P-b per sign-in, disconnect restore + tournamentId, orphan-scan skip, P-i (all-absent limps to showdown, X2 shove-then-leave folds, never all-in, never a raise, a present player → fold, auto-action wiring) + controls, the P-k ban refusal on Return and on sign-in restores (cash + tournament) + controls, P-c' server side: a Return lost with its transport, the re-announce and one re-sent Return), `tests/tournamentSitOut.test.ts` (P-j dealt in + live blinds with the X3 control, Back to Lobby while sitting out, cash unchanged, the short clock, sitting back in, the street re-arm with its HEAD control, Sit Out on his own turn) and `tests/buyInSocketGone.test.ts` (cancelCode). | 2026-10-10 (pe2 review: zombie entrant after an early deal; seat stood up on Back to Lobby. pe3 review: a no-bust hand's late check eliminated a next-hand all-in mid-hand; the two S2 halves spoke different protocols; owner "fix all". pe4 review: an away entrant busted in the lobby was made a spectator and his next quick game / invite seat got that table's frames; a Return whose ack was lost ended in "may have ended"; an away entrant was never told the tournament finished nor disqualified by a kick / IP-ban; all-absent hands never resolved; a leave that broke the table told the OLD seat last. pe5 review: a Return whose answer was lost ended in a false "taken back in another tab" and lost its button (X1); the all-absent call put an away player all-in against a shove (X2); a sitting-out finalist froze the tournament (X3); a dashboard kick disqualified unrelated away entries (X4); a busted spectator got two tables' frames (X5); two elimination toasts; banUser left away entries playable; owner "fix all — simplify") |
| 24 | **The wedge watchdog never acts on a turn whose own clock is live; a disconnect fold hands the turn on; `saveProgress` stays TEXT-safe (2026-10-10 hotfix).** The 15s watchdog identifies a TURN the way `armTurnTimer` records it (hand + street + seat + `turnStartedAt` = `turnKey`); `seatSince` resets on every new turn and the pot/phase fingerprint includes the hand number. While THIS turn's `turnTimers` entry is armed and younger than that turn's full clock + `WEDGE_TURN_GRACE_MS` (the entry's `fullMs`: 20 s at a tournament table = 35 s, else 30 s = 45 s; rule 57), it acts only on a real oscillation: the SAME seat starting a second turn while no chips / street / hand moved (`sameSeatNewTurn`, which no legal betting round produces). A missing or dead clock is still recovered (30-60s into the turn). Before, it knew only the sampled seat INDEX: three samples landing on the lone human's turns across streets / hands read "stuck 30000ms" and folded or checked him 0.1-12s into a fresh turn (~9-11% of the turns of a player who acts in 3-12s; live hands 223 / 233 / 244 on 090a0e6e; ~235 fires/hour on 15 tables, all-bot tables included). Never act for a seat on a sampled seat index alone. `reserveSeatForDeparture` calls `scheduleAIAction` after its on-the-clock fold (the next bot sat ~30s). `users.stats` is TEXT on prod: `saveProgress` reads it as `COALESCE(NULLIF(stats::text, '')::jsonb, '{}'::jsonb)` before the jsonb merge (no trailing `::text`: the assignment cast covers a TEXT column, and it stays correct under jsonb); the old `COALESCE(stats, '{}'::jsonb)` failed the WHOLE UPDATE (42804, level / xp / achievements included) on every save since 89ac65e. Pinned by `tests/watchdogTurnAware.test.ts` (real `armTurnTimer` + watchdog source on the real PokerTable: A / A2 a present human is never acted for, B an AFK seat is acted for by the turn timer at exactly its full clock only (30000ms at a cash table), C an all-bot table never fires, D a dead clock is still recovered, E an oscillation is still caught); both locked in canonical-features.txt. | 2026-10-10 (owner: "it is auto folding me without me hitting anything") |
| 25 | **One person, one local row.** A master account resolves to exactly ONE `users` row on EVERY sign-in path: `findLocalUserByMasterId` (src/auth/accountMerge.ts — TEXT-safe `pg_input_is_valid` read of `stats.masterUserId`, skips merged tombstones) runs FIRST in `upsertOidcLocalUser` (oauthLogin / tokenLogin), `authWithTicket` 3a and the waitlist bootstrap; a master with no row yet gets one from `createOrAdoptMasterRow` (src/auth/masterRow.ts, 2026-10-11 AUTH-1 — see row 27: a NEW `m:<master id>` row, or an unowned row only with a master-attested phone; the old key upsert, which adopted the admin seed by name, is gone). NEVER key a sign-in on the display name or slug again, and never read `stats->>...` directly (stats is TEXT in prod — it ERRORS). The one-time boot merge (`merge_split_master_accounts_2026_10_10`) folded 114 masters / 240 rows into one survivor each: balances SUMMED (group totals asserted), level max, achievements unioned, child rows re-pointed (collisions archived in `merged_rows_archive`), the rest became TOMBSTONES (banned, renamed `merged-<id>-<orig>`, `stats.mergedInto`, token_version+1, never deleted; record in `account_merges`). The `redirect_merged_account_credit` trigger moves any later chips / stars / scratch CREDIT on a tombstone to its survivor (`merged_account_redirects`). Sign-ins wait on the identity gate (trackLogin + waitlist) until the boot ops finish; the ops start 45s after boot + a pg_stat_activity wait because **Railway starts the new container ~7s BEFORE it SIGTERMs the old one** — a boot-time data op is NOT after the old instance's flush. Goodwill `goodwill_50k_progress_save_bug_2026_10_10`: 50,000 chips once per PERSON (= master account; unlinked/GuestNNNN rows excluded — the guest carry-over would double it) who played since 2026-06-19. **Review fixes (2026-10-10, both reviewers):** a master lookup that cannot be answered THROWS `MasterLookupError` (retried twice) and the sign-in is refused — it never falls through to the key INSERT (that recreated split rows); resolution of one master is serialized (`withMasterLock` — a Play Online tap sends oauthLogin + authWithTicket together); the ~90ms bcrypt runs only for a real INSERT; the gate releases with 0-3s jitter and skips sockets that dropped while waiting; identity stamps are atomic `mergeUserStats` patches; the merge pre-marks every achievement the merged state satisfies and the one-time `achievement_backfill_2026_10_10` does the same for every row (the 06-19..10-10 save bug paid rewards without storing the ids: without it ~1.06M chips + 8.6k stars are re-paid, with it 0 — measured with the real ProgressionManager), merged hand history beyond the newest 100 is archived, `partial`/`error` merges retry up to 3 boots, DB sessions carry `application_name` `poker-server:<deployment>` so the old container is detected. Pinned by tests/accountMerge.test.ts; rehearsed on a restored prod copy. `/api/health` `accountMerge`. | 2026-10-10 (owner: "Merge and yes" — Play Online vs normal sign-in landed on different rows) |
| 26 | **Tournament seat polish (round 7, Z1-Z7).** Z1: the `disconnect` handler re-checks `playerSessions.get(socket.id) === session` after its saveProgress await — a seat Returned / restored meanwhile is never reserved or acted for (`disconnect_session_replaced_during_save`). Z2: a bust notice carries the BUSTED entrant's own `finishPosition` (the final bust told the runner-up "1st"). Z3: the absent limp ceiling is `PokerTable.handBigBlind` (captured at hand start; a mid-hand level-up no longer widens it). Z4: Return takes over a seat another tab plays ONLY for a named tournamentId. Z5: `banUser` disqualifies a tournament seat his live socket plays too (as IP-ban). Z6: a leave / disconnect ON his turn CHECKS when a check is free, else folds (cash + tournament). Also (superseded 2026-10-11: the password `login` and `syncMasterUser` are removed, AUTH-8): every sign-in path is master-first now. **Review fixes:** the disconnect re-validates after its save await (session still its own, same live table not broken, seat still his, and NO other socket's session plays it — `otherSessionHoldsSeat`); tokenLogin's orphan-seat scan skips seats a live session plays (two sessions on one seat let the old socket's disconnect fold the new socket's live hand); departures never act in a draw phase; a tournament leave sets `handsRemaining:0` BEFORE acting (short absent clock on the very next turn); an empty Return `tournamentId` is none. | 2026-10-10 (pe6 review + merge review leftovers) |
| 27 | **Identity, crash safety and seat identity (.online R1, 2026-10-11).** (a) **AUTH-1:** a sign-in finds its local row by MASTER ID only (`findLocalUserByMasterId`, under `withMasterLock`); a master with no row gets one from `createOrAdoptMasterRow` (src/auth/masterRow.ts): an existing UNOWNED row only with real proof — a master-attested phone (a signed phone claim / the master's own /me record) equal to the row's phone-number username, never an is_admin, GuestNNNN or tombstone row, atomic (`FOR UPDATE`) — else a NEW row under `m:<master id>` (`ON CONFLICT DO NOTHING`, re-read by master id, suffix on a foreign key holder). NEVER upsert or look up a row by a display name, slug or unattested phone again (the old `ON CONFLICT (LOWER(username)) DO UPDATE` handed renamed attackers the is_admin admin seed). `users.username` is not a display value (phone / slug / `m:<id>`): show `display_name`. The warn/enforce guard and `ONLINE_IDENTITY_GUARD_ENFORCE` are retired. AUTH-11: the waitlist link creates the row too. (b) **Crash safety (contract #6):** `installSocketListenerGuard(socket)` (src/socketGuard.ts) runs FIRST in the connection handler — a listener that declares a payload parameter gets only a plain-object payload (`[socket-payload-rejected]`, ack `invalid_payload`); a sync throw / rejected returned promise → `[socket-handler-error] {event}` + ack `{success:false,error:'server_error'}`. A listener that starts async work must RETURN its promise (joinTable / quickPlay / rebuy return their IIFE). src/processGuards.ts: `unhandledRejection` → log, keep running; `uncaughtException` → log, `gracefulShutdown('uncaughtException', 1)` (shared in-flight promise, bounded 20s), exit 1. No @socket.io/redis-adapter (single replica). (c) **No password login, no admin seed (AUTH-8/15):** the socket `login` handler, `loginUserAsync` / `syncMasterUser` and the ADMIN_PASSWORD seed are gone; no hardcoded `ADMIN_PHONE`. (d) **AUTH-3:** `clearGhostSeatsForUser` identifies ghost seats by ACCOUNT only (its sessions; its own still-valid reservation; cash seats stamped `user_<id>` nobody plays) — never by a name. (e) **Names + avatars (contract #3):** every seat / quick game / tournament + qualifier registration / waitlist / chat path names the seat with `seatNameForSocket(socket, …)` — the session's `displayName` (set by every sign-in, kept current by setDisplayName) through `accountDisplayName` (setDisplayName whitelist, never phone-like, else 'Player'); a client name only for an account-less socket. Avatars only through `sanitizeSeatAvatar` (style ids, #hex colors, sliders; no photo). (f) **AUTH-12:** `assertPlayable` also refuses a locally banned account (`bannedAccountRefusal`), and oauthLogin / tokenLogin / authWithTicket / the waitlist link refuse a banned row at sign-in. Tests that slice index.ts with explicit globals must be handed new helpers (`seatNameForSocket`, `sanitizeSeatAvatar`, `seatPlayedByAnotherAccount`, …). Pinned by tests/masterRow, crashSafety, ghostSeats, seatNames, bans. | 2026-10-11 (.online full audit, owner: "fix it all") |
| 28 | **Table lifecycle, quick games, money settlement and progression (.online R2, 2026-10-11).** (a) **One seat teardown** (`teardownSeat`): every leave / departure / ghost cleanup / reservation end goes through it. A seat whose chips are in a live pot is stood up only at the hand's end (`pendingSeatRemovalAfterHand`); an ALL-IN leaver keeps his hand only at a ring table where the stack is his own wallet (`leaverKeepsAllInHand` — never a tournament or fixed-roster game); a bot still in the hand is never taken for a joiner; a folded / not-dealt-in bot's seat is taken only at the join's commit (`aiSeatTakeableNow` / `planAiSeatForJoin` / `takePlannedAiSeat`; between hands `takeAiSeatForJoin` stands it up at once — bots review 2026-11-04: a join refused during its awaits used to leave an empty seat mid-hand with the bot's profile gone); every fold or leave that moves the turn calls `scheduleAIAction(tableId)` so the next actor is always clocked. (b) **Fixed-roster tables** (`isFixedRosterTable`: every quick format — heads-up, Spin & Go, all-in-or-fold, career — plus a club challenge): no AI fill, a busted bot is never reloaded, and the game ENDS when decided (`quickGameEndCheck`). Ring-table bots keep every chip they win — OWNER 2026-10-24 ("No limit at all"; the 3-buy-in reset made a bot that just won a big pot drop to one buy-in, so a player could never win it back). A busted ring-table bot still reloads to one buy-in (`reloadAndCapBotStacks`). The old reset returns only if the `BOT_STACK_CAP_BUYINS` env is a whole number >= 1 (that many buy-ins); unset / 0 / junk = no cap. Health `engine.botStacks.capBuyIns` is 0 while off. (c) **Only joinable PUBLIC cash tables** are listed, Quick-Played, waitlisted or joined by `joinTable` (`isPublicCashTable`; anything else answers `table_not_joinable` before any side effect); private / club tables have their own entry paths. (d) **Prize and refund settlements are durable** (`createPrizeLedger` → `prize_payouts`, retried on a DB blip); the shutdown flush (`claimSeatsForShutdown`, audited `SHUTDOWN_FLUSH`) cashes out each seat EXACTLY once. (e) **One progress record per account**, re-hydrated on login; the hand-end progress push is DB-fresh. `users.chips` is BIGINT — `src/economy/schema.ts` installs the int8 → number parser (`setTypeParser(20, …)`) at import; never read a BIGINT column without it. R3 (S3-3): the migration runs only after the previous container is gone (`scheduleChipsBigintMigration` — the boot account ops' wait); rolling back below R2 needs the column turned back first (Rollback). (f) **Season / leaderboard "chips won" counts PUBLIC cash tables only** (`tableCountsForChipsWon`: never private, club, quick or tournament hands — friends at a table of their choosing could feed one account a paid season place); a club table still feeds its own club stats (`tableFeedsClubStats`). R3 (S3-2): one entry per dealt-in human SEAT by ACCOUNT (`chipsWonSeatsOfHand` / `dealtInSeatAccount`: the live session, else the hand-end removal, else the reservation), captured before any seat is stood up — a player who leaves or drops mid-hand gets his loss; never by live session only. R3 (XL-2): a season before `FIRST_CHIPS_WON_SEASON` ('2026-10', the ledger's first month) is never awarded and never marked (`awardSeason` → `pre_ledger`; admin `pre_ledger_season`) — paying one is an owner decision. (g) R3: Battle Pass premium is the purchase row or the PARSED top-level `stats.battlePassPremium` — never a substring of the stats text (`stats.clientData` is client-written). Bundles, mystery boxes and the scratch pool hold only RENDERED types (`RENDERED_ITEM_TYPES`: theme / card_back / frame / title / emote) and the shop sells only those plus profile backgrounds (`SOLD_COSMETIC_TYPES` — drawn on the lobby banner / profile page). Each `handHistory` copy carries `tableId` + the recipient's own `viewerSeat` / `viewerHoleCards` (stored the same); `loadHandHistory` drops `handName` wherever `holeCards` are absent. A level-up whose settlement fails stays owed (re-sent; per-level ledger keys). | .online R2 audit 2026-10-11 (R3 fixes same day) |
| 29 | **Engine, relays, tickets, logs (.online R3 SF-C, 2026-10-11).** (a) **S2-1:** `teardownSeat` keeps a seat's hand at a ring table when it has NO decision left — all-in OR the runout is HELD for the insurance window (`table.isRunoutHeld()`: the covering caller too); its final stack is credited at the hand's end. (b) **K1-6:** a seat restore keeps the player's fast mode — `reserveSeatForDeparture` snapshots `fastMode` on the reservation, every restore path (oauthLogin, tokenLogin x2, resumeSession, `restoreAbsentTournamentSeat`) calls `restoreFastModeOnSeatRestore` right after its `reconnectedToTable` (session flag + `fastModeSet {enabled}` to that socket); `setFastMode` also sets the socket's extra-table sessions; per-player state carries `fastMode`. (c) **AUTH-P3-1:** a peer relay (`voiceOffer` / `voiceAnswer` / `voiceIce`, `coachWhisper`) reaches only a LIVE socket that shares a `voice_<tableId>` (voice) / `table:<tableId>` (coach) room with the sender (`relayPeerSharingRoom`) — never `io.to(<client string>)`, which reached any socket id or any room; a whisper is a string, max 500 chars. (d) **AUTH-P3-3:** a play ticket (`authWithTicket`, `joinWithWaitlistContext`) is burned DURABLY — `src/auth/ticketReplay.ts`, table `used_play_tickets` (SHA-256 of the ticket only), one `INSERT … ON CONFLICT (ticket_hash) DO NOTHING RETURNING 1` per claim, the in-memory map as the fast path, hourly TTL prune; a DB that cannot answer falls back to the in-memory guard (`/api/health` `ticketReplayGuard.durableErrors`). (e) **AUTH-P3-4:** `enableDealersChoice` only by a player SEATED at that table (`socketSeatedAt`) and only at a ring table (`dealersChoiceAllowedAt`), else `error {code:'dealers_choice_not_allowed'}`. (f) **AUTH-P3-2:** `/api/health identityGuard.stampDurable` is true on a jsonb AND a TEXT `users.stats` (`statsStampDurable`). (g) **GAME-P3-10:** the AI opponent model is keyed by the seat's player id (`opponentModelKey`), never the display name; bounded (`OPPONENT_PROFILES_CAP`, least recently observed out). (h) **OPS-P3-2:** no login handle (legacy handles are phone numbers) in logs — an `[AUDIT]` actor that is a phone-number handle prints as `user:<id>` / `phone-handle` (`auditActorLabel`; the durable `audit_log` row keeps the raw actor), admin / ticket-login lines print ids, a malformed `/me` logs its keys only. | .online R3 2026-10-11 |
| 30 | **All-in insurance is OFF; a cash-out refreshes the bank (owner 2026-10-24).** (a) Insurance runs only when the env `ALLIN_INSURANCE` is exactly `1` (`allInInsurance.on`; `insuranceCandidates` returns `[]` otherwise, so no window, quote, held runout or settlement, and Accept answers unavailable). Earned: an insured player who WON was shown the whole pot ("WINNER +2,000", BIG WIN confetti), then `settleInsuranceForHand` cut his stack to the locked cashout and the rest left the economy — 65 clawbacks, 371,861 chips, 12 players 2026-10-12..24, refunded once by `src/economy/insuranceClawbackRefund.ts` (one_time_ops `insurance_clawback_refund_2026_10_24`, durable `BUG_REFUND`). Do NOT turn it back on without the owner AND a table display that shows the net (the clawback) to everyone. (b) Every cash-out credit that COMMITS calls `refreshWalletAfterCashOut` (fresh `playerProgress` to the account's sockets): `creditSeatStackToWallet`, `endCashReservation` (table gone), `cleanupQuickTable`, `adminForceCloseTable`, and the refill `not_broke` answer. No cash-out path pushed before, so the .online lobby bank showed the wallet minus the buy-in until a reload. A FAILED credit pushes nothing. (c) `CASH_OUT_FAILED`, `INSURANCE_PAYOUT` / `INSURANCE_COLLECT` / `INSURANCE_VOID` and `BUG_REFUND` are durable audit actions (they used to reach Railway stdout only). (d) **Sit & Gos start only when FULL** (owner 2026-10-24: "Make the sit and gos not start until full"): the 'Sit & Go' (9) and 'Sit & Go Turbo' (6) templates carry `minPlayers` = `maxPlayers`; every other on-demand template keeps the default start at 4. A Sit & Go short of full is still cancelled + refunded 30 minutes after its first entry (`checkStalledTournaments`). | owner 2026-10-24 |
| 31 | **A qualifier's late entry + re-entry close EARLY: NOT BEFORE 1:00 PM, THEN AT `seatsForTop` LEFT (owner 2026-12-06: "Late entry shouldn't close until atleast 1pm and after that when it reach 10 players"; was the seat bubble `seatsForTop + 1` at any time, owner 2026-10-23 "Fix both").** The rule is `qualifierSchedule.qualifierLateRegCloseRule` → `{closeAtAlive: seatsForTop, notBefore: scheduledAt + 2 h, openUntil: lateRegUntil}` (null = no early close: TOC, league, no real scheduledAt). From `notBefore` TournamentManager closes it inside the first elimination that leaves `closeAtAlive` or fewer (once the field PLAYED above it - `lateEntryPeakAlive`), and a field already that small at 1:00 PM is closed by the 30 s tick (`closeQualifierLateEntryIfDue` → `closeLateEntryIfDue`) or lazily by the next entry tap / lobby read (`lateEntryClosedAtBubble` applies a due close); it never reopens by itself (only the director's late-entry switch, rule 52, reopens it); the 2:00 PM clock close is unchanged (`lateEntryBubbleOf` = index.ts `qualifierLateEntryBubbleOf`, assigned at boot); once closed `addLateEntrant` / `reinstateForReentry` refuse at their top and `registerQualifierTournament` refuses `registration_closed` (reason `seat_bubble`) BEFORE any credit is consumed, refunding any consume a close overtook (re-checked after EVERY await that follows a consume). A NEW late-entry / re-entry path must read `tournamentManager.lateEntryClosedAtBubble(tid)` before it consumes and again after its last await, and must never un-eliminate a refused reinstatement. Hand-for-hand treats the close AND (2026-12-06) the ARMED close (`lateEntryCloseArmed`: now >= 1:00 PM) as "late registration settled"; a round bust who re-entered before the batch is placed is never placed (`handForHandStats.bustsReentered`). Section "Online qualifier LATE CLOSE AT THE SEAT BUBBLE, HELD SEEDS, HELP TOOLS OFF" (its 2026-12-06 sub-section). **Same day, same section: NO help tools at a qualifier table** (owner "Turn all off") - a NEW server-computed decision aid (training, coach, recap, commentary, equity / range, a relay into a table room) must refuse with code `help_tools_off_qualifier` when `qualifierIdOfTable(tableId)` / `socketAtQualifierTable(socket)` names a qualifier, and never stamp it into a qualifier table's gameState; the seeds rule is row 6. | owner 2026-10-23 |
| 32 | **One turn timeout sits a TOURNAMENT player out (owner 2026-10-26: "After 1").** At a tournament table (qualifiers, Sit & Gos, scheduled / club tournaments) a turn that runs out the clock is acted for as before (check when free, else fold; stamped auto 'timeout'), THEN every session PLAYING that seat (not already sitting out; main or extra multi-table seat) is sat out exactly like his own Sit Out (P-j: dealt in, blinds posted, short absent clock `ABSENT_TOURNAMENT_SEAT_TURN_MS` from his next turn): `sitOutTournamentSeatAfterTimeout`, log `tournament_timeout_sit_out`, `sitOutToggled {sittingOut:true, reason:'timeout'}` (the app shows "Your time ran out, so you're sitting out"). He is back on I'm back (`playerBack`) or by acting himself (`returnTournamentSessionFromSitOut`, reason 'action'). A seat with no session whose player is away on a live tournament RESERVATION (dropped socket) has the reservation marked instead (`reservation.sittingOut`); a sat-out reservation is on the short clock too (`isAbsentTournamentSeatPastHandLimit`) - so a qualifier player who timed out and locked his phone no longer gets 30 s again for 20 hands. A sign-in still restores a tournament seat PLAYING (P-j). Review fix-ups: a timed-out check that hands him the next street at once (heads-up BB to the flop) re-arms that turn SHORT (`shortClockRearmed`); a moved stack (rebalance / break / balance / feed) carries its AWAY state to the new seat (`carryAwayStateOnMove`); every state stamps the real clock of the current turn (`turnTimeout: currentTurnTimeoutMs`, 3 s for an away seat; the full clock is 20 s at a tournament table since 2026-12-27, rule 57) so the countdown matches. A seat with neither session nor reservation keeps the orphan act / F10; cash / private / club tables are unchanged. Earned: Oct 25 qualifier, 707 timeouts by 36 players in 317 of 470 hands, every one on the full 30 s clock (hands 95-178 s vs 79 s). (b) **Sit Out / I'm back / AFK with a stale table id** (the app names a table the socket has no seat at) fall back to the socket's ONLY seat when it is at a tournament table (`tournamentSeatForStaleTable`, log `sit_out_stale_table_fallback`); a cash or multi-seat socket keeps the F156 `not_at_table` refusal (log `sit_out_not_at_table`). Health `engine.tournamentTimeoutSitOut` counts both. (c) Since 2026-11-25 a sat-out entrant is REMOVED (as a bust) after 30 hands sat out in a row: hard rule 37. | owner 2026-10-26 |
| 33 | **`broadcastGameState` arms the turn clock BEFORE it builds any frame (2026-10-26).** The `turnChanged` -> `armTurnTimer` listener is wired lazily by the first broadcast (`ensureTurnTimerWired`), and bootstrapTournamentTables / startTournamentGame / the quick games deal hand 1 BEFORE that broadcast: the first actor of a new table got `turnStartedAt: 0` in every frame of his turn (a frozen 30 on .online, no countdown, no warning; since rule 32 he is then sat out). The `armTurnTimer(tableId)` right after `ensureInsuranceHoldWired` is idempotent (seatChanged guard) and must stay above the frame loop; the tail call stays as the net. The stamped `turnTimeout` is `currentTurnTimeoutMs` (3 s for an away seat). Locked by tests/firstTurnClock.test.ts. | 2026-10-26 (rig) |
| 34 | **A hole card never reaches a public path; the delayed feed is the only way out, and it ships OFF (owner 2026-11-02).** The public /broadcast builders never read a seat's hole cards (broadcastSnapshot.ts: no card at all; broadcastFrame.ts: only the engine's showdown record at a CONTESTED showdown). ONLY src/broadcast/holeCardDelay.ts reads them (captureHandStart, at the deal, for an ARMED event) into an in-process buffer that is never persisted (no Redis, no pg, no log line), purged past the longest delay + 5 min, wiped by the kill switch. A hand's cards are released ONLY when that hand has ENDED LIVE and at least the delay (5 min floor; env BROADCAST_HOLECARD_DELAY_MIN, producer setFeed upward) has passed since the frame shown (a long hand shows backs until it ends live); only on the featured table (or the producer's bc:producer:delayedPin); only to a session whose key holds the delayed scope, by DIRECT socket.emit, never a room (src/broadcast/delayedFeed.ts). Three gates, all needed: env BROADCAST_HOLECARD_POLICY (default off), the producer switch (bc:producer:holeCardsSwitch, starts OFF at every boot), an issuer in BROADCAST_HOLECARD_ISSUERS (empty = nobody). Locks: tests/broadcastPublicNoHoleCards.test.ts (50-hand deep scan), broadcastHoleCardDelay.test.ts, broadcastDelayedAccess.test.ts. A leak is a P0. | 2026-11-02 |
| 35 | **Every timer that reaches a hand-progress engine call catches its throw (the qualifier start tick excepted, on purpose), and a hand found resting in Showdown after a fault is settled from a mark taken BEFORE its payout — never run again blind (bots review 2026-11-04, A-crash; fix rounds 2-4, 2026-11-05..08).** (a) **Guarded timers:** the bot action / draw timers; every timer that runs `autoStartNextHand` (scheduleAutoStart, executeAIAction's 1.5 s deal, the noteRefusedCashStart retry, the action handler's 3 s deal; at a tournament table all of them wait for the end-of-hand window instead, rule 57); the heartbeat (per table); the turn clock and the 30 s draw clock (round 2); and (round 3) the 500 ms sit-out / orphan auto-act (broadcastGameState), the absent-drawer stand-pat (armAbsentDrawerStandPat; a recovery that leaves its round open re-arms it at most 3 times per hand and draw round, then leaves the round to the 30 s draw clock: `absentStandPatGiveUps` — it used to re-arm every 500 ms without end on a sticky throw), the insurance and Crazy Pineapple runout-hold releases, the Spin & Go first deal (a throw BEFORE it dealt is retried once, 3 s later: `spinGoDealRetries`), a seat reservation's expiry, the tournament rebalance cascade (500 ms) and, per tournament, the 5 s rebalance sweep. `tests/fix3TimerInventory.test.ts` walks every setTimeout / setInterval / setImmediate callback in src/index.ts and fails when one that reaches a hand-progress engine call has no non-rethrowing catch on its path (28 such timers, 0 unguarded; 2b5ac52 had 8 of 26, 0dc1b96 17 of 26); it does not follow EventEmitter / TournamentManager.emitEvent listeners (their timer-reachable callers were checked by hand). Each catch writes a `[game-timer-error] {kind, tableId, seatIndex, error, where}` line (60/min, then counted), bumps health `crashSafety.gameTimers` (additive counters), and moves the table on: a seat that never acted is checked / folded for (stamped auto 'timeout' / 'away'), one that acted has its turn advanced, a draw that threw stands pat, a draw round a recovery left open is stood pat again 3 s later (up to 5 times; a round whose completion threw is completed), a pre-deal throw is retried ONCE 3 s later. A turn-clock recovery also applies the timeout's consequences (noteAbsentTimeout; at a tournament table the "1 timeout = sat out" rule, row 32). Round 4: the 500 ms auto-act is armed once per (table, seat) at a time (every broadcast used to add one more 2 Hz chain), the auto-act is never armed again for a turn (same hand, decision point and seat) on which it already threw 3 times (`absentActGiveUps`), and a bot's action recovery stops re-arming the bot after its 3rd throw on one turn (`botActionGiveUps`; another path's scheduleAIAction — the turn clock's recovery, a join — still arms it once each). A check / fold that throws every time used to loop at 2 Hz / at the bot's think delay without end. (b) **The Showdown settle:** Showdown is never a resting state (every assignment is followed synchronously by determineWinners, Stud 8's award included since round 3), so a hand found there is a faulted payout. `settleShowdownAfterFault` compares each seat's chipCount + totalInvestedThisHand with a mark taken before the payout (`payoutSinceMark`) — a timer's own stake mark (only one taken outside Showdown on an un-held hand: SR2-1), the deal's `table.startChips` (`settleDealtShowdownAfterFault`), or the engine's `PokerTable.payoutStartMark` (taken once per hand on the first entry into determineWinners, base or hi-lo override) for every other path — nothing paid → the engine's showdown ONCE (resolved); paid in full → `PokerTable.completeHandAfterFault()` (finished, never paid again); part-paid or the retry threw → `completeHandAfterFault(stakes)` VOIDS the hand (every stake back, a posted dead blind owed again — owner policy 2026-11-04, like a misdeal). The payout mark records which seats the payout can credit at all (`payoutStartMark.payable`: exactly determineWinners' own exclusions — chips in the pot, or still contesting it with cards; never an eliminated seat): one it cannot — a mid-hand joiner, a fold with nothing in, a busted 0-chip seat (round 4: it was marked payable, and its leave HELD the hand) — is skipped, and a void puts back only the payable stakes. A seat of the mark stood up while the payout rests (`PokerTable.standUp`, whatever path) is recorded on the mark (`payoutStartMark.left`: what it held) and read from it (round 4). HELD (never settled, never advanced) only when the mark cannot say what was paid: a payable seat changed hands without leaving or holds LESS than its stake (`unreadable_stakes`), a part-paid hand one of whose departed seats took more than its stake (`departed_gain`: a void cannot take it back), no payout mark for the hand (`no_payout_mark`, e.g. a restored table), no deal capture (`no_deal_capture`), or the settle itself threw before it ended the hand (`settle_threw`). No automatic choice is chip-safe there: a seat x below its stake reads the same whether nothing was paid and x left it, or the pot was paid to it and pot + x left it (the other seats do not move either way), and a void mints the pot in the second history where a finish destroys it in the first. So a held hand is listed in health `crashSafety.heldShowdowns` (`{tableId, handNumber, since, reason}`; counter `showdownHeld`) and an admin ends it with the socket event `adminResolveHeldHand {tableId, resolution: 'finish' or 'void'}` (isUserAdmin; 'finish' = the stacks stand, 'void' = every payable seat still the mark's back to its stake; durable audit `ADMIN_RESOLVE_HELD_HAND`, or `ADMIN_RESOLVE_HELD_HAND_FAILED` when the hand stays in Showdown; a throw after the hand has ended — a 'handResult' listener — still answers resolved, so the counter, the clients and the next deal follow; counter `heldResolvedByAdmin`). On a `departed_gain` hold 'finish' never mints (the unpaid rest of the pot is lost) and 'void' mints what the departed seat took beyond its stake. The paths that cash seats out WITHOUT running the hand — the shutdown flush (`claimSeatsForShutdown`, its unclaimed-seat sweep too), `adminForceCloseTable`, `cleanupQuickTable` — cash a hand resting in Showdown out from its payout mark (`restingShowdownHoldings`, read once before any seat moves; if the flush cannot list the tables, that read is skipped and the claim goes on with the live-hand rule): nothing paid → chipCount + totalInvestedThisHand; paid in full → chipCount (adding totalInvestedThisHand credited the paid pot a second time at every restart); part-paid → the payable stakes; unreadable → chipCount (never a pot it cannot show is unpaid). The settle reads a payout correctly only while nothing but the payout moves a seat's chips in Showdown: bets, dead blinds, rebuys and the leave fold are refused there, and no deal starts from it. (c) **Where it is settled:** a timer, in its own catch; every `startNewHand` outside autoStartNextHand / the heartbeat runs as `try { … } catch (err) { … settleDealThrow(…) }` (a deal-time payout fault settled like a scheduled deal's, then broadcast + the next deal — a sticky fault loops void → deal; any other throw is rethrown to the caller), and (round 4) the bomb pot's activation (`activateBombPotIfPending`, whose all-in runout pays) is inside that try at dealAfterJoin, 'startHand' and the club challenge sweep — its payout fault waited for the wedge watchdog, and a settled deal then dropped the pending bomb pot; autoStartNextHand / the heartbeat activate it inside their callers' guards; the HUMAN paths — socket 'action' / 'playerDraw', the sit-out / AFK folds, teardownSeat's folds (leave, reservation end), the departure folds and the runout released by the last Crazy Pineapple discard pick ('selectPineappleDiscard') or insurance accept / decline — settle at once (`settleHumanPathThrow`) and RETHROW, so socketGuard still logs and reports (SR2-2); any other un-held Showdown is the wedge watchdog's: it never folds / checks / advances a Showdown table — it settles it from the payout mark at the FIRST tick that sees it, within 15 s (`settleRestingShowdown`, counter `watchdogShowdowns`), and a payout its own forced fold / check / advance ran that throws is settled in that same tick. The turn clock and the 500 ms auto-act return in Showdown, as executeAIAction; a folded seat cannot rebuy into a payout resting unfinished, an owed dead blind is never posted into it (`postOwedBlindsNow` refuses in Showdown), and (round 4) `forceFoldSeat` refuses in Showdown (a leaver keeps his tabled hand: a settle's retry used to pay the pot without him) — except a DEAD hand: a seat torn down at a tournament / fixed-roster table (`leaverKeepsAllInHand` false) is folded there by teardownSeat (`forceFoldSeat(i, { deadHand: true })`), so the retry never pays it a pot that would leave play with it (round 4 had kept it: a disqualified seat was paid 13 and 22 of 40 such pots in two runs). Never call `advanceTurn` / `determineWinners` on a Showdown table to "unstick" it; `completeHandAfterFault` returns false outside Showdown and never pays. (d) **NOT covered:** the qualifier start tick (30 s interval, start-second timer) stays bare ON PURPOSE: a start that dealt no table rethrows so the crash flush releases and refunds the 'starting' event (qualifierLifecycleS1) — its deals' own throws are caught per table; the 5 s sweep guards each tournament's rebalance, but a throw in its other steps (pruning, overflow / early-room / hand-for-hand service) still reaches processGuards; a throw midway through handleTableRebalance's mover loop is caught now (it used to exit the process) but leaves the movers seated on both tables until a later sweep finishes the break (no test covers it); a HELD hand waits for an admin's `adminResolveHeldHand` or a restart (the flush then cashes it out as above: an unreadable hand at chipCount, so the unpaid part of its pot, if any, is lost rather than minted) — the admin event has no button in the apps yet; a seat whose check / fold throws on every try keeps its turn: after its 3 auto-act / bot retries only the turn clock (once; for a bot its recovery arms the bot once more) and the wedge watchdog (a forced check / fold every 15 s, logged, nothing paid) try again, and nothing voids a live hand; a draw seat whose stand-pat throws on every retry keeps its round waiting (the absent stand-pat gives up after 3 re-arms, the 30 s draw clock after 5 retries; nothing else stands it pat or voids the hand, and the wedge watchdog skips draw rounds); a Spin & Go first deal that throws twice waits for the player's Deal now; a 'handResult' listener that throws on every hand leaves a table in HandComplete after a human's action (the heartbeat restarts a cash table; a tournament table has no backstop); TournamentManager's own timers (blind level, break end, template re-create) are not wrapped — they reach no hand-progress call and their index.ts listeners wrap the broadcasts / deals / balancing, but a throw in the listener's room emit or config assignment would still exit; a socket handler's throw never exits (socketGuard) but anything it leaves other than a resting Showdown stays as it was (a teardown that settled and rethrew skips the rest of the teardown, as before); timers that reach no hand-progress call are outside this guard (their own try/catch, where they have one, is all they get): table lifecycle (a quick game's result and its cleanup, a finished or broken tournament table's removal), the Heads-Up / Spin & Go blind doublers, DB retries, the broadcast feed, auth. Tests: botsReviewCrashGuard, fix2ClockCrashGuard, fix2DealtShowdownSettle, fix3TurnClockShowdown, fix3HumanPathShowdown, fix3TimerGuards, fix3TimerInventory, fix3ReviewFixups, fix4ServerReview. | Bots review 2026-11-04 (A-crash; review fold_mint: the v1 recovery re-paid a pot); fix round 3 2026-11-05 (SR2-1 / SR2-2 / SR2-5: the round-2 wording overclaimed); fix round 3 review 2026-11-08 (SERVER-R3-FAULT-1 / REG-1 / REG-2 / MEAS-1); fix round 4 2026-11-08 (SERVER-R3-REG-PAYABLE-1 / REG-3 / FAULT-LENS-1); its review fix-up 2026-11-08 (SERVER-R4-REGRESSION-1 / -2) |
| 36 | **No deploy or restart Mon-Sat 5:45-11:30 PM MT (owner 2026-11-21, Online League nights).** The Online League plays every Monday to Saturday at 6:00 PM MT (sign-up from 3:00 PM since 2026-11-25 (was 4:00 PM; a restart from 3:00 PM already releases that night's registrants), late entry until 7:00 PM, the longest night ends about 10:45 PM). A restart releases every registrant of a night that has not started (`qualifierCancelled` `server_restart`) and voids a running one; the next instance re-opens the night EMPTY while it is before 7:00 PM, and the master keeps only the FIRST recorded result of a night (a second, different ladder is 409 `ladder_conflict`). That includes `railway up`, a Railway variable change (it restarts the service) and a rollback. Also avoid master API deploys in the window: results POSTs land then and the 7 retries cover only about 10 minutes. The Sunday weekly freeze (no Railway deploys Sun 8 AM until its results) is unchanged. Section "Online League (owner 2026-11-21)". | 2026-11-21 |
| 37 | **A tournament player can't sit out more than 30 hands in a row (owner 2026-11-25: "A tournament player can't sit out more than 30 hands in a row"); in the ONLINE LEAGUE 20 (owner 2026-12-31: "they have to be gone from start time all the way to 1 hour past start - never playing 1 hand or they have to be gone for 20 straight hands").** **The limit is per tournament: `awayStreakLimitOf(t)` = `LEAGUE_SIT_OUT_HANDS_LIMIT` (20) when `Tournament.leagueFirstHourUntil` is a number (a started league night), else `TOURNAMENT_SIT_OUT_HANDS_LIMIT` (30); read "30" below as that number.** Every tournament (weekly / monthly qualifiers, the Online League, Sit & Go, club, custom, template, simulation; NOT Spin & Go or club challenges: not TournamentManager tournaments). One timeout still sits a player out (row 32). (a) **The count is per ENTRY** (`TournamentPlayer.sitOutHands`, never a table seat, session or reservation: it survives table moves, breaks, reconnects and reservations; `clearAwayStreak` in `reinstateForReentry` starts a re-entry at 0). `awayStreakAtHandEnd` runs in `handleHandComplete`'s synchronous part right after `captureTournamentBustCheck` (before the first await), once per `tableId:handNumber`: a hand COUNTS when the seat was dealt in, is the entrant's live seat, is human (`!isAI`), nobody PLAYS it at the hand end (`awayStreakPlayedNow`: a main session not sitting out on a CONNECTED socket - a dead socket's session is away; review fix 2026-11-26: a session there does NOT play it when the SERVER acted for the seat that hand, `awayStreakServerActed`: an auto-stamped action or `folded (left table)` - his clock ran out with the tab open and the server's fold ENDED the hand before the timeout sat him out; that hand is counted exactly as when his timeout does not end the hand) AND it made no voluntary action (`awayStreakActed`: an actionLog `folded` / `checked` / `called ` / `bet ` / `raised to ` / `went all-in for ` line WITHOUT `auto`; blinds, antes, dead blinds, `folded (left table)` and uncalled-bet lines are NEVER actions - from level 3 every dealt-in seat posts an un-stamped ante). A voluntary action resets it to 0 (at the hand end, and at once in the `action` handler), so do I'm back (`playerBack`), sitting back IN through `sitOut` {sittingOut:false} or its toggle (the app's "Sitting Out · I'm back" menu button and the quick Sit Out button send that, not `playerBack`; review fix 2026-11-26) and acting from sit-out (`returnTournamentSessionFromSitOut`). A hand PLAYED with no voluntary action (a walk while he sits there) leaves it unchanged; a restore / reconnect alone NEVER resets it (a phone that keeps reconnecting cannot hold a seat forever: with a walk that ended the run, tried 2026-12-31 and never live, the seat of somebody who had left lasted 98 hands). **On an Online League night only (2026-12-31) two more things end it, both a person:** his own tap on "Go to my table" / Return (`awayStreakReturnTapAt`: poker-3d sends `returnToTournamentSeat` for a tap only, never by itself; a page that still holds the seat SAT OUT is sat back in too, it used to be answered success and stay sat out), and the FIRST sign of him since the start (`awayStreakSeen`, once per entrant per night, health `resetsBySeen`): the hands before he came are not his. (b) At 3, ONCE per run: `tournamentSitOutWarning` {tournamentId, tableId, handsSatOut, handsLimit:30, handsLeft, protectedUntil, message} to every live socket signed in as the entrant (`tournamentEliminationNoticeSockets`; none = nobody told), log `tournament_sit_out_warned`, audit `TOURNAMENT_SIT_OUT_WARNED` (stdout only). Every per-socket gameState has `mySitOutLimit` {handsSatOut, handsLimit, handsLeft, protectedUntil} for the viewer's own live tournament seat while the run is 1+, else null (ALWAYS present). (c) **At 30 he is REMOVED as if busted, through the bust check - NEVER `disqualifyPlayer(s)`** (that pays nothing and drops the qualifier / league result). The seat goes on the capture (`check.awayLimitSeats`); `runTournamentBustCheck` (`removeAwayLimitSeats`, before its candidate scan) re-checks NOW (his live seat with chips, alive, table not broken, NO hand in progress, run still 30+ - an I'm back during the awaits cancels -, not protected, nobody plays the seat now, never the LAST one standing: removals go smallest pre-hand stack first and one entrant always stays alive) and sets the stack to 0; the bust loop then eliminates him exactly like a bust of THIS hand: next place (alive + 1), ordered and TIED with that hand's busts by pre-hand stack (`markSimultaneousBustTie`), one of an engaged hand-for-hand round's busts (placed at the settle), NO eliminator (no bounty), his chips leave play, `seat.eliminated`, `playerEliminated` -> rebalance, prizes / points / championship seats per that place. A skipped seat stays counted and is taken at a later hand end. **On an Online League night "somebody plays the seat now" puts it off three times a run at most (2026-12-31, `LEAGUE_SIGN_IN_HOLDS`, `TournamentPlayer.sitOutHolds`, `awayStreakHoldsUsed`):** a phone nobody holds that drops and signs in again by itself every few seconds, after the server acted for the seat, was "playing" at nearly every hand end (measured: 83 hands away in a row, never removed); somebody who is really back acts or taps within a hand or two and his run is 0. Count the holds, never the hands past 20: somebody back at 6:59 PM with 45 hands away must not go at the first hand end after 7:00 PM. Every other tournament still has the hole. Busting on the same hand wins (never removed twice). Log `tournament_sit_out_removed`, DURABLE audit `TOURNAMENT_SIT_OUT_REMOVED` (place, placeFinal, handsSatOut, startStack, noShow). Every elimination notice adds `reason:'sat_out_limit', handsSatOut:30` (`removalNoticeFields`: `eliminatedToSpectator`, the direct `playerEliminated`, the hand-for-hand room copy; TournamentManager's own `playerEliminated` for the room copy). Nobody to tell and outside the durable results (qualifiers, the league): one sign-in notice within 24 h (`removalSignInNotices`, told from `tellKeptTournamentSeats`: `playerEliminated` atSignIn while running, else `tournamentFinishedForEntrant` atSignIn, both with the reason; review fix 2026-11-26: the queued notice keeps `handsSatOut` / `noShow` itself, and once the record is pruned - a qualifier / league night an hour after its finish, inside the notice's 24 h - his place comes from the kept finished roster (`TournamentManager.keptFinishPositionOf`, rule 38: the STORED place after any later late-entry shift), the place at the removal last); a non-qualifier event is told by its durable result row (`tellUnseenTournamentResults`, never twice; it adds the reason while this process still knows the entry - the row itself has no reason column). Re-entry after a removal: as after a bust. (d) **The Online League's FIRST HOUR: every entrant who has NOT PLAYED A HAND yet (owner 2026-11-25 ~11:15 PM MT: "A player who is seated before 6 and then leaves before never played a hand so they should get the 1st hour to play a hand"; it REPLACES the "never arrived" no-show list of the 2026-11-26 review fix, `markNoShowProtection` / `sitOutProtectedUntil` / `awayStreakArrivedAt` are gone).** Both league starts (the 6:00 PM `tickQualifierAutoStart`, the early rooms' `runPreStartDeal`) call `markLeagueFirstHour(tournamentId, lateRegUntil, {scheduledAt, registrants})`, which sets `Tournament.leagueFirstHourUntil` for the WHOLE night - nobody is named; no other tournament ever has it (weekly / monthly / Sit & Go / club / custom: no first hour, unchanged). "Played a hand" = `TournamentPlayer.playedAHand`, set ONLY by `awayStreakAtHandEnd` at a hand end where he was dealt in at his live seat AND either acted voluntarily (`awayStreakActed`) or a session PLAYED his seat at that hand end (`awayStreakPlayedNow`: connected, not sitting out) AND the server never acted for his seat that hand (`awayStreakServerActed`; review fix 2026-11-26, owner: "played a hand" means HE played it, never the server - a walk while present is a played hand, a timeout fold with the tab open is not). The count uses the same rule: a hand is either played (flag set, not counted) or sat out (counted). A sign-in / seat restore alone (`restoreAbsentTournamentSeat`, `restoreSeatReservation`), I'm back or sitting back in never set it; it is NEVER cleared (`clearAwayStreak` keeps it, so a re-entrant who played does not get it back; a late entrant (`addLateEntrant`) starts without it). So the first hour covers one away at the start, one who sat at his early-room seat and left before the 6:00 PM deal, one playing at another table, one who dropped inside the start's 2-minute grace, one who signed in after the start but left before a hand ended, and a late entrant who left before his first hand. While protected (`awayStreakProtected`: `now <= leagueFirstHourUntil` and no hand played) he is never removed for sitting out; his hands still count; the warning / `mySitOutLimit.protectedUntil` carry the 7:00 PM time. **At its end (owner 2026-12-31) only one who was NEVER THERE since the start goes**: at the first hand end after it, one who still has not played a hand, was never there (`TournamentPlayer.seenSinceStart` unset) and is away is removed WHATEVER his count (`awayStreakNoShowDue`, in the hand-end count AND the bust check's re-check, which skips a seat a session plays now); anybody who was there at least once goes by his run alone (20). `seenSinceStart` exists on a started league night only and is never cleared; it is set by `addLateEntrant` on a live socket (a late sign-up, a pending seat taken), a re-entry, and `awayStreakSeenAt`: I'm back, sitting back in, any voluntary action (all through `awayStreakResetAt`), tapping Sit Out (also when his clock had sat him out already), a line in the table chat, an emoji, a reaction or Show, a leave of his own (Back to Lobby: `keepTournamentSeatOnLeave` 'voluntary', never the kept seat of a dropped connection), a seat given back to a live socket (`restoreSeatReservation`, `restoreAbsentTournamentSeat`), and `awayStreakSignedIn`: ANY sign-in of his account, run from `tellKeptTournamentSeats` (the one hook every sign-in ends with), also when it gave him no seat - "Play Online" only offers Return, another page of his still holds the seat, he had tapped Back to Lobby before the start (a page that signs in again by itself counts, the server cannot tell it from a person); and on a night DEALT LATE (more than `LEAGUE_DEALT_LATE_MS`, 60 s, after its start time: fewer than two signed up or nobody here at 6:00 PM, a restart) the mark itself sets it for every registrant who signed up or was online after the start time (log `hereAfterStart`): nothing at a seat could say so, and one who signed up at 6:59:40 PM and was dealt in at 7:00 PM was out at his first missed clock. NEVER by anything before the start, by being seated absent, by a clock that ran out with the tab open, or by the app's own inactivity signal (`playerAFK`). Earned 2026-12-30: a player signed up at 6:59:32 PM, missed two 20-second clocks, tapped I'm back and was removed at 7:04 PM with 49,900 chips because "no hand played + past 7:00 PM" was the whole rule. The no-show is never warned "come back within N hands" at that hand end, `mySitOutLimit.handsLeft` 1 once his hour is over; `protectedUntil` (view, warning, timeout toast: `awayStreakToldUntil`) carries 7:00 PM only while that time decides for him (never there; or there with no hand played and his hands left run out before 7:00 PM at `LEAGUE_HAND_ABOUT_MS`, 80 s a hand, measured 62 to 100 s: words only, never a removal), else null and his hands left are the truth; his notices add `noShow: true` and carry his REAL count as `handsSatOut` (`removedNoShow`). Once he played a hand only the hands-in-a-row rule applies. The timeout's `sitOutToggled` {sittingOut:true, reason:'timeout', tableId} also carries `protectedUntil` (the 7:00 PM ms while he is inside his first hour, else null) and `noShowDue` (true = he goes at THIS hand's end if still away: since 2026-12-31 also, in every tournament, one whose run reaches the limit with this hand; or a league entrant never there since the start, now past late entry: still away at this hand's end, he is removed whatever his count) - `timeoutSitOutFirstHourFields`, ONLY on that event (weekly / any other tournament: null / false, true on his last hand), so poker-3d's timeout toast stops promising "30 hands in a row" to him (review fix 2026-11-26); + `handsLimit` (20 / 30, 2026-12-31) for that toast's number. Log `tournament_no_show_protected` {tournamentId, until, entrants} at the mark; log `tournament_no_shows_at_hour_end` {tournamentId, until, noShows} once per night. Health `engine.tournamentSitOutLimit` {counted, warned, removed, removedProtectedAfterHour, protectedHands, resetsByAction, resetsByBack, resetsBySeen (league runs ended by the first sign of him), removalsSkipped, firstHourEntrants (alive entrants with no hand played when a night's first hour was marked: the WHOLE field, both starts run before any hand of the night ends; renamed from `noShowsProtected`, review fix 2026-11-26), noShowsAtHourEnd (the night's REAL no-shows: alive entrants never there since the start and still with no hand played at its FIRST hand end after 7:00 PM, any table, counted once per night after that hand's played flags - `noteLeagueNoShowsAtHourEnd`, `Tournament.leagueNoShowsCounted`), toldOnSignIn, errors (keep 0), handsLimit (30), leagueHandsLimit (20), pendingSignInNotices}. Lobby items carry `sitOutLimitHands` (20 on a league item, 30 on every other; poker-3d shows the rule only then, with that number). Tests: `tests/tournamentSitOutLimit.test.ts` (+ `tests/onlineLeague.test.ts`). Cash `SIT_OUT_HANDS_LIMIT` (30 hands NOT dealt in, stand-up) is a different rule and unchanged; its manifest lock is `const SIT_OUT_HANDS_LIMIT = 30` (with `const `: the bare `SIT_OUT_HANDS_LIMIT = 30` is a substring of the tournament constant's line, so it would have passed with the cash constant gone). | owner 2026-11-25 |
| 38 | **Lobby lists: who is registered, who busted in each place — PUBLIC names only, results kept >= 24 h (owner 2026-11-25: "for all online tournaments to be able to see who is registered in the lobby and a list for it to show who busted in each position").** (a) **Registered:** every tournament list item (`getTournaments` / the 10 s `broadcastTournamentList`, `TournamentManager.getTournamentList`) and every item of the SOCKET qualifier list (`getQualifierTournaments` → `qualifierList(..., { withNames: true })` → `qualifierLobbyListFields`) carries `registrantNames: string[]` — `registrantNamesOf` (src/game/lobbyLists.ts): publicNameOf of each entry's name (a whitelisted display name, else 'Player'), registration order, each entry once (keyed by playerId / master id: a re-entry is the SAME entry), at most `REGISTRANT_NAMES_MAX` (300; the item's count is the full number); [] on a cancelled qualifier (everyone released). NEVER an entrant id, local / master id, login handle (often a phone) or phone — a new list of people must go through registrantNamesOf / publicNameOf. A club (unlisted) tournament's item, names included, still reaches only its own entrants. The anonymous REST `/api/qualifier-tournaments[/:id]` and the `qualifierTournamentUpdate` broadcast stay NAME-FREE (counts only, R2 C3). (b) **Results:** `finishTournament` records the finished roster (`noteFinishedStandings`, before 'tournamentFinished'; never throws — log `finished_standings_note_failed`) in a `FinishedStandingsStore` kept `FINISHED_STANDINGS_KEEP_MS` (25 h) and bounded at `FINISHED_STANDINGS_MAX` (200; past it `evictionRankOf` picks, the oldest first within a rank — 2026-11-26 review fix, finding 5: a superseded template run, then one-off custom / club / simulation events, then a template's latest run, then an older qualifier / league night, and the latest night of each qualifier type LAST, so a day of one-off finishes never pushes out last night's league or Sunday's weekly. A card = a template's name, a qualifier engine tournament's type `qualifier:<type>` (`qualifierCardKey`; `config.qualifierType`, set ONLY by startQualifierTournament from its `eventType`) or its markQualifierFinished tag, else the tournament itself). `getTournamentStandings(tid)` answers from the live record, then (template dropped 10 s after its finish, anything else after an hour — both UNCHANGED) from the kept roster: status 'finished' + additive `finishedAt`; places are ALWAYS the stored finishPosition (ties, hand-for-hand `placeSimultaneousBusts`, late-entry shifts, re-entry F97 — one row per entrant), never recomputed. 2026-11-26 review fix (finding 4): every row (live, kept, persisted) goes through `standingsPlaceOf` — a DISQUALIFIED entrant (suspended mid-tournament; the engine still stores a place, a flagged survivor even 1st) holds NO place: finishPosition null + additive `disqualified: true`, chipCount 0, as finishTournament (paid 0), payTournamentPrizes (no result, never champion) and markQualifierFinished / postQualifierResults (row dropped) treat him — he must never read as 1st or a paid / seat place; nobody else is renumbered. A TDA tie (a tie group of 2+ eliminated: finalResults `tied` once finished) keeps its stored, distinct place + additive `tied: true` (the seat award and the master results use the distinct places). publicTournamentStandings passes both flags only as a literal true. index.ts still sends only `publicTournamentStandings` (public names, opaque per-tournament ids). The no-id call still answers only a RUNNING tournament. (c) **Pointer:** tournament items carry `resultsTournamentId` (own while running / finished, else the latest kept roster of the same template, else null); qualifier items (socket + REST) carry `resultsTournamentId` + `resultsQualifierId` (`qualifierResultsPointer`: own while starting / running or once finished PLAYED and still readable — `tournamentManager.hasStandings`; cancelled → null; scheduled / registering → the latest finished played event of the SAME qualifierType still readable — tonight's league card opens last night's results; 2026-11-26: also the latest KEPT roster tagged with that type, `latestQualifierResults`, which survives a restart). TournamentManager's own retention (`pruneEndedTournaments` 1 h, template 10 s) is unchanged. (d) **Kept finished items (2026-11-26 review fix):** after the live record of a finished NON-template, NON-qualifier event (custom, club, admin simulation) is dropped, `getTournamentList` keeps listing it from its roster for the rest of the keep window — `keptFinishedItemOf`: the card saved at the finish (`keptCardOf`, whitelisted viewer-independent fields), status 'finished', `registrantNames`, `resultsTournamentId` = itself, additive `resultsKept: true` + `finishedAt`; a club (unlisted) one ONLY to its own entrants (`rosterHasAccount` on the roster's account keys — the entryOfAccount rule; the keys are server-side only, never in an item or a standings answer). A template's roster is NOT listed (its registering card's `resultsTournamentId` opens it — poker-3d "Last results"); a qualifier's roster (tagged by `markQualifierFinished` → `tagFinishedStandingsQualifier`) is NOT listed (its home is the qualifier lobby). (e) **Restarts (2026-11-26 review fix):** every kept roster is written to Redis (`poker:finishedStandings:<tournamentId>`, `saveFinishedStandings`, TTL = the rest of the 25 h; written again when tagged; deleted when the size bound pushes it out; names at rest are PUBLIC names — `serializeFinishedStandings` applies publicNameOf; entrant ids + account keys are kept for the opaque tokens / club rule and never served) and read back in the boot Redis block (`restoreFinishedStandingsFromRedis` → `parseFinishedStandings`, validated → `restoreFinishedStandings`; log `finished_standings_restored`), so a deploy or a Railway variable change no longer loses last night's league / Sunday's weekly / a club or custom event's results or the pointers to them. WITHOUT Redis (REDIS_URL unset / down) the rosters are memory-only and a restart still loses them. What a restart still loses: a RUNNING event (rule 1 / 36 — voided, no results) and the finished qualifier's own registry ITEM (the next card of its type points at the results instead). Health `r2Play.lobbyLists` {noted, served, expired, evicted, noteErrors, persisted, persistErrors, restored, kept} (evicted / noteErrors / persistErrors should stay 0; persisted 0 = no Redis). Locked by tests/lobbyLists.test.ts. | 2026-11-25, 2026-11-26 |
| 39 | **A master merge reaches .online ONLY through `POST /api/internal/master-merge` (2026-11-14, duplicate accounts build, findings L3-6 / L5-4; `src/auth/masterMergeFold.ts`).** The master (poker-api `utils/onlineMergeFold.js`, after its merge COMMIT + the 15-min `merge-online-fold-retry` cron) asks for a FOLD of the merged-away (loser) master's local rows into the keeper master's: the row-25 boot-merge machinery with the KEEPER's row as the named survivor (`planAccountMerge(..., {survivorId})`, `writeMergePlan`, `repointChildRows`): chips / stars / scratch summed with the totals asserted, level ratchet, achievements union + pre-marked, child rows re-pointed, the loser row a tombstone; `is_admin` is never carried from the loser; a keeper with NO row gets the loser's row RE-KEYED (no fresh 50,000-chip row). Key `X-Merge-Fold-Key` = `MASTER_MERGE_FOLD_KEY` (>= 32 chars, sha256 + timingSafeEqual; unset = 403 to everything). The loser must be archived on the master (`/users/:id/me` with `X-Auth-Server-Key`: `archived:true`), else 409 `loser_not_archived`; could not ask = 500 `fold_failed` (retried); seated (a reserved seat, an extra-table seat, a seat leaving after the hand) or ALIVE in a RUNNING tournament (a qualifier being seated too) = 409 `player_seated` (the master retries; refix 2026-11-14: a registration alone or an eliminated entrant never makes it wait - the master gives up after 10 attempts). Idempotent per `mergeId` (`master_merge_folds`). The answer is sent right after COMMIT; the session end / progress re-read / wallet push run detached. `findLocalUserByMasterId` FOLLOWS a `folded` record (loser id -> the keeper's row; never a `nothing_to_fold` one) ONLY while the master still reports every merged-away account on the way `archived:true` (`configureFoldFollow`, set at boot; one `/me` call per hop, only for an id with no row of its own): a folded record CAN go stale - the master restores a loser without asking this server (Undo of a merge from before the build has no merge log, the Users-page Unarchive, an Undo after a fold whose call timed out). Active again = no follow (he gets his own new row; `master_fold_stale` + durable `MASTER_MERGE_FOLD_STALE`: his old progress is on the keeper's row, split by hand); could not ask = the sign-in is refused (retryable). A later fold's keeper chain asks the same for every hop, and its transaction refuses `keeper_chain_moved` (500, retried) when the target's own merge was recorded after the chain was resolved. A row reached by a follow never gets `is_admin` from the signer's claim; `identityStampPatch` never re-keys a row another master owns. A NEW table with a foreign key to users must be added to `REPOINT_SPECS` (else every fold refuses: `unhandled_foreign_keys`). Backfill of older merges: `scripts/backfill-master-merges.ts` (dry run by default; owner OK only). Pinned by `tests/masterMergeFold.test.ts` (its PGlite part runs only with `PGLITE_PATH` + `node --experimental-vm-modules`). | 2026-11-14 (owner: "Fix all", duplicate accounts review) |
| 40 | **.online admin = the WEBSITE's site admins, decided on EVERY admin action (2026-11-26, players/profiles build ON-2; owner DEC-21 (a): "league admins get no .online powers"; `src/auth/onlineAdmin.ts`, `src/auth/masterMe.ts`).** Every admin socket handler (getAdminStats, adminGrantChips, adminRestoreBalance, banUser / unbanUser, adminAdjustChips, adminKickPlayer, adminIPBan, adminToggleAdmin, adminClearIdentityStamp, adminBroadcast, adminMaintenance, adminForceCloseTable, adminResolveHeldHand, codes, promotions, season award, qualifier configs, the tournament director tools; refundSocialBracket's admin branch; the two broadcast admin actions through `adminOf`) asks `onlineAdminGate(auth)`: the session's master id (attested `masterUserId`, else the row's own stamp) -> the shared cached `fetchMasterMe` (60 s answers / 10 s failures, X-Auth-Server-Key) -> `roles` includes `siteAdmin` or `admin` = ALLOW; `archived` or roles without either (a `leagueAdmin` alone) = DENY `not_site_admin`; no answer or an EMPTY role list = DENY `admin_check_unavailable` (Pattern C — never trusted, never written); no master id (the legacy unstamped seed row, guests) = `not_signed_in`. Refusals keep their old fields and add `code`. The local `is_admin` column is only a MIRROR of the last definitive answer (UI hint + the LISTABLE "not an admin" rule): TRUE for a site admin, FALSE + durable `ADMIN_SYNC_REVOKED` for a definitive no, written only on the account's OWN row (a merged-away master on the keeper's row never touches it), refreshed in the background after every sign-in with a master id (`afterSignInIdentitySync`). A TRUE login claim sets the mirror ONLY under the kill switch (`loginClaimSetsAdminMirror`; review fix: until the auth-server's C7.3 claim change the claim is siteAdmin OR leagueAdmin, so a leagueAdmin-only sign-in flipped the mirror TRUE then FALSE + a durable ADMIN_SYNC_REVOKED on every sign-in); nothing grants power from it. A new site admin sees the admin tools from his next sign-in / reload. `fetchMasterMe` keeps a record with no / EMPTY roles only 10 s (it maps to admin_check_unavailable; contract C7.1). `adminToggleAdmin` keeps its handler and answers `{success:false, code:'admin_from_website'}` (audited `ADMIN_TOGGLE_ADMIN_REFUSED`, no write). `masterStillAdmin` uses the same rule. Kill switch `ONLINE_ADMIN_FROM_MASTER=0` (master outage) = the legacy column. Retire the legacy admin seed row with the BOOT op `RETIRE_LEGACY_ADMIN_SEED=dry-run` then `=apply` with owner OK, then unset (`src/auth/legacyAdminSeed.ts`, 90 s after boot, `[retire-seed]` lines + health `onlineAdmin.seedRetire`: admin off + banned + token bump, audit `ADMIN_SEED_RETIRED`, never deleted; refused above `RETIRE_LEGACY_ADMIN_SEED_MAX`, default 1). NOT `railway run scripts/retire-legacy-admin-seed.ts`: the Railway Postgres is not reachable from the dev box; the CLI only serves a reachable database. Ship order: poker-server first, THEN the auth-server `is_admin` = siteAdmin or admin claim change. Health `onlineAdmin`. Pinned by tests/onlineAdmin.test.ts. | 2026-11-26 (players/profiles audit AUTH-1 / ONLINE-4 / ONLINEDB-3) |
| 41 | **.online keeps each linked row's WEBSITE account status; the public lists follow it (2026-11-26, players/profiles build ON-3; owner DEC-8 (a); `src/auth/masterStatus.ts`).** Boot DDL adds `users.master_status` (`'archived' \| 'deleted'`, code-enforced) + `master_status_at` and PROVES both through information_schema; only then does `LISTABLE_USER_SQL` (a live binding in social/publicIdentity.ts; `RANKABLE_USER_SQL` re-builds with it) gain `AND master_status IS NULL` — a failed ALTER leaves the old rule (no 42703). A sweep 60 s after boot, then every `MASTER_STATUS_SWEEP_MS` (default 30 min, `0` = off), POSTs the master ids of every stamped, non-tombstone row (200 per batch) to the master's `/internal/account-status` (`X-Internal-Token` = INTERNAL_NOTIFY_TOKEN; answer in the same order, ids as sent): archived -> `'archived'` (hidden), deleted -> `'deleted'` (hidden, never downgraded), active -> NULL for an archived row (an Unarchive lists it again); `found:false`, a 404 (route not live yet), any error or timeout = NO change (fail open, `failOpen`). The first time a row becomes `'deleted'` it is ANONYMISED once, row locked, one transaction: display_name NULL, stats loses masterUsername / masterDisplayName / masterPhone / clientData / websiteName / displayNameBeforeBackfill (masterUserId KEPT as the audit link), customization + preferences `{}`, a non-`m:<uuid>` username -> `deleted:<id>`; chips, stars, level, counters, hand history, friendships and public_id are KEPT; durable `ONLINE_ACCOUNT_ANONYMISED` (local id only). EVERY sweep write is one locked read-check-write (`applySweepAnswer`): written only while the row still carries the master id the answer was for (canonical compare, not a tombstone), the new value computed from the LOCKED status - a fold that re-keys the row to the keeper while the sweep awaits the master is never overwritten with the archived loser's status, nor anonymised (`ownerChanged` in health). Hiding a row ('archived' / 'deleted') also bumps `token_version` (resume + legacy tokens die, like ban / kick), and `checkResumeRow` refuses a hidden row (`account_closed`). `adminClearIdentityStamp` clears an 'archived' status with the stamp (the sweep never asks an unstamped row again); 'deleted' stays. Live sessions and seats are not touched. Games-SUSPENDED players stay listed (DEC-8). A master-merge fold that RE-KEYS a row to the keeper clears its status in the fold transaction (`clearMasterStatusOnRekey`). Health `masterAccountStatus`. Pinned by tests/masterStatus.test.ts (+ the re-key case in tests/masterMergeFold.test.ts). | 2026-11-26 (players/profiles audit ONLINE-5 / ONLINEDB-2) |
| 42 | **A .online name is the PUBLIC name and follows the website; a full surname is never stored (2026-11-26, players/profiles build PRIV-4 + ON-7; owner DEC-2 (a); `src/auth/displayName.ts`, `src/auth/onlineNames.ts`).** The ONE public-name rule is shared with every repo (contract names C-1, same vector table in tests/onlineNames.test.ts): the chosen display name when it passes the display-name rule, else "First L." from the legal names (Title Case, accents folded, never "First ." / "First ?."), else the fallback. Every storage caller passes `fallback = null` (R-7); since ON-8 (hard rule 44) `createOrAdoptMasterRow` (masterRow.ts insert + adoption COALESCE) stores `storableDisplayName` too, so NO path stores 'Player'. The website follow and the backfill never write 'Player'. The three doors: oauthLogin / tokenLogin store `publicNameFromClaim(<username claim>)` (the claim is "First Last"; it used to be stored whole and shown at every table; an account with no first / last name signs in with its LOGIN SLUG as the claim, which `looksLikeLoginSlug` turns into null, never "Josh.hall2"), authWithTicket / the waitlist link store `websiteNameFromMe(<the /me they hold>)` (the old builder made "John ." with no last name, or stored the slug / phone with no first name). New rows stamp `stats.displayNameSource:'website'` + `websiteName`. After every sign-in with a master id (`afterSignInIdentitySync`, background, never blocking) the name FOLLOWS the website on the account's OWN row: source 'player' (setDisplayName stamps it in the same locked write as the name) or 'staff' is never touched (no master call); no source = `classifyLegacyName` (a name a door or the website produced -> 'website' - incl. the login slug `stats.masterUsername` / me.username, a 7+-digit name, a '?' name - anything else -> 'player', stamped); 'website' + a different website name -> compare-and-set of display_name + stats in ONE locked transaction (a concurrent rename wins). EVERY sync write, the stamps included, is that locked compare-and-set and is refused when the locked row's source is 'player' / 'staff' (`refuseSources`; a plain stats patch let a concurrent setDisplayName's 'player' be stamped back to 'website'). On a rename every live session takes it and gets `profileNameUpdated {displayName, source:'website'}`. Website names are not uniqueness-checked. Kill switch `ONLINE_NAME_FOLLOW_WEBSITE=0`. setDisplayName's "Name already taken" counts ACTIVE rows only (not banned, not a `mergedInto` tombstone, not a `claimedBy` guest; admin rows still count). One-time backfill of the ~168 stored full names (owner-approved; reasons full_name / stray_dot / login_slug - a slug row gets "First L." of a real stamped full claim name, else it is skipped `no_valid_name` and the sign-in follow fixes it): `ONLINE_NAME_BACKFILL=dry-run` (90 s after boot; counts + up to 8 local ids in a `[name-backfill]` line, one_time_ops `online_public_names_2026_11` status dry_run, NO row changed) -> owner reads it -> `apply` (once; per row compare-and-set, undo record `displayNameBeforeBackfill`, durable `ONLINE_NAME_BACKFILL`) -> unset; `undo` restores rows still holding the applied name (stamped 'staff' so the follow leaves them). Health `identityGuard.nameSync`, `identityGuard.nameBackfill`. Pinned by tests/onlineNames.test.ts, tests/setDisplayNameActiveRows.test.ts, tests/masterRow.test.ts. | 2026-11-26 (players/profiles audit AUTH-2 / GAP5-ONLINEDB-N1 / ONLINE-6 / ONLINEDB-6) |
| 43 | **Daily / weekly achievements and the daily hand-XP limit run on the DENVER calendar from 2026-12-01 00:00 MT - and nobody is paid twice (2026-11-26, players/profiles build ON-6; contract online C6; `src/progression/achievementWindow.ts`).** ONE window-key function (`achievementDayKey` / `achievementWeekKey` / `achievementWindowEnds`) replaced ProgressionManager's `utcDateKey` / `utcWeekStartKey` and authManager's `utcDateStr` / `utcWeekStartStr`: UTC days / UTC Sunday weeks before the FIXED cutover `ACHIEVEMENT_WINDOWS_DENVER_FROM_ISO` = `2026-12-01T07:00:00.000Z` (Denver midnight, a code constant - never "the first midnight after boot", which a restart in the 17:00-23:59 MT gap would turn into a second window), the Denver day / Denver Sunday week from it. At any Denver midnight the UTC date equals the Denver date and the UTC Sunday equals the Denver Sunday, so the ledger keys (`user_daily_achievements.claim_date`, `user_weekly_achievements.week_start_date`, ON CONFLICT DO NOTHING) are the SAME strings across the cutover: the transition day lasts 31 h (Dec 1 00:00 UTC - Dec 2 00:00 MST), the transition week Sun Nov 29 00:00 UTC - Sun Dec 6 00:00 MST. `achievementsList.windowEndsAt` counts down to the next Denver midnight / Denver Sunday (no poker-3d change). `HAND_XP_FULL_PER_DAY` shares dailyStats, so the full-XP day is the Denver day too. Never move the cutover to an instant that is not a Denver midnight, and never key a window off the boot time. Rollback note: rolling back past this after the cutover lets one 17:00-24:00 MT window pay a daily achievement a second time - avoid rollbacks in that span. Health `economy.achievementWindows {calendar:'utc'\|'denver', denverFrom}`. Pinned by tests/achievementWindowDenver.test.ts. | 2026-11-26 (players/profiles audit ONLINE-10) |
| 44 | **Names: 'Player' is never STORED, every sign-in answer uses ONE name rule, renames are limited and reach the SEATS; a seat's rank / look / hand-record identity is keyed by ACCOUNT, never by name (2026-11-26, players/profiles build ON-8 / ON-9 / ON-10; contract online C8.1 / C8.2 / C10 + R-6 / R-7; `src/auth/displayName.ts`, `src/auth/renameLimits.ts`).** (a) **ON-8:** 'Player' is the SHOW-time fallback only. `storableDisplayName` (the whitelist form, never 'Player' in any case) is what `createOrAdoptMasterRow` stores (insert + adoption COALESCE); `publicNameFromClaim` / `websiteNameFromMe` never return 'Player' either. A row with no valid name stores NULL. EVERY `loginResult.userData` goes through `signInNameFields(stored, {askForName})`: `displayName` = the stored name when it passes the rule and is not 'Player', else null; `username` = that or 'Player' (never `m:<id>`, a phone or a slug); `needsUsername` = no valid name on the OIDC doors (oauthLogin, tokenLogin incl. the legacy HS256 answer: `askForName: true`) and ALWAYS false on authWithTicket / resumeSession / the waitlist link (`askForName: false` - the live client would hold a player the waitlist link just SEATED on the choose-a-name screen while he is blinded off; he is asked at his next OIDC sign-in). Sessions keep the login handle as `username` (audit actor). (b) **ON-9:** `setDisplayName` refusals keep their `error` text and add `code` (`not_authenticated`, `name_length`, `name_chars`, `name_no_alnum`, `name_phone_like` - 7+ digits, accepted before and then shown as "Player" -, `name_reserved` - 'Player' -, `name_taken`, `rename_rate_limited` + `retryAfterSec`); `authManager.displayNameRefusal` is the one set-time rule (= the show-time rule). Per ACCOUNT, in memory, reset on boot: 3 renames per rolling 24 h (asked UNDER the row lock with "first name?", a failed write gives the slot back) and 10 attempts per rolling minute; the account's FIRST name (none stored, or 'Player', or a phone) and a save of the UNCHANGED name (exact text; the .online editor opens filled in) are never COUNTED against the 3 / 24 h, but EVERY attempt (a nameless account's too: a refused name_taken pick leaves him nameless) counts toward the 10 a minute (review fix 2026-11-26). A DB error answers `{success:false, error:'Could not save your name - try again.', code:'server_error'}` (never left to spin the live client, which has no timeout). Staff renames (DEC-3) do not use this handler. On success every live session of the account takes the name; `auth.username` is NO LONGER overwritten (audit actors drifted). The account's SEATS take it at the next HAND BOUNDARY: `queueAccountSeatRename` (main + extra-table sessions' seats + its reservation's seat) applies at once when `seatRenameAppliesNow` (WaitingForPlayers, or HandComplete outside the completion emits with fewer than 2 seats able to play - a lone player waiting for opponents; one broadcast), else the table's `beforeHandStart` hook (`applyPendingSeatRenames`) renames the engine seat, the sessions that hold it and the reservation together (the restore paths compare a reservation's name with the seat's) - every seat the account holds on that table AT the boundary (queued per table by ACCOUNT, so a seat move executed at the same boundary still renames), never a seat another account now holds; the hand being played keeps its dealt name. Entries of tables closed before their next deal are pruned at the next rename. TOURNAMENT tables too (review fix, contract C8.2 "each seat"): the alive entrant holding the seat (TournamentManager record; local id, else master id via `sameMasterId`, must be this account's - else seat and entry are left alone) takes the name WITH the seat, so standings, results and every rebalance move (which sit him down by the ENTRANT's name) agree with the seat, session and reservation; `moveTournamentSeatPointers` first runs `carryPendingSeatRename` (the queued rename of the moved seat goes to the target table - a broken source never deals again). A registration with no seat yet (sign-up lists, a qualifier re-entry) keeps its sign-up name. The website follow (hard rule 42) uses the same seat follow-up. (c) **ON-10:** `getGameStateForPlayer` attaches `seats[].rank` / `seats[].avatar` from the session in THAT SEAT INDEX (main, then extra-table; it holds the seat by playerId or carries the seat's name) - the old name -> session map gave two same-named players each other's rank and look. Every `handHistory` row carries `publicId` (additive; the opaque `p`+15 hex of the account behind the seat via seatAccountsOfTable / dealtInSeatAccount, null for a bot or no account; never an account id) - emitted, saved and the F11 copies. Never key a seat, a record or a client-side store by a display name again. Health `identityGuard.renames`. Pinned by tests/renameRules.test.ts, tests/onlineSeatNamesAndKeys.test.ts, tests/setDisplayNameActiveRows.test.ts, tests/masterRow.test.ts. | 2026-11-26 (players/profiles audit ONLINE-7 / ONLINEDB-4 / ONLINE-11 / GAP5-ONLINEDB-M1 / ONLINE-8 / ONLINEDB-5) |
| 45 | **Another player is looked up only among LISTED rows; friends lists drop closed rows; the All-Time board ranks like the period boards (2026-11-26, players/profiles build ON-11 + ON-13; contract online C11, C12 note, R-9; owner DEC-22 (a); `src/social/publicIdentity.ts`).** (a) **ON-11:** `requestProfile {userId}` and `sendFriendRequest {userId}` resolve through `getListablePublicNames` (LISTABLE: not banned, not an admin, not a merge tombstone, not a retired guest, not a closed website account) - `getPublicNames` (no filter) answered any id, so a scripted client read banned / merged / admin rows and mapped any local id to a public id. EXCEPTION: the viewer's OWN id / own public id is always answered (poker-3d asks `requestProfile {userId: myUserId}`; an admin row is not listable). `getPublicNames` stays for names of accounts the server already holds (a request's sender, entrants). `listFriends` joins only `FRIEND_VISIBLE_USER_SQL` rows = LISTABLE WITHOUT the "not an admin" clause (R-9: a site admin's existing friendships stay visible; it was unfiltered), a live binding that gains `master_status IS NULL` with LISTABLE; both are BUILT from ONE clause list in publicIdentity.ts (`LISTABLE_CLAUSES`; FRIEND_VISIBLE = that list minus `NOT_ADMIN_SQL`) - a new clause (ON-12's retired-guest rule) goes into that list and reaches both, never a hand-written copy (review fix); friendship rows are never deleted and `removeFriend` still clears any id. Per-account limits (in memory, reset on boot): 30 profile look-ups a minute (his own not counted) -> `profileData {username, publicId?, userId?, notFound:true, code:'rate_limited'}`; 20 friend requests an hour -> `friendError {code:'friend_rate_limited', message:'Too many friend requests - try again later.'}` (review fix: NOT the invites' `rate_limited` - the live poker-3d FriendSystem shows its invite text "Wait a minute" for that code and clears its invite-sent state; an unknown code reaches `message` in every live reader). Health `identityGuard.listedLookups`. (b) **ON-13:** `authManager.getLeaderboard` (the All-Time board) filters by `rankableUserSql()` (LISTABLE + not an unclaimed GuestNNNN row without a master stamp) - the predicate `economyDb.RANKABLE_USER_SQL` (Daily / Weekly / Season, season award) is now built from too, same text. Unclaimed guests stay in search / profiles until the DEC-22 retire step (on/after 2027-04-01, its own script). Pinned by tests/listedLookups.test.ts (+ PGlite), tests/publicNames.test.ts, tests/economyHandlers.test.ts. | 2026-11-26 (players/profiles audit ONLINE-12 / ONLINEDB-10 / ONLINEDB-9) |
| 46 | **The account's avatar look and settings are ALLOWLISTED, in and out (2026-11-26, players/profiles build ON-17; contract online C17; `src/auth/accountPrefs.ts`).** `updateAvatar` stores only `cleanCustomization(data)`: the customizer's style ids (`bodyType`, `hairStyle`, `topStyle`, `bottomStyle`, `accessory`: `[A-Za-z0-9_-]`, <= 32 chars), colours (`skinTone`, `hairColor`, `eyeColor`, `topColor`, `bottomColor`, `seatColor`: `^#[0-9A-Fa-f]{3,8}$`) and `faceShape` with only the six sliders (finite numbers clamped 0..1); `photo` and every unknown key are DROPPED (never refused); nothing is written for an all-junk patch; a cleaned patch over `CUSTOMIZATION_MAX_BYTES` (2048) is not stored -> `customizationUpdated {success:false, code:'too_large'}` (the success echo is unchanged: the CLEANED look). `updatePreferences` stores only `cleanPreferences(data)`: `masterVolume` / `sfxVolume` / `musicVolume` (clamped 0..100), `muteAll`, `showHandStrength`, `showPotOdds`, `skipAllInConfirmation`, `fourColorDeck`, `colorBlindMode`, `quickShowdown` (booleans), `fontSize` (`small` / `medium` / `large`); ack unchanged. `durableState.customization / .preferences` pass the same filters, so junk stored before is never sent (no DB rewrite). The lists = what poker-3d sends (gameStore DEFAULT_AVATAR + seatColor; settingsPrefs DEFAULT_SETTINGS + quickShowdown): a NEW client key must be added here in the same release, poker-server FIRST, or it is silently dropped. (Seat avatars are separately allowlisted at the seat by `sanitizeSeatAvatar`, hard rule 27 e.) Health `identityGuard.accountPrefs`. Pinned by tests/accountPrefs.test.ts. | 2026-11-26 (players/profiles audit ONLINE-17) |
| 47 | **`adminClearIdentityStamp` writes in ONE locked transaction (2026-11-26, players/profiles build ON-18; `src/auth/identityStampClear.ts`).** `clearIdentityStampLocked` = BEGIN, `SELECT id, stats, is_admin ... FOR UPDATE` (by local id, else the login username case-insensitive, one row), remove `masterUserId` from THAT locked value (clearMasterIdentityStamp: only that key; the descriptive keys stay), UPDATE (+ clear an 'archived' master_status when the column is proven, hard rule 41; 'deleted' stays), COMMIT - all on one client; unowned / not found = ROLLBACK, nothing written. The old plain read + whole-stats rewrite lost the counters (handsPlayed, handsWon, biggestPot, recovery flags) of a hand that completed in between. Rule for every stats writer: read-modify-write of `users.stats` only under the row lock (mergeUserStats, the sweep, the name sync, setDisplayName all lock). Answers unchanged. Pinned by tests/identityStampClear.test.ts (+ PGlite), tests/masterStatus.test.ts. | 2026-11-26 (players/profiles audit ONLINE-18) |
| 48 | **A seat's website photo key is its ACCOUNT's master id, never a name; no token phone (2026-11-26, players/profiles build PIC-4 + PRIV-13; contracts avatars C7, auth C6; `src/social/avatarRef.ts`).** (a) **PIC-4:** every `gameState` seat carries `avatarRef` - ALWAYS present (null for an empty / AI / account-less seat or no known master id), so a delta clears it - = the MASTER account id (canonical lower-case hyphenated uuid, `avatarRefOf`) of the account `seatAccountsOfTable` picked for that seat, the SAME account whose cosmetics and publicId the seat shows (`seatAvatarRefsOfTable`: the tournament entrant's masterUserId when the entrant is that account, that account's bound session's masterUserId then statsMasterUserId - a display key, never a grant -, the reservation snapshot, the absent-seat cache; only sessions OF that account count). Synchronous, no DB read inside the state build. poker-3d looks the website photo up by it ONLY (no name fallback), so a new seat path that changes which account a seat shows must keep these two in step. Leaderboard rows carry it too (period rows from their own stats; All-Time by one batched `masterIdsFor`, TOP-LEVEL `stats.masterUserId` only - a client blob can never spoof it). Never in a broadcast frame (broadcast/contract.ts), never the local id, never a client value. (b) **PRIV-13:** `oauthValidator` maps no `phone` / `phone_number` from either path; a token never carries a phone (the auth-server drops the claim; the live value was already absent), so the login key is the username claim. Pinned by tests/seatAvatarRef.test.ts, tests/priv13NoPhoneClaim.test.ts. | 2026-11-26 (players/profiles audit ONLINE-1 / ONLINE-19, PRIV-13) |
| 49 | **Incoming friend requests are COUNTED and PUSHED (2026-11-26, players/profiles build ON-4; contract online C4 + R-9; `src/social/friendManager.ts`).** `pendingFriendRequestCount(userId)` = the account's `pending` friendship rows the OTHER party sent, counted only when that party passes `FRIEND_VISIBLE_USER_SQL` (the same rows `listFriends` shows as `pending_in`; read-only). `friendRequestsPending {count}` goes (background, never blocking or throwing; an unreadable count is simply not sent) to: the signing-in socket at the start of `hydrateAndPushProgress` (oauthLogin, tokenLogin, authWithTicket, resumeSession, claimGuestProgress) and after the waitlist link's `loginResult` (it does not call hydrateAndPushProgress); every live socket of the recipient after `sendFriendRequest` (whose `friendRequestReceived` gains the additive `pendingCount`); the actor after `acceptFriendRequest`, after a `sendFriendRequest` that ACCEPTED his own pending one, and both accounts after `removeFriend` (= the lobby's Decline / a cancel; the existing DELETE path, no new deletes). The live lobby never showed incoming requests (0 friendships ever completed); poker-3d shows them with a count badge from this event, falling back to the `pending_in` rows of `friendsList` on an older server. A new friend path that changes a pending row must push the count too. Pinned by tests/friendRequestsPending.test.ts (PGlite with PGLITE_PATH). | 2026-11-26 (players/profiles audit ONLINE-4) |
| 50 | **Staff can see and fix a player's .online name; staff renames use the PLAYER's rules and are audited (2026-11-26, players/profiles build NAME-2 ".online"; contract names C-17 + R-7; owner DEC-3 (a), DEC-21 (a); `src/auth/onlineNames.ts` staffSetDisplayName).** Socket `adminSetDisplayName {userId, name}`, gated by the per-action .online admin decision (website site admins only; refusal `error {message:'Access denied', code}`), answers `adminSetDisplayNameResult {success:true, userId, displayName}` or `{success:false, error, code}` (`name_length` / `name_chars` / `name_no_alnum` / `name_phone_like` / `name_reserved` / `name_taken` / `user_not_found` / `server_error`). A name = the player's set-time rule (`displayNameRefusal`) + the ONE active-row uniqueness rule (`isDisplayNameTakenByOther`, also what setDisplayName calls), NOT rate-limited, stamped `displayNameSource:'staff'` (the website follow leaves it; overrides the player's choice). `name` null / blank = follow the website again: `websiteNameFromMe` of the shared cached /me, else "First L." of the row's own OIDC full name (`publicNameFromClaim(stats.masterDisplayName)`, never a slug), stamped `'website'` + `websiteName`; no valid name -> NULL (never 'Player'; the player is asked at his next OIDC sign-in); master unreachable AND no local name -> `server_error`, nothing written. Locked compare-and-set (applyDisplayNameIfUnchanged), re-read + one retry on a race. The target's live sessions take the name (never `auth.username`) + `profileNameUpdated {displayName, source}`; his seats via `queueAccountSeatRename`. Durable `ADMIN_SET_DISPLAY_NAME {targetUserId, from, to, source}`; the stdout [AUDIT] line prints only ids (`auditLog(..., {printed})`, D-9). Pinned by tests/staffRename.test.ts. | 2026-11-26 (players/profiles audit NAME-2 / STAFF) |
| 51 | **The guest carry-over closes at a FIXED date; unclaimed guests are retired by a dated, dry-run-first step, never deleted (2026-11-26, players/profiles build ON-12; owner DEC-22 (a); contract online C12; `src/auth/guestClaim.ts`, `src/auth/guestRetire.ts`).** (a) `peekGuestProgress` and `claimGuestProgress` answer `{success:false, code:'carry_over_closed', error:'Guest progress could be brought over until March 31, 2027.'}` from `GUEST_CARRY_OVER_CLOSES_AT_ISO` = `2027-04-01T06:00:00Z` (the end of 2027-03-31 in Denver; a code constant, never derived from a boot), before any read (poker-3d forgets the key on it). (b) The peek's `displayName` (the prompt says whose guest it is) = the guest row's display name when it is shown as itself (`isPublicDisplayName`), else its GuestNNNN username (`guestPeekDisplayName`): never null on success, never a phone, never 'Player'. (c) The retire step: every row `isClaimableGuestRow` accepts gets, in its own locked + re-checked transaction, `stats.guestRetiredAt` (ISO) and `token_version + 1` - never a DELETE, never a chip / star moved; one durable `GUEST_ROWS_RETIRED` audit row (counts + local ids). Dry run by default; `apply` REFUSED before the closing date and above the cap (default 250; ~202 measured). It runs ONLY as the env-gated boot op `RETIRE_UNCLAIMED_GUESTS=dry-run|apply` (90 s after boot; `RETIRE_UNCLAIMED_GUESTS_MAX`; the Railway DB is not reachable from the dev box) or the CLI `scripts/retire-unclaimed-guests.ts` against a reachable DB; owner OK first; unset after. (d) A retired row: `guestRowState` = not_a_guest (not claimable), and `LISTABLE_USER_SQL` (so FRIEND_VISIBLE and RANKABLE too) gains `position('"guestRetiredAt"' in COALESCE(stats::text, '')) = 0` - inert until the step runs. Health `guestClaims.closesAt` / `closed` / `retire`. Pinned by tests/guestCarryOverWindow.test.ts (+ the LISTABLE text in tests/listedLookups.test.ts). | 2026-11-26 (players/profiles audit ONLINE-12 / ONLINEDB) |
| 52 | **A running qualifier's late entry is the DIRECTOR's to reopen or close, at runtime (owner 2026-12-06 ~11:40 AM MT: "Also need a switch to open registration without restarting the server"; contract part A; section "Online qualifier LATE CLOSE …" sub-section (A3)).** `GET / POST /api/qualifiers/late-reg` (X-Internal-Token, fails closed 403; the GET is registered BEFORE `/api/qualifiers/:tier`) drive `TournamentManager.setLateEntryOverride`: 'open' clears any close and suppresses EVERY automatic close (elimination, tick, lazy read, entry tap; `lateEntryCloseArmed` false) until `until` or 2:00 PM (past 2:00 PM an `until` is required; at most start + 6 h) and ends hand-for-hand at once (`late_reg_open`); 'closed' = trigger / reason `'director'`, refused before any credit; 'auto' = the rules again at once. The late window has ONE effective end: **any new code that reads "is late entry open / when does it end" must read `tournamentManager.lateEntryOpenUntil?.(tid) ?? qualifierWindows(...).lateRegUntil` and `lateEntryClosedAtBubble(tid)` (its `trigger` 'director' = reason 'director'), never `qualifierWindows(...).lateRegUntil` alone** — the entry handler (`lateRegUntilNow()`), `qualifierListItem`, `qualifierLateRegStatus`, `tellQualifierNoShowReleases`, `handForHandInputs` and the broadcast world already do. Every accepted POST: log `qualifier_late_reg_switch`, durable audit `QUALIFIER_LATE_REG_SWITCH`, health `r2Play.qualifiers.lateRegSwitch`; a change tells the rooms (`late_reg_reopened` / `late_reg_closed`) and every lobby (`lateRegOverride` on every `broadcastQualifierUpdate`); changed:false tells nobody. 2026-12-08 (owner's pick): an 'open' of a late entry the rooms last heard OPEN is an extension — "extended until H:MM PM MT" (`extended:true`) and lobby `lateRegExtended` true; "open again" / `lateRegExtended` false only after a real close (any reason); review fix S2: held open (never closed) to an end EARLIER than the normal close = `lateRegExtended` null + `lateRegShortened` true (.online "Late entry open until H:MM PM MT"). In memory only. An Online League night is not the switch's (GET skips it, POST 409). Pinned by tests/qualifierLateRegSwitch.test.ts + rebalanceSafety H23. | 2026-12-06 (owner, the running Sunday weekly) |
| 53 | **A local ban is a local emergency tool with a reason; the ban is written FIRST and never depends on the master; the mirror is the durable outbox `local_ban_mirrors` (in order per account, retried, never deleted); a local ban refuses with `LOCAL_BAN_MESSAGE` (.online only), never the 'any games' sentence; never unban a merge tombstone or the retired admin seed (2026-12-14, player discipline step 9; P9-SPEC.md section 5; owner default 2026-12-14: on the master the mirror is RECORD-ONLY, a note, never enforced there; `src/auth/localBanMirror.ts`).** `banUser` / `adminIPBan` / `unbanUser` take an optional staff `reason` (at most 500 characters, `reason_too_long`; none = "No reason given (older .online dashboard)."; `adminKickPlayer` with none stores reason null), write the local row (an AWAITED `banUserDB` / `unbanUserDB`: a failed write answers `ban_not_saved` / `unban_not_saved` and queues nothing), THEN insert ONE outbox row (`enqueueMirror`) and kick the drain. The answer never waits for the master: `mirror` = `queued` / `not_linked` (the account has no master id) / `actor_not_linked` (the admin's session has none) / `enqueue_failed` (the insert threw or the table is not ready; the ban still stands). The drain (60 s tick + after every enqueue, single-flight; the tick is ALWAYS scheduled: while the table DDL has not succeeded, each tick retries it once (single-flight, `createLocalBanMirrorTick`), marks the outbox ready on success and drains; health `tableRetryFailures`; lease `next_attempt_at = NOW() + 2 min` per row so two instances never send a row twice, 8 s timeout) POSTs `/discipline/online-local-ban/internal` on `MASTER_API_URL` with X-Internal-Token (`INTERNAL_NOTIFY_TOKEN`; no token = nothing sent, rows wait): 2xx success = `sent`; any 400, 403 `actor_not_site_admin`, 404 `player_not_found` = `refused` (kept, never resent); 409 `online_scope_off`, 503, 429 `too_many_bans`, 401, a 404 without `player_not_found` = wait 60 min; anything else backs off 1/5/15/60 then 360 min forever (no give-up), indexed by the row's `failures` (consecutive non-wait failures; boot `ALTER TABLE ... ADD COLUMN IF NOT EXISTS failures`): a 60-min wait is not a failure, and `attempts` stays the total of every answer. An account's later row never passes its earlier pending row. An unban whose own mirror was not queued (`enqueue_failed` / `not_linked` / `actor_not_linked`) leaves the ban note, when the ban was mirrored, open on the main record: staff close it in the ADMIN APP (lift or void the note; after `enqueue_failed` / `actor_not_linked` the dashboard's unban toast says so) - that is the normal way out, not a second Unban. Server-side catch-up only: `unbanUser` on an account that is not banned answers `not_needed` unless its newest `pending` / `sent` mirror row is a ban (`openBanMirrorOf`: the unban mirror never got queued or sent); then it queues op `unban` (via `unban`, to that ban row's master id, `at` null, no local write; audit `UNBAN_USER` `mirrorCatchUp:true`) and answers that mirror status. It runs only when an Unban arrives for an account that is ALREADY unbanned on .online: the poker-3d dashboard shows Unban only on a row its list still has as banned, so it is reached only from an out-of-date list (a second admin's list, or an Unban sheet opened before the account was unbanned elsewhere), never from a button staff are sent to; each such press writes one more outbox row (an `actor_not_linked` one is never sent). `adminMirrorLocalBan {userId, reason}` (the dashboard's "Add to main record"; required reason) queues a `backfill` row for an existing local ban (`not_banned`, `system_ban`, `not_linked`, `actor_not_linked`, `already_mirrored`, `mirror_unavailable`); audit `LOCAL_BAN_MIRROR_BACKFILL` (durable). Reasons go to the durable audit rows (BAN_USER, UNBAN_USER, ADMIN_IP_BAN, ADMIN_KICK, LOCAL_BAN_MIRROR_BACKFILL) only: stdout prints `reasonGiven`, never the reason, an IP or a mirror key. `unbanUser` on a `mergedInto` tombstone or the `adminSeedRetiredAt` seed = `system_ban`, no write. `getAllUsers` items carry `masterUserId` + `banKind` ('ban' / 'merged' / 'retired' / null); `adminStats` carries `localBanMirrors` (latest row per account, + `noteOpen`) once the table is ready; health `localBanMirror` (counters, no ids). The chip-velocity auto-ban is not mirrored (no admin actor). Ship order: the master (mono) first, then poker-3d, then poker-server; the poker-server push waits for the owner's OK on `LOCAL_BAN_MESSAGE`. Pinned by tests/localBanMirror.test.ts + tests/bans.test.ts. | 2026-12-14 (player discipline step 9) |
| 54 | **The deck is NEVER dealt from SHA-256(seed): that digest IS the public commitment hash (platform sweep 2026-12-22, P0).** `deckCommitment` frames and `/api/fairness` publish `hash = SHA-256(seed)` BEFORE the hand; the shuffle's xorshift state was the first 16 bytes of that same digest, so anyone could rebuild every hole card and the board from the frame. `CardDeck.shuffle` now seeds the PRNG from `HMAC-SHA256(key = seed, 'deck-shuffle-v2')` (`deckShuffleDigest`); the commitment, the frames, the REST shapes and `verified` (`SHA-256(seed) === hash`) are unchanged, and the revealed seed still replays the order (same xorshift + Fisher-Yates over the HMAC bytes). `serialize()` adds `deckDerivation: 2`; `deserialize` replays a snapshot without it the OLD way (a pre-fix Redis snapshot keeps its cards). The domain-tagged shuffles (`shuffleForeignCards` `SHA-256(seed + ':' + domain)`, Short Deck `SHA-256(seed + ':shortdeck')`) were never the published hash and are unchanged. A NEW deal / reshuffle derived from a seed must use a keyed or domain-tagged derivation, never the commitment's own digest. Rule 6 (seeds held) still applies. Pinned by tests/platformSweepPs.test.ts + tests/CardDeck.fairness.test.ts. Test-only: the seeded bot simulations whose bounds and per-seed baselines were measured on the OLD order (fix3ManiacFullLine, fix4ManiacDeepFullLine, fix5ManiacNearAllIn, fix8HoldemFixup6, studDrawFiveCardDrawNoLimit) deal it through `tests/helpers/legacyDeckOrder.ts` (`pinLegacyDeckOrder`, inside their detEnv / seedAll; on the new order the same seeds dealt other hands and they missed their bounds with no bot change). A new simulation deals the real order; never import the pin from `src/`. | 2026-12-22 (platform sweep) |
| 55 | **`GET /api/qualifiers/:tier` serves names only to the shared X-Internal-Token; reads of the master credit list are single-flight (platform sweep 2026-12-22).** Anonymous: `{success, tier, count}` (it served full names, master ids, venues and dates); with `X-Internal-Token` = INTERNAL_NOTIFY_TOKEN: `{success, tier, count, players}` (phone stripped, as before). Only `weekly` / `monthly` (`QUALIFIER_LIST_TIERS`); any other tier is 404 `unknown_tier` (each new name forced a 50,000-row master read and a permanent cache entry). The late-reg GET stays registered BEFORE `:tier`. `POST /api/qualifiers/refresh` stays open: with the token it always re-reads; anonymous re-reads at most once per 60 s (`refreshed:false, retryAfterSec` otherwise, from the cache). `getQualifiedPlayers` shares ONE read in flight per tier (`qualifierReadsInFlight`; a caller whose `qualifierCacheGen` moved starts its own). Health `r2Play.qualifiers.creditReads {reads, joined}`. The uptime probes need only HTTP 200 on `/api/qualifiers/weekly`. | 2026-12-22 (platform sweep) |
| 56 | **A cash-out or buy-in refund credit carries ONE idempotency key and is retried by the prize ledger; never single-attempt (platform sweep 2026-12-22).** `walletCreditKey(kind, details)` mints `wallet:<kind>:<uuid>` when the chips leave the table / the refund is decided; `addChipsToUser(uid, amt, undefined, key)` writes the key's `prize_payouts` row and the credit in ONE statement (`IDEMPOTENT_CHIP_CREDIT_SQL`, a key already there credits nothing); a false answer goes to `settleFailedWalletCredit`, which settles the SAME key through `prizeLedger` (backoff, then `prize_ledger_pending`, retried every minute / at the shutdown flush / at boot). So a credit is paid exactly once even when the first attempt committed and its answer was lost. Durable audits `WALLET_CREDIT_RECOVERED` / `WALLET_CREDIT_PENDING_RETRY` (never grant a pending one by hand: the retry pays it); `*_FAILED` rows carry `retryKey`. Sites: `creditSeatStackToWallet`, `endCashReservation` table-gone, the guest stand-up, the quick-game end, `adminForceCloseTable`, and the qualifier re-entry / quick play / join / waitlist / rebuy / bracket escrow / additional table / tournament entry / invite refunds. `initDB` creates `prize_payouts` at boot. Health `r2Play.walletCreditRetry`. A NEW cash-out or refund path mints a key and hands a false answer to `settleFailedWalletCredit`. Pinned by tests/platformSweepPs.test.ts. **Same sweep:** a promo entry code is RELEASED (`redeemed_by` back to NULL) when the master ANSWERED that it did not issue the credit (4xx or its own 500; `entryCodeIssueRefused`), kept for the same player when the outcome is unknown (timeout, network, 502/503/504), and never claimed again once `master_credit_id` is set (`'already_issued'` when the master answered a dedup with no id); durable `REDEEM_ENTRY_CODE_FAILED`, health `r2Play.qualifiers.entryCodes`. A league re-entry writes durable `LEAGUE_REENTRY` (ids only). No `posted SB 0` / `posted BB 0` line or 0 `blindPosted` when an ante took the stack. | 2026-12-22 (platform sweep) |
| 57 | **A TOURNAMENT table gives 20 s a turn, and its finished hand stays on screen before anything moves on (owner 2026-12-27: "The turn timer needs to be changed to 20 seconds instead of 30 - the end of hand thing is sometimes way too fast and people can't see what happened").** Tournament table = `isTournamentTable(tableId)` (weekly / monthly qualifiers, the Online League, Sit & Go, club events). Cash, Spin & Go, heads-up and the other quick games keep 30 s and today's pace (1.5 s after a bot, 3 s after a human). (a) **Clock:** `TOURNAMENT_TURN_TIMEOUT_MS = 20000`, a plain literal beside `TURN_TIMEOUT_MS` (tests read both from the source). `armTurnTimer` picks it once per turn and keeps it on the `turnTimers` entry (`fullMs`); the frame (`currentTurnTimeoutMs`), the "I'm back" rest of the clock and the wedge watchdog (`fullMs` + 15 s) read that same number. The 3 s away clock and the 30 s draw-round clock are unchanged; there is no time bank. The lobby item says `turnSeconds` (= the constant / 1000; the app shows the line only when it is present). HARNESS TRAP: a test that slices `armTurnTimer` with a tournament table must put `TOURNAMENT_TURN_TIMEOUT_MS` in its scope - an unknown name becomes an inert stub and `setTimeout(fn, stub)` fires at once. (b) **Window:** `src/game/handEndWindow.ts` (pure): everyone folded 3 s; showdown 6 s, +1 s per pot after the first, +1 s per hand shown after two, max 8 s; an all-in run-out adds 1.2 s a street + 0.6 s (longest 12.2 s); nobody with a live session on a seat there and nobody watching: 1.5 s. One record per table (`handEndWindows`: hand number, ms, start, end), made ONCE per hand by `noteHandEndWindow`, the FIRST statement of the 'handResult' listener (before any frame and any await), never changed after. (c) **Who waits:** THE GATE is in `autoStartNextHand` (timers, sweeps, 'startHand' / Deal now all pass it): a window still open = re-arm for exactly what is LEFT and return; `scheduleAutoStart`, the bot path and the human path set their timer to what is left, so a re-arm neither shortens it nor stacks a second wait. A NEW path that deals must go through `autoStartNextHand`. `handleTableRebalance` treats such a table like a mid-hand one (`tournamentBreaksAwaitingHandEnd`); the short-table fill, the feed and the balance never take a player OFF it, and a single mover never gets a busted seat whose cards are still on screen (`tournamentMoverSeatAt`; a break, a late entry and a re-entry cannot wait, so they use such a seat LAST, his own busted one too: `seatShowsFinishedHand`); hand-for-hand starts the next round after the last window. (d) **What never waits:** the hand is SETTLED at once - pots, busts, places, prizes, saving, the bust check. Never hold a hand open on the server for display. A finished tournament's table is retired 60 s after the end, so its last hand gets its whole window. (e) **Frames:** every gameState carries `handEndMs` (the WHOLE window, 0 when none), `runoutFrom` (0 / 3 / 4 board cards when the betting closed, else null) and `runoutStepMs` (1200 or 0), seated and spectator, always present so the delta clears them. `PokerTable.boardAtRunout` is set only in the base `runOutBoard`, when the rest is really dealt (after an insurance / Crazy Pineapple hold), reset each hand; draw and stud games: null. The public stream feed's shape is unchanged. Health: `tournamentSafety.handEndWindow` {opened, nobodyThere, dealsWaited, breaksWaited, errors, tables, turnMs}; `errors` should stay 0 (a record that cannot be made logs `hand_end_window_failed` and the table deals as it used to). Pinned by `tests/handEndWindow.test.ts`, `tests/tournamentHandEnd.test.ts` and the "2026-12-27" cases of `tests/rebalanceSafety.test.ts` (one plays whole 27-player events on the real scheduler, with pauses and Deal now taps: run it after ANY change to a tournament deal, break or hold path). | 2026-12-27 owner |
| 58 | **A finished hand's record says when, where, the button, the run-out and the winner's best five; `bestFive` only next to cards the record already shows (owner 2026-12-27: the last hand feature).** Additive on the live `handHistory` event and the stored copies: `endedAt` (epoch ms), `tableName`, `tournamentName` (tournament tables; index.ts `handRecordPlaceOf`), `buttonSeat`, `runoutFrom`, and `winners[].bestFive` (`PokerTable.winnersOfRecord`, called by `emitHandCompletion` for every variant). `bestFive` is decided by the SAME record's own player row: contested showdown, not folded, hole cards shown. A pot won because everyone folded, a folded hand and a mucked hand never get a card out through it (rule 34's sibling). A record stored before this date has none of these fields: the app must read each as optional. No pot, chip or place changes. Pinned by `tests/handRecordFields.test.ts` and `tests/tournamentHandEnd.test.ts`. | 2026-12-27 owner |
| 59 | **While a league night or a qualifier is played, `getTournamentStandings` says who stands where NOW: chips including what he has in the pot until he folds, the table, your own row by ACCOUNT, which places are still open, and the event's numbers (owner 2026-12-29: "When people are playing in league or the weekly qualifier they want to know the standings while they play. It should show"; the league = "Online league").** Everything is ADDITIVE on `tournamentStandings`. The arithmetic is `src/game/liveStandings.ts` (pure), put together by `TournamentManager.getTournamentStandings(id, tables, { viewer })`, let out by `publicTournamentStandings`. (a) **A player still in:** `stack` = his seat's chips + what he has in the pot of the hand being played, UNTIL HE FOLDS IT - from then on the number on his plate, which is when he looks (`seatStackOf`: `totalInvestedThisHand` only while a hand is in progress and he has not folded, the rule the shutdown flush pays by; a hand stuck in Showdown after a payout fault is read through `restingShowdownHoldings`), `table` = the number at the end of his table's name (`tableNoOf`, as on the stream). His LIVE seat, never one he busted from; while he has no seat (a move, a break, a re-entry) the chips he was last seen with and no `table`. `chipCount` stays what it was: the seat's chips WITHOUT the pot. A player staff removed who buys back in while late entry is open is still in like everybody (`isStillIn` does not ask `disqualified`: his entry keeps it, and with it no result at the finish, as before). (b) **`isYou: true`** only on the asking account's own row (also once he is out / it is finished), only through `entryOfAccount(tid, tournamentViewerOf(socket.id))`, never by a name (two players can share one); signed out = on no row. A kept roster (from an hour after the finish, or after a restart) marks it only when every entrant has an account key (`keptRowIndexOf`); nothing new is stored. (c) **`placePending: true`** on the row of a player whose bust belongs to a hand-for-hand hand that is not settled at every table yet (`handForHandBustPending`, the rule his own notices go by): two busts of that hand can still swap places, at the seat bubble a seat with them. `finishPosition` keeps the provisional number (an older app takes null for still playing); a reader shows no place until the key is gone. (d) **`event`** only for a qualifier / league night being played or just finished: kind, type, the lobby card's league fields, `seatPackage`, `seatsForTop` (0 at a league night), `startingStack`, `tables` (those with a player still in), `lateEntryOpen` (a late entry or a re-entry is still taken, so a player who is out can still move down: the lobby card's window, the director's times and the recorded close; asking never applies a close that is due), and `entries` / `playersLeft` / `avgStack` / `level` / `bb` COPIED from the tables' own clock (`buildTournamentClockState`, built fresh: the game states' half-second memo can be behind the rows). A new number goes into the clock first, never a second formula here. `avgStack` = the stacks of the players still in and what is folded into the hands being played (it is won when they are over: the average does not move with a hand), added up, by how many they are (`averageStackNow`, `chipsStillIn`): entries x the starting stack was too high once a player had left WITH his chips (removed for sitting out, a no-show, a ban); it stays the answer while somebody has no seat yet or a table cannot be read. (e) **Must hold after EVERY action:** the stacks of the players still in and what is folded into the hands being played add up to entries x the starting stack, and nobody's `stack` moves during a hand before he folds it (only the chips of a disqualified or sat-out-removed player leave play with him). (f) **No login, local id, master id or phone:** a row is built key by key. (g) **It never throws into the socket** (an uncaught throw is the crash flush, which voids the event being played): a part that cannot be built is left out, a whole failure answers `null` (the app keeps the list it has); health `r2Play.lobbyLists.standingsFailures` (should stay 0), log `standings_part_failed` at most once a minute. (h) **Cheap:** everybody at the tables asks every 3-10 s; two passes over the tables (the stacks, the average), no DB, no await (80 players at 9 tables: about 1 ms, 10 KB). (i) **Not giving a hand away is the APP's job:** the server settles a hand at once (rule 57 d), so an answer can be ahead of what a table still shows (an all-in's board being turned over); the app holds it until the winner is shown. Pinned by `tests/liveStandings.test.ts` (whole events played on the real tables, every answer checked against the tables and, byte for byte, against the code of 48aaf42). | 2026-12-29 owner |
| 60 | **The last player with chips is never asked when there is nothing left to decide (league audit of five nights 2026-12-31; owner 2027-01-01: "Fix all").** `PokerTable.nothingLeftToDecide()`: exactly one player can still act, everybody else in the hand is all in, and no seat has more in front than he has (a FOLDED one counts only while he has to match it: a folded bring-in or blind; a leaver's own bet above that was taken back and is owed by nobody). Then the betting is over: `owes()` is false, `roundSettled()` is true, `setFirstActivePlayer()` names nobody, and the board is run out. Before, a big blind facing an all-in for less than the blind was asked for a call of nothing, and somebody away was folded out of a pot he could not lose chips in (2 of 3,461 hands on 13 nights; nobody was hurt yet). When a LEAVER makes it true in the middle of a round, `foldSeatOutOfHand` calls `runOutIfNothingLeftToDecide()` (health seatTeardown `ranOutNothingLeft`). Pineapple keeps the turn of the round its discard is picked in (before the flop; Crazy Pineapple: on the flop), or the server would throw a card away for him; a hand that ends at the deal leaves a pending bomb pot for the next deal. No pot, chip or winner changes: `tests/nothingLeftToDecide.test.ts` replays both stored hands and 4,500 random hands in 9 games with and without the rule. | 2027-01-01 owner |
| 61 | **A sign-in whose seat an older connection of the SAME account still holds ASKS that connection; it does not wait for the ping timeout (league audit of five nights 2026-12-31; owner 2027-01-01: "Fix all").** The claim of F80 only waited: up to 65 s (`pingInterval` 20 s + `pingTimeout` 45 s). On five league nights players watched their own seat 57 times that way, up to 54 s, and 11 turns ran out. Now `noteHeldSeatClaim` calls `askSeatHolders`: one extra engine ping to every connection the claim waits for. Any packet back within `HELD_SOCKET_PROBE_MS` (3 s, + 0.25 s so a busy server reads what already arrived) = alive: it keeps its seat (two devices: "Go to my table") **and when it ends while the claim (130 s) still stands, its own page has `ANSWERED_HOLDER_GRACE_MS` (10 s) to come back first** (a one-second drop of the phone he plays on used to give the seat to the other page at once; nobody back = the other page gets it, where the tournament has moved the seat meanwhile). No such wait when its line ended by a `ping timeout` (the disconnect handler's `reason`): that page was silent for 65 s already. Silence = `closeSilentSeatHolder` closes it (`conn.close(true)`), its ordinary 'disconnect' reserves the seat and `adoptReservationByPendingClaim` hands it over, the path the ping timeout takes. **Named:** a holder the signing-in page names itself (handshake `auth.previous` = the connections this page had before and never uses again, one id or a list of at most 12, newest last; poker-3d `socketService.prepareHandshake`) is not asked but closed right after the sign-in, every time (no limit: it cannot repeat); the name can only ever close a connection of the same account that holds the claimed seat. **Told:** the page gets `seatHeldByOldConnection {tableId, seatIndex}` BEFORE its `loginResult`, so a tap it queued waits for `reconnectedToTable` (an older app ignores it; a second device gets it too and has nothing queued). **An idle window claims nothing:** a page that sat signed in for a while without a seat says so (`auth.seated === false`) and, unless it names a holder itself, leaves no claim: an idle laptop page that came back by itself used to take the seat from a phone that was silent for 4 s (counted `idlePages`, log `idle_page_claims_no_seat`). Anything but the plain `false` claims as always: a page that was only just opened or reloaded MUST claim. **An app from before this release says nothing about itself** (neither `previous` nor `seated`): nobody is asked for it, the claim waits for that line to end as before this release (another browser = another device: taken to be alive, its own page comes back first); a tab left open on the laptop, or a second window of the same browser, that came back after a blip would else take the seat from a page that is silent for a moment. So the app ALWAYS says something (`previous: []` on a fresh page). **The app asks too** whether its connection is alive, by asking for the namespace `/are-you-there`: socket.io refuses it at once by itself ("Invalid namespace"). Never make a namespace with that name, nor one made on demand (`io.of` with a pattern or a function): the app would take a living line for dead. **One close per claim** (`claim.closing`): an account has one reservation, so closing two dead tabs at two tables in the same moment ended the first seat; the other one ends at its own ping timeout. Never a Multi-Table View connection, never during the shutdown flush, never when the new connection is gone / seated / another account by then, at most 3 closes of a silent one an account a minute; it never throws into the sign-in. Nothing is acted for the seat by the hand-over (F46: his turn clock goes on). Log `silent_seat_holder_closed`; health `r2Play.heldSeatClaims` (`oldConnection`: `closed`, of which `named`; `errors` should stay 0). Pinned by `tests/absentSeat.test.ts` ("the old connection is asked") and, on real sockets, `tests/heldSeatProbeReal.test.ts`. | 2027-01-01 owner |

**Ship order for rules 37 / 38 (and anything else that adds a field poker-3d reads), 2026-11-26:** ship poker-3d first, then poker-server. Every new poker-3d line is gated on a server field, so a new client against the old server shows today's text; the reverse (new server, old bundle) loses the sit-out warning toast, the removal reason and the short-table hold line. On league days (Mon-Sat), poker-server restarts only before 3:00 PM MT or after 11:30 PM MT: a restart from 3:00 PM releases that night's registrants (rule 36). The Sunday weekly freeze (no Railway deploys Sun 8 AM until its results) still applies.

## Surface area

### REST routes (see CONTRACTS.md)

- `POST /api/internal/master-merge` - the master-merge fold (hard rule 39; header `X-Merge-Fold-Key`; answers 200 folded / already_folded / nothing_to_fold, 400, 403, 409 player_seated / loser_not_archived, 500 fold_failed)

- `GET` / `POST /api/qualifiers/late-reg` - the director's late-entry switch (hard rule 52; X-Internal-Token, fails closed 403; GET `{success, qualifiers: LateRegStatus[]}`, POST `{qualifierId?, mode:'open'|'closed'|'auto', until?, by?}` → `{success, changed, lateReg}`; 400 bad_mode / bad_until, 404 no_running_qualifier / qualifier_not_running, 409 several_running / not_allowed). The GET is registered before `/api/qualifiers/:tier`.

- `GET /api/fairness/:tableId` — last 50 deck commitments (2026-10-24: a running qualifier's entries without the seed: `seed: null, seedHeld: true`; 2026-12-22: a hand outside any event — cash, private, club, quick tables — is always `seed: null, seedPrivate: true`; hard rule 6)
- `GET /api/fairness/:tableId/:handNumber` — verification record for an event hand once its event has ended; held / private hands: the commitment only (no computedHash / verified)

### Socket.io events

See `src/index.ts`. Key events:
- Player: `action` (fold/check/call/raise/allIn, with nonce)
- Admin: `adminGrantChips`, `adminRestoreBalance`, `banUser`, … — all gated by `onlineAdminGate` (website site admins, hard rule 40); refusals add `code` (`not_site_admin` / `admin_check_unavailable` / `not_signed_in`); `adminToggleAdmin` answers `{success:false, code:'admin_from_website'}` and never writes
- Local ban (hard rule 53): `banUser` / `unbanUser` / `adminIPBan` / `adminKickPlayer` take an optional `reason`; answers add `code` on refusal and `mirror` (+ `banSaved` on `adminIPBanResult`); `adminMirrorLocalBan {userId, reason}` -> `adminMirrorLocalBanResult`; `adminStats` adds `localBanMirrors` (entries carry `noteOpen`), `getAllUsers` items add `masterUserId` + `banKind`.
- Server emits: `deckCommitment`, `tableState`, etc. (`deckSeedRevealed` is a PokerTable event the server records; it reaches NO client — F162, confirmed by the owner 2026-12-22, hard rule 6)
- Tournament sit-out limit (hard rule 37): `tournamentSitOutWarning`; gameState `mySitOutLimit`; `reason: 'sat_out_limit'` on elimination notices.

### Env vars

| Name | Required? | Purpose |
|---|---|---|
| `REDIS_URL` | Recommended | Provably-fair commitment buffers across redeploys + (since 2026-11-26) the finished tournament rosters behind the lobby's Results lists / Last results pointers (`poker:finishedStandings:<id>`, TTL = the rest of 25 h, read back at boot; hard rule 38 e): unset, those results are lost at every restart. Hand snapshots are written to it but never restorable (per-boot table ids — hard rule 1): unset, nothing about hands changes |
| `LOG_LEVEL` | Optional (default `info` prod) | Pino level |
| `ADMIN_PASSWORD` | **Unused** (2026-10-11) | The admin seed and the password `login` are gone (AUTH-8/15); a set value only logs a reminder to remove it |
| `ADMIN_PHONE` | Optional, no default | Only the one-time admin recovery grant at boot (already applied) looks a row up by it; unset = skipped. The hardcoded default (a real phone number in this public repo) is removed |
| `OAUTH_CLIENT_SECRET` | **Required in prod** (boot-throws if missing) | Basic-auth secret for auth-server `/token/introspection` — validates EVERY .online OAuth login (`src/auth/oauthValidator.ts`). MUST equal GCP SM `poker-prod-poker-server-client-secret`; rotate ONLY via `rotate-poker-server-secret.sh` at workspace root. Wrong-but-present value = green deploy, all logins 401 — caught by the boot/30-min preflight (`/api/health` → `authClient`) since 2026-07-06 |
| `OAUTH_CLIENT_ID` | Optional (default `poker-server`) | Introspection client id |
| `AUTH_SERVER_URL` | Optional (default `https://auth.americanpubpoker.online`) | Introspection base URL |
| `AUTH_SERVER_BYPASS_KEY` | **Required in prod** (silent degradation if missing) | Sent as `X-Auth-Server-Key` on unauth master-API `/users/:id/me` fetches (ticket login, waitlist) AND gates `reportAuthEvent` auth-health telemetry — unset means telemetry is a silent no-op and those fetches break under `REQUIRE_AUTH_ENFORCE=1`. = master API's value |
| `MASTER_API_URL` | Optional (default prod Cloud Run URL) | Master API base for user fetches + auth-event reporting |
| `MASTER_MERGE_FOLD_KEY` | Required before the master's `MERGE_ONLINE_FOLD_ENABLED=1` (unset / shorter than 32 chars = `POST /api/internal/master-merge` answers 403 to everything: FAILS CLOSED) | 2026-11-14 (hard rule 39): the shared secret of the master-merge fold; the SAME value on poker-prod-api. A NEW secret, never `INTERNAL_NOTIFY_TOKEN` (the 2026-10-21 Railway breach left that one unrotated, and this route moves chips). `/api/health` `masterMergeFold.keyConfigured` (a boolean, never the key). The fold's archived check also needs `AUTH_SERVER_BYPASS_KEY` (without it every fold answers 500 `fold_failed`, logged `archived_unknown:bypass_key_unset`) |
| `ONLINE_ADMIN_FROM_MASTER` | Optional (unset = ON) | 2026-11-26 (hard rule 40, ON-2): `.online` admin powers come from the website's site admin roles, asked per admin action. **`0` = kill switch for a master outage only**: the legacy local `is_admin` column decides again |
| `MASTER_STATUS_SWEEP_MS` | Optional (default 1800000 = 30 min) | 2026-11-26 (hard rule 41, ON-3): how often the website account-status sweep runs (read before each run; floor 60 s). **`0` = sweep OFF** (rows keep their last status; the LISTABLE clause stays on while the column exists) |
| `ONLINE_NAME_FOLLOW_WEBSITE` | Optional (unset = ON) | 2026-11-26 (hard rule 42, ON-7): a linked row whose name came from the website follows a website rename at sign-in. **`0` = kill switch** (names stay as stored; a player's own pick is never followed either way) |
| `ONLINE_NAME_BACKFILL` | **Unset** except during the one-time run | 2026-11-26 (hard rule 42, PRIV-4): `dry-run` -> `apply` -> unset (owner-approved shortening of stored full names to "First L."); `undo` restores. Each value needs a restart inside the allowed window; the op runs 90 s after boot |
| `JWT_SECRET` | Required for legacy HS256 login **and resume tokens** | If unset in prod, legacy HS256 token auth is DISABLED (forgery guard, `src/auth/authManager.ts:19-28`) — OAuth login unaffected. Since 2026-10-09 it also derives the resume-token key (`getScopedSigningKey`); unset in prod = resume tokens OFF (`/api/health` `resumeSessions.enabled:false`) and the guest carry-over cannot verify guest tokens. Rotating it revokes every resume token and makes old guest tokens unclaimable. |
| `SENTRY_DSN` | Optional | Exception capture |
| `INTERNAL_NOTIFY_TOKEN` | **Required in prod** | `X-Internal-Token` for the master's internalAuth routes: qualifier-credit consume/refund/issue, qualifier schedule/register/results, and (2026-10-07) the play gate's `/users/:id/play-status/internal`. Unset = suspension checks FAIL OPEN (visible as `playGate.internalTokenConfigured:false` on `/api/health`). Since 2026-11-04 (bots review, A-simulate) `POST /api/tournament/simulate` FAILS CLOSED like `/api/qualifiers/overflow`: no token set → 403 (trimmed, constant-time `internalTokenMatches`) |
| `QUALIFIER_OVERFLOW_TABLES_MAX` | Optional (default **unlimited**, owner 2026-10-22: "No cap on extra tables") | Online qualifier overflow tables in play per event (owner 2026-10-22). Unset / blank / `unlimited` / garbage → no cap; a number sets a cap (floored, no upper clamp); **0 = OFF** (every-seat-alive late entry / re-entry refused `no_seat`, credit refunded, as before). This is only the value AT BOOT (changing a Railway var restarts the process, and a restart cancels a running qualifier). While the server runs, change it with **`POST /api/qualifiers/overflow` `{"max": N}`** (or `{"max": "unlimited"}`) + header `X-Internal-Token` (= `INTERNAL_NOTIFY_TOKEN`; no token configured → always 403). No restart is needed, and the value lasts until the next boot. Shown as `r2Play.qualifiers.overflow.cap` on `/api/health` |
| `QUALIFIER_TABLE_BALANCE` | Optional (unset = ON) | Online qualifier TDA table balancing (2026-10-23, lifecycle S2; section "Online qualifier TABLE BALANCING"). **`0` = OFF** = no balance move at all, hand end or pre-deal (only the lone-overflow feed and the Rule 1 / Rule 2 breaks move anyone — and, S4 review fix-up, the early rooms' ONE leveling pass at the 11:00 deal, the start's seating; the tables-open lead at 0 stops that too); the fewest-alive placement of late entries / re-entries STAYS (it never reads the switch: an ordering only), so OFF is not a full revert of S2; anything else = on. Only the value AT BOOT (a restart cancels a running qualifier). While the server runs, switch it with **`POST /api/qualifiers/balance` `{"on": 0}`** (or 1 / true / false) + header `X-Internal-Token` (no token configured → always 403). Shown as `r2Play.qualifiers.balance.on` on `/api/health` |
| `QUALIFIER_BREAKS` | Optional (unset = ON) | Online qualifier scheduled breaks (2026-10-23, lifecycle S3; section "Online qualifier CLOCK, BREAKS, PAUSE"): a 5-minute break after every 5th level. **`0` = OFF** (levels run back to back, as before S3); anything else = on. Only the value AT BOOT (a restart cancels a running qualifier). While the server runs: **`POST /api/qualifiers/breaks` `{"on": 0}`** (or 1 / true / false) + header `X-Internal-Token` (no token configured → always 403). Read at each level boundary; turning it off never ends a break already running (`POST /api/qualifiers/pause {"paused":false}` does). Shown as `r2Play.qualifiers.breaks.on` on `/api/health` |
| `QUALIFIER_TEST_TIME_SCALE` | **Never set on Railway** (rig only) | Divides the qualifier ENGINE's level and break lengths (60 = a 12-minute level runs 12 s, the break 5 s) so the local rig can play a whole event in minutes. Inert by construction in production: `qualifierTestTimeScale` answers 1 whenever `NODE_ENV=production` or ANY Railway runtime variable is set (`RAILWAY_ENVIRONMENT`, `_NAME`, `_ID`, `RAILWAY_PROJECT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_DEPLOYMENT_ID` — nixpacks does not set NODE_ENV). Clamped 1..120; the lobby's advertised 12-minute levels never change. Shown as `r2Play.qualifiers.testTimeScale` on `/api/health` (must read 1 in prod) |
| `QUALIFIER_TABLES_OPEN_BEFORE_MIN` | Optional (default 10) | Online qualifier EARLY ROOMS (2026-10-23, lifecycle S4; section "Online qualifier EARLY ROOMS (T-10)"): this many minutes before the start the tables open, the online registrants sit down and the tournament is HELD (no card, no blind clock) until the start second, when the no-shows are released and refunded as before and every table is dealt. Clamped 0..30, garbage → 10; **`0` = OFF** = the 11:00 start of before (with S1's on-time timer). Only the value AT BOOT (a restart cancels a running qualifier). While the server runs: **`POST /api/qualifiers/tables-open` `{"minutes": 0}`** + header `X-Internal-Token` (no token configured → always 403); send it BEFORE 10:50 MT to stop the early open (a hold already open still deals at 11:00). AFTER the open, **`{"minutes": 0, "closeOpen": true}`** also undoes every open hold (its tables close, nothing was dealt, every registration and credit kept; the event starts at 11:00 the old way) — S4 review fix-up. Shown as `r2Play.qualifiers.preStart.leadMin` |
| `QUALIFIER_HAND_FOR_HAND` | Optional (unset = ON) | Online qualifier HAND-FOR-HAND at the seat bubble (2026-10-24, owner 2026-10-23; section "Online qualifier HAND-FOR-HAND at the seat bubble"): once late registration is SETTLED — after the late close (2:00 PM or the early close) OR, since 2026-12-06, from 1:00 PM once the early close is ARMED (late entry may still be open at 11; a late entry back to 12 ends it, `not_bubble`) — with 2+ tables and alive = the seat package's last paid place + 1 (Sunday: 11), every table plays one hand per round and waits for the others; same-hand busts are placed by starting stack. **`0` = OFF** (every table deals on its own, busts placed by bust order, as before); anything else = on. Only the value AT BOOT (a restart cancels a running qualifier). While the server runs: **`POST /api/qualifiers/hand-for-hand` `{"on": 0}`** (or 1 / true / false) + header `X-Internal-Token` (no token configured → always 403); OFF releases an engaged event at once, ON also re-arms an event its watchdog tripped (a round stalled 90 s past the 4-minute mark, or past the 10-minute hard cap — a slow round that is still moving is never tripped). Shown as `r2Play.qualifiers.handForHand.on` on `/api/health` |
| `ALLIN_INSURANCE` | **Leave unset** (owner 2026-10-24: "Turn it off") | `1` turns the all-in insurance (cash-out) offer back on at cash / private / club Hold'em tables. Hard rule 30. |
| `BOT_STACK_CAP_BUYINS` | **Leave unset** (owner 2026-10-24: "No limit at all") | A whole number N >= 1 brings back the ring-table bot reset: a bot above N buy-ins drops to one buy-in at the next hand. Unset / 0 / junk = bots keep every chip they win. Hard rule 28 (b). |
| `CASH_TABLE_TARGET_OCCUPIED` | Optional (default **7**, owner 2026-11-25: "Lets make it to where bots auto fill room to 7 players"; was 5) | How many SEATED players (people count) the bots top a cash / home-game / club table up to once someone sits there: at the sit-down and at every hand boundary (`fillWithAI`), trimmed back to it between hands as more people sit (`trimExcessAI`). One takeable seat is always left open, so a 9-max shows 7 seated and 2 open and a table capped lower (home game / club `maxSeats`, 5-card draw 6, 6-card Omaha 6, stud 8) fills to its cap - 1. A whole number 2..8; unset / junk = 7. A table nobody sits at keeps the heartbeat floor of 3 (`LIVE_ROOM_MIN_OCCUPIED`, not an env). Tournament, qualifier, league and quick-game tables never use it. Changing it restarts the service (hard rule 36). Test: `tests/botFillTarget7.test.ts`. |
| `ANTHROPIC_API_KEY` | Optional (unset = table commentary OFF) | The AI table-commentary line on notable hands (never at a qualifier table). Bots review 2026-11-04: sent only to a table room someone is in (seated players or spectators) — a bot-only table never calls the API. Health `engine.commentary` = {keyConfigured (a boolean, never the key), minIntervalMs, calls, delivered, emptyReplies, failed, skippedNoAudience} |
| `SCRATCH_CARDS_PER_DAY` | Optional (default 10, owner 2026-11-04) | Bots review E7: scratch cards a user can bank from hands per DENVER day (`tickScratchProgress`, one atomic UPDATE). A whole number >= 0; `0` = no cap (the no-deploy rollback); unset / junk = 10. A capped player is told once a Denver day (serverAnnouncement `scratch_daily_limit`; fix round 2 SCD-2: the day is marked only once the notice went to a connected socket, re-checked after the awaited tick). Health `economy.handRewards.scratchCardsPerDay` / `scratchCapped` / `capNotices`. Fix round 2 (ECON-R2 / SCD-1): the cap's two columns (`users.scratch_earned_on` / `scratch_earned_today`) are added by initDB; a failed ALTER is logged `[scratch-cap-columns]` and flagged (`economy.handRewards.scratchCapColumns.alterFailed`), and while a column is missing a tick (Postgres 42703) runs the pre-cap UPDATE (no daily cap, counted `uncappedTicks`) so scratch progress never stops; the cap is back at the first boot whose ALTER succeeds |
| `HAND_XP_FULL_PER_DAY` | Optional (default 1000, owner 2026-11-04) | Bots review E12: rewarded hands per day (the account's dailyStats window — the Denver day from 2026-12-01 00:00 MT; a UTC day, rolling at 5-6 PM Denver, before it: hard rule 43, ON-6) at the full 5 hand XP; past it a rewarded hand earns 1. `0` = no cap; unset / junk = 1000. The idle-hand window (E5) is a code constant (`IDLE_HANDS_REWARD_LIMIT` = 30), not an env: the first 29 dealt-in hands in a row with no voluntary chip (a call, bet, raise or all-in; a blind, an ante, a bring-in or a server auto-action never counts) still earn; from the 30th such hand in a row on, the per-hand rewards stop (hand XP, the scratch tick, the 'played' windows / missions, the lifetime hands played — and, fix round 2 ECON-R1, the lifetime hands won and the HUD VPIP / PFR / 3-bet sample) until the account puts a chip in voluntarily again (that hand earns, and the count starts over). The run is kept in memory: a boot resets it, the 30-minute record eviction does not. Health `economy.handRewards.handXpFullPerDay` / `xpReduced` / `xpSkipped` |
| `ONLINE_GUEST_PLAY_ENABLED` | **Leave unset** | EMERGENCY ROLLBACK ONLY. `1` re-allows guest `register` and no-account play, against the 2026-10-07 owner rule "nobody plays .online without an American Pub Poker account". Suspended players stay blocked either way. Shown as `playGate.guestPlayEnabled` on `/api/health` |
| `ONLINE_REPORTS_ENABLED` | **Leave unset** until the master's `DISCIPLINE_REPORTS=1` is live and the owner has approved the report wording (unset = OFF; only the exact value `1` turns it on, read per request) | 2026-12-11 (player discipline step 7, "Report a player"; `src/social/reportPlayer.ts`, `src/social/tableChatRing.ts`). Off: `getReportConfig` answers `enabled:false` (poker-3d hides every report entry) and `reportPlayer` answers `reports_off`. On: a signed-in player may report a player they sit with now or share a stored hand with (last 7 days; sections 1-5 of the master's published Code, never 6 "The venue"); the report is relayed to the master's `POST /discipline/reports/internal` with `X-Internal-Token` = `INTERNAL_NOTIFY_TOKEN` (and `MASTER_API_URL`, both already set; no token = nothing sent, the player gets the retry sentence). The table chat ring records either way, in memory only (lost on restart). Nothing is ever sent to the reported player; no texts. A change restarts the service: only in the allowed windows (hard rule 36: never Mon-Sat 5:45-11:30 PM MT, never Sunday from 7:45 AM until the weekly results; restarts only before 3 PM or after 11:30 PM MT). Turning it on while the master's `DISCIPLINE_REPORTS` is off makes every report fail closed with the retry sentence |
| `RAILWAY_GIT_COMMIT_SHA` | Set by Railway (git-push deploys only) | 2026-11-02 (broadcast P1-S0): `/api/health` `commit` (and `broadcast.commit`) = this value (7-40 hex, lower-cased; anything else null). A `railway up` upload carries no git metadata: `commit: null`. That Railway sets it on this service is UNCONFIRMED until a git-push deploy shows a hash (src/deployInfo.ts) |
| `BROADCAST_FEED` | Optional (unset = ON) | 2026-11-02 (.online tournament broadcast): the `/broadcast` namespace (src/broadcast/wire.ts), the public program feed for the OBS broadcast page. `0` = OFF at boot: every handshake refused `feed_off`. While the server runs, NO restart: **`POST /api/broadcast/feed` `{"on": 0}`** (or 1 / true / false) + header `X-Internal-Token` (no token configured = always 403): off disconnects every /broadcast socket (audited `BROADCAST_FEED_SET`). Never change env during an event (a restart cancels a running qualifier); use the route. Shown as `broadcast.feedOn` on `/api/health` |
| `BROADCAST_SITGO` | **Leave unset** (unset = Sit & Go streaming OFF) | 2026-11-02 (broadcast fix round 2): exactly `1` (at boot; surrounding spaces ignored) lets a TEMPLATE Sit & Go be broadcast (`t:<tournamentId>`; club / custom tournaments never are). Unset, `0`, `true` or anything else = OFF: a Sit & Go key answers `not_broadcastable` at `bc:subscribe` (public and delayed keys), `broadcastIssueToken` / `bc:producer:mintKey`, `bc:producer:setEvent` and `/api/broadcast/:eventKey/results` (404); `/api/broadcast/events` and the producer's event list name no Sit & Go; a finished one is not archived; a `sitgo` channel binding persisted while it was on is kept but shows nothing. Qualifiers are unchanged either way. Why off: Sit & Go players get no streaming notice and no opt-out UI yet, so do NOT set it until they do. Changing it needs a restart (never during an event: a restart cancels a running qualifier). Shown as `broadcast.sitGoOn` on `/api/health` (src/broadcast/eventKey.ts `sitGoBroadcastOnOf`) |
| `BCAST_MAX_PER_IP` | Optional (default 8) | 2026-11-02: KEYLESS /broadcast sockets per real client address (the default namespace's 25 does not apply there); clamped 1..1000. Refusal `too_many_connections`. Review fix: a keyed session (a verified output / producer / delayed key) does not count here |
| `BCAST_MAX_SOCKETS` | Optional (default 300) | 2026-11-02: KEYLESS /broadcast sockets in total (Facebook is the audience, not this feed); clamped 1..10000. Refusal `too_many_connections`. Review fix: keyed sessions have their own budget (`BCAST_MAX_KEYED`), so anonymous sockets can never lock OBS / the producer panel out |
| `BCAST_MAX_KEYED` | Optional (default 50) | 2026-11-02 (broadcast review fix): /broadcast sockets holding a VERIFIED key, in total (their own budget; the key is verified before any cap). Refusal `too_many_connections` |
| `BCAST_ALLOWED_ORIGINS` | Optional (default the .online origins) | 2026-11-02 (broadcast review fix): a KEYLESS /broadcast handshake from a browser page must carry one of these Origins (comma list; `*` = any). Default `https://americanpubpoker.online`, `https://www.americanpubpoker.online`; localhost / 127.0.0.1 (dev) always; no Origin header (not a browser page) is left to the caps. Refusal `origin_not_allowed`. Keyed handshakes are not origin-checked |
| `BCAST_PACKETS_PER_10S` | Optional (default 200) | 2026-11-02 (broadcast review fix, P1): packets a /broadcast socket may send per 10 s across ALL its events (bc:* and the producer API); past it the socket is disconnected (`broadcast_packet_budget_exceeded`, health `counters.overBudget`). Also: `bc:resync` at most 2 per 2 s per socket (excess dropped silently), a stream's resync snapshot reused for 1 s |
| `BCAST_KEY_LIST_WAIT_MS` / `BCAST_PERSISTED_RETRY_MS` | Optional (10000 / 2000) | 2026-11-02 (broadcast review fix): after a restart a keyed handshake WAITS (at most this long) for the persisted key list instead of being refused `revoked` (the page used to drop its key for good); still not loaded = `registry_loading` (retryable, the page keeps its key; fix round 2 renamed it from `starting`, which the server no longer sends). The list is read right after registerBroadcast and re-read with backoff (from 2 s, capped 60 s) until it loads |
| `BROADCAST_TOKEN_SECRET` | Needed for broadcast keys (unset = keys OFF; the public feed still works) | 2026-11-02 (broadcast P2-S4, src/broadcast/broadcastToken.ts): HS256 secret of the broadcast keys (32+ characters; shorter / unset = every key refused `secret_unset`, and the producer panel cannot start). Keys: `broadcastIssueToken` (signed-in admin: isUserAdmin AND the login's is_admin claim) and `bc:producer:mintKey`; scopes output / producer / delayed (delayed, P5: `holecards_off` while `BROADCAST_HOLECARD_POLICY` is off, `issuer_not_allowlisted` unless the issuer is in `BROADCAST_HOLECARD_ISSUERS`); at most 12 h; jti + metadata in Postgres `broadcast_tokens` (never the token). **Never rotate it during an event** (an env change restarts the server, and a restart cancels a running qualifier): revoke a key in the producer panel instead. Shown as `broadcast.secretConfigured` on `/api/health` |
| `BROADCAST_HOLECARD_POLICY` | **Leave unset until the owner's security review** (unset = `off`) | 2026-11-02 (broadcast P5, owner: "Hole cards: shown on a 5-MINUTE delayed feed"; src/broadcast/holeCardDelay.ts + delayedFeed.ts, hard rule 34): `delayed` = a key with the `delayed` scope gets the event 5+ minutes behind with each hand's hole cards once that hand has ended live; `after_event` = the same feed, faces only once the event is over; anything else = `off` (delayed keys cannot be minted, `bc:producer:holeCardsSwitch` / `delayedPin` / `setFeed delayed` answer `holecards_off`, nothing is recorded). ON also needs the producer switch (starts OFF at every boot) from an allowlisted issuer. Kill switch, no restart: the producer switch off, or **`POST /api/broadcast/holecards` `{"on": 0}`** + header `X-Internal-Token` (no token configured = always 403; `{"on": 1}` is refused `issuer_not_allowlisted`: only the producer switch turns cards on) — drops every delayed session and wipes the buffer (audited `BROADCAST_HOLECARDS_SET`, durable). Shown as `broadcast.policy` / `broadcast.delayedFeed` on `/api/health` (counts only) |
| `BROADCAST_HOLECARD_ISSUERS` | Needed to turn hole cards on (unset / empty = **nobody**) | 2026-11-02 (broadcast P5): comma-separated MASTER user ids who may mint a `delayed` key and turn the producer hole-card switch on. **Intended value: the owner's master id only** (owner 2026-11-02: "default allowlist: owner only"). Fail-closed: empty = every delayed mint `issuer_not_allowlisted` and every switch-on refused. A key whose issuer leaves the list is dropped at the next 250 ms tick (after the restart that the env change causes) |
| `BROADCAST_HOLECARD_DELAY_MIN` | Optional (default 5) | 2026-11-02 (broadcast P5, owner: the minimum AND default delay is 5 minutes, configurable upward): the delayed feed's delay in minutes. Never under 5 (no env or API can lower it), at most 240; junk = 5. A producer can set a longer one per channel with `bc:producer:setFeed` `{mode:'delayed', delayMin}` (the delayed sessions of that channel's event use the longest) |
| `BROADCAST_HOLECARD_TABLES` | Optional (default `featured`) | 2026-11-02 (broadcast P5): `featured` (owner: the featured table; a producer may pin one with `bc:producer:delayedPin`) or `final_table` (only while the event is at its final table) |
| `BROADCAST_HOLECARD_SHOW` | Optional (default `all`) | 2026-11-02 (broadcast P5): `all` (every hand dealt at the featured table, folded ones too: the TV norm) or `vpip` (only seats that voluntarily put chips in, plus the hands tabled at a showdown) |

## Deploy pre-flight

CI runs on every push/PR:
1. `npm run lint` — tsc --noEmit (typecheck)
2. `npm test` — Jest tests (including regression guards)
3. `npm run build` — tsc compile

If CI is red, do NOT `railway up`. Fix the typecheck/test failure first.

Never deploy, restart or change a Railway variable Mon-Sat 5:45-11:30 PM MT
(Online League nights, hard rule 36), nor Sunday from 8 AM until the weekly's
results are in.

## Rollback

```
railway rollback
# OR redeploy a prior commit:
git checkout <prior-sha> && railway up --service poker-server
```

**Rolling back BELOW R2 needs `users.chips` turned back to INTEGER FIRST (R3, S3-3).** R2 migrates the column to BIGINT (`migrateUsersChipsToBigint`, run `MERGE_START_DELAY_MS` after boot once the previous container is gone — `scheduleChipsBigintMigration`). A pre-R2 build (e.g. ea9f108) has no int8 → number parser (`src/economy/schema.ts` `installInt8Parser`): pg hands it chips as a STRING, its hydrate drops a non-number and EVERY account it loads shows the fresh-init 10,000 wallet (refill / bracket replies carry string balances) until the column is INTEGER again. Server-side money paths stay correct (additive SQL), but do this before the old build serves:

1. `SELECT max(chips) FROM users;` must be < 2147483647 (INT4 max; prod max 1,999,755,231 on 2026-10-11). If not, do NOT roll back below R2.
2. While the R2 build is still serving (it reads INTEGER and BIGINT alike), in ONE transaction: every user trigger that names the column must be dropped and re-created around the ALTER, exactly as the migration does (Postgres refuses "cannot alter type of a column used in a trigger definition"). List them first — `SELECT tgname, pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid = 'users'::regclass AND NOT tgisinternal;` — today that is only the account-merge credit redirect:
   ```sql
   BEGIN;
   SET LOCAL lock_timeout = '5s';
   LOCK TABLE users IN ACCESS EXCLUSIVE MODE;
   DROP TRIGGER trg_redirect_merged_account_credit ON users;
   ALTER TABLE users ALTER COLUMN chips TYPE INTEGER;
   CREATE TRIGGER trg_redirect_merged_account_credit
     BEFORE UPDATE OF chips, stars, scratch_cards_available ON users
     FOR EACH ROW WHEN (OLD.stats::text LIKE '%"mergedInto"%')
     EXECUTE FUNCTION redirect_merged_account_credit();
   COMMIT;
   ```
   (re-create any other listed trigger from its own `pg_get_triggerdef` text; a lock timeout changes nothing — retry.)
3. Then `railway rollback` / redeploy the older commit. Redeploying R2+ later migrates the column to BIGINT again by itself.

## Common workflows

### Fixing a state-machine wedge

1. Reproduce the bad state in `tests/PokerTable.test.ts` — start with the
   minimal scenario (heads-up, mid-bet, etc.)
2. Confirm the test FAILS with current code
3. Fix in `src/PokerTable.ts`
4. Confirm test PASSES
5. Commit both files together
6. `railway up` (or push and let CI verify first)

### Adding a new socket event

1. Handler in `src/index.ts` — gate by `isUserAdmin` if admin-only
2. Add to client emit path (poker-3d `tableStore.js` / `socketService.js`)
3. If new REST or unauth contract, update CONTRACTS.md
4. A handler that seats a socket or makes it a spectator: a seat the socket
   already holds is left through `handlePlayerLeave` first (P-a — a live
   tournament seat is kept, never overwritten), then
   `detachSocketFromOtherTables` runs BEFORE the session / spectator view is
   bound (P-g, row 23; `tests/rebalanceSafety.test.ts` wiring test)
5. A handler that acts for a seat on the player's behalf (a timeout, an
   orphan, a sit-out on his turn at a tournament table) goes through
   `autoActForSeat` (P-i, row 23 — never a bare `playerCall`); a new path
   that gives a tournament seat back runs `bannedAccountRefusal` after
   `assertPlayable` (P-k)

### Online qualifier late entry / re-entry rules (owner 2026-10-22)

Owner: "There should be late entries until 2pm, re entries if they have more
credits and each entry consume a credit". Each rule is ONE constant in
`src/game/qualifierSchedule.ts` — change it there, nowhere else:

- `QUALIFIER_LATE_REG_MS` (3 hours): late entry AND re-entry close this long
  after the start. Weekly (Sunday) and monthly (3rd Saturday) both start at
  11:00 AM Denver, so they close at 2:00 PM. It drives the register window,
  the late seat, the re-entry window, the too-few-players cancel, the no-show
  notice and the lobby's `lateRegUntil` / `signupClosesAt`. The master's
  `/qualifiers/schedule` must keep listing an open event for at least that
  long after its start, or an event still waiting for 2 players is cancelled
  `removed_from_schedule` early (a RUNNING event is never affected).
  **2026-10-24 (owner 2026-10-23: "Fix both"): late entry and re-entry ALSO
  close EARLY, whichever comes first** — see "Online qualifier LATE CLOSE AT
  THE SEAT BUBBLE, HELD SEEDS, HELP TOOLS OFF" below. (Until 2026-12-06 the
  early close was the moment the SEAT BUBBLE, `seatsForTop + 1`, was reached,
  at any time — SUPERSEDED, next paragraph.) `lateRegUntil` / `signupClosesAt`
  stay the 2:00 PM contract; the lobby's `lateRegOpen` / `signupOpen` say
  whether it is open NOW.
  **2026-12-06 (owner: "Late entry shouldn't close until atleast 1pm and after
  that when it reach 10 players"): the early close is NOT before 1:00 PM
  (scheduledAt + 2 h) and then at `seatsForTop` left (Sunday: 10), not
  `seatsForTop + 1`.** It is checked at every elimination, by the 30 s
  qualifier tick (a field already at 10 or fewer at 1:00 PM) and before any
  credit is consumed on a late entry / re-entry tap. The lobby / update
  payloads carry it as `lateRegCloseNotBefore` (ISO) +
  `lateRegCloseAtPlayersLeft`, plus `playersLeft` (alive while running; pushed
  after every elimination). Same section, 2026-12-06 sub-section (A2).
- `QUALIFIER_MAX_REENTRIES` (null = no cap): a busted entrant re-enters as
  often as he holds an unused credit of the tier. Every entry (the first and
  each re-entry) consumes exactly ONE credit through the master's atomic
  consume; a refused / failed entry refunds it. A per-event `qt.maxReEntries`
  still caps.
- The re-entry re-checks, after its LAST await, that he is still out and the
  window still open (a second tab's re-entry is refused `already_registered`
  and refunded — it used to seat him twice). With no never-used seat left it
  takes a BUSTED seat, his own first (`seatQualifierReentrantOnBustedSeat`,
  log `qualifier_reentry_busted_seat`). When every seat is alive a NEW table is
  opened (overflow tables, next section); only with those off or capped is a
  late entry / re-entry refused `no_seat` with the credit returned. Health:
  `r2Play.qualifiers.lateEntries`.
- Lobby item: `reEntriesLeft` = his unused credits of the tier from the CACHED
  credit list (never awaited by the 10 s lobby poll), plus `creditsHeld`,
  `maxReEntries`, `reEntries` (CONTRACTS.md). Rig: scratchpad
  `qrig/scenario-latere.js`. The cached list follows every consume / refund /
  issued credit this server makes at once (`noteQualifierCreditChange`, called
  from the three master-credit transport helpers — a new credit path must go
  through them), and a list read in flight across such a change is never
  cached as fresh (`qualifierCacheGen`).
- **Ships only with mono `d01522e6`** (the master's consume: `FOR UPDATE` +
  `redeemed_at IS NULL`). The older API answers two concurrent consumes for one
  player with the SAME credit id; `qualifierCreditHeldByConcurrentEntry` then
  keeps that credit (no refund, the second call refused) when the other call
  has already recorded it, but only the API fix closes every ordering.
- Known limit (pre-existing, owner to decide): a qualifier still ENDS the
  moment one entrant is left, even before 2 PM (`TournamentManager`
  `alivePlayers.length <= 1` → `finishTournament`); later late entries and
  re-entries are then refused `registration_closed`. And a consume the master
  commits after the 6 s abort is lost (`credit_error`, no id to refund) —
  needs a master idempotency key.

### Online qualifier OVERFLOW tables (owner 2026-10-22: "Build it for Sunday")

Before: when every seat of a running qualifier was alive, a late entrant or
re-entrant was refused `no_seat` (credit refunded) — nothing ever added a table
to a running tournament, and free capacity hovers at 0-8 seats (Rule 1 breaks a
table at 9 free), so a first-hour wave of late arrivals was turned away. Now:

- **Open.** After the existing seat searches fail (late entry:
  `seatQualifierLateEntrant` → `seatQualifierLateEntrantOnOverflowTable`;
  re-entry: empty seats → busted seats → `seatQualifierReentrantOnOverflowTable`),
  `openQualifierOverflowTable` creates ONE table — only when no table of the
  tournament has a placeable seat (empty or busted), so at most one table is
  ever under-filled. 9 seats, the CURRENT level's blinds / ante, minBuyIn = the
  starting stack; mapped in `tournamentTables`, appended to the live tableIds
  (`TournamentManager.addTable`), given its progress listener. **Never**
  `bootstrapTournamentTables` / a second `tournamentManager.onEvent`: listeners
  APPEND, and a second one posts the results twice. The one bootstrap listener
  already reads the live tableIds (blind-ups, eliminations, the finish, the
  retirement). Log `qualifier_overflow_table_opened`.
- **Cap + kill switch.** `QUALIFIER_OVERFLOW_TABLES_MAX` in
  `src/game/qualifierSchedule.ts` (6 = 54 extra seats) counts overflow tables of
  the event still in play; Railway env `QUALIFIER_OVERFLOW_TABLES_MAX` overrides
  it at boot (clamped 0..20, garbage → 6) and **0 = OFF** — exactly the old
  `no_seat` refund. Cap reached → `no_seat` refund, log
  `qualifier_overflow_cap_reached`.
- **Runtime kill switch (review fix-up — use THIS during the event).** Changing
  the Railway var restarts the process, and a restart CANCELS a running
  qualifier: the shutdown flush releases and refunds every entrant. So during
  the Sunday freeze the cap is changed live, with no restart:
  `curl -s -X POST https://poker-server-production-60c0.up.railway.app/api/qualifiers/overflow -H 'Content-Type: application/json' -H "X-Internal-Token: $INTERNAL_NOTIFY_TOKEN" -d '{"max":0}'`
  (`setQualifierOverflowTablesMax`). Use the token from the environment and
  never paste it into a chat or a web form. It is the same value poker-server's
  Railway env and the master share.
  - Answers `{success, previous, cap, live}`. A missing or wrong token gets 403,
    and so does every request when no token is configured (fails closed). A
    non-numeric `max` gets 400 and nothing changes.
  - **0 = OFF:** no new overflow table, and no feed into a lone one. Overflow
    tables already in play are NOT closed: they hold live stacks, so they play
    on and the rebalance breaks them as usual.
  - Raising the cap again re-opens the path at once. The value lasts until the
    next boot, which reads the env again.
  - Logged and audited as `qualifier_overflow_cap_set`. Health shows
    `overflow.cap` (the value in force) and `capChanges`.
- **Every refusal refunds exactly once.** Kill switch, cap, a create / addTable
  throw, a seat that cannot be taken, a refused reinstatement: the empty table
  is closed again (`closeUnusedQualifierOverflowTable`) and null goes back into
  the caller's EXISTING `no_seat` refund. An overflow seat keeps the one credit
  consumed; places stay 1..N (`addLateEntrant` / `reinstateForReentry`).
- **Alone.** A lone entrant is dealt nothing and pays no blinds (2 alive are
  needed). His frames say so: `qualifierRegistrationResult` /
  `qualifierTournamentStarted` gain `overflowTable: true` (+ `waitingForPlayers:
  true` while he sits there alone, `qualifierOverflowSeatFlags`); the
  QUALIFIER_LATE_ENTRY_SEATED audit carries them too.
- **First deal.** A fresh table sits in WaitingForPlayers and nothing else deals
  it: `startFreshTournamentTable` (overflow tables ONLY; >= 2 alive; through
  `tournamentDealHoldReason`) runs from `scheduleDealAfterTournamentSeat` (its
  new WaitingForPlayers branch — the second arrival), the feed, and the 5 s
  sweep (`serviceQualifierOverflowTables`, the backstop after a pause / a
  pending rebalance; it also forgets broken / retired overflow tables). Log
  `qualifier_overflow_first_deal`. Review fix-up: the seat hook's call is
  DEFERRED (`setImmediate`), never made inside the registration that seated him.
  The deal follows `qt.players.push` / the re-entry's `reentryCreditIds` (what
  the shutdown flush and the cancel refund from) and the result frames. And
  `startFreshTournamentTable` never throws: a throw is counted in
  `firstDealErrors` (log `qualifier_overflow_first_deal_failed`), and the sweep
  retries the deal while the table still waits.
- **Feed (TDA balancing).** At every tournament table's hand boundary
  (`autoStartNextHand`, after the under-5 wait, before the deal):
  `feedLoneQualifierTable` moves the player due that table's BIG BLIND to a
  lone overflow table — only if the lone entrant is PRESENT (a live, own,
  not-sitting-out session: an absent seat is dealt in on the clock, feeding him
  only gives chips away), no rebalance is possible (`planTournamentRebalance`
  null — one would seat him or fill his table), the source has >= 6 alive
  (`QUALIFIER_OVERFLOW_FEED_MIN_SOURCE`, never below 5) and is the fullest, and
  the mover is present too. The stack moves whole (`sitDown` allowBelowMin),
  every pointer follows (`moveTournamentSeatPointers`, 'playerMoved'), nothing is
  left pointing at the emptied seat; on the overflow table's first hand he posts
  the big blind. It never throws and never stops the source's deal. Each counter
  says what actually happened (review fix-up):
  - `feedErrors` (log `qualifier_overflow_feed_failed`, `moved:false`): NOTHING
    moved. Either a check threw, or the guarded move (sit-down → pointers →
    source seat stood up) failed and was rolled back, leaving the stack on its
    seat.
  - `feeds` (log `qualifier_overflow_fed`): the stack sits at the lone table and
    the source seat is empty. This counts whatever follows.
  - `feedFollowUpErrors` (log `qualifier_overflow_feed_followup_failed`,
    `moved:true`): the move STANDS but a follow-up threw (the stale-pointer
    clean-up, a broadcast, or the lone table's first deal). Chips are conserved,
    and the 5 s sweep deals the lone table.

  Off while the runtime cap is 0. Stable: after it the lone table has 2 and
  still no room elsewhere.
- **Heads-up — by design, an owner call (review).** The feed fills a LONE
  overflow table to exactly 2. Those two play heads-up while every other table
  is full, until the next bust anywhere or another late arrival. Busts are rare
  in the first hour. A bust lets Rule 1 / Rule 2 break the overflow table back
  (`rebalanceSafety` C3 / C12).
  - **SUPERSEDED 2026-11-25 (FIX 1, owner: "a tournament table must never deal
    with fewer than 4 players" while 2+ tables play):** the overflow table is
    held at 2 and the short-table fill (right after the feed, same source
    boundary, no switch) brings it to 4 — its first hand is 4-handed, never
    heads-up, whatever the balance switch says. The text below (the heads-up
    stretch, "with the balance OFF the old behaviour is back") is history. See
    "Short tables (FIX 1)".
  - **2026-10-23 (lifecycle S2): the TABLE BALANCE now evens an overflow table
    past 2.** At each hand end of the fullest table (>= 6 alive), when the
    overflow table has at least two fewer, the player due that table's big
    blind moves there too, until every table is within one ([9,9,1] → feed →
    [8,9,2] → … → [7,6,6]). The heads-up stretch lasts about one hand per
    table. With the balance switch OFF (`QUALIFIER_TABLE_BALANCE=0` or
    `POST /api/qualifiers/balance {"on":0}`) this bullet's old behaviour is back.
    See "Online qualifier TABLE BALANCING".
  - Nothing checks how many tables the tournament has left. When the FINAL
    table is full (9 alive, nothing busted) at a late entry or re-entry, a
    second table opens again and the feed pulls a final-table player into
    heads-up against the fresh 50,000 stack, until the next bust merges them
    back. (Since S2, with the balance on, the two tables even out to 5 / 5 over
    the next few hands; the next bust still merges them — 9 alive fit one table.)
  - No chips or credits are at stake.
  - Full TDA balancing (keep feeding until tables are within one player): DONE
    2026-10-23 (lifecycle S2, next section but one). Refusing overflow at the
    final table is still a separate change.
- **Breaks.** Overflow tables are ordinary tables to the rebalance: the next bust
  anywhere lets Rule 1 break the (smallest) overflow table into the freed seats
  (deferred while it is mid-hand, as every break). Churn (open → break → open)
  is correct, just noisy.
  - **Since S2 each cycle relocates more (review, 2026-10-23; by design).** The
    balance spreads an overflow table out before the next bust breaks one:
    [9,9,9,1] → feed + 5 balance moves → [7,7,7,7] (28 alive, 4 tables), then
    the next bust (27 <= 3 x 9) lets Rule 1 break a 6-7 player table: about
    12-13 relocations per open → break cycle, against about 3 before S2 (the
    feed's 1, then the 2-player table broken). This is what a live room does
    during late registration (a new table is balanced, then broken when the
    field drops); no chips move, each moved player may sit out one hand
    (folded into a mid-hand target, or the F13 dead zone). If it proves too
    noisy on the day: `POST /api/qualifiers/balance {"on":0}` (section "Online
    qualifier TABLE BALANCING") — the overflow tables then play heads-up as
    before.
- **Health:** `r2Play.qualifiers.overflow` = { opened, closedUnused, refusedCap,
  openFailed, lateEntriesSeated, reentriesSeated, feeds, feedErrors,
  feedFollowUpErrors, firstDeals, firstDealErrors, capChanges, live, cap }
  (`feedErrors` / `feedFollowUpErrors` / `firstDealErrors` / `openFailed`
  should stay 0; `cap` is the value IN FORCE, runtime changes included).
- **Tests / rig:**
  - `tests/r2Qualifiers.test.ts`, B1-B13. Its world runs with the kill switch by
    default, so the older no_seat tests keep their meaning. Since the review
    fix-up, B3, B11 and B12 run a production-shaped world: a 9-seat table with
    every seat alive and the REAL `tournamentDealHoldReason` (it used to be a
    stub that always allowed the deal). The B3 CONTROL shows the old 2-seat toy
    world holds `rebalance_pending` under the real hold. B13 covers the runtime
    route.
  - `tests/rebalanceSafety.test.ts`, C1-C12.
  - `tests/qualifierPlaces.test.ts`, A1-A2.
  - Rig scenario: scratchpad `qrig/scenario-overflow.js` (+ `.report.json`).
    It runs the real dist with socket bots: the runtime kill switch and cap, a
    late entry opening a table, the feed, the first deal, late entries filling
    the tables, a re-entry opening a second table, the finish, one results
    POST, places 1..N, the credit ledger, and chip conservation (the winner ends
    with exactly 50,000 x entries).
  - Rig results on 2026-10-22, on the review fix-up's dist:
    - `scenario-overflow` passed 31/31 twice. The first run's single miss was
      the script reading `qualifierTournamentStarted` before it arrived; the
      script now waits for it.
    - On the same dist: `scenario-reentry` 32/32 and `scenario-full` 28/28
      (after a rig fix: its "seat kept" check used a bot that had already
      busted).
    - `scenario-edge` passed 14/14 with `QUALIFIER_OVERFLOW_TABLES_MAX=0`. With
      overflow ON it fails 3 checks, all by design: its "every table full →
      no_seat refund" late entrant is now seated on an overflow table.
  - To recreate the rig's Postgres:
    `docker run -d --name qtest-pg -p 55432:5432 -e POSTGRES_PASSWORD=pg -e POSTGRES_DB=poker postgres:16-alpine`.
    Then run `node mock.js` and `bash restart-server.sh <tag>`.
- **Ships only after ca2035a** (late entry until 2 PM + re-entry per credit).
  ca2035a has been on origin/main since 2026-10-22 19:17 MDT (pushed by the
  `push-server-ca2035a.sh` watcher). CONTRACTS.md (workspace root, not in this
  repo) must be updated in the ship step:
  - its row "No new table is opened";
  - the additive `overflowTable` / `waitingForPlayers` frame fields;
  - the new internal route `POST /api/qualifiers/overflow`.

  Client: no change needed —
  .online 48e42a6 shows `QUALIFIER_WAITING_FOR_PLAYERS_TEXT`; the live 8bc056e
  ignores the flags (a bare "Waiting for Players" table).

### Online qualifier START: seat draw, on-time start, table guard, sync retry (2026-10-23, lifecycle S1)

Owner 2026-10-22: "So this tournament will fully run with no issues? ... start
the game on time ...". Four small changes to the start path, on top of the
overflow tables (3769903). No runtime switch: they are ordering, logging and
one-shot timers; no chip or credit path changed. Rollback = do not push this
SHA (or push the previous one) before the Sunday freeze.

- **Random seat draw** (`startQualifierTournament`). The registrants arrive in
  registration order, so the earliest registrants always shared Table 1, and
  seat 0 there is also the hand-1 button (PokerTable takes the first occupied
  seat). The seating order is now a Fisher-Yates shuffle with crypto
  `randomInt` (`drawOrder`). The k-th drawn player still sits round-robin:
  table `k % tableCount`, seat `floor(k / tableCount)`. So the tables stay
  within one player of each other and every seat index is below 9.
  `tournament.players` (the `registerPlayer` loop) keeps INPUT order
  (`handStartRebalance.test.ts` asserts it).
  - A harness that slices `startQualifierTournament` must put `randomInt` in
    its scope (the slicer stubs unknown names).
- **On the scheduled second** (`tickQualifierAutoStart`). The 30 s interval is
  phased from the process boot, so the start landed anywhere up to 30 s after
  11:00:00.
  - A tick inside the last `QUALIFIER_START_TIMER_LEAD_MS` (30 s) arms ONE
    unref'd timer per event + start time (`qualifierStartTimers`, key
    `<qualifierId>|<scheduledAt>`). It re-runs the tick 250 ms after the start
    second and drops its key when it fires.
  - A double run is harmless: the status leaves 'registering' synchronously.
  - A moved start gets a new key; the old timer just runs a tick that finds
    nothing due.
  - Everything else at the start is unchanged: the no-show release, fewer than
    2 present = wait, the cancel at the late close. The 30 s tick still runs
    as before and still starts the event if the timer never fires.
- **Per-table bootstrap guard** (`bootstrapTournamentTables`).
  - Each table's listener / first deal / broadcast / AI kick is in its OWN
    try/catch. A throw is logged `tournament_table_bootstrap_failed`
    {tournamentId, tableId, error}, counted in health
    `r2Play.tournamentBootstrap.tableFailures` (should stay 0) and sent to
    Sentry; the other tables still deal.
  - Before, one table's throw at 11:00 escaped the tick as an
    uncaughtException, and the crash flush voided the WHOLE event and refunded
    every entrant.
  - The tournament's ONE `onEvent` listener stays outside the loop, registered
    exactly once.
  - A table that failed keeps its seated stacks and waits un-dealt while the
    OTHER tables play. No automatic path re-deals a WaitingForPlayers
    tournament table except a rebalance break
    (`restartWaitingTournamentTables` with `startWaiting`), and a break needs
    eliminations on the tables that did deal. The log line is the signal to
    look at that table.
  - **Review fix-up: a throw with NO table dealt is re-thrown.** When the only
    table (a field of 9 or fewer) or every table throws, and no table's
    `startNewHand()` began a hand, the first error is re-thrown after the loop
    and BEFORE the `onEvent` listener. One more line,
    `tournament_bootstrap_no_table_dealt` {tournamentId, tables, failedTables,
    outcome:'rethrown'}, says why. That is the pre-S1 crash-and-refund: the
    start tick does not catch it, so it is an uncaughtException and the crash
    flush voids the event (`qt` still 'starting') and releases every
    registration, refunding each consumed credit on the master. Swallowed (as
    first shipped in 2d4924f) it left a 'running' event that nothing deals: no
    elimination ever asks for a rebalance, late entries kept consuming credits
    into those tables until 2 PM, no results were posted, and every credit was
    held until someone restarted Railway.
  - A table that DEALT and then threw (its broadcast or AI kick) counts as
    dealt. A start with no throw that dealt nothing is unchanged (no throw).
- **Schedule-sync retry** (`syncQualifierSchedule`).
  - The `/qualifiers/schedule` fetch is bounded at 10 s (AbortController; it had
    no timeout).
  - On either failure branch (transport error / timeout, or a non-2xx), with an
    EMPTY registry, ONE retry is armed in 30 s (`armQualifierSyncRetry`, unref'd;
    the `qualifierSyncRetryArmed` flag prevents stacking). A retry that fails
    again arms the next one while the registry is still empty.
  - A non-empty registry arms nothing (the 10-minute interval keeps it fresh).
    Health: `r2Play.qualifiers.sync.retries`.
  - Before, a boot sync that failed left the lobby card empty and every
    Register answered `qualifier_not_found` for 10 minutes.
- **Credit-failure audit trail.** The refund FAILURE / anomaly rows are now
  DURABLE (`DURABLE_AUDIT_ACTIONS`): `QUALIFIER_CREDIT_REFUND_FAILED`,
  `QUALIFIER_ENTRY_CREDIT_REFUND_FAILED`, `QUALIFIER_REENTRY_CREDIT_REFUND_FAILED`,
  `QUALIFIER_REENTRY_BUYIN_REFUND_FAILED`, `QUALIFIER_SUSPENDED_CREDIT_REFUND_FAILED`,
  `QUALIFIER_ENTRY_CREDIT_SHARED_KEPT`, `QUALIFIER_REENTRY_CREDIT_SHARED_KEPT`,
  plus the operator switches `QUALIFIER_OVERFLOW_CAP_SET` and `TOURNAMENT_PAUSE`.
  - The successful consume / refund rows stay stdout only (volume).
  - No retry was added: a failed refund is reconciled by hand, see step 4 of
    the next section.
- **Tests:** `tests/qualifierLifecycleS1.test.ts` covers (a) the draw, (c) the
  durable names, (d) the guard and (e) the retry. `tests/r2Qualifiers.test.ts`
  "S1 (2026-10-23)" covers (b) the start timer. Full jest 2134 passed
  (baseline 2116 at 3769903, +18). Review fix-up: the same file's "(d) review
  fix-up" block covers the re-throw (the only table / every table / a throw
  plus a no-deal re-thrown; partial, dealt-then-threw and no-throw not; the
  REAL `startQualifierTournament` with 9 and 18 entrants; the wiring). Manifest
  token `tournament_bootstrap_no_table_dealt`.
- **Rig (2026-10-23, scratchpad `qrig/s1-rig.sh`, on this dist):**
  - `scenario-full` passed 28/28; the event started 281 ms after its scheduled
    second (the check allows 31 s).
  - `scenario-edge` passed 14/14 with `QUALIFIER_OVERFLOW_TABLES_MAX=0`.
  - `s1-syncretry.js`: a boot with the master down showed `sync.failures` 1 and
    `retries` 1 with an empty registry. With the master back, the retry listed
    the event 30 s later (it used to take 10 minutes).
  - `tournamentBootstrap.tableFailures` stayed 0.

### Online qualifier TABLE BALANCING (2026-10-23, lifecycle S2)

Owner 2026-10-22: "... auto combine tables when we lost people, only have 9
players per table, auto balance tables ...". Before: the rebalance only BROKE
tables (`TournamentManager.checkRebalance` Rule 1 / Rule 2) and the feed filled
a lone overflow table to 2. Nothing evened [9,2], [9,9,5] or [9,9,9,1]:
checkRebalance answers null for all three (no table fits into the others' free
seats), so they played on that uneven. Now (all in the rebalance helpers block
of `src/index.ts`, qualifiers only):

- **At a hand boundary** (`balanceQualifierTables`, called by
  `autoStartNextHand` after every hold — pause, bust check, deferred break, the
  under-5 wait — and ONLY when the lone-overflow feed moved nobody, before this
  table's own deal, which still happens). When ALL hold
  (`planQualifierBalanceMove`):
  - the switch is on; the tournament is running, not paused, has more than one
    table, and is a qualifier (`qualifierOfTournament`);
  - no break is possible (`planTournamentRebalance` null: a break always wins)
    and not everyone fits in one table fewer (alive > (tables-1) x 9, Rule 1's
    own test — that is the break's business);
  - THIS table is the fullest (a tie is fine) with >= 6 alive
    (`QUALIFIER_OVERFLOW_FEED_MIN_SOURCE`, so it keeps >= 5);
  - the target is the fewest-alive OTHER table with at least two fewer
    (targetAlive <= sourceAlive - 2, so every move strictly evens the tables and
    the balance never oscillates), >= 1 alive, a placeable seat (its FIRST one
    is taken — `tournamentSeatIsPlaceable`, a busted seat is vacated first), no
    break awaiting its hand end, no pending / unsettled bust, not inside
    startNewHand or a hand completion. MID-HAND is fine: the mover sits that
    live hand out (folded, no cards) and is dealt the next one, as a late
    entry is. A LONE target whose only player is ABSENT is skipped
    (`skippedAbsentTarget`: feeding an absent seat gives chips away); a skipped
    table lets the next fewest-alive one be the target.
  - The mover is the seat due THIS table's big blind next
    (`getNextOccupiedSeat(previousBigBlindSeat + 1)`, the first live alive human
    entrant from there). Presence is NOT required (TDA: whoever is due the big
    blind moves; an absent seat's reservation and V4 notice follow it) —
    EXCEPT into a SHORT target (<= 2 alive, `QUALIFIER_BALANCE_SHORT_TARGET_MAX`;
    review fix-up 2026-10-23, the mirror of the absent-target rule): there an
    absent stack would play heads-up or 3-handed, post a blind every hand or two
    and be checked / folded for — chips handed to the present player. So into
    a short target the first PRESENT entrant from the big-blind seat on moves
    (as the feed has always done); none present → that target is skipped
    (`skippedAbsentMover` counts each time an absent big-blind-due seat was
    passed over). The usual short target is an overflow table the feed has
    just made 2-handed; a LONE one is reached only when the feed moved nobody
    (the overflow cap at 0 with the balance on, a regular table down to 1
    alive, or no present entrant at the source).
  - One move per hand boundary. Repeated, the tables end within one player:
    [9,2] → [6,5] (3 moves), [9,9,5] → [8,8,7], [9,9,9,1] → [7,7,7,7].
  - Known limit (by the spec, not changed): he takes the target's FIRST
    placeable seat, not the seat that posts the next big blind. PokerTable's
    F13 dead zone deals him out for one hand only when that seat is on the
    button, in the small blind or between them; elsewhere he is dealt in at the
    next deal and posts only if his seat is that hand's big blind (otherwise he
    skipped the big blind he was due at the source). No chips are created or
    lost; it is a blind-position fairness gap.
- **The move** is the feed's own guarded move, now shared:
  `moveTournamentStack` (vacate a busted target, `sitDown` allowBelowMin,
  `setPlayerTable`, `moveTournamentSeatPointers` — sessions on any socket,
  extra-table sessions, the reservation, `'playerMoved'` —, rolled back and
  re-thrown on a throw, then the source seat stood up) and `forgetSeatPointers`
  (the emptied source seat's stale sessions / reservations / sit-out / AI
  profile). The feed's selection rules, return value and counters are
  unchanged. After a balance move: both tables broadcast, then
  `scheduleDealAfterTournamentSeat(target)` (F95 kicks an idle target).
- **Invariant (in the code comment at `balanceQualifierTables`).** A move takes
  one placeable seat at the target and frees one at the source: total free seats
  are CONSERVED; alive and table counts do not change; the source keeps >= 5.
  So Rule 1 (needs alive <= (tables-1) x 9 — false before, unchanged) and Rule 2
  ("F - f >= c" for the target is the same test before and after; nothing else
  changes; the source is >= 5) can never NEWLY fire because of a balance move.
- **Pre-deal pass** (`balanceQualifierTablesNow(tId): number`, for the break end
  (S3) and the 11:00 deal (S4)): the same rules, repeated, at most 60 moves
  (`QUALIFIER_BALANCE_PRE_DEAL_MAX_MOVES`); the source is the fullest table that
  may give; every table in a hand is skipped as a source and as a target; it
  does NOT require the tournament to be unpaused (its callers run it while their
  hold is set, then resume). [9,9,3] → [7,7,7]; the post-break residue
  [9,9,9,9,2] → within one. Counted in `preDealMoves`. Nothing calls it yet in
  this commit.
- **Placement of late entries and re-entries.** The re-entry empty-seat loop in
  the register handler now walks the tables FEWEST-ALIVE first (it used to walk
  `tableIds` order: every re-entry went to Table 1 first), like
  `seatQualifierLateEntrant` and `seatQualifierReentrantOnBustedSeat`. In all
  three, a table whose break is pending (`tournamentBreaksAwaitingHandEnd`)
  sorts LAST. No switch: it only reorders the candidate tables.
- **Never throws.** `errors` (log `qualifier_table_balance_failed`, moved:false)
  = nothing moved (a check threw, or the guarded move rolled back); `moves` /
  `preDealMoves` (log `qualifier_table_balanced` {tournamentId, fromTableId,
  toTableId, fromAlive, toAlive — the counts AFTER the move —, fromSeat, toSeat,
  via}) = the stack sits at the target; `followUpErrors` (log
  `qualifier_table_balance_followup_failed`, moved:true) = the move stands, a
  follow-up threw. A refused sit-down changes nothing (log
  `qualifier_table_balance_refused`). The pre-deal pass also logs
  `qualifier_tables_balanced_pre_deal` {moves}.
- **Kill switch — two controls.** OFF stops every balance MOVE, hand end and
  pre-deal (only the lone-overflow feed and the Rule 1 / 2 breaks move anyone —
  and the early rooms' one leveling pass at the 11:00 deal, S4 review fix-up:
  the start's seating; the tables-open lead at 0 stops that);
  players already moved stay where they are (their stacks moved whole). It is
  NOT a full revert of S2: the fewest-alive / break-pending-last placement of
  late entries and re-entries (previous bullet) never reads the switch and
  stays (review fix-up 2026-10-23; the docs used to say "exactly the old
  behaviour").
  - Railway env `QUALIFIER_TABLE_BALANCE=0` at boot (unset = on). Changing it
    restarts the process — never during an event.
  - During the event, NO restart:
    `curl -s -X POST https://poker-server-production-60c0.up.railway.app/api/qualifiers/balance -H 'Content-Type: application/json' -H "X-Internal-Token: $INTERNAL_NOTIFY_TOKEN" -d '{"on":0}'`
    (`{"on":1}` turns it back on). Accepts 0 / 1 / true / false; anything else
    → 400, nothing changes. Missing or wrong token → 403, and every request is
    403 when no token is configured (fails closed). Answers `{success, previous,
    on}`. Logged `qualifier_balance_set`, audited `QUALIFIER_BALANCE_SET`
    (durable). Use the token from the environment; never paste it into a chat.
  - Independent of the overflow switch: the overflow cap at 0 stops new
    overflow tables and the FEED, not the balance. To stop every move into a
    lone overflow table, turn both off. **FIX 1 (2026-11-25): no longer
    possible — the short-table fill reads neither switch** (a table with 1-3
    alive while 2+ tables play is filled to 4 whatever the switches say; see
    "Short tables (FIX 1)" below). With both off only the balance's evening
    moves and the feed stop.
  - FIX 1 (2026-11-25): a target of 1-3 alive is a SHORT table — at a hand
    boundary the short-table fill (absent movers too, any source with >= 6)
    runs BEFORE the balance, so the balance's own short-target rules (lone
    absent target skipped, <= 2 alive needs a present mover) are reached only
    through `balanceQualifierTables` itself (S2-6 / S2-15 pin them there).
- **Health:** `r2Play.qualifiers.balance` = { on, moves, preDealMoves,
  skippedAbsentTarget, skippedAbsentMover, errors, followUpErrors } (`errors` /
  `followUpErrors` should stay 0; `skippedAbsentMover` is additive, review
  fix-up 2026-10-23).
- **Contract:** no new frame; the moved player gets the same `'playerMoved'`
  {fromTable, toTable, toSeat, tableId} as a break or the feed sends
  (CONTRACTS.md). Manifest tokens `qualifier_table_balanced`,
  `balanceQualifierTables(tId, tableId, table);`, `/api/qualifiers/balance`.
- **Tests:** `tests/rebalanceSafety.test.ts` "2026-10-23 (qualifier lifecycle
  S2 …)", S2-1 … S2-14 (real `autoStartNextHand`, real
  `tournamentDealHoldReason`, 9-seat tables, the real route). The Q2 test "a
  re-entered player's OLD busted seat is free capacity" (and its CONTROL) now
  caps TB at its 3 seats: the fewest-alive re-entry would otherwise seat a5 at
  TB instead of the TA seat 6 the test is built on. Full jest 2156 passed
  (baseline 2142 at 272a23c, +14).
  - Review fix-up (2026-10-23): S2-15 (a short target takes only a present
    mover: the first present one after an absent big-blind-due seat; none
    present → no move, hand end and pre-deal; CONTROL a 3-alive target takes
    the absent seat — fails on e3df1cf) and S2-16 (the switch OFF stops every
    move but not the fewest-alive placement; no placement path reads the
    switch). S2-5 now uses a 3-alive target. Full jest 2158 passed (+2), 0
    failed; `npm run lint` and `npm run build` clean; manifest 768 tokens, 0
    missing from `dist/`.
- **Rig (2026-10-23, scratchpad `qrig/s2-rig.sh`, on this dist).**
  `restart-server.sh` passes `QUALIFIER_TABLE_BALANCE` through.
  - NEW `qrig/scenario-balance.js` passed 37/37 three times (and a smoke run).
    It covers: the route (403 / 400 / 200); with the switch OFF, 60 s with only
    the feed's move ([9,8,2]); switched ON, the 3 tables within one in 27-53 s
    (4 moves, each mover the big-blind-due seat, chips kept); a late fill where
    every entrant lands on a fewest-alive table; a 4th table evened to 7/7/7/7
    in 32-34 s (1 feed + 5 moves); a clean server log; then the play-out with
    one results POST, places 1..28, the winner at exactly 50,000 x 28, and an
    exact credit ledger.
  - `scenario-overflow` passed 51/51 three times with `QUALIFIER_TABLE_BALANCE=0`
    and the cap at 2: the feed path is unchanged, and no
    `qualifier_table_balanced` line was logged. With the balance ON, that
    scenario's "exactly ONE bot moved to the overflow table" checks would fail
    by design.
  - To recreate the rig Postgres, see the overflow section (`qtest-pg`).

### Short tables (FIX 1, owner 2026-11-25) — never deal with fewer than 4 while 2+ tables play

Owner 2026-11-25: "While 2 or more tables are in play, a tournament table must
never deal with fewer than 4 players. If a table has fewer than 4, dealing on
THAT table pauses until auto-balancing brings it to 4+ (players moved in from
fuller tables, or the table broken / merged when the others have room). The
final table (one table left) plays with any number." Every tournament kind:
weekly / monthly qualifiers, the Online League, Sit & Go, club, custom,
template events, the simulation. Single-table events (`tableIds` <= 1) are
unchanged. All of it is in the rebalance helpers block of `src/index.ts`
(block comment "FIX 1 (owner 2026-11-25) — a SHORT table never deals ...",
with the proof).

- **The hold.** `tournamentTableShortHeld(tId, tableId)` (next to
  `planTournamentRebalance`; `TOURNAMENT_MIN_TABLE_PLAYERS_TO_DEAL = 4`): the
  tournament runs, has more than one table, the table is one of them and
  fewer than 4 alive entrants are mapped there (present or away — a 0-chip
  seat counts until its bust check, so every caller asks AFTER the
  bust-check wait). Asked through `tournamentShortTableHoldsDeal` at EVERY
  deal path: `autoStartNextHand` (after the bust check, the deferred break,
  the under-5 planned break — so the final merges [5,4] / [6,3] still run —,
  the hand-for-hand gate, the feed, the fill and the balance; before the
  deal), `tournamentDealHoldReason` (`'short_table'`, after `'hand_for_hand'`:
  the client's startHand at WaitingForPlayers, overflow / waiting first
  deals, the early rooms' backstop), `restartWaitingTournamentTables` (after
  its hand-for-hand gate), `releaseTournamentRebalance` (the play gate's
  disqualifications left the starting table short: `vetoHandStart('tournament_table_short')`)
  and `bootstrapTournamentTables` (a seating that partly failed). A held
  table returns with no timer; one hold EPISODE per table is logged once
  (`tournament_short_table_held` {tournamentId, tableId, alive, tables, via})
  and remembered in `tournamentShortTableEpisodes` until the table deals.
  A check that throws fails OPEN (the table deals; `errors`).
- **The fill** (`planShortTableFill` / `runShortTableFill`; no switch reads
  it — not the balance switch, not the overflow cap: a held table that
  nothing fills is the P1 stall). A source with >= 6 alive gives its
  big-blind-due players (TDA order; AWAY ones and bots too — a bot keeps
  its AI profile) until the short table has 4: `min(4 - short, source - 5)`
  per source, the source keeps >= 5. ANY such source may give (not only the
  fullest). Never while a break is possible (it seats them) or everyone fits
  in one table fewer (Rule 1's domain). Moves through the guarded
  `moveTournamentStack` (`'playerMoved'` gets additive `reason:'short_table'`).
  When: (1) `hand_end` — a source at its own hand boundary in
  `autoStartNextHand`, after the feed and before the balance (the usual path:
  a held table waits at most one hand of some source); (2) `held` — the held
  table itself pulls from IDLE tables before it holds; (3) the 5 s sweep
  (`serviceShortTournamentTables`, from idle tables; it also re-kicks every
  table it held that is no longer short and sits idle with no timer — a
  play-gate veto, a lost re-kick); (4) a break end, a director resume, the
  early rooms' deal (`runPreStartDeal`), a hand-for-hand round start — all
  from idle tables. None while hand-for-hand is engaged except at its round
  start; a table still short there is marked played (`hfhMarked`), so a held
  table never keeps a round unsettled or trips the watchdog. A filled table
  is re-kicked as the feed re-kicks its lone table (waiting:
  `startFreshTournamentTable`, now for ANY waiting table of a multi-table
  tournament — `tournament_waiting_table_dealt`; idle HandComplete:
  `scheduleAutoStart`) — never `startNewHand` inside a `handResult` emit (P2).
- **Why it can never wedge** (code comment): with 9-seat tables and A alive on
  T tables, A <= 9(T-1) is Rule 1's (a break always fits once pending busts are
  settled); otherwise at most ONE table is short and another has >= 7, and the
  sources' surplus over 5 exceeds what the short table needs. A fill move
  conserves free seats and leaves the target at <= 4, so it never NEWLY makes a
  break fire (and never prevents one).
- **Overflow tables:** the feed still moves its one player; the fill tops the
  table up to 4 from the same boundary, so an overflow table's first hand is
  4-handed (never heads-up any more — C1 / C12). A late entry onto a 1-alive
  table is held until 4.
- **Contract (additive):** per-table gameState `tableHold: 'short_table' | null`
  (always present; `tournamentTableHoldForState`: null while the tournament
  is PAUSED — the early rooms' `'prestart'` hold, a director's pause, a break
  — since the pause holds the table then, not FIX 1; every un-pause re-sends
  each table's state); `'playerMoved'` optional `reason: 'short_table'`;
  qualifier list items `minTablePlayers: 4`; `tournamentDealHoldReason`
  answers `'short_table'` (the client startHand's `tournament_hand_held`).
- **Health** `tournamentSafety.shortTableHolds` = { held (episodes), fills,
  playersMoved, sweepFills, sweepRekicks, hfhMarked, dealsVetoed,
  waitingDeals, errors, followUpErrors, heldNow } (`errors` / `followUpErrors`
  should stay 0). Logs `tournament_short_table_held`,
  `tournament_short_table_filled` {fromTableId, toTableId, fromAlive, toAlive,
  fromSeat, toSeat, via}, `tournament_short_table_fill_refused` /
  `_fill_failed` / `_fill_followup_failed`, `tournament_short_table_rekicked`,
  `tournament_waiting_table_dealt` / `tournament_waiting_table_deal_failed`,
  `tournament_short_table_check_failed`, `tournament_short_table_sweep_failed`
  (every one a manifest token).
- **Tests:** `tests/rebalanceSafety.test.ts` FIX1-1 … FIX1-11 (11: tableHold
  null while paused, through the REAL getGameStateForPlayer), FIX1-W (wiring +
  manifest) at the end of the S2 block, H-FIX1 in the H block; updated to the
  new rule: C1, C2 (a)/(d), C3, C6, C10, C11, C12, S2-1, S2-3, S2-5, S2-6, S2-8,
  S2-10, S2-15; `tests/r2Qualifiers.test.ts` B3 / B11 / B12 (REAL_DEAL_HOLD now
  slices the hold).
- **Known limit:** a break still places its movers in `tableIds` order (empty
  seats first), not fewest-alive first, so a break can top up a full table
  and leave a short one short — the fill then brings it to 4 at the next
  source boundary (one hand of waiting).

### Online qualifier CLOCK, BREAKS, PAUSE (2026-10-23, lifecycle S3)

Owner 2026-10-22: "... run the blinds and raise them, take breaks, and anything
else a tournament would need". Before: a qualifier ran its 26 levels back to
back (NO break existed — the '+ Break' rows the .online Admin saves to
`qualifier_configs` were never read by the engine, and still are not: the
constants below rule), a director's Resume restarted the level at its FULL
length, and no state of a tournament table carried the level clock (poker-3d's
level widget, GameHUD, never showed). Now:

- **The clock** (`TournamentManager`): every armed blind timer sets
  `levelEndsAt`; `scheduleBlindUp(id, durationMs?)` can arm a partial level.
  `getLevelClock(id)` = {level, levels, durationSec, levelEndsAt, remainingMs
  (live; frozen while paused; null on a break), paused, pauseReason,
  breakUntil, sb, bb, ante, next | null, entries, alive}. `entries` = the field
  at the start, +1 per late entry (`addLateEntrant`) and re-entry
  (`reinstateForReentry`), -1 for an undone late entry (`removeLateEntrant`).
  `blindLevelUp` now carries `levelEndsAt` (additive; the new level's timer is
  armed BEFORE the event).
- **In every full state** (`getGameStateForPlayer`, next to `isTournament`),
  ALWAYS present so the per-socket delta clears them on a cash table:
  `blindLevel` (1-based | null), `nextBlindIn` (seconds; 0 while paused, at the
  last level, or on a cash table), `blindLevelDuration` (seconds | null) — the
  keys the live client's old level widget reads — and the additive
  `tournamentClock` {level, levels, sb, bb, ante, next, levelEndsAt, serverNow,
  paused, pauseReason, breakUntil, dealsAt (null — S4 fills it), playersLeft,
  entries, avgStack (= entries x starting stack / alive), paidPlaces
  (`seatsForTopWith` for a qualifier, else null), levelDurationMs,
  levelRemainingMs (frozen while paused), resumesAt (= breakUntil)} | null —
  the names poker-3d's `utils/tournamentClock.js` reads. Built once per
  tournament per 500 ms (`tournamentClockStateFor`; the builder runs per socket)
  and rebuilt at once when the clock's own fields change (a pause, a break, a
  level, an entry — the memo key includes them). Never throws into the state
  build (`tournament_clock_build_failed`). The bootstrap listener re-sends each
  table's state at a level-up (the clock follows mid-hand).
- **Breaks** (`QUALIFIER_BREAK_EVERY_LEVELS` = 5, `QUALIFIER_BREAK_MINUTES` = 5 in
  `src/game/qualifierSchedule.ts`; only `startQualifierTournament` sets
  `config.breaks`, so no other tournament changes). When the level timer fires
  at the end of level k and k % 5 === 0, k is not the last level, and
  `tournamentManager.breaksEnabled`: the tournament is PAUSED with reason
  'break' (`breakUntil`, `advanceOnResume`), the break's end timer is the
  tournament's `blindTimer` (so finish / void / a director pause clear it), and
  'tournamentBreak' {afterLevel, resumesAt} is emitted. Every table holds at its
  next hand boundary exactly as for a director pause (`autoStartNextHand`'s
  paused check, `tournamentDealHoldReason` 'paused' — overflow first deals, the
  startHand handler and the balance included); a hand in progress plays out.
  12-minute levels from 11:00 put the breaks at 12:00, 1:05, 2:10, 3:15 and 4:20
  MT; none after level 26. Late entries / re-entries during a break are seated
  and dealt in after it. The lobby's `structure` gains `breaks {everyLevels,
  minutes, on}` (additive; the levels and their 12-minute display are
  unchanged). `on` (review fix-up) = `tournamentManager.breaksEnabled` at the
  moment the item is built, so with the switch off the qualifier card stops
  promising breaks (poker-3d `qualifierBreaksText` reads `on: false` as none).
  - The bootstrap listener (the ONE `onEvent`): on 'tournamentBreak' every LIVE
    table room (overflow tables included) gets `tournamentPaused` {tournamentId,
    reason:'break', resumesAt (ISO), afterLevel} and its state; log
    `qualifier_break_started` {afterLevel, resumesAt, tables}. On
    'tournamentBreakEnded' (its own timer: the next level is already in force —
    blindLevelUp, full time): `balanceQualifierTablesNow` (S2's pre-deal pass; a
    no-op with its switch off), then every room `tournamentResumed`
    {tournamentId, reason:'break'} and `scheduleAutoStart` per table; log
    `qualifier_break_ended` {level, tables, balanceMoves}. Both handlers run
    inside the blind timer and NEVER throw (per-table try; a throw there would be
    an uncaughtException → the crash flush voids the event): failures log
    `qualifier_break_notice_failed` / `qualifier_break_resume_failed`.
- **Director pause** (`pauseTournament(id, paused, reason='director'|'prestart')`):
  Pause stores `levelRemainingMs` (>= 1 s) and stops the clock; Resume arms
  exactly that time (fixes "Resume restarts the level at full length"). A pause
  during a running BREAK replaces it (its timer stops; `breakUntil` null; the
  level stays over — Resume starts the NEXT level with its full time); a resume
  during a break ends it at once the same way. A 'prestart' hold (the 11:00
  deal, S4) is ended ONLY by a 'prestart' resume (which arms the full level 1);
  a director resume there returns false. The idempotence guard stays.
  **'prestart' is plumbing only as of S3:** nothing in the server pauses with
  reason 'prestart' yet and `tournamentClock.dealsAt` is always null. The
  owner's "open the rooms 10 minutes before game start" is NOT delivered by S3;
  it needs the S4 start-hold step (and poker-3d c80f157's tablesOpen / dealsAt
  card state gets no data until then). **Delivered by S4** (section "Online
  qualifier EARLY ROOMS (T-10)" below): the hold uses this 'prestart' reason and
  fills `tournamentClock.dealsAt`.
  - The polled tournament list (`getTournamentList`, the lobby's
    `tournamentList`) carries `pauseReason` next to `paused` (review fix-up;
    additive; null when not paused, 'director' when paused with no reason —
    the getLevelClock rule). poker-3d TournamentLobby's TD control
    (`marksDirectorPause`) offers '▶ Resume' only for a director pause; before
    the fix every scheduled break showed as director-paused there, and a TD's
    click ended the break at once.
  - The admin socket `pauseTournament` handler's body is `applyDirectorPause(tId,
    paused, actor)` (shared with the route): audits TOURNAMENT_PAUSE (durable),
    tells every table room `tournamentPaused` / `tournamentResumed`
    {tournamentId, reason:'director'} (reason additive), re-sends each table's
    state, re-kicks every table on Resume (F90 loop unchanged). During the
    'prestart' hold BOTH Pause and Resume are refused, nothing changes:
    'This tournament has not started yet.' (code `not_started`).
    Review fix-up: a Resume of a tournament that WAS paused (a director pause,
    a break, or a director pause that replaced a break) runs
    `balanceQualifierTablesNow` BEFORE the re-kick loop, as the break's own
    end does — busts in the hand that ran into the hold and late entries /
    re-entries seated during it are evened at once, not one move per hand
    boundary. Qualifiers only, a no-op with `QUALIFIER_TABLE_BALANCE` off,
    tables still in a hand skipped; wrapped in try (a throw never blocks the
    resume). An idempotent Resume (not paused) does not balance.
  - **`POST /api/qualifiers/pause`** `{"paused": 0|1|true|false, "qualifierId"?}`
    + `X-Internal-Token` — the director's backup when the owner's .online Admin
    link is not at hand. FAILS CLOSED (403; no token configured → always 403);
    a bad `paused` → 400; no `qualifierId` = the ONE running qualifier (none →
    404 `no_running_qualifier`, several → 409 `several_running` + their ids;
    unknown / not running id → 404 `qualifier_not_running`); prestart → 409
    `not_started`. Answers `{success, qualifierId, tournamentId, paused,
    pauseReason}`; actor `internal:pause`.
    `curl -s -X POST https://poker-server-production-60c0.up.railway.app/api/qualifiers/pause -H 'Content-Type: application/json' -H "X-Internal-Token: $INTERNAL_NOTIFY_TOKEN" -d '{"paused":1}'`
    (`{"paused":0}` resumes — and ends a running break early).
- **Kill switch (breaks).** Railway env `QUALIFIER_BREAKS=0` at boot (never
  change it during an event: a restart cancels it). During the event, NO
  restart: `POST /api/qualifiers/breaks {"on":0}` (+ token; 0 / 1 / true /
  false, anything else 400; answers `{success, previous, on}`; logged
  `qualifier_breaks_set`, audited `QUALIFIER_BREAKS_SET`, durable). Read at each
  level boundary; OFF never ends a break already running — `POST
  /api/qualifiers/pause {"paused":false}` ends it at once. The clock fields have
  no switch (additive; an old client ignores them).
- **Deploy order (review fix-up).** Ship poker-3d's HUD commits (f1198d2 +
  e7581ea, and the lobby card c2ce285 / c80f157) BEFORE this server, or
  together. The pushed client (origin/main 48e42a6) has an old level widget
  (GameHUD `blindLevel && nextBlindIn > 0`) that switches on as soon as these
  state keys arrive: it does not tick between frames and shows raw seconds
  ("Level 3 · Next in 718s"). Cosmetic only, but avoidable.
- **Rig knob.** `QUALIFIER_TEST_TIME_SCALE` (env table above) divides ONLY the
  engine's level and break lengths; inert on Railway / NODE_ENV=production by
  construction (`qualifierTestTimeScale`).
- **Health:** `r2Play.qualifiers.breaks` = {on, everyLevels, minutes, taken,
  endedEarly} (`endedEarly` = breaks a director pause / resume interrupted) and
  `r2Play.qualifiers.testTimeScale` (must read 1 in prod).
- **Contract:** CONTRACTS.md (the state fields, the paused / resumed payloads,
  the two routes). Manifest tokens `qualifier_break_started`, `tournamentClock`,
  `/api/qualifiers/breaks`, `/api/qualifiers/pause`.
- **Tests:** `tests/qualifierClockBreaks.test.ts` (real TournamentManager /
  PokerTable, the REAL bootstrap listener, `autoStartNextHand`, the routes,
  `getGameStateForPlayer` and `startQualifierTournament`, fake timers).
  `tests/gameplay_S8_tournaments.test.ts` F90 now slices `applyDirectorPause`
  with the handler (its loop moved there, two-space indent). Full jest 2193
  passed, 0 failed (baseline 2158 at 4b13ee8, +35); `npm run lint` and
  `npm run build` clean; manifest 772 tokens, 0 missing from `dist/`. Review
  fix-up: +8 in the same file (the list's pauseReason, the balance on Resume
  plus its CONTROL, structure.breaks.on); full jest 2201 passed, 0 failed.
- **Rig** (scratchpad `qrig/scenario-breaks.js`, `qrig/s3-rig.sh`;
  `restart-server.sh` passes `QUALIFIER_BREAKS` / `QUALIFIER_TEST_TIME_SCALE`
  through): at scale 60, the clock in every state, levels 12 s apart, break 1
  after L5 (held, a late entry during it, resumed at L6), a director pause in L7
  resuming the time left, break 2 replaced by a director pause, the switch OFF
  at L15 / ON at L20, the play-out with one results POST, places 1..N, chips
  and the credit ledger exact.
  - Results on 2026-10-23, on this dist: `scenario-breaks` with
    `QUALIFIER_TEST_TIME_SCALE=60` passed 47/47 twice (and a smoke run whose one
    miss was the script: the play-out reached L25's break, which is correct —
    the check now allows it). Break 1 started 12.0 s after L5 and lasted 5.0 s;
    both tables were seen held at the hand end with no new hand dealt; L8 came
    5.9 s after the director resume (the time that was left, not 12 s); the
    start landed 0.3 s after its scheduled second.
  - The legacy scenarios with `QUALIFIER_BREAKS=0`: `scenario-full` 28/28,
    `scenario-edge` 14/14 (overflow cap 0), `scenario-balance` 37/37,
    `scenario-overflow` 51/51 (balance 0, cap 2); no `qualifier_break_started`
    line in any of them; health showed `breaks.on:false`, `testTimeScale:1`.

### Online qualifier EARLY ROOMS (T-10) (2026-10-23, lifecycle S4)

Owner 2026-10-22: "open the rooms 10 minutes before game start so people can
join and then start the game on time". Before: the tables existed only from the
first 30 s tick at / after the start second, and hand 1 was dealt in that same
tick — nobody could sit down before 11:00. Now (the "Early rooms" block of
`src/index.ts`, after `tickQualifierAutoStart`):

- **The open** (`openQualifierTablesEarly`, from the tick of a 'registering'
  event when `scheduledAt - lead <= now < scheduledAt`). Only when ALL hold: at
  least 2 registrants are online NOW (`qualifierRegistrantOnline`); no
  suspension screen is in flight; a screen that began inside the screen window
  has completed (`qt.lastScreenAt >= scheduledAt - (lead + 5) min`). Otherwise
  nothing changes and the next tick retries. Then `startQualifierTournament(
  online registrants, stack, false, {tableCount: ceil(ALL registrants / 9),
  hold: true})`: the random draw seats the online ones, the tables are sized so
  every pending arrival finds a seat without an overflow table, the tournament
  is paused `'prestart'` right after its start (no blind clock: the level clock
  shows level 1 with its full 12 minutes, `levelEndsAt` null) and
  `bootstrapTournamentTables(…, {deal: false})` sets up the listeners, the
  states and the ONE `onEvent` but deals nothing. `qt.status = 'running'`
  (late registration seats a new registrant at once, as always), the hold is
  recorded (`qualifierPreStartHolds`: tournamentId → {qualId, dealsAt, timer})
  and its unref'd deal timer armed for the start second. The seated sockets get
  `qualifierTournamentStarted` {…, seated, seatIndex, dealsAt (ISO), preStart:
  true} (poker-3d takes a seated registrant to his table: "Cards are dealt at
  11:00 AM"); `qualifierTournamentUpdate` gains tablesOpen / dealsAt. Log
  `qualifier_tables_opened_early` {qualifierId, tournamentId, tables, seated,
  pending, dealsAt, leadMin}. `startQualifierTournament` answering null puts the
  event back to 'registering' (the old path runs at 11:00).
- **Pending registrants.** A registrant offline at the open stays in
  `qt.players` with his consumed credit and NO TournamentManager entrant.
  `seatPendingQualifierRegistrant` seats him — consuming NO credit — on a live
  socket that plays no seat elsewhere (TOURNEY-9; else he stays pending), on
  the fewest-alive table (`seatQualifierEntrantAt`, the late-entry placement
  with an optional socket; an overflow table if no seat is left), told
  `qualifierTournamentStarted {seated:true, tableId, seatIndex, dealsAt,
  preStart}`; log `qualifier_prestart_seated` {via}. Three triggers: the 5 s
  sweep (`serviceQualifierPreStartHolds`) and the 30 s tick, the lobby's
  "Take your seat" (`returnToTournamentSeat {tournamentId}` — answered exactly
  like a return: `reconnectedToTable` + a full state + `{success, tournamentId,
  tableId, seatIndex}`), and a Register tap (BEFORE `isPlayerQualified`: his one
  credit is already used, so the gate would refuse him `not_qualified`; answer
  `qualifierRegistrationResult {success, registered, preStart, tableId,
  seatIndex, tablesOpen, dealsAt}`). A NEW registrant during the hold is a
  normal late entry (one consume, seated at once), its frames and the
  QUALIFIER_LATE_ENTRY_SEATED audit carry `preStart: true` (+ dealsAt in the
  frames).
- **Nothing deals while held.** The 'prestart' pause holds the client
  `startHand` (`tournament_hand_held` 'paused'), the overflow first deal,
  `restartWaitingTournamentTables` and `autoStartNextHand`; the rebalance is
  skipped for a held tournament (`handleTableRebalance` returns at once, the
  5 s sweep `continue`s) — the tables are sized for every registrant, so Rule 1
  would otherwise break the half-empty ones at 10:50. A director Pause / Resume
  is refused `not_started` (S3).
- **The deal** (`runPreStartDeal`, its timer at the start second; the tick and
  the 5 s sweep as backstops). Idempotent — the hold marker is checked and
  deleted FIRST. (0) **Review fix-up:** fewer than 2 registrants PRESENT ->
  no deal, nobody released, the hold stays (`preStartDealMustWait`; see "Review
  fix-up" below); (1) presence sampled and split with the 2-minute grace; (2)
  with >= 2 present EVERY absent registrant is released through the UNCHANGED
  `releaseQualifierNoShows` (credit refunded, master row dropped, told at the
  next sign-in — the owner rule "no-shows removed + refunded at start" and the
  10:50 reminder stay true); a SEATED absent one is stood up first
  (`unseatPreStartEntrant`: standUp, `forgetSeatPointers`, his voluntary-absence
  mark, `removeLateEntrant` — places stay 1..N); (3) every present
  pending registrant is seated (on a free socket, else ABSENT and told
  `tournamentSeatKept {atStart:true}`; no seat at all → released + refunded,
  `qualifierCancelled {reason:'no_seat'}`, `seatFailures`); (4) **review
  fix-up:** every present SEATED entrant nobody plays is put back on his seat
  (`rebindPresentSeatedEntrantAtDeal`); (5) the breaks run
  now (Rule 1 / Rule 2, up to `QUALIFIER_PRESTART_MAX_BREAKS` = 60 synchronous
  breaks; the rebalance's own 500 ms cascade continues past it) and (6) S2's
  pre-deal balance (**review fix-up:** even with the balance switch off —
  `ignoreSwitch`); (7) the 'prestart' resume — the FULL level 1 starts now
  (`levelEndsAt` = start second + 12 min); (8) `restartWaitingTournamentTables
  {startWaiting:true}` deals every table with >= 2 alive (overflow tables
  included); (9) every table's state, `qualifierTournamentUpdate {tablesOpen:
  false, dealsAt: null}`, the tournament list. Steps 1-6 are in a try: a throw
  counts `holdErrors` and the tournament is STILL un-held and dealt. Log
  `qualifier_prestart_deal` {qualifierId, tournamentId, lateByMs, tables,
  dealtTables, seated, released, rebound, breaks, balanceMoves, alive, waitedMs
  (only after a wait)}. Backstop: for 10
  minutes after a deal the 5 s sweep (`servicePreStartDealBackstop`, from
  `serviceQualifierOverflowTables`) deals any of its tables still
  WaitingForPlayers with hand 0, >= 2 alive and no deal hold (log
  `qualifier_prestart_backstop_deal`).
- **Suspension screen.** Its window opens `lead + 5` minutes before the start
  (15 with the default; `qualifierScreenLeadMs`, 5 with the lead at 0); a
  completed screen stamps `qt.lastScreenAt` (the time it began). The 20 s loop
  (`tickQualifierScreens`) stays 'registering'-only: a suspension made after the
  open is caught by the hand-start play gate (rare, accepted).
- **A restart during the hold** (the shutdown flush): every registrant of a
  held event — and any registrant with no entrant — is told `qualifierCancelled
  {reason:'server_restart'}` like an upcoming event's; every credit (seated and
  pending) is refunded once by the release, as always; the hold goes.
- **Kill switch — two controls.** Railway env `QUALIFIER_TABLES_OPEN_BEFORE_MIN`
  at boot (default 10, clamp 0..30, garbage → 10; **0 = OFF** = the 11:00 start
  of before, with S1's on-time timer). While the server runs, NO restart:
  `curl -s -X POST https://poker-server-production-60c0.up.railway.app/api/qualifiers/tables-open -H 'Content-Type: application/json' -H "X-Internal-Token: $INTERNAL_NOTIFY_TOKEN" -d '{"minutes":0}'`
  — 0..30 (strict: a missing / non-numeric value → 400, nothing changes),
  403 without / with a wrong token and always 403 when no token is configured
  (fails closed); answers `{success, previous, minutes, held}`; logged
  `qualifier_tables_open_set`, audited `QUALIFIER_TABLES_OPEN_SET` (durable).
  A hold ALREADY open is not touched: it still deals at its start second (the
  hold marker drives the deal, never the lead). **The way back AFTER the open
  (review fix-up):** `-d '{"minutes":0,"closeOpen":true}'` also undoes every
  open hold (`revertQualifierPreStartHolds`; details below); `closeOpen` with
  minutes other than 0, or not 0 / 1 / true / false → 400, nothing changes.
- **Sunday ops:** to run Sunday WITHOUT early rooms, set the lead to 0 live
  (the curl above, `{"minutes":0}`) BEFORE 10:50 MT; check
  `/api/health` → `r2Play.qualifiers.preStart.leadMin` = 0. With it on, watch
  `preStart` from 10:50: `opened` 1, `held` lists the event until 11:00:00, then
  `dealt` 1 and `holdErrors` 0. A problem with the OPEN tables between 10:50 and
  11:00: `{"minutes":0,"closeOpen":true}` (answer `closed: 1`; never a restart —
  that cancels the event and refunds everyone); the event then starts at 11:00
  the old way. `held[].waitingSince` set = the start second found fewer than 2
  present (it deals once two are here; cancelled + refunded at 2 PM if never).
- **Health:** `r2Play.qualifiers.preStart` = {leadMin, opened, seatedAtOpen,
  seatedDuringHold, lateEntriesDuringHold, released, dealt, seatFailures,
  backstopDeals, holdErrors, leadChanges, dealsWaiting, cancelledTooFew,
  reboundAtDeal, withdrawnDuringHold, closedByOperator, held: [{qualifierId,
  tournamentId, dealsAt, waitingSince?}]} (`holdErrors` / `seatFailures` should
  stay 0).
- **Review fix-up (2026-10-23, five review findings on 177723c):**
  - *Fewer than 2 present at the start second* (`preStartDealMustWait`, the
    deal's step 0). It used to deal anyway with the seated ABSENT entrants: a
    no-show lost his credit and could finish in a seat-paying place. Now no
    card and nobody released: the hold stays (its timer gone), the 5 s sweep
    and the 30 s tick re-run the deal, which goes ahead the first time two
    are present (the no-shows released then; the FULL level 1 from that
    moment); an online pending registrant still sits down meanwhile. Still
    fewer than 2 after late registration ends → `cancelHeldQualifierEvent`:
    `closeHeldQualifierTables` (the tournament voided; every table retired at
    once — `retireFinishedTournamentTable` with reason `tournament_cancelled`:
    `tableClosed` to the room, sessions / reservations / timers ended, seats
    stood up with no credit) then the UNCHANGED `cancelQualifierEvent
    ('too_few_players')` — every credit refunded once, everyone told. This is
    the wait-then-cancel of the start of before. Logs
    `qualifier_prestart_deal_waiting` (once per hold), `qualifier_prestart_cancelled`.
  - *A way back after the open* (`revertQualifierPreStartHolds`, the route's
    `closeOpen`). Every open hold that has not dealt: `closeHeldQualifierTables`
    (reason `tables_reopen_at_start`), the event `'registering'` again with
    `tournamentId: null`, every registration and consumed credit KEPT (pending
    ones and the hold's late entries included), the lobbies told. The lead is
    0, so it never re-opens; the 30 s tick (and S1's timer) start it at the
    start second exactly as with the lead at 0. Log `qualifier_tables_open_closed`,
    audit `QUALIFIER_TABLES_OPEN_CLOSED` (durable).
  - *Back in the lobby during the hold* (`rebindPresentSeatedEntrantAtDeal`,
    the deal's step 4). Leaving the idle table marks a voluntary absence that
    no sign-in restores, so he was dealt in absent and auto-folded until he
    tapped "Go to my table". Now a PRESENT seated entrant whose seat no live
    socket plays is put back on a free live socket of his
    (`restoreAbsentTournamentSeat` voluntary 'any': `reconnectedToTable` + a
    full state, the client opens the table; the absence ends), as the start of
    before bound every online registrant at 11:00. Never a socket that holds a
    session or plays a live seat elsewhere (TOURNEY-9).
  - *Withdraw while held* (`withdrawPreStartRegistrant`, the unregister
    handler behind the 'prestart' check). From the open the event is
    'running', so a withdrawal was refused "already started" from 10:50. Now
    accepted until the deal: a seated one's live sockets get `seatVacated
    {reason:'withdrawn'}` and leave the room, his seat goes
    (`unseatPreStartEntrant`), the registration is dropped and the credit
    refunded exactly as before the open. After the deal: refused as before.
    poker-3d shows no Withdraw on a held card yet (client follow-up; a stale
    lobby can send it).
  - *Balance switch off* (`balanceQualifierTablesNow(…, {ignoreSwitch: true})`,
    the deal's step 6 ONLY). The tables are sized for every registrant and
    thinned unevenly by the releases ([9,9,1] / [9,8,2]: Rule 1 and Rule 2 do
    not fire, a lone base table waited undealt). The start of before seated
    the present players round-robin; the deal's leveling pass now runs even
    with `QUALIFIER_TABLE_BALANCE` off (the start's seating, before any card).
    The break end and a director's resume still read the switch. The lead at
    0 stops it.
- **Contract (additive, CONTRACTS.md):** lobby item `tablesOpen: true` +
  `dealsAt` (ISO) ONLY while held (absent otherwise); `qualifierTournamentUpdate`
  the same while held (`tablesOpen: false, dealsAt: null` at the deal);
  `qualifierTournamentStarted` + `seatIndex`, `dealsAt`, `preStart`;
  `qualifierRegistrationResult` + `preStart` (a pending registrant's tap or a
  late entry while held); `tournamentClock.dealsAt` (epoch ms while held); the
  route. Manifest tokens `qualifier_tables_opened_early`,
  `qualifier_prestart_deal`, `/api/qualifiers/tables-open`. Review fix-up:
  the route's `closeOpen` + `closed`; `tableClosed` reasons
  `tournament_cancelled` / `tables_reopen_at_start`; `seatVacated` reason
  `withdrawn`; unregister accepted while held; manifest tokens
  `qualifier_prestart_deal_waiting`, `qualifier_prestart_cancelled`,
  `qualifier_tables_open_closed`.
- **Old harnesses untouched.** Every new identifier an EXISTING handler or list
  path reads sits behind the 'prestart' pause (`tournamentManager.getTournament(
  id)?.pauseReason === 'prestart'` — only the early rooms set it): hand-listed
  harnesses (`absentSeat.test.ts`) throw on an unknown name, and
  `qualifierListItem` itself is unchanged (`qualifierList` and the REST item add
  the fields; `qualifierClockBreaks` asserts nothing it reads is stubbed).
- **Tests:** `tests/r2Qualifiers.test.ts` "2026-10-23 (qualifier lifecycle S4 …)
  — the EARLY ROOMS", E1-E16 + the pure parse + wiring (the REAL tick, early
  rooms block, screen, register / Return / startHand handlers,
  startQualifierTournament + bootstrap listener, rebalance helpers, S3 clock /
  pause and the shutdown claims, under fake timers). Full jest 2219 passed, 0
  failed (baseline 2201 at c57667e, +18); `npm run lint` and `npm run build`
  clean; manifest 775 tokens, 0 missing from `dist/`. Review fix-up: E7
  rewritten (it asserted the defect), + E7b (the late-close cancel), E17 (the
  way back), E18 (the rebind at the deal), E19 (withdraw while held), E20 (the
  balance switch off) + wiring; opt-in slices `S4_CLOSE_CODE` (the real table
  retirement) and `S4_SEATS_CODE` (the real seat restore + sessionHoldsSeat)
  so the other worlds are unchanged; each new test fails on 177723c's source.
  Full jest 2224 passed, 0 failed (+5); lint and build clean; manifest 778
  tokens, 0 missing from `dist/` (the `reason: 'tournament_finished'` literal
  kept in `retireFinishedTournamentTable`). The local rig was NOT re-run for
  the fix-up.
- **Rig (2026-10-23, scratchpad `qrig/s4-rig.sh`, on this dist;
  `restart-server.sh` passes `QUALIFIER_TABLES_OPEN_BEFORE_MIN` through):**
  - NEW `qrig/scenario-earlyopen.js` (lead 3 min so a run takes ~7 minutes,
    `QUALIFIER_TEST_TIME_SCALE=60`) passed 35/35 three times (+ a smoke run):
    the route 403 / 403 / 400; 24 register; the open ~176 s before the start
    with the 18 online seated on 3 tables (6 each), held (prestart, dealsAt, no
    card), a Deal refused 'paused'; pending bots seated by the sweep, Return
    and a Register tap with ZERO consumes; a new registrant one consume; nothing
    dealt before the start second; every table's first hand 27-82 ms after it
    (`lateByMs` 26-75); the full level 1 (`levelEndsAt` = start + 12 s at scale
    60); a seated and three pending no-shows released, each credit refunded
    once; 7/7/7; a returning no-show told and late-registered; the play-out
    with one results POST, places 1..22, the winner at exactly 50,000 x 22, an
    exact credit ledger, a clean server log.
  - `scenario-full` with N=99 and the default lead (10) passed 28/28: 97 seated
    at the open on 11 tables, 2 pending released, all 11 tables dealt 154 ms
    after the start second (the scenario now waits for the deal before its
    no-show checks when the frames say `preStart`, and counts a late entry
    during the hold as seated).
  - The legacy scenarios with `QUALIFIER_TABLES_OPEN_BEFORE_MIN=0`:
    `scenario-full` 28/28, `scenario-edge` 14/14 (overflow cap 0),
    `scenario-breaks` 47/47 (scale 60), `scenario-balance` 37/37,
    `scenario-overflow` 51/51 (balance 0, cap 2); no early-rooms log line in
    any of them.

### Online qualifier HAND-FOR-HAND at the seat bubble (2026-10-24)

Owner 2026-10-23: "Build it for Sunday" (it ships only if the local rig passes
by Saturday evening), plus the TDA companion: players eliminated in the SAME
hand-for-hand hand, at the same or different tables, are placed by their chip
count at the START of that hand. Sunday's package (15 seats to the top 10,
`seatsForTopWith` 10) puts the seat bubble at 11 alive. Before this, every table
dealt on its own, and busts at two tables in the same moment were placed by
whichever table's bust check ran first (`eliminatePlayer`: alive + 1 then).

All of it lives in the hand-for-hand block at the end of the rebalance helpers
(`// ===== Hand-for-hand at the qualifier seat bubble` … `// ===== end
hand-for-hand =====`) plus the pure `qualifierSchedule.ts` helpers and
`TournamentManager.placeSimultaneousBusts`. Qualifiers only.

- **When it engages** (`handForHandBubble` → `handForHandApplies`; ALL must hold):
  - the switch is on and the event has not tripped its watchdog;
  - the tournament is running and is a qualifier (`qualifierOfTournament`);
  - its late registration has CLOSED: `now > lateRegUntil` (strict; scheduledAt
    + 180 min — 2:00 PM Denver on Sunday) **OR, since 2026-10-24, late entry
    closed AT THE SEAT BUBBLE** (`handForHandInputs.lateRegClosed` =
    `TournamentManager.lateEntryClosedAtBubble(tid)`; section "Online qualifier
    LATE CLOSE AT THE SEAT BUBBLE …" below). After a close no late entry or
    re-entry can shift a place. (Since 2026-12-06 that close comes at
    `seatsForTop` left, past the bubble, so the ARMED clause below is what
    engages at the bubble inside the window — and THEN a late entry / re-entry
    can still shift places during a round: re-placing a round's busts among
    their own numbers AS THEY STAND AT THE SETTLE still keeps places a
    permutation of 1..N, rebalanceSafety H22.) A registry row with no
    `scheduledAt` gives NaN: it never engages (and never closes early either);
    **2026-12-06: OR the early close is ARMED** (`handForHandInputs.lateRegCloseArmed`
    = `TournamentManager.lateEntryCloseArmed(tid)`: the event has a close rule
    and now >= its 1:00 PM `notBefore`). Since the close moved to `seatsForTop`
    left, the 11-alive bubble (Sunday) is now reached with late entry still
    OPEN; from 1:00 PM the 11 → 10 bust closes it inside that elimination, so
    the bubble bust's place is final. A late entrant / re-entrant who brings the
    field back to 12 ends hand-for-hand (`not_bubble`) and is seated AND dealt
    (held table and overflow table, proven by rebalanceSafety H20 / H21); it
    re-engages at 11. A round bust who RE-ENTERED before the batch is placed is
    dropped from the batch and never placed or told (`handForHandStats` /
    health `bustsReentered`; rebalanceSafety H22). Before 1:00 PM the gate stays
    off at 11 alive (the 11 → 10 bust then leaves late entry open). The engaged
    log carries `lateRegCloseArmed`;
  - two or more tables are in play (live tournament tables with >= 1 alive);
  - `alive === seatsForTop + 1` AND `alive > 9` (a field that fits one table
    belongs to Rule 1). The weekly default (top 3) and the monthly (top 6) never
    engage.
  It is evaluated at a table's hand boundary, by the GATE. Hands already running
  then finish normally (their busts are ordinary). On engage: log
  `qualifier_hand_for_hand_engaged` {tournamentId, qualifierId, alive,
  seatsForTop, tables, lateRegUntil, watchdogMs}, and every table room gets the
  existing admin-broadcast toast `serverAnnouncement` {message, kind:
  'hand_for_hand', tournamentId, on:true, at} ("Hand-for-hand: 11 players left
  and the top 10 win seats. Every table now plays one hand at a time; your table
  waits for the others between hands.") plus its state.
- **The gate** (`handForHandHoldsDeal`, never throws — a throw is counted, trips
  the event, releases it and the table DEALS). Three one-line call sites:
  `autoStartNextHand` (after the paused / bust-check / deferred-break / under-5
  holds, BEFORE the overflow feed and the balance: a held table moves nobody),
  `tournamentDealHoldReason` (reason `'hand_for_hand'`: overflow first deals, the
  pre-start backstop, the client 'startHand' at WaitingForPlayers, which answers
  `tournament_hand_held` with that reason) and `restartWaitingTournamentTables`.
  A table due its round's ONE hand (`round.base` = its hand number, not yet
  `attempted`) is let through once; every other boundary holds. An idle held
  table arms the watchdog and queues the round service (`setImmediate`, never
  inside a deal path).
- **Rounds.** When every live table is idle (HandComplete / WaitingForPlayers),
  every bust check has run and no table is still due its round hand
  (`handForHandRoundSettled`), the service (the queued `setImmediate`, the 5 s
  sweep `serviceAllHandForHand()`, the watchdog): places and tells the round's
  busts; ends hand-for-hand if it no longer applies; while paused (a break or a
  director pause) goes back to GATHERING; else starts the next round
  (`startHandForHandRound`): a table break still pending runs first, then S2's
  pre-deal balance pass (all tables idle: they end within one player; a no-op with
  the balance switch off), a re-check (a break can leave one table), then every
  table's hand number becomes the round's base and every table is kicked in ONE
  pass (HandComplete: `scheduleAutoStart`, all armed together; WaitingForPlayers:
  `restartWaitingTournamentTables`). Log `qualifier_hand_for_hand_round` {round,
  alive, tables:[{tableId, hand, alive}]}. A table with fewer than 2 alive is
  skipped. A hand in progress always plays out; the level clock keeps running
  (owner call stated as the default: TDA says nothing; blinds can rise between
  rounds).
- **Same-hand busts.** `runTournamentBustCheck` finds the round of a check whose
  hand is that table's round hand (`handForHandRoundOf`: base + 1). Each human
  bust is eliminated AT ONCE as before (alive counts, the rebalance, Q1 / V1
  unchanged); only the TELLING waits: the bootstrap listener's room
  'playerEliminated' is held back (`handForHandNoticeDeferred`) and the bust is
  recorded {startStack, table order, seat, what the bust check decided about his
  sockets}. At the settle (and on EVERY exit path: release, watchdog, switch-off,
  error, tournament over) `placeAndTellHandForHandBusts`: two or more busts are
  re-placed by `TournamentManager.placeSimultaneousBusts` (bigger starting stack
  = better place, among their OWN place numbers; eliminationOrder slots refilled
  worst first; only while the tournament runs), logged
  `qualifier_hand_for_hand_busts_placed` {round, running, busts:[{playerId,
  tableId, seatIndex, startStack, from, to}]} and audited
  QUALIFIER_HAND_FOR_HAND_PLACES (durable — the finish order's trail); then each
  is told, worst place first, through `tellTournamentBustNow` (the old inline tell
  block, moved verbatim; his socket re-checked: still live, still his account,
  still at that table and not seated elsewhere) plus the room copy
  'playerEliminated' {…, handForHand:true} (additive). Counted `bustsPlaced` /
  `placesChanged`. **What a provisional place can still reach (review fix-up —
  the old "nobody is ever told a provisional place" was overstated):** no
  NOTICE carries one — the busted player's own notices and the room copy wait
  for the settle; a Return (`returnToTournamentSeat`'s `no_tournament_seat`
  answer) or a sign-in's dead-seat notice (`tellDeadTournamentSeat`) during that
  window names NO place (`tournamentEntryOutcomeOfAccount` answers position 0
  while `handForHandBustPending`; the settle tells every live socket of his the
  FINAL place). But the standings bracket (`tournamentStandings` →
  `publicTournamentStandings`, read straight from TournamentManager) shows the
  provisional `finishPosition` (alive + 1 at his elimination) until the settle
  re-places him — at most one round (or one drain); it corrects itself, and no
  chips, credits or durable record are touched. Left as is on purpose: the
  poker-3d bracket treats `finishPosition: null` as ALIVE, so hiding it would
  show a busted player as still playing. Since 2026-12-29 such a row also says
  `placePending: true` (hard rule 59): the standings on the table screen show no
  place until it is gone.
- **Broken table + re-homed socket (review fix-up).** A table broken mid-round
  is removed 5 s later and `rehomeBrokenTableWatchers` ends a busted player's
  dead-seat session there and makes his socket a spectator of the live table
  with the most alive ('spectatingTournament'). A round that settles AFTER that
  (the usual case: the other table's round hand lasts longer than 5 s) still
  sends him `eliminatedToSpectator` — on the live table he now watches
  (`tellHandForHandBust` → `tellTournamentBustNow(…, watchingTableId)`). Before
  the fix he got only the plain 'playerEliminated' toast.
- **Exact ties (owner CONFIRMED 2026-10-23: "Keep the built rule"):** equal
  starting stacks share ONE tie group across tables (the existing tie rule:
  `finishTournament` splits their places' money and marks them `tied` — a
  qualifier's pool is 0, nothing moves, and the poker-3d client ignores `tied`;
  `markQualifierFinished` / `postQualifierResults` award seats by `position`
  only, so the tie group is cosmetic for the seat). The distinct numbers follow
  the existing IN-TABLE rule (`runTournamentBustCheck` sorts equal pre-hand stacks
  stably by seat index, so the lower seat is eliminated first): the
  LOWER-numbered seat takes the WORSE place; across tables the lower table in
  `tableIds` order (Qualifier Table 1 before 2) counts as lower. So at a 10th /
  11th tie the HIGHER (table, seat) gets 10th and the seat. The owner's words
  ("share by the existing tie rule or the lower-numbered seat — state which") can
  also be read as the lower-numbered seat WINNING; if so, the flip is one
  comparison in `TournamentManager.placeSimultaneousBusts` (`(b.order - a.order)`
  → `(a.order - b.order)`) plus HP5 / its tests — and it would then differ from
  the in-table rule.
- **Ends** (`qualifier_hand_for_hand_ended` {reason, rounds, alive}; the rooms get
  `serverAnnouncement` {kind:'hand_for_hand', on:false} "Hand-for-hand is over:
  normal play resumes." and every held table is kicked): `bubble_burst` (alive <=
  seatsForTop), `one_table`, `switch_off`, `tournament_over`, `watchdog`,
  `error`, `not_bubble` (alive went ABOVE the bubble — since 2026-12-06 the normal
  path is a late entry / re-entry between 1:00 PM and the early close that lifts
  the field from 11 to 12 while hand-for-hand is engaged with the close ARMED;
  before that, a late entry that committed just after the close; it re-engages
  at 11 — since 2026-12-08 QUIETLY: see "Pop-ups" below),
  `late_reg_open` (2026-12-06: the director's late-entry switch held late entry
  open — POST /api/qualifiers/late-reg 'open', section "Online qualifier LATE
  CLOSE …" (A3); released at once, and it never engages while held open).
- **Pop-ups (2026-12-08, owner's pick, verbatim: "Show 'hand-for-hand on' the
  first time only. Later on/off flips update the table banner without a pop-up
  message.").** `tellHandForHandRooms` asks the pure
  `handForHandNoticePops(told, on, reason)` (qualifierSchedule.ts) before the
  'serverAnnouncement' {kind:'hand_for_hand'}: the FIRST ON per tournament pops;
  every later engage is quiet; an OFF with reason `not_bubble` or
  `late_reg_open` (`QUALIFIER_HAND_FOR_HAND_QUIET_END_REASONS`: a flip) never
  pops; EVERY `bubble_burst` pops (review fix S1, 2026-12-08: an earlier "over" —
  a burst the director's reopen undid, a watchdog / switch_off end the operator
  re-armed — used to make the burst that really decides the seats silent; it
  cannot flicker, since hand-for-hand engages again after a burst only after a
  director reopen or an operator re-arm); the FIRST other OFF (one table, switch
  off, watchdog, error) pops once — the off text is one sentence for every reason,
  so the server decides by reason, and with flips quiet the only "over" a player
  sees is a real end (seats decided). `broadcastGameState` still runs for every table on EVERY
  change, so the clock fields (`handForHand` / `handForHandRound` /
  `handForHandText`, `handForHandClockFields`) and the .online table banner flip
  every time. Per tournament (`handForHandNoticesTold` {on, off}), dropped by the
  5 s sweep once the tournament is no longer running; health
  `handForHand.noticesQuiet` {on, off} + `noticesTold`. Pinned by
  tests/qualifierHandForHand.test.ts HP6 + rebalanceSafety H23 / H25 / H26
  (H26: switch OFF while engaged pops "over", {on:1} re-engages quietly, the
  real burst pops again).
- **Watchdog — fail OPEN, but never on a hand that is still moving (review
  fix-up).** A round not settled `watchdogMs` (240 000 ms;
  `qualifierHandForHandWatchdogMs(qualifierTestTimeScale)` — the rig scale divides
  it, floor 5 s; always 4 min on Railway) after it STARTED (while gathering:
  after the first table held) is checked for PROGRESS. 0e6744d tripped right
  there, but 4 minutes is reachable by a legitimate hand: 20 s per decision (30 s
  until 2026-12-27), no time bank, disconnected seats on the full clock, players
  tanking at the bubble (12 full-clock decisions = 240 s) — and a hand cannot wedge (the wedge watchdog
  forces a stuck turn on after ~20-25 s). Each unsettled table
  (`handForHandUnsettledTables`) is fingerprinted (`handForHandTableFingerprint`:
  hand, street, seat to act, chips in the hand, pending bust checks, in /
  starting / completing flags — every action changes it). While EVERY unsettled
  table changed within `QUALIFIER_HAND_FOR_HAND_STALL_MS` (90 s, never scaled:
  the 20 s clock + 15 s grace + a 15 s wedge sample are not scaled either; a table
  is first sampled at the 4-minute mark), the round gets more time — polled every
  5 s, log `qualifier_hand_for_hand_watchdog_extended` {round, heldMs, playing,
  hardCapMs, stallMs} once per round, `watchdogExtensions`++ — up to the HARD cap
  `hardCapMs` (600 000 ms = 10 min from the round's start, 20 full-clock decisions;
  `qualifierHandForHandHardCapMs`, rig-scaled like the watchdog, never under it).
  A STALLED table (no change for 90 s — a stuck one is released at 4:00 + 1:30) or
  the hard cap releases every held table: log
  `qualifier_hand_for_hand_watchdog_released` {round, heldMs, cause: 'stalled' |
  'hard_cap', stalled, held, waitingOn: [{tableId, phase, handNumber, base,
  bustCheckPending}]}, audit QUALIFIER_HAND_FOR_HAND_WATCHDOG (durable),
  `watchdogReleases`++, and the event is TRIPPED: it never re-engages until an
  operator sends `{"on":1}` (a stall or a 10-minute round is an anomaly; the worst
  case is ONE such delay per event). The paused time never counts: while the
  tournament is paused (a break, a director pause) the watchdog polls every 5 s
  and moves its clock on, its progress samples cleared (and the 5 s sweep does
  too).
- **The DRAIN — a release mid-round keeps the round's bust batch open (review
  fix-up).** A release while some table is still playing its ROUND hand (the
  watchdog, `{"on":0}`, an error) used to place and tell the busts recorded so
  far at once; the slower table's busts of that SAME hand-for-hand hand then
  became ordinary busts placed by elimination order (0e6744d and 5b8ad77 alike:
  a0 9,000 out at TA, then b0 3,000 out in TB's round hand → a0 11th, b0 10th and
  the seat). Now `releaseHandForHand` → `openHandForHandDrain`: when a table's
  round hand is in flight (`handForHandRoundHandInFlight`: its hand is base + 1
  and still being played, or that hand's bust check is pending) AND it can matter
  (a bust already recorded, or 2+ tables in flight), the round is kept as a
  DRAIN (`handForHandDrains`): every held table is released and dealt AT ONCE as
  before — only NOTICES wait. `handForHandRoundOf` still resolves the round hand
  of the drain's waiting tables (never a hand dealt after the release: that is an
  ordinary hand), so their busts join the batch. The drain closes (log
  `qualifier_hand_for_hand_drain_closed` {round, why, busts, ms}; the batch placed
  by starting stack and told, as at a settle) when every waiting table has
  finished its round hand and run its bust check (`why: 'settled'` — checked at
  every hand boundary of the event, by the 5 s sweep and by the queued service),
  when the tournament ends (`tournament_over`), when a newer drain replaces it
  (`replaced`), or at its CAP (`cap`: the watchdog's length, 4 min, from the
  release — notices never wait longer; a round-hand bust after that is
  ordinary). Log on open `qualifier_hand_for_hand_drain_open` {round, reason,
  waitingOn, busts, capMs}. A LATER hand's bust at a released table (it dealt on
  while the drain was open) is ordinary — placed and told at once by elimination
  order; the drained busts are re-placed only among their OWN numbers, so places
  stay a permutation of 1..N.
- **Interplay.** Breaks / director pause: tables hold on the pause first (never
  the gate); the round's busts are placed and told during the pause; the resume /
  break end re-kicks every table into the gate → one new round. Balance: held
  tables make no moves; round start runs the pre-deal pass. Rebalance: a table
  broken mid-round leaves `tableIds` and is not waited for (its busts were
  recorded by its bust check; their notices go to a re-homed socket's new table,
  above). Overflow: no new tables after the close. Absent / disconnected players:
  their clock runs as before (20 s per decision: a slow hand, which the watchdog
  now waits for while it moves). Restarts: all state in memory (a restart already
  cancels a running qualifier). End of a hand (2026-12-27, rule 57): a settled
  round's busts are placed and told at once, but the NEXT round starts only when no
  table's finished hand is still on screen (at most 12.2 s; `serviceHandForHand`),
  so its breaks and moves never pull a player off it and every table deals together.
- **Runtime switch (no restart).** Railway env `QUALIFIER_HAND_FOR_HAND=0` at boot
  (unset = ON). During the event:
  `curl -s -X POST https://poker-server-production-60c0.up.railway.app/api/qualifiers/hand-for-hand -H 'Content-Type: application/json' -H "X-Internal-Token: $INTERNAL_NOTIFY_TOKEN" -d '{"on":0}'`
  — OFF releases every engaged event AT ONCE (held tables dealt; the busts
  recorded so far are placed among themselves and told — after the round hands
  still in flight have ended, the drain above). `{"on":1}` turns it back on and
  RE-ARMS a tripped event. 0 / 1 / true / false; anything else → 400, nothing
  changes; missing / wrong token → 403; no token configured → always 403 (fails
  closed). Answers `{success, previous, on, released, rearmed}`. Logged
  `qualifier_hand_for_hand_set`, audited QUALIFIER_HAND_FOR_HAND_SET (durable).
  **Sunday ops: never restart to change it** (a restart cancels the event); use the
  route. Use the token from the environment; never paste it into a chat.
- **Health:** `r2Play.qualifiers.handForHand` = {on, watchdogMs, hardCapMs,
  stallMs, engaged: [{tournamentId, qualifierId, round, gathering, held,
  heldSinceMs}], engagedTotal, rounds, bustsPlaced, placesChanged,
  watchdogReleases, watchdogExtensions, released: {bubble_burst, one_table,
  switch_off, watchdog, tournament_over, error, not_bubble, late_reg_open}, tripped:
  [tournamentId], drains: [{tournamentId, round, reason, waiting, busts,
  sinceMs}], drainsOpened, drainsClosed: {settled, cap, tournament_over,
  replaced}, errors, switchChanges}. `errors` and `watchdogReleases` should stay
  0 (`watchdogExtensions` > 0 is normal: a slow round); `watchdogMs` must read
  240000, `hardCapMs` 600000 and `stallMs` 90000 in prod.
- **Contract (additive; CONTRACTS.md at the workspace root must be updated in the
  SHIP step):** the route; `tournamentClock.handForHand` / `handForHandRound`
  (null while gathering) / `handForHandText` (present ONLY while engaged — the S3
  exact baseline is unchanged otherwise; the memo key carries it, so the frame
  rebuilds at once); `playerEliminated.handForHand`; `serverAnnouncement.kind`
  `'hand_for_hand'` (+ `tournamentId`, `on`); the `tournament_hand_held` reason
  `'hand_for_hand'`. No client change is needed (poker-3d toasts
  `serverAnnouncement` and ignores the extra keys). Optional client polish (not
  shipped): poker-3d `utils/tournamentClock.js` could show `handForHandText` as the
  waiting banner.
- **Manifest tokens:** `qualifier_hand_for_hand_engaged`,
  `qualifier_hand_for_hand_busts_placed`, `/api/qualifiers/hand-for-hand`; review
  fix-up: `qualifier_hand_for_hand_watchdog_extended`,
  `qualifier_hand_for_hand_drain_open`.
- **Tests:** `tests/qualifierHandForHand.test.ts` (HP1-HP6: the predicate, the
  watchdog length and boot switch, `placeSimultaneousBusts` incl. cross-table,
  disqualified / unknown / duplicate ids, exact ties, guards);
  `tests/rebalanceSafety.test.ts` "H" (H1-H13: the REAL autoStartNextHand,
  handleHandComplete, bust check, deal-hold reason, restart loop, listener,
  startHand and route — engage / hold / one hand per round; every engage
  condition; a pending bust check; cross-table placement + deferred notices;
  bubble burst; a table broken mid-round; the watchdog; pause / break (incl. a
  round still due across a pause); the switch; the client startHand; the sweep;
  a throwing registry read; wiring); `tests/qualifierClockBreaks.test.ts` C1 / C2.
  `tests/logoutSeatTeardown.test.ts` slices the new bust-check pieces; the
  round-5 CONTROL "plays here read AFTER the elimination" now mutates before
  `tellTournamentBustNow`. Full jest 2259 passed, 30 skipped, 0
  failed (baseline 2224 at 5b8ad77, +35); `npm run lint` and `npm run build` clean;
  manifest 781 tokens, 0 missing from `dist/`.
  Review fix-up: HP2 + the hard cap / stall window; H7 (a STUCK round: extended
  at 4:00, released at 5:30 as `stalled`), H9 (`{on:0}` with TB's round hand in
  flight → the drain, a1 told when it ends), H14 (a slow MOVING round past 4:00
  is not released; a0 10th, b0 11th), H15 (the hard cap at rig scale 12, `{on:0}`
  between the two busts, and the drain's cap), H16 (a broken table's re-homed
  socket gets eliminatedToSpectator), H17 (no provisional place in a Return /
  sign-in answer). Each new / changed test fails on 0e6744d.
  `tests/absentSeat.test.ts` gives its explicit scope `handForHandBustPending`;
  `tests/logoutSeatTeardown.test.ts` slices `handForHandDrains`.
- **Rig (PENDING — the ship gate; not run in this commit):** scenario
  `qrig/scenario-handforhand.js` (the design's R0-R8 at
  `QUALIFIER_TEST_TIME_SCALE=12`: a 20 s watchdog and a 50 s hard cap — the 90 s
  stall window is NOT scaled, so at that scale the hard cap releases a round
  first, and any rig round hand that runs past 50 s trips the event; a schedule
  fixture whose late close is ~6 min after setup); `restart-server.sh` passes
  `QUALIFIER_HAND_FOR_HAND` through. Ship gate: 3 consecutive passes + a smoke run
  and every legacy scenario green with ZERO engaged lines (they end inside the
  real 3 h window).
- **Deviations from the design (written reasons):** (1) the watchdog also runs
  from each round's START (covers a round where no table ever reaches the gate),
  and polls every 5 s while paused instead of relying on the sweep alone (a
  round still due across a pause gets its full time after the resume); (2) a
  throw in the gate releases with its kicks DEFERRED (`setImmediate`) — releasing
  synchronously inside `restartWaitingTournamentTables` could deal a table twice;
  (3) the end reason is re-checked after the round-start break; (4) the extra
  release reason `not_bubble`; (5) the places log + durable audit are written for
  every non-empty batch (a single bust too), with `running`.

### Online qualifier LATE CLOSE AT THE SEAT BUBBLE, HELD SEEDS, HELP TOOLS OFF (2026-10-24)

Owner 2026-10-23: "Fix both" (the late-reg close at the seat bubble and the
running qualifier's fairness seeds), "Turn all off" (every help tool at a
qualifier table), "Use the suggestions" (the rules page). The published rules
(poker-3d `src/content/qualifierRules.js`, 2026-10-24 wording — kept there only
for an older server): "Late entry and re-entry close at 2:00 PM MT, or as soon as
the seat bubble is reached, whichever comes first." and "For this qualifier, the
seat bubble is reached when {bubble} players are left." All qualifiers (weekly
and monthly), like hand-for-hand. **2026-12-06: the WHEN of (A) is SUPERSEDED by
(A2) below** (not before 1:00 PM, then at `seatsForTop` left — poker-3d local
commit fc55b12, not deployed, words it from the new lobby fields).

**(A) Late entry + re-entry close at the seat bubble.** The interpretation
(implemented exactly; change it only with the owner):

- (2026-10-24; SUPERSEDED 2026-12-06 by (A2): the count is now `seatsForTop`,
  and only from `scheduledAt + 2 h`.) The bubble = `seatsForTop + 1`, read LIVE
  from the event's seat package at each elimination (`qualifierLateEntryBubbleOf`;
  Sunday's top 10 → 11; the weekly default top 3 → 4; the monthly top 6 → 7).
- The bubble is REACHED by an ELIMINATION that takes the alive count from above
  the bubble to the bubble or below, while `now <= lateRegUntil`.
- Review fix-up (2026-10-24): precisely, by an elimination that leaves the alive
  count at the bubble or below once the field has PLAYED above it
  (`Tournament.lateEntryPeakAlive` = the alive count just before each elimination
  after the first deal; an elimination during the `'prestart'` hold is not
  counted). Normally that is the crossing elimination itself; if the crossing
  could not close (no resolver answer at that moment, or the seat package moved
  the bubble mid-event: applyQualifierSchedule resyncs `seatPackage` for running
  events), the NEXT elimination closes. Before, such a crossing left late entry
  open for the rest of the window and later late entries pushed seat winners down.
- Each elimination removes exactly one player, so a double bust that skips past
  the bubble still passes through it on the first of the two eliminations. It
  counts.
- A field that never went above the bubble stays open until 2:00 PM (everyone
  left already wins a seat; late entrants can still come — and the published
  place shift still applies: an 11-entrant field, top 10, can push a 10th-place
  buster to 11th by a later late entry, "you move down one place").
- A no-show release or an undone seat (`removeLateEntrant`) never counts.
- Once closed, it never reopens by itself for that event (2026-12-06: only the
  director's late-entry switch can, sub-section (A3), rule 52).
- Why "the field that PLAYED" and not "the largest field ever seen": 30 players
  seated at 10:50 with 20 no-shows released at 11:00 leaves 10. That field never
  played above the bubble (no elimination saw more than 10 alive), so it stays open.

How:

- **TournamentManager** decides, atomically: `eliminatePlayer` calls
  `closeLateEntryIfBubbleReached` right after the place is set and BEFORE the
  bounty and `'playerEliminated'` — it asks `lateEntryBubbleOf(tid)` (a resolver
  throw is counted, closes nothing), requires an integer `closeAtAlive >= 2`, a
  finite `openUntil`, `now <= openUntil` and the crossing (`alive + 1 >
  closeAtAlive && alive <= closeAtAlive`; review fix-up: `lateEntryPeakAlive >
  closeAtAlive && alive <= closeAtAlive`, the peak recorded before the resolver is
  asked), sets `Tournament.lateEntryClosed =
  {at, alive, closeAtAlive, playerId}` FIRST, then emits
  `'lateEntryClosedAtBubble'` (a throwing listener is logged
  `late_entry_closed_listener_failed` and never breaks the elimination).
  `lateEntryClosedAtBubble(tid)` reads it. Second lock: `addLateEntrant` returns
  null and `reinstateForReentry` false AT THEIR TOP once closed (no push, no place
  shift: places stay 1..N; `lockRefusals`). index.ts assigns
  `tournamentManager.lateEntryBubbleOf = qualifierLateEntryBubbleOf` at boot;
  every other tournament gets null and never closes.
- **The listener** (bootstrap `'lateEntryClosedAtBubble'` branch →
  `noteQualifierLateRegClosedAtBubble`, never throws): log
  `[Qualifier] {"event":"qualifier_late_reg_closed_at_bubble", qualifierId,
  tournamentId, alive, seatsForTop, bubble, lateRegUntil, closedAt, playerId}` +
  durable audit `QUALIFIER_LATE_REG_CLOSED_AT_BUBBLE` (same fields) at once; then,
  via `setImmediate` (never inside the bust check), every table room gets the
  existing toast `serverAnnouncement {message, kind:'late_reg_closed',
  tournamentId, qualifierId, at}` ("Late entry and re-entry are now closed: 11
  players are left and the top 10 win seats." — the count read when the toast is
  sent, review fix-up: a double bust that skips the bubble, 12 -> 10, says 10; the
  audit / log keep the closing count, 11) and every lobby
  `qualifierTournamentUpdate {…, lateRegOpen:false, lateRegClosedAt,
  lateRegClosedReason:'seat_bubble'}`.
- **The handler** (`registerQualifierTournament`; `closedAtBubble()` is a closure
  over the TournamentManager member — harnesses that slice the handler keep
  working): (a) a running event that is closed is refused `registration_closed`
  `{reason:'seat_bubble', lateRegClosedAt}` with
  `QUALIFIER_LATE_REG_CLOSED_BUBBLE_TEXT` BEFORE the qualification read and before
  any credit (every tap after the close: the buster's own re-entry, concurrent
  taps, a new late entry — `refusedBeforeConsume`); re-checked again right BEFORE
  each consume (after the qualification read / the chip deduct — deviation from
  the design, stated: a close landing during those awaits is refused without
  consuming at all); (b) the re-entry, after its consume → refund
  (`refundQualifierReentryCharges`, reason `late_reg_closed_bubble`); (c) the late
  first entry after its consume (`lateNow`) AND after its LAST await (after
  `buyInSocketGone`, just before `seatQualifierLateEntrant`) → refund
  (`refundQualifierEntryCredit`, `late_reg_closed_bubble`;
  `refundedAfterConsume`); (d) the re-seat fallback that used to un-eliminate on a
  refused `reinstateForReentry` now stands the seat up and takes the no_seat
  refund when the event is closed (unreachable after (b); defensive). **A refused
  late entry / re-entry never costs a credit**: the master's atomic consume always
  precedes seating, and every refusal after it refunds through the existing
  helpers. (Pre-existing, unchanged: a consume the master commits after
  poker-server's 6 s abort is still lost — needs a master idempotency key.)
- **Lobby item** (`qualifierListItem` → socket list, both REST
  `/api/qualifier-tournaments` routes; reads only TournamentManager — the lobby
  harnesses slice it alone): `lateRegClosesAtBubble: true` (capability flag the
  poker-3d rules page reads), `lateRegOpen` (while running: `now <= lateRegUntil
  && !closed`; else null), `lateRegClosedAt` (ISO | null), `lateRegClosedReason`
  ('seat_bubble' | 'time' | null). `signupOpen` = registering ||
  `lateRegOpen === true`. `lateRegUntil` / `signupClosesAt` are UNCHANGED (the 2 PM
  contract — old cached bundles still offer Late Register until 2 PM; a tap is
  refused before any consume). The `qualifierCancelled absent_at_start` notice's
  `lateRegOpen` is false once closed at the bubble.
- **Hand-for-hand:** `handForHandApplies` takes `lateRegClosed?: boolean`;
  closed = `lateRegClosed === true || (finite lateRegUntil && now > lateRegUntil)`
  (a finite `now` still required). So once the bubble is reached inside the
  window, the gate engages at the next hand boundary (alive === 11, alive > 9, two
  or more tables). A skip past the bubble (12 → 10) closes late entry but never
  engages hand-for-hand, as before. The engaged log carries
  `lateRegClosedAtBubble`. **2026-12-06:** settled = closed OR
  `lateRegCloseArmed === true` (now >= `notBefore`, 1:00 PM) OR after 2:00 PM —
  see (A2) and the HAND-FOR-HAND section.
- **Health:** `r2Play.qualifiers.lateRegBubble` = {closed, resolverErrors,
  lockRefusals, noticed, refusedBeforeConsume, refundedAfterConsume,
  noticeErrors}. `resolverErrors` and `noticeErrors` should stay 0; `closed` is 0
  or 1 per event.
- **Tests:** `tests/qualifierLateRegBubble.test.ts` (LB1-LB6, the real
  TournamentManager; LB14 review fix-up: a crossing with no resolver answer, a
  bubble the package moved, an undone seat, the prestart hold), `tests/r2Qualifiers.test.ts` LB7-LB13 + LB15 (the toast count) (the real handler:
  refused before consume, refunded after, the last-await re-check, never above the
  bubble, the no-show notice, wiring), `tests/qualifierHandForHand.test.ts` HP7,
  `tests/rebalanceSafety.test.ts` H18 / H19 (the real bust check → close →
  engaged; a skip never engages). Every one fails on 9c37499.
- **Manifest:** `qualifier_late_reg_closed_at_bubble`,
  `QUALIFIER_LATE_REG_CLOSED_AT_BUBBLE`, `lateRegClosesAtBubble`,
  `late_reg_closed`, `lateEntryPeakAlive`.
- **Risks (by design):** (2026-10-24 wording; since 2026-12-06 read "before the
  close" for "before the bubble", and the close cannot come before 1:00 PM) players
  who busted before the bubble and still hold
  credits can no longer re-enter, even before 2 PM; hand-for-hand can start
  earlier and last longer (lower blinds) — the 4-minute watchdog (extended up to
  10) and `{"on":0}` cover a slow bubble. A package changed mid-event: an earlier
  crossing stays closed; a bubble moved to or above the current alive count closes
  at the next elimination if the field played above it (review fix-up), and never
  if the field never played above the new bubble.

**(A2) 2026-12-06 — the early close moved: NOT BEFORE 1:00 PM, then at `seatsForTop`
left.** Owner, verbatim: "Late entry shouldn't close until atleast 1pm and after
that when it reach 10 players". The trigger: the 2026-12-06 Sunday weekly (12
entrants, top-10 package) closed late entry at 11:10 AM on its FIRST knockout
(12 → 11 = the old bubble `seatsForTop + 1`). It SUPERSEDES the bubble number and
timing in (A) above; everything else in (A) (the second lock, refusal before any
consume, refunds after it, the toast / audit / lobby notices, never reopens, a
field that never played above the count stays open, the 2:00 PM clock close)
stands.

- **The rule** (pure, owner-correctable: `qualifierSchedule.ts`
  `qualifierLateRegCloseRule(scheduledAt, type, seatsForTop)` +
  `QUALIFIER_LATE_REG_CLOSE_NOT_BEFORE_MS` = 2 h) → `{closeAtAlive: seatsForTop,
  notBefore: scheduledAt + 2 h, openUntil: lateRegUntil}`, or null = no early close
  (fewer than 2 seat places — the TOC; no real scheduledAt; `notBefore >=
  openUntil` — an Online League night, late entry 1 h). Sunday weekly (package top
  10) → 10 left, not before 1:00 PM; the weekly default (top 3) → 3; the monthly
  (top 6) → 6. `notBefore` is relative to the start (an 11:00 AM start → 1:00 PM
  MT), not an absolute 1:00 PM.
- **When it closes:** at `now >= notBefore && now <= openUntil`, once the field
  PLAYED above `closeAtAlive` (`lateEntryPeakAlive`) and `alive <= closeAtAlive`.
  Three places apply it: (1) the elimination (`closeLateEntryIfBubbleReached`,
  trigger `'elimination'`, as before); (2) the 30 s tick
  (`tickQualifierAutoStart` → `closeQualifierLateEntryIfDue` →
  `TournamentManager.closeLateEntryIfDue`, trigger `'not_before'`, log
  `qualifier_late_reg_close_tick_failed` on a throw) for a field already at the
  count when 1:00 PM comes (no elimination left to close it); (3) lazily: the
  getter `lateEntryClosedAtBubble(tid)` applies a due close, and
  `addLateEntrant` / `reinstateForReentry` apply it at their top — so the first
  late-entry tap after 1:00 PM is refused before any credit even if the tick has
  not run yet. Every path emits the same `'lateEntryClosedAtBubble'` {…,
  `trigger`} → the same log / audit / toast / lobby update.
- **Refusal text** (`QUALIFIER_LATE_REG_CLOSED_BUBBLE_TEXT`): "Late entry and
  re-entry are closed: the field is down to the seat-winning places." (reason
  code `seat_bubble` kept for clients). Review fix-up (same day): the first
  wording, "every player left wins a seat", was NOT true by construction — the
  master's 10-seat yearly cap and a suspended finisher pass a place's seat down
  (poker-api `championshipCap.awardSeatPackageWithPassdown`), and a sparse package
  can hold a place inside its range that wins 0. "Down to the seat-winning
  places" is exactly what the rule guarantees (alive <= the last seat place). The
  room toast (`qualifierLateRegClosedText`) is unchanged ("N players are left and
  the top M win seats" — a statement about places too).
- **Audit / log** `QUALIFIER_LATE_REG_CLOSED_AT_BUBBLE` /
  `qualifier_late_reg_closed_at_bubble`: `bubble` now = `seatsForTop` (the close
  count), plus additive `notBefore` (ISO) and `trigger` ('elimination' |
  'not_before').
- **Lobby / update fields** (`qualifierListItem` → socket list + both REST
  routes; `broadcastQualifierUpdate` payloads): `lateRegCloseNotBefore` (ISO |
  null), `lateRegCloseAtPlayersLeft` (int | null; both null = no early close),
  `playersLeft` (alive while running, else null). `lateRegClosesAtBubble` is kept
  as is (capability flag, still `true` on every non-league item; poker-3d local
  commit fc55b12 — not deployed — reads the two new fields and, when they are
  sent as null, words the 2:00 PM close whatever the flag says; the live
  b365cdf still words the old bubble). Review fix-ups (same day): (F2) the two
  'running' `qualifierTournamentUpdate` emits that do not go through
  `broadcastQualifierUpdate` — the start (`tickQualifierAutoStart`) and the early
  rooms (`openQualifierTablesEarly`) — spread the same three fields
  (`qualifierUpdateCloseRuleFields`: the list item's values, `{}` if unreadable,
  never throws); (F1) every ELIMINATION of a running qualifier pushes the lobby
  its live `playersLeft` (`pushQualifierPlayersLeftSoon`, called from the
  bootstrap listener's `'playerEliminated'` branch after the rebalance: one
  `broadcastQualifierUpdate` per event per bust check, in a `setImmediate` —
  never inside the bust check; nothing for a non-qualifier or a finished event;
  health `lateRegBubble.playersLeftPushes` / `playersLeftPushErrors`, log
  `qualifier_players_left_push_failed`). Before, the push only followed a
  registration / entry / close, so a card could read 12 left while 10 were
  (the list item itself was always fresh; poker-3d merges a push's fields only
  when sent and re-reads the list on a status change).
- **Events with fewer than 2 seat places** (the TOC, seatsForTop 1): before
  2026-12-06 the resolver gave `{closeAtAlive: 2}` (late entry closed at heads-up
  inside the window); now `qualifierLateRegCloseRule` is null (the owner's rule
  read literally: "at 1 left" is the finish), so a TOC would keep late entry open
  until its clock. Moot online: the master gives a TOC no `scheduled_at` (poker-api
  `qualifiers.js computeScheduledAt` → null for `'toc'`) and `parseMasterSchedule`
  drops an entry without a time — the test fixture's real master answer carries
  one exactly like that. Its lobby item would still say `lateRegClosesAtBubble:
  true` with both new fields null (kept: the flag is a fixed contract).
- **Hand-for-hand:** see the HAND-FOR-HAND section — it also engages once the close
  is ARMED (`lateEntryCloseArmed`, now >= 1:00 PM), with late entry still open at
  11; a late entry back to 12 ends it (`not_bubble`) and is seated and dealt; a
  re-entered round bust is never placed (`bustsReentered`).
- **Health:** `lateRegBubble.resolverErrors` now counts a resolver throw on ANY
  ask (reads included, since the getter is lazy) — still should stay 0.
- **Tests:** `tests/qualifierLateRegBubble.test.ts` (rewritten, LB1-LB11: fake
  clock, before / after 1 PM, the 1 PM tick close, the entry-tap gate at 1:00:05,
  never above 10, after 2 PM, never reopens, throwing / garbage resolver, the pure
  rule incl. league null), `tests/r2Qualifiers.test.ts` LB7-LB20 (the real
  handler + tick + wiring + manifest; LB19 the per-elimination players-left push,
  LB20 the start push's fields) + E1 (the early rooms' push fields),
  `tests/qualifierHandForHand.test.ts` HP8,
  `tests/rebalanceSafety.test.ts` H18-H22 (real bust check; held-table and
  overflow late entrant seated and dealt; re-entered round bust).
- **Manifest:** `lateRegCloseNotBefore`, `lateRegCloseAtPlayersLeft`,
  `lateRegCloseArmed`, `qualifier_late_reg_close_tick_failed`, `bustsReentered`,
  `the field is down to the seat-winning places` (replaced `every player left
  wins a seat` in the review fix-up), `qualifier_players_left_push_failed`,
  `playersLeftPushes`.
- **Risks / open (owner calls):** between 1:00 PM and the close, every late entry
  / re-entry that lifts an 11-left field to 12 while hand-for-hand runs ends it
  (`not_bubble`, an OFF toast in every room) and the next bust to 11 starts it
  again (an ON toast) — correct seating and dealing (H20 / H21), but noisy if
  many arrive in that hour. Not suppressed (owner call if he finds it noisy): the
  OFF toast is what tells the players why the tables stopped waiting (the table
  clock's `handForHand` keys in gameState also drop). A player who busted before the close and holds
  credits can re-enter until it (from 1:00 PM at 10 left, else 2:00 PM).

**(A3) 2026-12-06 — the tournament director's LATE-ENTRY SWITCH (no restart).**
Owner, Sun ~11:40 AM MT, verbatim: "Also need a switch to open registration without
restarting the server". Cross-repo contract part A (this server); part B is the
master's site-admin proxy `GET / POST /admin/qualifiers/late-reg` (CONTRACTS.md), part
D the admin Championship Hub "Late entry" panel. Hard rule 52. In memory only (a
restart cancels a running qualifier anyway). "Once closed it never reopens" in (A) /
(A2) now reads "never reopens BY ITSELF": only this switch reopens it.

- **Routes** (index.ts section "Director late-entry switch"; X-Internal-Token =
  INTERNAL_NOTIFY_TOKEN, FAILS CLOSED like `/api/qualifiers/pause`: no token
  configured, a missing or a wrong one → 403 `forbidden`, never counted):
  - `GET /api/qualifiers/late-reg[?qualifierId=]` → 200 `{success:true, qualifiers:
    LateRegStatus[]}` — every RUNNING qualifier with a tournament (`[]` when none; an
    Online League night is never listed). Registered BEFORE the public
    `/api/qualifiers/:tier` (Express matches in order; `:tier` would answer
    `{tier:'late-reg', players:[]}` with no token — what poker-server 251b827 does).
  - `POST /api/qualifiers/late-reg` `{qualifierId?, mode:'open'|'closed'|'auto',
    until?, by?}` → 200 `{success:true, changed, lateReg: LateRegStatus}`. Refusals
    `{success:false, error, message?}`: 400 `bad_mode`; 400 `bad_until` (not an ISO
    time WITH a zone — `parseQualifierLateRegUntil` — or sent with closed / auto);
    404 `no_running_qualifier` (none, without a qualifierId) / `qualifier_not_running`
    (the named one, or its tournament is not running); 409 `several_running` +
    `qualifierIds`; 409 `not_allowed` + `message` (an Online League night named; the
    first deal not dealt yet — `prestart`; no scheduled time; an `until` already past;
    an `until` past start + 6 h, + `latestUntil`; `open` past the normal close with no
    `until`, + `latestUntil`). `by` = free text, printable ASCII only, trimmed, max 80
    (`cleanQualifierLateRegBy`; the master sends "First L. (8-char admin prefix)").
    500 `internal_error` only if something throws (logged
    `qualifier_late_reg_switch_failed`).
  - curl (the director's backup; the panel is the normal path):
    `curl -s -X POST https://poker-server-production-60c0.up.railway.app/api/qualifiers/late-reg -H 'Content-Type: application/json' -H "X-Internal-Token: $INTERNAL_NOTIFY_TOKEN" -d '{"mode":"open","until":"2026-12-06T22:00:00Z","by":"TD"}'`
- **LateRegStatus** (`qualifierLateRegStatus`): qualifierId, tournamentId, name,
  qualifierType, scheduledAt; `mode` 'auto' | 'open' | 'closed'; `lateRegOpen`,
  `lateRegClosedReason` (null | 'seat_bubble' | 'time' | 'director'),
  `lateRegClosedAt`; `lateRegUntil` (the EFFECTIVE end), `lateRegUntilDefault`
  (scheduledAt + 3 h); `lateRegCloseNotBefore`, `lateRegCloseAtPlayersLeft`;
  `playersLeft`, `registered`; `finishedInSeatPlaces` (players already OUT with a
  place <= seatsForTop: a late entry / re-entry now moves each one place down —
  addLateEntrant's shift — so the director sees it before he reopens);
  `handForHand`; `override` null | {mode, at, by, until} (ISO times).
- **Modes** (`TournamentManager.setLateEntryOverride`, `lateEntryOverride` on the
  tournament; `lateEntryOverrideOf` / `lateEntryOpenUntil` read it):
  - **'open'** — late entry AND re-entry open now, whatever closed them (the early
    close, an earlier director close, or the clock when a later `until` is given).
    While held open NO automatic close fires (the elimination test, the 1:00 PM tick,
    the lazy reads, the top of addLateEntrant / reinstateForReentry) and
    `lateEntryCloseArmed` is false. `until` (ms) = the ONE effective late-window end
    every gate reads (`lateEntryOpenUntil`): the entry handler (`lateRegUntilNow()` at
    the signup-window check — `max(signupClosesAt, effective end)` while running —,
    `isLateReg`, the re-entry's check after its consume, the late entry's `lateNow`),
    the lobby item (`lateRegUntil`, `signupClosesAt`, `lateRegOpen`, the 'time'
    reason), every lobby push, the no-show sign-in notice, hand-for-hand's "closed by
    the clock" (`handForHandInputs.lateRegUntil`) and the broadcast program
    (`lateReg.until`, world `lateEntryOpenUntil`). No `until` = the normal close
    (2:00 PM); past it an `until` is REQUIRED; at most start + 6 h
    (`QUALIFIER_LATE_REG_SWITCH_MAX_MS`); an `until` EARLIER than 2:00 PM is allowed
    (it shortens the window: closed by 'time' at it). Hand-for-hand engaged → ended AT
    ONCE (`releaseHandForHand(tid, 'late_reg_open')`: the round's busts placed / told
    or drained, the rooms told, every held table dealt) and it never engages while
    held open (closed / armed both false, the clock end moved). The same 'open' again
    (same `until`) keeps the first record (changed:false).
  - **'closed'** — closed now by the director: `lateEntryClosed` {trigger
    'director', playerId null, closeAtAlive = the rule's count or 0}. Every later late
    entry / re-entry is refused at the same points as the early close, BEFORE any
    credit is consumed: `registration_closed`, reason `'director'`, "Late entry and
    re-entry were closed by the tournament director." (`refuseClosedAtBubble` picks
    the words by the record's trigger; `refusedBeforeConsume` counts both). Over a
    seat_bubble / time close the reason becomes 'director'. Hand-for-hand reads it as
    closed (`lateRegClosed`) and may engage. Already closed by the director: kept.
  - **'auto'** — the switch and any `until` cleared; a DIRECTOR close cleared (an
    automatic close is kept); then the rule applied AT ONCE (`closeLateEntryIfDueOn`:
    a due close is recorded through the existing path — its own
    `lateEntryClosedAtBubble` event, log, audit, toast, lobby card). Review fix
    S-SRV-2: when 'auto' REPLACES a director close with an automatic close that is due
    now, that close is recorded QUIETLY (`recordLateEntryClose(..., quiet)`: state +
    `lateEntryBubbleStats.closed`, no event) — it was never open in between, so no second
    "now closed" toast, no ticker line, no `QUALIFIER_LATE_REG_CLOSED_AT_BUBBLE`; the
    switch's own audit (before 'director' → after 'seat_bubble') and lobby push carry it.
    Hand-for-hand engaged and its own test now says it ends → released with THAT reason.
  - `lateEntryPeakAlive` keeps being recorded in every mode (closed or held open), so
    an 'auto' judges the field that really played.
- **Every accepted POST** (changed or not): one stdout line
  `qualifier_late_reg_switch` and the durable audit `QUALIFIER_LATE_REG_SWITCH`
  (actor `internal:late-reg`) {qualifierId, tournamentId, mode, by, changed,
  before:{mode, lateRegOpen, reason, until}, after:{…}, playersLeft,
  finishedInSeatPlaces, until (requested, ISO | null), handForHandEnded}; health
  `r2Play.qualifiers.lateRegSwitch` {open, closed, auto (accepted AND changed),
  unchanged, refused (400 / 404 / 409; a 403 is not counted), lastMode, lastAt}.
  Refusals log `qualifier_late_reg_switch_refused` (status, code, mode only).
- **When something changed** (mode, open / closed, reason, effective end, or
  hand-for-hand ended): (1) every table room ('serverAnnouncement'): kind
  `late_reg_reopened` "Late entry and re-entry are open again until H:MM PM MT."
  (`qualifierLateRegReopenedText`, Denver clock; + `lateRegUntil`) when it is open
  after and was closed before or its end moved; kind `late_reg_closed` "Late entry
  and re-entry are now closed by the tournament director." (+ `reason:'director'`)
  when an open window was closed by the director; 2026-12-08 (owner's pick:
  "extended" while open, "reopened" only after a real close) — when the rooms last
  heard OPEN and only the end moved, the same kind says "Late entry and re-entry are
  extended until H:MM PM MT." (`qualifierLateRegExtendedText`; an API `until`
  EARLIER than the old end: "... now close at H:MM PM MT.") with `extended:true`
  (`extended:false` on a real reopen) — additive, every client shows any kind's
  message; (review fix S-SRV-3) kind
  `late_reg_closed` "Late entry and re-entry are now closed: it is past the normal
  2:00 PM MT close." (`qualifierLateRegClosedTimeText`, + `reason:'time'`) when an
  'auto' ENDED an extension after the normal close (closed by the clock at once: the
  rooms had been told "open again until 3:00 PM"); an extension running out at its own
  `until` stays silent, as the 2:00 PM close always has; nothing from the switch when
  an 'auto' closed it at the seat-winning places (the close's own notice speaks) or
  when it was already closed. "Was open" = what the ROOMS last heard: open, or a close
  whose queued notice the switch just made obsolete (see the race below);
  (2) every lobby: one `qualifierTournamentUpdate` (`broadcastQualifierUpdate`) with
  `lateRegOpen`, `lateRegClosedAt`, `lateRegClosedReason`, `lateRegUntil`
  (effective), `lateRegOverride`, the three close-rule fields and `playersLeft`.
  changed:false → no toast, no lobby update.
- **Lobby fields:** the list item and EVERY `broadcastQualifierUpdate` (and the two
  'running' emits through `qualifierUpdateCloseRuleFields`) gain `lateRegOverride`
  ('open' | 'closed' | null = automatic; null unless running) and (2026-12-08)
  `lateRegExtended` (true = the director opened a late entry the players last saw
  OPEN: .online "Late entry extended - open until ..."; false = reopened after a real
  close, any reason; null = no 'open' switch, or not told). It comes from
  `LateEntryOverride.afterClose` (the POST: `heardOpenBeforeSwitch = before.lateRegOpen
  || !!pendingCloseNotice`), kept for the open streak (a new `until` keeps it; a
  true — its own `until` ran out first — always wins). Review fix S2 (2026-12-08):
  + `lateRegShortened` (always a boolean): true when the switch holds OPEN a late
  entry that had NOT closed with an effective end EARLIER than the normal close
  (`qualifierWindows(...).lateRegUntil`, 2:00 PM MT; only a raw API `until` does that
  — the admin panel sends an `until` only after the normal close); then
  `lateRegExtended` is null (neither an extension nor a reopen) and .online says
  "Late entry open until H:MM PM MT". Both follow the LIVE end (an `until` moved past
  the normal close makes it `lateRegExtended` true again). `lateRegUntil` /
  `signupClosesAt` carry the effective end; `lateRegClosedReason` gains 'director'.
  Broadcast `ProgramEvent.lateReg.closedReason` gains 'director' (contract.ts).
- **Race fixed on the way (and its review fix S-SRV-1):** a POST whose own status
  read APPLIED a close that was due (1:00 PM passed, no tick yet) queued that close's
  toast / seat_bubble lobby card / ticker line / audit just before 'open' undid it or
  'closed' replaced it (then the queued card overwrote the director's reason in every
  lobby, and the rooms got the bubble toast, not the director's). Now: (1) the POST's
  "before" read is `qualifierLateRegStatus(..., applyDueClose=false)` →
  `TournamentManager.lateEntryClosedRecord` (the close AS RECORDED, a due one NOT
  applied) — every gate keeps the applying read; 'auto' applies a due close itself,
  with its notices; (2) the close notice (`noteQualifierLateRegClosedAtBubble`'s
  setImmediate) re-reads the close and tells nobody unless it is STILL the close it
  noted (`sameAutomaticLateRegClose`: same `at` + trigger, never a director close):
  gone → `why:'reopened'`, replaced (e.g. by the director) → `why:'replaced'` (log
  `qualifier_late_reg_closed_notice_skipped`, health `lateRegBubble.noticesSkipped`);
  (3) a close recorded earlier in the SAME event-loop turn whose notice is still
  queued (`qualifierLateRegCloseNoticesPending`) and that the switch reopens /
  replaces counts as "the rooms heard open", so 'closed' sends the director's toast
  and 'open' sends no "open again" for a close nobody heard of. Residual: in that
  same-turn case the stream ticker has already captured a 'lateRegClosed' line (the
  elimination's close was real).
- **Not covered (by design / follow-ups):** an Online League night (own window; GET
  skips it, POST 409); the hold before the first deal (409: entries are open
  anyway); the broadcast ticker has no reopen /
  director-close event (its program `lateReg` follows). Each switch's reopen lets
  players finished inside the seat places be pushed down one place per entrant —
  `finishedInSeatPlaces` shows how many before he confirms.
- **Tests:** `tests/qualifierLateRegSwitch.test.ts` (pure pieces; TournamentManager;
  the REAL routes + handler + lobby + tick + notice: 403 / 400 / 404 / 409 paths,
  open after a seat_bubble close with the credit path unchanged, every automatic
  close suppressed, the queued-notice race, closed → director refused before any
  credit, auto both ways, the until extension through every gate, changed:false,
  finishedInSeatPlaces, the status fields, the broadcast program, wiring + manifest),
  `tests/rebalanceSafety.test.ts` H23 (the REAL hand-for-hand: open ends it at once
  and deals the held table, no re-engage while held open, closed lets it engage),
  `tests/r2Qualifiers.test.ts` (the registering push's exact payload + lateRegOverride).
- **Manifest:** `/api/qualifiers/late-reg`, `qualifier_late_reg_switch`,
  `QUALIFIER_LATE_REG_SWITCH`, `late_reg_reopened`, `lateRegOverride`,
  `finishedInSeatPlaces`, `lateRegSwitch`, `late_reg_open`, `lateEntryOpenUntil`, the
  two director sentences, `Late entry and re-entry are open again until`,
  `qualifier_late_reg_closed_notice_skipped`; review fixes: `lateEntryClosedRecord`,
  `noticesSkipped`, `Late entry and re-entry are now closed: it is past the normal`;
  2026-12-08: `lateRegExtended`, `Late entry and re-entry are extended until`,
  `Late entry and re-entry now close at`, `noticesQuiet`, `noticesTold`; review fix
  S2: `lateRegShortened`.

**(B) A running qualifier's fairness seeds are held until it ends.** The finding:
`GET /api/fairness/:tableId` and `/:tableId/:handNumber` are unauthenticated and
served each finished hand's seed; the seed rebuilds the whole deck (CardDeck.ts,
public repo), so anyone with a table id saw every opponent's folded / mucked
cards during a seat event. Every place a seed leaves the server (verified at
9c37499): (1) the list route — LEAK, fixed; (2) the single route — LEAK, fixed;
(3) the socket `'deckSeedRevealed'` — sent to NO client (PokerTable emits it only
to the server listener that records it; F162, still off); (4) Redis
`poker:fairness:<tableId>` — private, restored into the buffer at boot; (5) the
Redis hand snapshot — private, never served. Not carried by gameState, hand
history (no seed field), spectator frames, tournamentFinished, logs or audit.

- `recordRevealedCommitment` stamps `holdForTournamentId` (persisted to Redis
  with the entry) when the table belongs to a qualifier tournament whose
  TournamentManager status is `'running'` (`fairnessSeedHoldOf`: live or
  just-broken table).
- `fairnessSeedIsHeld(rc)` = stamped AND that tournament is still `'running'` —
  checked when SERVING, so finished / cancelled / pruned / unknown after a restart
  (a restart already cancels the event) releases automatically and every seed then
  verifies, and a table broken mid-event stays held by its stamp.
- `publicFairnessEntry`: held → `{handNumber, hash, revealedAt, seed: null,
  seedHeld: true}`; otherwise the entry exactly as before (the stamp stripped;
  non-qualifier tables byte-identical, key order included). The single route, when
  held: 200 `{tableId, handNumber, hash, revealedAt, seed: null, seedHeld: true}`
  (no computedHash / verified). The pre-hand `deckCommitment` frame gains
  `seedHeld: true` (additive) at a running qualifier's table
  (`seedHeldFieldsFor`, spread before `committedAt` — the F162 test slice needle
  is unchanged). Lobby item `seedsHeldUntilEnd: true` (capability flag the rules
  page reads).
- **What is true about "the last 50 hands of each table for 7 days"** (rules
  page): the in-process buffer is never deleted from (no `.delete`;
  `retireFinishedTournamentTable` does not touch it) — it lasts the process. Redis
  does LPUSH + LTRIM 50 + EXPIRE 7 days re-armed on every append
  (`redisStore.ts`), so each key lasts 7 days after that table's LAST hand, and
  the boot rehydrate restores every key still alive. So it is TRUE while
  `REDIS_URL` is set (live: Redis-8Erh) and Redis keeps its keys. Caveats: a
  restart while Redis is down loses the buffer; Redis's eviction policy was not
  verifiable without prod access.
- **Review fix-up — every hand of the EVENT is kept, not only the last 50.** A
  held seed sat in the same 50-entry ring as every other seed, so a 4-6 hour
  qualifier table (~300 hands) lost every hand older than its last 50 BEFORE the
  qualifier ended and its seeds were released (list route: left out; single route:
  404) — the rules page's "After the qualifier ends, each hand's shuffle code can
  be checked" was false (reviewer probe: 80 hands played, 30 never verifiable).
  Now `trimFairnessBuffer` keeps the newest 50 PLUS every stamped entry
  (`holdForTournamentId`, i.e. played while a qualifier ran) younger than 7 days
  (`FAIRNESS_EVENT_KEEP_MS`), up to `FAIRNESS_EVENT_BUFFER_MAX` = 2000 per table
  (`eventEntriesDroppedAtMax` counts any drop at the max; should stay 0). The
  exemption is by the STAMP, not the hold state, so the event's hands stay after
  it ends and after a restart (the rehydrated tournament id is unknown → released).
  Redis: `appendFairnessCommitment(tableId, rc, keep)` LTRIMs to
  `fairnessRedisKeepFor(buf)` = 2000 while the buffer holds a stamped entry (a
  superset), else 50 as before; `loadFairnessBuffer` LRANGEs up to
  `FAIRNESS_LIST_MAX` (= 2000, must equal `FAIRNESS_EVENT_BUFFER_MAX`); the boot
  rehydrate goes through `restoreFairnessBuffer` (the same trim, no more 50-slice).
  Non-qualifier tables: exactly the newest 50, as before. Memory: ~300 entries x
  the event's tables per week, kept for the process life (the buffer has no
  delete; pre-existing pattern). The rules page now says "The server keeps every
  hand of the qualifier for 7 days." (poker-3d `qualifierRules.js`).
- If an event never left `'running'` its seeds would stay held until a restart
  (then released: unknown id). Pre-existing: the in-memory buffer grows with every
  table id over a process life (memory only).
- **Health:** `r2Play.qualifiers.fairnessHold` = {heldEntriesServed,
  eventEntriesDroppedAtMax}.
- **Tests:** `tests/fairnessSeedHold.test.ts` FS1-FS6 (real routes, listener,
  TournamentManager, PokerTable), FS7-FS8 (review fix-up: 80 hands at a running
  qualifier table all verify after it ends, in memory and through the REAL
  redisStore on a fake client + a restart; cash keeps 50); `tests/r2Qualifiers.test.ts` LB7 (lobby flag);
  `tests/gameplay_S9_modes_misc.test.ts` F162 (no seedHeld key off a qualifier);
  `tests/r3EconomyFixes.test.ts` (seedHeldFieldsFor is an expected inert stub in
  its cash hand world). **Manifest:** `seedsHeldUntilEnd`, `seedHeld`,
  `restoreFairnessBuffer`, `eventEntriesDroppedAtMax`.

**(C) No help tools at qualifier tables, server side** (owner "Turn all off";
poker-3d already hides them — `src/utils/qualifierHelpTools.js`). At ANY table of
a qualifier (start + overflow tables, a just-broken one; seated, on an extra
seat, or watching) the server refuses every server-computed decision aid, stable
code `help_tools_off_qualifier`, log tag `help_tools_refused_at_qualifier`
{tool, qualifierId}, text `QUALIFIER_HELP_TOOLS_OFF_TEXT` ("Help tools are off in
qualifier tournaments." — the client's own sentence):

- helpers (block `// ===== Help tools off at qualifier tables` … `// ===== end
  help tools off =====`): `qualifierIdOfTable(tableId)` (tournamentIdOfTable →
  qualifierOfTournament → the qualifier id, else null) and
  `socketAtQualifierTable(sock)` (main session's table, any multiTableSessions
  table, or any `table:` room it is in). Names avoid "Tournament" / "Session" (the
  stubbed-name filters of rebalanceSafety, gameplay_S5 / S9, tournamentSitOut).
- `getGameStateForPlayer`: every frame ALWAYS carries `isQualifier` (bool) and
  `qualifierId` (string | null); `trainingData` is never stamped at a qualifier
  table whatever the session flag says (every call site, moved sessions,
  extra-table snapshots). `tableKind` stays 'tournament'.
- `toggleTraining`: refused → `trainingToggled {enabled:false, tableId,
  refused:true, code, message}`, the flag forced false, no training frame.
- the flag is also cleared when a session lands on a qualifier table:
  `moveTournamentSeatPointers` (main + extra sessions) and the re-entry's reused
  session.
- `coachWhisper`: refused when the sender OR the student is at a qualifier table;
  nothing is relayed; the sender gets `error {code, message, event:'coachWhisper'}`.
- `coachHand` / `requestSessionRecap`: refused right after auth, BEFORE the size
  cap, the rate-limit stamp and any Anthropic client → `coachResult {error, code}`
  / `sessionRecapResult {success:false, code, error}`.
- `tableCommentary`: never generated at a qualifier table (`commentarySkipped`).
- `requestProfile` (review fix-up): another player's profile asked from a socket
  at a qualifier table answers `vpip: null, pfr: null, statsWithheld:
  'help_tools_off_qualifier'` (log tool `profile_stats`, `profileStatsWithheld`):
  the lifetime VPIP / PFR is the HUD stat poker-3d hides at those tables, and the
  rules page says no player stats are shown there. His own profile and every
  other socket: unchanged. Like every refusal here it is per SOCKET (a second
  lobby-only tab of the same account still gets it; the rules forbid using it).
- Reviewed and NOT changed (not server-computed decision aids at the table, or
  not on the owner's list): pushFoldSolver (bots only), insuranceQuote (off; cash
  Hold'em only), rabbitHunt (post-hand board cards — TDA bans rabbit hunting; flag
  for the owner), predictions, getDetailedStats (his own stats), voice rooms. A socket at a qualifier table can still use training at its own
  extra CASH table (cash tables are unchanged; the rules page forbids it, the
  server does not enforce it).
- **Health:** `r2Play.qualifiers.helpToolsOff` = {trainingRefused,
  sessionsForcedOff, whispersRefused, coachRefused, recapRefused,
  commentarySkipped, profileStatsWithheld}.
- **Tests:** `tests/qualifierHelpToolsOff.test.ts` (helpers, HT1-HT5, HT6
  moveTournamentSeatPointers, HT7 wiring, HT8 requestProfile (review fix-up); tableCommentary is sliced as its own
  block — deviation from "the r3EconomyFixes handWorld": the same real code, no
  hand world needed) + `tests/r2Qualifiers.test.ts` HT6 (the re-entry's reused
  session — the handler harness lives there). **Manifest:**
  `help_tools_off_qualifier`, `help_tools_refused_at_qualifier`, `statsWithheld`,
  `profileStatsWithheld`.

### Recovering a qualifier's finish order (the results POST never landed)

Since 2026-10-22 (owner: "Save finish order to DB") `postQualifierResults`
writes three DURABLE rows to poker-server's `audit_log` table (Postgres-dCcH,
`details` is JSONB): `QUALIFIER_RESULTS_RECORDED` (as the POST goes out, with
`finishOrder` = the exact `results` array it POSTs: master player id, place,
points), `QUALIFIER_RESULTS_POSTED` (the master answered 2xx) and
`QUALIFIER_RESULTS_POST_FAILED` (8 attempts over ~10 minutes all failed; with
`finishOrder` again). The write is fire-and-forget and never delays, stops or
re-sends the POST (`tests/qualifierResultsDurable.test.ts`).

1. Did the master get it? `GET <master>/qualifiers/<masterQualifierId>` (public)
   lists `data.results`. Railway dashboard → Postgres-dCcH → Database → Data →
   query box:
   ```sql
   SELECT ts, action, jsonb_array_length(details->'finishOrder') AS players_saved,
          details->>'attempts' AS attempts, details->>'error' AS error
     FROM audit_log
    WHERE action IN ('QUALIFIER_RESULTS_RECORDED', 'QUALIFIER_RESULTS_POSTED', 'QUALIFIER_RESULTS_POST_FAILED')
      AND details->>'masterQualifierId' = '<masterQualifierId>'
    ORDER BY ts;
   ```
   RECORDED followed by POSTED = landed, nothing to do. RECORDED with no
   POSTED (a POST_FAILED row, or a restart inside the retry window) = replay.
2. The replay body, ready to send:
   ```sql
   SELECT jsonb_array_length(details->'finishOrder') AS players,
          jsonb_build_object('results', details->'finishOrder')::text AS replay_body
     FROM audit_log
    WHERE action = 'QUALIFIER_RESULTS_RECORDED'
      AND details->>'masterQualifierId' = '<masterQualifierId>'
    ORDER BY ts DESC LIMIT 1;
   ```
3. Send it as `POST <master>/qualifiers/<masterQualifierId>/results`. A re-send
   is safe: results are upserted, a seat package re-post mints nothing, monthly
   entries / credits are insert-if-absent.

   **No admin page has a button for this** (poker-admin's
   `qualifiersApi.recordResults` is defined, but no page calls it). The route
   is `adminAuth`: `X-Admin-User-Id` plus a Bearer token of that same user (the
   API refuses a mismatch). The admin site already holds both, so send it from
   the browser Console of an admin tab:
   - Use a computer where YOU are signed in to https://admin.americanpub.poker
     (the normal sign-in, not a kiosk tablet's "Admin Login": that one has no
     token of yours). Open the admin site, press F12, open **Console**. The
     first time, Chrome asks you to type `allow pasting`.
   - Copy the snippet below into a text editor and fill in its three
     `PASTE_…` values: the qualifier id, step 2's `players`, and step 2's
     `replay_body` exactly as copied (no quotes around it). Then paste the
     whole snippet into the Console and press Enter.
   - It checks everything first and prints `NOT SENT: <why>` instead of
     sending: the id, the player count against step 2 (a `replay_body` that was
     cut off while copying fails here, or does not parse at all, so a partial
     order never goes out), that every row has a player and a place, and that
     the tab's token is yours and not about to expire.
   - After the POST it prints `SENT` with what the master recorded, then
     re-reads `GET /qualifiers/<id>`. The results count it prints must equal
     `players`. `REFUSED (HTTP 401)`: reload the tab, sign in again, paste
     again. `403`: that account is not an admin. Nothing is awarded on a
     refusal.
   - `/results/internal` (the route poker-server itself uses) takes the
     `INTERNAL_NOTIFY_TOKEN` secret instead. Do not copy that secret by hand
     for a replay; use the admin Console.
   - It awards seats, so an agent runs it in the owner's admin tab only with
     the owner's OK.

   `tests/qualifierResultsDurable.test.ts` runs this exact snippet, taken from
   this file, against the body that step 2 builds from a real
   `QUALIFIER_RESULTS_RECORDED` row.
   ```js
   // qualifier-results-replay (poker-server AGENT.md): paste into the Console of an admin.americanpub.poker tab.
   (async () => {
     const QID = 'PASTE_QUALIFIER_ID_HERE';   // e.g. 7a8dd4a8-cc63-4c91-8da6-dacc8a58da38 (Sun 2026-10-25)
     const PLAYERS = PASTE_PLAYERS_HERE;      // step 2's `players` (a number)
     let body = PASTE_REPLAY_BODY_HERE;       // step 2's `replay_body`, as copied (no quotes)
     const API = 'https://poker-prod-api-azeg4kcklq-uc.a.run.app/poker-api';
     const stop = (why) => { console.error('NOT SENT: ' + why); return 'not sent'; };
     if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(QID)) return stop('QID is not a qualifier id.');
     if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { return stop('replay_body is not complete JSON (copy it again, whole).'); } }
     const results = Array.isArray(body) ? body : body && body.results;
     if (!Array.isArray(results) || results.length === 0) return stop('replay_body has no results.');
     if (results.length !== PLAYERS) return stop('replay_body has ' + results.length + ' players, step 2 said ' + PLAYERS + ' (copy it again, whole).');
     if (!results.every((r) => r && typeof r.playerId === 'string' && r.playerId && Number.isInteger(r.finishPosition) && r.finishPosition > 0)) return stop('a row has no playerId or no place.');
     let me = null;
     try { const s = JSON.parse(localStorage.getItem('poker_admin_session') || 'null'); me = (s && ((s.user && s.user.id) || s.userId || s.id)) || null; } catch (_) { me = null; }
     if (!me) return stop('this tab is not signed in to admin. Sign in, then paste again.');
     const isJwt = (t) => typeof t === 'string' && t.split('.').length === 3;
     const at = localStorage.getItem('oauth_access_token');
     const idt = localStorage.getItem('oauth_id_token');
     const token = isJwt(at) ? at : isJwt(idt) ? idt : null;
     let claims = null;
     try { const b64 = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'); claims = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))); } catch (_) { claims = null; }
     if (!claims || claims.sub == null || String(claims.sub).toLowerCase() !== String(me).toLowerCase()) return stop('this tab has no sign-in token of your own (a kiosk "Admin Login" has none). Sign in to admin as yourself, then paste again.');
     if (!(Number(claims.exp) * 1000 > Date.now() + 60000)) return stop('your sign-in token is about to expire. Reload this tab, wait 10 seconds, then paste again.');
     let res;
     try {
       res = await fetch(API + '/qualifiers/' + QID + '/results', {
         method: 'POST',
         headers: { 'Content-Type': 'application/json', 'X-Admin-User-Id': String(me), Authorization: 'Bearer ' + token },
         body: JSON.stringify({ results }),
       });
     } catch (e) { console.error('NO ANSWER (' + (e && e.message) + '). It is safe to paste again.'); return 'no answer'; }
     const out = await res.json().catch(() => ({}));
     if (!res.ok) { console.error('REFUSED (HTTP ' + res.status + '): ' + (out.message || '') + '. Nothing was awarded. 401: reload this tab, sign in again, paste again. 403: this account is not an admin.'); return 'refused'; }
     console.log('SENT. The master recorded ' + (out.data && out.data.recorded) + ' results. Seats and monthly entries: ' + JSON.stringify(out.data && out.data.advanced));
     const check = await fetch(API + '/qualifiers/' + QID).then((r) => r.json()).catch(() => null);
     const saved = check && check.data && Array.isArray(check.data.results) ? check.data.results.length : null;
     console.log('Results now on the master: ' + (saved == null ? '(could not read; open GET /qualifiers/' + QID + ')' : saved) + ' (must be ' + PLAYERS + ').');
     return 'sent';
   })();
   ```
4. **Credits the master did not give back** (2026-10-23, lifecycle S1). Every
   refund of a qualifier credit (a no-show released at the start, a withdraw,
   a cancel, a `no_seat` / refused late entry or re-entry, a suspended
   registrant, the shutdown flush) that the master did not confirm leaves a
   DURABLE `audit_log` row: `QUALIFIER_*_REFUND_FAILED` with `qualifierId` (the
   master qualifier id) and `creditId`. There is no automatic retry; reconcile
   after the event:
   ```sql
   SELECT ts, action, actor, details->>'creditId' AS credit_id, details->>'reason' AS reason, details
     FROM audit_log
    WHERE (action LIKE 'QUALIFIER_%REFUND_FAILED' OR action LIKE 'QUALIFIER_%SHARED_KEPT')
      AND details->>'qualifierId' = '<masterQualifierId>'
    ORDER BY ts;
   ```
   - `*_SHARED_KEPT` rows: the credit was KEPT on purpose (two calls got the
     same credit and the other entry stands on it). Never refund those.
   - `QUALIFIER_REENTRY_BUYIN_REFUND_FAILED` carries `buyIn` (chips), not a
     credit. A qualifier's buy-in is 0, so it should never appear. If one does,
     return the chips with the admin chip grant (`adminGrantChips`, audited).
   - For each `credit_id`, read the credit on the MASTER database (Cloud SQL,
     not Railway):
     ```sql
     SELECT id, player_id, tier, redeemed_at, notes FROM qualifier_credits WHERE id IN ('<credit_id>', '<credit_id>');
     ```
     A consume sets `redeemed_at` and appends ` [entry:<qid>]` or
     ` [re-entry:<qid>]` to `notes`; a refund clears `redeemed_at` but keeps
     `notes`. So `redeemed_at` is always the credit's LATEST consume (an admin
     redeem also sets it, and REPLACES `notes`), and the question per row is
     whether an entry in this event stands on THAT consume. Decide per row:
     - `redeemed_at` IS NULL → it was already given back (the master answers
       `refunded:false` for a credit that is not redeemed). Nothing to do.
     - Still redeemed: compare `redeemed_at` with the LATEST
       `QUALIFIER_*_REFUND_FAILED` row for this credit, by `creditId` alone
       (any event; the durable re-entry consume / refund rows come with it):
       ```sql
       SELECT ts, action, actor, details FROM audit_log WHERE details->>'creditId' = '<credit_id>' ORDER BY ts DESC;
       ```
       - `redeemed_at` BEFORE that row → no consume came after the failure, so
         the refund that failed was for the credit's current redemption: the
         entry it paid for was refused, released or withdrawn, and nothing
         stands on it. Refund it, however many times this event's tag appears.
       - `redeemed_at` AFTER that row → the credit was given back after all (a
         lost answer, a later refund) and consumed again by a LATER entry or
         re-entry, which stands on it (had its own refund failed too, that
         would be a later FAILED row). Leave it.
       - The two times come from two clocks (the master's Cloud SQL for
         `redeemed_at`, poker-server's database for `ts`). Within a few seconds
         of each other, decide by poker-server's own lines instead: find the
         LATEST consume of this credit (`QUALIFIER_REENTRY_CREDIT_CONSUME` in
         `audit_log`; `QUALIFIER_ENTRY_CREDIT_CONSUME` only in Railway stdout,
         each `[AUDIT]` line carries its own ISO time). A `*_REFUND_FAILED` for
         the credit after it, with no successful refund line after it
         (`QUALIFIER_CREDIT_REFUND`, `QUALIFIER_ENTRY_CREDIT_REFUND`,
         `QUALIFIER_REENTRY_CREDIT_REFUND`, `QUALIFIER_SUSPENDED_CREDIT_REFUND`)
         → refund it. Nothing after it, or only a `*_SHARED_KEPT` → an entry
         stands on it: leave it.
     - NEVER decide by how many times this event's tag appears in `notes`. The
       master takes the player's OLDEST unused credit first and a refund keeps
       the notes, so a credit given back (say a no-show released at the start)
       and taken again by the same player's late entry carries this event's
       tag TWICE. If that late entry's `no_seat` refund then fails, the credit
       is still redeemed with two tags, its `redeemed_at` is before the FAILED
       row, and NO entry stands on it: it is owed (the old "tag twice → leave
       it" rule lost that credit).
     - Cross-check per player: a player in this event's
       `QUALIFIER_RESULTS_RECORDED` `finishOrder` (or with a `qualifier_entries`
       row on the master) had at least one entry stand. It does not say which
       credit it stood on, so it never overrides the rule above. A disqualified
       (suspended) entrant is left out of the finish order too.
   - The refund: no admin page can un-redeem a credit (admin Championship only
     lists and redeems). Use the same idempotent call poker-server makes, with
     the token taken from the environment (never pasted into a chat or a form).
     It only flips a redeemed credit back:
     `curl -s -X POST https://poker-prod-api-azeg4kcklq-uc.a.run.app/poker-api/qualifier-credits/refund/internal -H 'Content-Type: application/json' -H "X-Internal-Token: $INTERNAL_NOTIFY_TOKEN" -d '{"creditId":"<credit_id>"}'`
     → `{"success":true,"refunded":true}`. `refunded:false` = it was not
     redeemed (nothing changed).
   - It gives a credit back to a player, so an agent runs it only with the
     owner's OK.
   - A row written during a SIGTERM / crash flush can be lost if the process
     exits before the insert lands. The `SHUTDOWN_FLUSH` row's
     `qualifierRegistrationsReleased` says how many refunds that flush started.

### Online League (owner 2026-11-21)

Owner decisions (2026-11-21, binding): a FREE No-Limit Hold'em tournament on
.online every MONDAY to SATURDAY at 6:00 PM America/Denver, no skipped dates
(holidays included), for anyone signed in with an American Pub Poker account,
humans only. Points, the top-5 weekly qualifier credit and the winner's free
chair month are ALL the master's (it records the night as a completed games row
of the Online League; see the master `poker-api/AGENT.md` rules 15-20 and
CONTRACTS.md "Online League"). This server only runs the night and posts its
finish order, exactly as for a weekly.

**What tells this server it is a league night:** the master's schedule item
`type: 'online_league'` (one `online_qualifiers` row per Denver play date).
Nothing here hard-codes the league id: it arrives as `leagueId` on the item.

**The opt-in schedule fetch — NEVER remove it.** `syncQualifierSchedule`
fetches `${MASTER_API_URL}/qualifiers/schedule?kinds=league`. It is the ONLY
league request in the fleet: the master lists league rows only to a caller that
sends `kinds=league` AND only while its `ONLINE_LEAGUE_ENABLED=1`. Without the
parameter the master lists no league row, so every listed night is cancelled
`removed_from_schedule` at the next 10-minute sync (a RUNNING night is never
affected). An OLD poker-server (9c12781 or any rollback) never asks, so it can
never open a league night as a credit-gated 12-minute qualifier, and the old
broadcast `qualifierKind` (any non-monthly type = 'weekly') is never reached.
Kill switch: master `ONLINE_LEAGUE_ENABLED` off → the rows disappear → a night
that has not started is cancelled `removed_from_schedule` (nothing to refund).

**The ONE config:** `qualifierEventConfig(type)` in
`src/game/qualifierSchedule.ts`. Change a rule there, nowhere else. Every other
type answers today's exact values (pinned in `tests/onlineLeague.test.ts`).

| | weekly / monthly / console_* / toc / yearly / unknown | `online_league` |
|---|---|---|
| `kind` | `'qualifier'` | `'league'` |
| `requiresQualifierCredit` | true | **false** (no `isPlayerQualified`, no consume, no refund) |
| `maxReEntries` | `QUALIFIER_MAX_REENTRIES` (null = credits are the limit) | **1** (a 2nd re-entry: `reentry_limit` "Re-entry limit reached (1)") |
| sign-up opens | 3 h before (8:00 AM) | **3 h before = 3:00 PM** (owner 2026-11-25; was 2 h / 4:00 PM). A restart after 3:00 PM MT releases that night's registrants. |
| late entry + re-entry close | 3 h after (2:00 PM), or from 2 h after (1:00 PM) at `seatsForTop` left (2026-12-06; was the seat bubble) | **60 min after = 7:00 PM** (no early close: `qualifierLateRegCloseRule` null) |
| level length | 12 min | **10 min** |
| tournament / table names | 'Qualifier Tournament' / 'Qualifier Table N' | 'Online League' / 'Online League Table N' (overflow tables too) |
| refusal noun | 'qualifier' | 'Online League game' |

- Everything else is the weekly's: the 50,000 stack, the same blind ladder, a
  5-minute break after every 5th level (`QUALIFIER_BREAKS` / POST
  /api/qualifiers/breaks apply), buy-in 0, overflow tables, table balancing,
  early rooms (T-10), help tools off, voice
  off, fairness seeds held until it ends, one turn timeout sits a player out.
  The longest possible night (26 levels x 10 min + 5 breaks x 5 min = 285 min)
  ends about 10:45 PM MT.
- **No-shows are SEATED and BLINDED OUT, never released** (owner 2026-11-25:
  "It currently says if your not online at start you are removed. It should
  seat you and blind you out", then "Online League only"). Rule:
  `qualifierNoShow.noShowsSeatedAbsent(qt.kind)` (true only for `kind
  'league'`) and `presentNeededToStart(qt.kind)` (1 for a league night, 2 for
  the weekly / monthly). The 6:00 PM start (`tickQualifierAutoStart`) deals
  every registrant, the absent ones with no socket (absent seats: blinds
  posted, the 500 ms absent act checks or folds); the early rooms' deal
  (`runPreStartDeal` step 2b) seats every absent PENDING registrant absent
  after the present ones and keeps a seated one who left. Nothing is refunded
  or DELETEd, no `absent_at_start` notice is queued; a sign-in restores the seat
  by account (`restoreAbsentTournamentSeat`), and the lobby's "Go to my table"
  works. One registrant here is enough to start (2 registered, as always);
  NOBODY here = the wait, then the 7:00 PM cancel, as before. Audit
  `QUALIFIER_NO_SHOW_SEATED_ABSENT`, log `qualifier_no_shows_seated_absent`,
  health `r2Play.qualifiers.leagueNoShowsSeated {atStart, atDeal}`. Tests:
  `tests/onlineLeague.test.ts` ("SEATS its no-shows"), `tests/r2Qualifiers.test.ts`
  E7c / E7d. The weekly keeps the 2026-10-20 release + refund.
  **The first hour, then the 20-hand rule (owner 2026-11-25 and 2026-12-31, hard rule 37):**
  owner 2026-11-25 ~11:15 PM MT: "A player who is seated before 6 and then
  leaves before never played a hand so they should get the 1st hour to play a
  hand." Both starts mark the NIGHT (`markLeagueFirstHour` ->
  `Tournament.leagueFirstHourUntil` = 7:00 PM MT): EVERY entrant who has NOT
  PLAYED A HAND yet in the event (`TournamentPlayer.playedAHand` unset) is
  protected until late entry closes - away at the start, sat at his
  early-room seat and left before the deal, playing at another table, dropped
  inside the start's 2-minute grace, signed in after the start but left
  before a hand ended, a late entrant who left before his first hand. "Played
  a hand" = a hand end dealt in at his live seat with a voluntary action or
  a session PLAYING the seat (connected, not sitting out) with no server act
  for it that hand; a sign-in / seat restore alone does not count, nor does a
  hand the server acted in for him (his clock ran out with the tab open:
  review fix 2026-11-26). Once he played a hand the first hour is gone
  for good (a re-entry keeps `playedAHand`). His hands sat out still count;
  **owner 2026-12-31: "they have to be gone from start time all the way to 1 hour
  past start - never playing 1 hand or they have to be gone for 20 straight
  hands":** if he was NEVER THERE since the start
  (`TournamentPlayer.seenSinceStart` unset), still has not played a hand and is
  away at the first hand end after 7:00 PM he is REMOVED whatever his count (next
  place, as a bust; notices `noShow: true`); one who was there at least once
  (signed up late, came back to his seat, I'm back, Sit Out, Back to Lobby, a chat
  line; the hands from before he came do not count) stays until 20 hands
  in a row away. Tests: `tests/tournamentSitOutLimit.test.ts` (the owner's
  case and each of the above, with CONTROLs of the previous "never arrived"
  rule), `tests/r2Qualifiers.test.ts` E7e / E7f (the REAL starts).
  Never write "released" for a league no-show; "removed" only for
  this first-hour / 20-hand removal.
- **No championship seats:** `seatsForTopOf('online_league')` = 0, so no seat
  bubble, no late close at the bubble (`qualifierLateEntryBubbleOf` null), no
  hand-for-hand. Places are the engine's bust order (same-hand busts by
  starting stack): distinct places, no chop.
- Every `qualifierWindows(at, type)` / `qualifierStatusOf(..., type)` call passes
  the event's type: the register window, the late seat, the re-entry window,
  the too-few-players cancel (at **7:00 PM** for a league night), the no-show
  notice, the new-event guard in `applyQualifierSchedule` (a NEW league night is
  not opened after 7:00 PM) and the lobby's `lateRegUntil` / `signupClosesAt`.
- Both starts pass `{ eventType: qt.qualifierType }` to
  `startQualifierTournament` (the 6:00 PM start and the early rooms).
- **Free-event copy has no credit words:** the no-seat refusals of an entry
  that consumed no credit say "No seat is free right now. Try again in a
  minute." / "No seat is free for a re-entry right now. Try again in a
  minute."; the weekly's words are unchanged.
- **The weekly's `not_qualified` refusal (repair round 2, 2026-11-21)** comes
  from `qualifierSchedule.notQualifiedText(type, onlineLeagueGivesWeeklyCredits(registry))`:
  it never names the hidden monthly route any more (owner: monthlies OFF and
  hidden everywhere; it used to say "... or finishing top-20% of your league
  standings (monthly)"), and the weekly's names the Online League's top-5 route
  ("... top-5 in a live game or in a nightly Online League game on
  americanpubpoker.online.") while the registry holds a league night whose
  `leaguePoints` is true (owner: the top 5 each night earn the weekly credit).
  poker-3d shows the text as is. Code `not_qualified` and the gate unchanged.
- **The registry entry** gets `requiresQualifierCredit:false`, `maxReEntries:1`,
  `kind:'league'` and the master's `leagueId` / `leaguePoints` / `leaguePrize` /
  `leagueAwardsMinField` (refreshed on every sync, like `seatPackage`). A weekly
  entry is built exactly as before (no `kind` key).
- **Lobby list:** league items reach ONLY a caller that asks: socket
  `getQualifierTournaments` with `{kinds:['league']}` (the listener is
  `async (data = {}) =>`, length 0, so socketGuard never payload-checks it and an
  old client's bare emit still works) or REST `GET /api/qualifier-tournaments?kinds=league`
  (comma list). An old cached .online client never sees a league item (it would
  call it "not qualified" and offer credit copy). Every item (weekly too) adds
  `kind`, `requiresCredit`, `leagueId`, `leaguePoints`, `leaguePrize`,
  `leagueAwardsMinField` (null / 'qualifier' / true for a qualifier); a league
  item has `lateRegClosesAtBubble:false`, `seatsForTop:0`, `maxReEntries:1` and a
  10-minute `structure`. `/api/qualifier-tournaments/:id` is unchanged.
- **Frames:** `qualifierCancelled` (cancel, the no-show notice stored + sent at
  sign-in, the deal's `no_seat` release, the shutdown flush) adds
  `kind:'league'`; `qualifierResults` and the per-socket `tournamentFinished`
  add `kind:'league'`, `leagueId`, `leaguePoints`, `leaguePrize`,
  `leagueAwardsMinField` and `field` (finishers, disqualified left out). League
  events only: a weekly's frames are byte-for-byte as before.
  `qualifierTournamentUpdate` is unchanged.
- **Not broadcastable** (no streaming notice / opt-out for it, and it must never
  take the weekly / main channels six nights a week):
  `isBroadcastableQualifier` (src/broadcast/eventKey.ts); `resolveNext` skips a
  league night (next:weekly / next:monthly / next:any); `q:` / `t:` keys of one
  answer `not_broadcastable`; `GET /api/broadcast/events` (eventsList) never
  lists one.
- **Results POST: unchanged** (`{results:[{playerId, finishPosition,
  pointsAwarded:0}]}`, disqualified left out, durable audit rows, 7 retries).
  The master keeps the FIRST recorded result of a night: an identical re-post is
  a 200 no-op; a DIFFERENT ladder is 409 `ladder_conflict` → this server retries
  7 times, then audits `QUALIFIER_RESULTS_POST_FAILED` with the `finishOrder`.
  That is the right outcome after a restart (the first recorded night stands).
  A night is corrected ONLY with the master's admin replace route (Admin > VIP
  Program > Online League prizes > Replace night = POST
  /admin/online-league/nights/:qualifierId/replace). Never hand SQL.
- **Restart consequences:** a restart before 6:00 PM releases every registrant
  (told `qualifierCancelled` `server_restart`, `kind:'league'`); a restart
  during the night voids it (tournamentCancelled); the next instance re-opens
  the night EMPTY while it is before 7:00 PM. Hence the hard rule: **no deploy
  or restart Mon-Sat 5:45-11:30 PM MT** (hard rule 36).
- Per-network limits: none (owner 2026-10-12 rule unchanged); the IP is still
  recorded. One account per person is in the league's rules (owner-approved
  text in poker-3d); an admin voids on the master.
- **Health:** `/api/health` `r2Play.qualifiers.onlineLeague` = `eventsOpened`,
  `listRequests` (league lists asked for), `entries`, `reEntries`,
  `reEntryRefused`, `cancelled`, `finished`, `listed` (league nights in the
  registry now, not finished).
- **Re-entries left (repair round 1, 2026-11-21):** `qualifierListItem` never
  reads the qualifier-credit cache for an event with
  `requiresQualifierCredit: false` (`creditsHeld` null, `reEntriesLeft` = the
  cap alone). Before, anyone could fill the cache for the type with the
  unauthenticated `GET /api/qualifiers/online_league` (no credit has that tier:
  `[]`), which made every registrant's free re-entry read 0 and hid "Re-enter"
  in the lobby until a restart.
- **Launch check (Wed 2026-11-25):** after the master's `ONLINE_LEAGUE_ENABLED=1`,
  the next 10-minute sync must list the night (the master's `?kinds=league`
  read creates it if missing and is never cached): `listed >= 1` here, or the
  `online_league_night_listed` log line, BEFORE 3:00 PM MT (sign-up opens then).
- **Tests:** `tests/onlineLeague.test.ts`. **Manifest:** `qualifierEventConfig`,
  `online_league`, `requiresCredit:`, `isBroadcastableQualifier`,
  `qualifiers/schedule?kinds=league`.

### Sit & Go fix-all (owner 2026-10-23: "Fix all", after the 9-player Sit & Go audit)

The 9-player Sit & Go audit (6ed9e7b3, 2026-10-23) found every result and chip
correct, and a list of record / display / rule gaps. Each fix is its own
commit on branch `sng-fixes` (subject "Sit & Go fix-all (owner 2026-10-23): ...")
so a proven item can ship alone. **Qualifier rule:** nothing here changes a
qualifier path unless the row says so; items scoped to non-qualifier
tournaments say "non-qualifier". Every frame / route change is additive.

| Item | What the server does now | Where | Tests |
|---|---|---|---|
| F21 Sit & Go structure (owner: "5-minute levels") | 'Sit & Go' (9 max) starts everyone with 1,500 chips and every level lasts 5 minutes; 'Sit & Go Turbo' (6 max) 1,500 chips, 3-minute levels. Each has its OWN level array (`SIT_AND_GO_LEVELS` / `SIT_AND_GO_TURBO_LEVELS`): the old amounts level for level, then 750/1500/150 .. 5000/10000/1000 so one hand's forced bets at a full table cover every chip in play. `SNG_BLIND_LEVELS` is unchanged, so Bounty Turbo (derived from it) and every other template are exactly as before. Lobby item (additive): `startingChips`, `levelSeconds` (null when the levels differ), `blindStructure` [{level, sb, bb, ante, durationSec}]. Qualifiers: untouched (own structure). | `TournamentManager.ts` templates, `structureOf` | `tests/sngF21BlindStructure.test.ts` |
| F18 HUD level of the hand | The engine captures the whole level a hand is dealt at (`handSmallBlind` + `handAnte` beside Z3's `handBigBlind`; in the snapshot as optional fields). Every full state carries `handSmallBlind` / `handBigBlind` / `handAnte`, ALWAYS present: the level of the hand on the table (dealt, in play, or just finished); with no hand dealt yet = the table level. `smallBlind` / `bigBlind` / `ante` keep meaning the CURRENT level (the next hand's) - the client shows it as "Next". Data only at qualifiers. | `PokerTable.startNewHandOnce`, `getGameStateForPlayer` | `tests/sngF18HandLevel.test.ts` |
| F1 antes in the hand history | Every ante posted is an actionLog entry `posted ante N` (no street - read as '' in the saved record, like the blinds), one per seat, in the order dead blinds, antes, SB, BB; an ante that takes the whole stack carries `allIn: true` (separate field: the text always ends in the number). Stud / Razz / Stud 8 log their antes before the bring-in. A bomb pot (cash only) refunds every post: the refunded ante / SB / BB lines are removed and its own antes logged, so a saved hand's posts always add up to what was posted. Server readers reviewed (canStraddle / applyBombPot test `street`, AIPlayer OWN_RAISE_RE, restoreRefundedDeadBlind, coachHand) - none changes. Data only at qualifiers (antes from level 3). | `PokerTable.logAntePosted` (postBlinds, applyBombPot), `SevenStudTable.postBlinds` | `tests/sngF1AnteLog.test.ts`; `gameplay_S4` G168 now expects the ante line first |
| F2 opening bet saved as `bet N` | The first bet of a street (nothing to match yet: `currentBetToMatch === 0` before it) is logged `bet N`; a raise stays `raised to N`. Pre-flop opens stay `raised to` (the big blind is the bet); a pot-limit opening shove capped below the stack is `bet N (pot-limit cap)`; a true all-in stays `went all-in for N`; `straddle` unchanged; a Stud completion over the bring-in stays a raise. `seat.lastAction` (the enum) is unchanged. AIPlayer `OWN_RAISE_RE` counts `bet ` (a bot that bet then raised has raised twice). **Release order: the poker-3d C1 parsers (handLog / export / opponentTracker, which accept both) must be live before this commit is deployed** - an old bundle's handLog fallback / .txt export skip `bet N` lines (replaySteps.js already reads `/^(raise|bet)/`). | `PokerTable.playerRaise`, `playerAllIn`; `AIPlayer.ts` | `tests/sngF2OpeningBet.test.ts` |
| F3 server-taken actions marked | ActionLogEntry gains `auto?: 'timeout' \| 'away'`: 'timeout' = the turn clock ran out (normal or short clock: armTurnTimer passes it to autoActForSeat); 'away' = the 500 ms orphan act, a Sit Out / AFK on his own turn (tournament autoActForSeat or the cash fold), a departure / Back-to-Lobby acted for on the clock (teardownSeat keep-hand, reserveSeatForDeparture, the voluntary-absence path). Engine: `markAutoAction(seat, reason)` (one shot; gone with the stamped entry or at the next decision point - stateVersion moved) / `withAutoAction` (scoped). Only that seat's fold / check / call / raise / all-in entry is stamped (never an uncalled-bet line for the winner); players[].actions strings unchanged. The wedge watchdog stays unmarked (recovery path). Additive data at qualifiers. | `PokerTable.markAutoAction / autoStampFor`, `index.ts autoActForSeat(..., reason)` + 5 'away' sites | `tests/sngF3TimeoutMark.test.ts`; absentSeat wiring pin updated |
| F4 folded-only pot tier returned | `refundUncalledBets()` (a no-op since C16, called by every determineWinners - base, Omaha, Stud - before any pot math) now applies `SidePotManager.unmatchedFoldedExcess`: when EVERY seat still in the hand is all-in, each folded seat's LIVE investment (dead money excluded) above the largest contender's live investment goes back to it, logged `uncalled bet (N) returned` (no street) + 'uncalledBetReturned'. A contender that is not all-in contests every tier, so nothing is returned (F22 leaver rule kept: the unmatched bet stays dead money for the live seat). Evidence hand 11: the folded big blind gets 105 back, Side Pot 2 is 310 (was 415). Chips conserved; places untouched (the refund only moves chips back to a folded seat). Reaches qualifier tables (engine-wide; needs the qualifier suites + rig before shipping). | `SidePotManager.unmatchedFoldedExcess`, `PokerTable.refundUncalledBets` | `tests/sngF4FoldedExcess.test.ts`; fuzz, gameplay S1-S4/S8, qualifier suites green |
| F20 auto-muck | `PokerTable.showdownMuckedSeats()` (memoized per hand): at a contested showdown that is NOT an all-in (any seat still in the hand all-in = every hand tabled, TDA 16), in TDA show order (the final street's last aggressor first, then clockwise; no bet on the final street = first seat left of the button) a later hand is shown only if it beats or ties the best shown so far (the table's comparator - lowball / Badugi included) or wins any share of any pot (hi-lo low halves); every other tabled hand is MUCKED. Mucked = no `holeCards` / hand name in another player's state (seat `mucked: true`, absent from `handResult.showdownHands`) and in the shared hand-history record (`holeCards: null`, `handName: null`, `mucked: true`; base + Omaha hi-lo builders); its own player keeps his cards (yourCards, viewerHoleCards) and may still Show Hand (`showMuckedHand` allows a mucked seat). `lastHandResult.showdownHands` keeps every tabled seat (prediction facts unchanged). Reaches qualifier showdowns (needs the qualifier suites + rig). | `PokerTable.showdownMuckedSeats`, history builders, `getGameStateForPlayer`, `showMuckedHand` | `tests/sngF20AutoMuck.test.ts` |
| F5 tournament pots pay no chip-amount reward | `potCountsForWalletRewards(tableId)` = `!isTournamentTable && !isPrizeFormatTable` (every tournament table - qualifier, Sit & Go, scheduled, club, broken - and Spin & Go). There, handleHandComplete calls `recordHandWon(pid, 0, ...)`: the win still counts (handsWon, streaks, bluff / all-in / rare-hand counters, win_hands missions, 10 base XP) but no pot mission (win_pot_over), no biggestPot / lifetime pot_* achievements, no daily / weekly bestPot / chipsWon windows, no XP pot bonus; and no lobby ticker "won N chips" (royal / straight-flush tickers unchanged). Cash, club challenges, heads-up / career games unchanged. Reaches qualifiers by design (a 50,000-chip qualifier pot paid like a cash pot). | `index.ts potCountsForWalletRewards`, `handleHandComplete` | `tests/sngF5TournamentPotRewards.test.ts`; harness scopes updated (handCompleteEconomy, r3EconomyFixes, gameplay_S4 pin) |
| F6 random seats + random first button (non-qualifier) | `drawSeatOrder(n)` (Fisher-Yates, crypto randomInt - the qualifier draw's algorithm). `startTournamentGame` seats seat k = `tournament.players[order[k]]` and draws the first button (`table.presetFirstButton(randomInt(n))`); `startRegisteredTournamentTables` (>9) round-robins the drawn order and draws each table's first button among its occupied seats. `tournament.players` keeps registration order. `PokerTable.presetFirstButton` is used once, on the table's very first deal, when that seat is in play (else the old first-occupied rule). The start notification loop uses the drawn seats. Qualifiers: `startQualifierTournament` untouched (its own draw; first button = seat 0 of a random seating). | `index.ts drawSeatOrder`, `startTournamentGame`, `startRegisteredTournamentTables`; `PokerTable.presetFirstButton` | `tests/sngF6SeatDraw.test.ts`; harnesses gain drawSeatOrder / randomInt (gameplay_S8, r2Tournaments, rebalanceSafety) |
| F9 a fresh registering instance at a template start | Template-born tournaments carry `config.fromTemplate` (createTemplateTournaments + every re-creation). `startTournament` of an on-demand template event (startInterval 0: the Sit & Gos, Daily 5K, High Stakes, Bounty) opens a new registering instance AT ONCE (`recreateTemplateIfNone`). The finish / cancel re-creation still drops the old record after 10 s but creates an instance only when none of that template is registering, so there is exactly ONE registering instance per template at any time. `templateOf` / `pruneEndedTournaments` key on `fromTemplate`, so a custom / club event NAMED like a template is never cloned (it used to be) and is pruned like other ad-hoc events. The timed Freeroll keeps its finish + 10 s re-creation. Qualifiers never fromTemplate. | `TournamentManager.createTournament(template, {fromTemplate})`, `startTournament`, `recreateTemplateIfNone`, `hasRegisteringInstanceOf` | `tests/sngF9TemplateInstance.test.ts` |
| F8 stall clock + lobby start / cancel data | `unregisterPlayer`: when registrants remain, `firstRegistrationAt` = the EARLIEST REMAINING `registeredAt` (it kept the first registrant's time after he left); empty field = null as before. `TournamentManager.STALL_MS` (30 min) is a class static used by `checkStalledTournaments`. Lobby item (additive) for an on-demand BUY-IN event (startInterval 0, buyIn > 0): `stallCancelMs` (1,800,000) and `stallCancelAt` (ms; while registering with an entrant, else null); null / null for every other event. With `minPlayers` / `maxPlayers` the client says "Starts at 9/9 - cancels 30 min after the first entry" without hard-coding. Qualifiers never sit in that state. | `TournamentManager.unregisterPlayer`, `stallFieldsOf`, `STALL_MS` | `tests/sngF8StallClockLobby.test.ts` |
| F7 own place + prize; payout table before registering | `TournamentManager.payoutTableOf(t)` {field, projected, payouts[{place, amount}]} = the same floor(pool x share) finishTournament pays (pool: freeroll prizePool; buy-in: collected fees once running, buyIn x field before; field before the start = registrants, at least the start threshold, at most max); lobby item gains `payouts` / `payoutField` / `payoutsProjected`. `prizeForEntrant(tid, pid)`: finished -> his payout in `t.finalResults` (stored at the finish); running + eliminated in a paid place, no tie group, not disqualified -> floor(pool x share); else null (qualifiers: pool 0, always null). `eliminatedToSpectator` and the direct `playerEliminated` (bust check, hand-for-hand settle and the sign-in dead-seat notice) carry `prize` when > 0; the sign-in `tournamentFinishedForEntrant` too. A NON-qualifier `tournamentFinished` is now one frame PER SOCKET in the rooms: `data` + `myResult {place, prize, tied?} | null` (never isQualifier / wonSeat); the qualifier branch is unchanged. | `TournamentManager.payoutTableOf / prizeForEntrant`, `tellTournamentBustNow`, `noticeTournamentEliminationToEntrant`, `tellDeadTournamentSeat`, `emitTournamentFinishedToEntrants` | `tests/sngF7PayoutsAndPrize.test.ts`; absentSeat G183, r2Qualifiers control, rebalanceSafety P-h' updated |
| F19 no local account ids in the finish frame | The non-qualifier per-socket `tournamentFinished` (F7) sends each socket `results` where every row keeps playerName / position / payout / entryId / tied / disqualified and only ITS OWN row keeps `userId` + `playerId` (`user-<id>` embeds the local users.id); the other rows lose both (they went to every socket in the rooms, spectators included). The source `data` is untouched (payTournamentPrizes / staking / qualifier results read it). Qualifier frames unchanged (their rows carry qualifier registration ids). | `emitTournamentFinishedToEntrants` (inner `finishResultsFor`) | `tests/sngF19FinishFrameIds.test.ts` |
| F13 start alert by master id, to every entrant | `notifyTournamentStart(tournamentId, seats)`: for EVERY entrant (bound or away at the start) the 'tournament_start' push goes to his MASTER id - the registration's masterUserId, the bound socket's session, a reservation snapshot, the absent-seat cache, else `loadLocalStats` -> `masterIdFromStats` and sent then; an account-less entrant gets nothing; never a local integer id (the old target: the master's notification service keys on the master id, so it reached nobody). Body names the drawn table / seat (F6). Called by `startTournamentGame` (replaces the old loop) and `startRegisteredTournamentTables` (sent none before). Counters `tournamentStartAlerts`. Qualifier / simulation starts unchanged. | `index.ts notifyTournamentStart` | `tests/sngF13StartAlert.test.ts` |
| F10 absent seats at non-qualifier tournaments (non-qualifier) | Block "Absent tournament seat clock": `absentShortClockScope(tableId)` = `isTournamentTable && !qualifierIdOfTable`. (1) `absentTimeoutStreaks` (key table:seat:playerId, +1 per hand the turn clock acted for an ABSENT seat - no session playing it; bounded 5,000; a retired table's keys dropped): from the 3rd hand (`ABSENT_SHORT_CLOCK_AFTER_HANDS` = 2) the seat acts on `ABSENT_TOURNAMENT_SEAT_TURN_MS` until a session plays it again (streak cleared at his next turn; the fire-time re-check gives a returning player the rest of the full clock). (2) The 500 ms orphan auto-act (broadcastGameState: no session at all) is skipped in scope, so a registrant absent at the start gets the turn clock like a disconnect (no reservation is created: reservedSeats is one per account and would displace his cash reservation). Qualifier tables: U4 hand limit, P-j sit-out short clock, the 500 ms act, no-show release and early rooms exactly as before. Cash unchanged. | `index.ts absentShortClockScope / absentSeatOnShortClock / noteAbsentTimeout`, `armTurnTimer` (`useShortClock`), orphan block, `retireFinishedTournamentTable` | `tests/sngF10AbsentClock.test.ts`; absentSeat harness gains the block |
| F11 a hand copy for every seated account | After the live-session loop of the 'handHistory' listener (which now records the accounts it wrote), `recordHandHistoryCopiesForEverySeat` persists (recordHand, no socket emit) a copy for (a) every extra-table session at this table still holding its seat and (b) every other human seat DEALT INTO the hand: account by `dealtInSeatAccount` (a session / extra seat holding it, a pending removal, a reservation of the same occupant), else at a tournament table the entrant's local userId (a qualifier entrant with neither has no local id here: skipped). Each copy is HIS (`handHistoryViewerOfSeat`: viewerSeat, viewerHoleCards, viewerDiscard). One copy per account per hand; never for a seat another player now holds. Counters `handHistoryCopyStats`. Data only at qualifiers (at most one write per seat per hand). | `index.ts recordHandHistoryCopiesForEverySeat`, `handHistoryViewerOfSeat` | `tests/sngF11AbsentHandCopy.test.ts`; r3EconomyFixes stub list |
| F14 durable tournament results (non-qualifier) | `src/game/tournamentResults.ts`: `TOURNAMENT_RESULTS_DDL` (ASCII; created by `authManager.initDB`, and lazily by the first write) - `tournament_results` (tournament_id PK, name, kind template / club / custom, buy_in, entrants, prize_pool, table_ids JSONB, status running / finished / voided, started_at, finished_at) and `tournament_result_players` ((tournament_id, player_id) PK, user_id, master_user_id, player_name, place, prize, eliminated_by (eliminator playerId), bust_hand, busted_at (result time), told_at). `createTournamentResultsStore`: ONE serialized chain (never two queries at once), upserts (COALESCE keeps the bust's eliminator / hand / first told_at), failures logged + counted (`tournamentResultsStats`), never thrown. index.ts block "Durable tournament results": `recordTournamentResultsStart` (startTournamentGame, both branches), `recordTournamentResultsBust` (runTournamentBustCheck after the notices: place, prizeForEntrant, eliminator, hand number, told = a socket got a notice), `recordTournamentResultsFinish` (emitTournamentFinishedToEntrants: every place + payout, told = the per-socket frame or ForEntrant reached him). Scope: not a qualifier, at least one account entrant (no simulations). SQL verified on a throwaway Postgres 18. | `tournamentResults.ts`, `authManager.initDB`, index.ts block | `tests/sngF14DurableResults.test.ts`; rebalanceSafety scope |
| F12 told his place at the next sign-in (non-qualifier) | `tellUnseenTournamentResults(socket, auth, toldTournamentId)` (in the seat-restore block, body fully guarded) runs right after each sign-in's G183 notice (oauthLogin, tokenLogin OIDC + legacy, resumeSession): `tournamentResults.unseenFor(localId, masterId, 5)` (F14 rows: told_at NULL, non-qualifier, not voided, within 7 days). Finished -> the existing `tournamentFinishedForEntrant` {tournamentId, position, prize?, tournamentName, atSignIn:true}; still running in this process -> the existing `playerEliminated` {..., position, prize?, atSignIn:true}; a running row whose tournament is gone (crash) stays untold. Each told row: told_at. `tellDeadTournamentSeat` now returns the tournament it told; that one is only marked told. Nothing if the socket signed out / switched account before the answer. A bust told live (F14 told) is never told again. Counters `unseenResultNotices`. | `index.ts tellUnseenTournamentResults`, `tellDeadTournamentSeat` (returns id), 4 sign-in handlers | `tests/sngF12ResultAtSignIn.test.ts` |
| F15 restart / refund records | (1) The SHUTDOWN_FLUSH audit row gains `voidedTournaments` / `cancelledTournaments` [{tournamentId, name, entrants or registrants, refunds}] and `seatsSkipped` [{tableId, seatIndex, tournamentId, playerId, playerName, userId, reason: tournament_stack_seated / tournament_stack / spin_go_stack / tournament_reservation}] (bounded 100 each; `noteShutdownSeatSkipped`); the counters are unchanged (`seatsNotCashed` counts the claimed / reserved skips; a seated tournament stack is listed but was never in that counter). Voided tournaments are marked `voided` in the durable results (F14). (2) A restart refund of an entry fee gets its durable `TOURNAMENT_ENTRY_REFUND` row (it was only in prize_payouts). (3) ONE fee-row shape (`tournamentFeeAudit`): actor = his login (`TournamentPlayer.login`, set at registration; `user:<id>` when unknown), details {userId, entryFee, amount, reason, tournamentId} (+ extra) - registration deduct (`register`) and its refunds (`registration_failed`, buyInSocketGone `extra`), unregister, the start screen (`suspended_at_start`), cancel refunds (stall / start-screen cancel), restart refunds (`server_restart` + ledgerKey). `cancelTournament` / `voidRunningTournament` return `login` (additive). | `index.ts tournamentFeeAudit`, `noteShutdownSeatSkipped`, `claimTournamentRefundsForShutdown`, `settleShutdownCredits`; `TournamentManager.login` | `tests/sngF15RefundRecords.test.ts`; r2Tournaments / playGate pins updated |
| F16 unregister via the ledger; pending settlements persisted | (1) `leaveTournament` refunds the fee through `prizeLedger.settle` (key `tfee:<tid>:<playerId>:unreg:<entryId>` - per registration, so a re-entry's later cancel refund `tfee:<tid>:<playerId>` is never blocked), retried with backoff and kept for retryPending; the reply `tournamentUnregistered` gains `refundPending: true` when it did not commit (refunded 0); audited in the F15 fee shape (`pendingRetry`). It was a bare addChipsToUser. (2) `createPrizeLedger({ persistPending })` (on in index.ts, off by default): a settlement that exhausted its attempts is saved to `prize_ledger_pending` (label PK, settlement JSONB; `PRIZE_LEDGER_PENDING_DDL`, ASCII; authManager.initDB + lazily), removed when it commits / conflicts (also from retryPending), re-saved by a retry if the first save failed; `loadPersistedPending()` at boot (index.ts, right after initDB) restores them and retries at once. Idempotency keys make a double retry safe. Stats `pendingPersisted / pendingRestored / pendingPersistFailures`. SQL verified on a throwaway Postgres 18. | `prizeLedger.ts`, `authManager.initDB`, index.ts `leaveTournament`, boot | `tests/sngF16LedgerRefunds.test.ts` |
| F17 every running tournament's seeds held; every hand kept 7 days | `fairnessSeedHoldOf` answers for EVERY running tournament's table (was qualifiers only): its hands are stamped `holdForTournamentId`, served by `/api/fairness/*` as `{seed: null, seedHeld: true}` while it runs and verifiable once it ends (finished / cancelled / pruned / unknown after a restart); `deckCommitment` carries `seedHeld: true` there. The stamp also exempts them from the 50-hand ring (`trimFairnessBuffer`: kept `FAIRNESS_EVENT_KEEP_MS` = 7 days, up to 2000 per table; Redis keep 2000), so any hand of a Sit & Go verifies after its table closes. The seed still never reaches a player (no `deckSeedRevealed` to a room; no seed in hand-history copies). Lobby items carry `seedsHeldUntilEnd: true` (capability flag). Cash tables unchanged; qualifiers unchanged. `r2Play.qualifiers.fairnessHold.heldEntriesServed` now counts every held tournament entry. **Release: poker-3d's "Seed shown after the tournament ends" wording first.** | `index.ts fairnessSeedHoldOf`; `TournamentManager.getTournamentList` | `tests/sngF17SeedsHeld.test.ts`; fairnessSeedHold FS1 / FS4 / FS5 updated |
| F4 review fix-up: only the uncalled part; insurance net of it | `SidePotManager.unmatchedFoldedExcess` now returns a folded seat's live investment above the LARGER of the top contender's live investment and every OTHER folded seat's live investment (was: above the top contender only). Chips another folded seat matched were called (two deep players built a side pot, then both folded with only all-ins left - the lone non-all-in seat gets a turn and can fold with a free check): they stay with calculatePots' orphan rule (to the most-invested contender, as on e038f7b) and are never logged `uncalled bet (N) returned`. Hand 11 unchanged (105 back). `PokerTable.foldedExcessReturns()` (pure: what refundUncalledBets will return) and `getCurrentPotsNetOfReturns()` (the pots the hand will pay); the all-in insurance quote (`insuranceExclusivePot` / `insuranceContestedPot`) prices from the net pots, so the house never pays the insured seat for chips F4 hands back to the folder (dormant: `ALLIN_INSURANCE` off). `getCurrentPots()` (every table's display) unchanged. | `SidePotManager.unmatchedFoldedExcess`, `PokerTable.foldedExcessReturns / getCurrentPotsNetOfReturns`, index.ts insurance pot helpers | `tests/sngF4FoldedExcessCap.test.ts` (7 of 8 fail on the F4 commit; the hand-11 control passes); `sngF4FoldedExcess` two-folder case updated (intended) |
| F10 review fix-up: a qualifier table keeps the 500 ms act on hand 1 | `startQualifierTournament` calls `markQualifierEngineTournament(tournamentId)` right after creating the tournament (before `startTournament` and any deal); `absentShortClockScope` returns false for a table of a marked tournament (`qualifierEngineTournamentIds`, bounded 200). The tick start path (`tickQualifierAutoStart`, used when the early rooms did not open) deals and broadcasts hand 1 before it sets `qt.tournamentId`, so `qualifierIdOfTable` was null for that broadcast and an absent first-to-act registrant got the full 30 s clock instead of the 500 ms orphan act. Qualifier behaviour is now exactly as before F10 on every hand; non-qualifier tables unchanged. | `index.ts absentShortClockScope`, `markQualifierEngineTournament`, `startQualifierTournament` | `tests/sngF10QualifierHand1.test.ts` (2 of 3 fail on the F10 tip; the Sit & Go control passes) |
| F17 review fix-up: Spin & Go seeds held; held entries name their kind | (1) `fairnessSeedHoldOf`: a table that is not a tournament's but runs a SPIN & GO (`spinGoSeedHoldRunning`: quickGames entry format spinGo, not ended, still in spinGoMultipliers) is held under the stamp `spingo:<tableId>` (`SPIN_GO_SEED_HOLD_PREFIX`); `fairnessSeedIsHeld` releases it when that game ends, the table is removed or after a restart. Before, a Spin & Go served each hand's seed (the bots' folded hands) the moment it ended. Kept 7 days like every stamped entry. (2) `seedHeldForOf(holdKey)`: every NON-qualifier hold adds `seedHeldFor: 'tournament'` to the held `/api/fairness` entries (list + single) and to `deckCommitment` (`seedHeldFieldsFor`); a qualifier's held entries / frames are byte-identical (no key). poker-3d K10 reads it ("Seed shown after the tournament ends"; no key = the qualifier line). | `index.ts fairnessSeedHoldOf / spinGoSeedHoldRunning / fairnessSeedIsHeld / seedHeldForOf / publicFairnessEntry / seedHeldFieldsFor`, `/api/fairness/:tableId/:handNumber` | `tests/sngF17SpinGoAndKind.test.ts` (3 of 5 fail on the F17 tip; the heads-up and qualifier controls pass); sngF17SeedsHeld first case gains the key (intended) |
| F16 review fix-up: the shutdown flush never asks for a hand grant the boot will retry | `prizeLedger.settle`'s failed result carries `persisted` (true = saved in prize_ledger_pending, so the next boot's `loadPersistedPending` + `retryPending` pays it; false = persistence off or the save failed too). `settleShutdownCredits`: saved -> each credit logged `[Shutdown] SAVED FOR RETRY AT BOOT (do NOT grant by hand) ...` and Sentry "saved for retry at the next boot ... do not grant by hand"; not saved -> the old `[Shutdown] NOT SETTLED ...` line and Sentry "not settled and not saved ... reconcile by hand". `shutdownFlushStats.ledgerSavedForRetry` (in the SHUTDOWN_FLUSH row). A manual grant of a saved credit would have been paid twice (ledger keys stop only ledger re-runs). | `prizeLedger.ts` (`LedgerResult.persisted`), `index.ts settleShutdownCredits` | `tests/sngF16ShutdownSavedMessage.test.ts` (5 of 6 fail on the F16 tip) |
| F20 review fix-up: the frame poker-3d K9 reads | `getGameStateForPlayer` handResult: NEW `muckedSeats` (additive, every viewer incl. spectators; ascending; [] when none) = `showdownMuckedSeats()`; and the viewer's OWN mucked entry stays in HIS `showdownHands` (his cards + hand name, which he already has as yourCards). Every other viewer and spectators still never get a mucked hand's entry or cards; seat rows unchanged (`mucked: true`, no holeCards). K9 lists the others as 'Mucked' and marks his own 'Mucked - only you see your cards'; before, both new builds lost the mucked rows. An old bundle shows his own mucked hand in his own panel (it is his; as on e038f7b). | `index.ts getGameStateForPlayer` (handResult) | `tests/sngF20MuckedSeatsFrame.test.ts` (3 of 3 fail on the F20 tip) |
| F19 review fix-up: no account ids in the room elimination copy | Block "F19 review fix-up: room elimination ids" (inside the rebalance helpers): `roomEliminationPayload(tournamentId, data)` maps the TABLE-ROOM `playerEliminated` copy's `playerId` / `eliminatorId` to `e-` + HMAC-SHA256(`ROOM_ENTRANT_TOKEN_KEY` random per boot, `tournamentId:id`) (16 hex) at a NON-qualifier tournament - every room copy: startTournamentGame's listener, bootstrapTournamentTables' listener (multi-table), `emitHandForHandRoomBust`. Same entrant = same token within the event (the client dedupe `playerId|position` still matches); nothing maps back to an account; the client never compared the room id with a seat (gameState seats carry no playerId; self-match is by name). Qualifier rooms byte-identical (`qualifierOfTournament` / `qualifierEngineTournamentIds`); direct notices to the entrant's own sockets keep his id; `.except(...)` keys on the real id. | `index.ts roomEliminationPayload / roomEntrantToken`, the three room emits | `tests/sngF19RoomEliminationIds.test.ts` (fails on the F20 fix-up: the block is new); rebalanceSafety: scope + 3 room filters by name (intended) |
| C2 / C1 review fix-up: every hand record says its table kind and the hand's level | (1) `PokerTable.emitHandCompletion` stamps every variant's `handHistory` record with `smallBlind` / `bigBlind` / `ante` = the level the hand was played at (`handLevelOfRecord`: handSmallBlind / handBigBlind / handAnte, F18; the table level when none was captured). A mid-hand level-up does not change them. (2) index.ts handHistory listener: `handRecordKindOf(tableId)` adds `tableKind` (tableKindOf) and, at a tournament table, `tournamentId` to `serializedHistory` - so the emitted copy, the saved copy and every F11 copy carry them. poker-3d C2 classifies STORED records (after a reload / fresh sign-in, F11 copies of an absent player) as tournament hands from them; C1's header stakes come from the record instead of a log guess. Additive everywhere. | `PokerTable.emitHandCompletion / handLevelOfRecord`, `HandHistoryRecord`; `index.ts handRecordKindOf`, the handHistory listener | `tests/sngC2RecordKindAndStakes.test.ts` (5 of 5 fail on the F19 fix-up); r3EconomyFixes stubbed list + `handRecordKindOf` (intended) |
| C2 review fix-up: durableState.tournamentResults | `tournamentResults.resultsFor(userId, limit)` (F14 store, same serialized chain): his FINISHED results (place set, not voided, not a qualifier, within 30 days), newest first -> `[{tournamentId, name, place, prize, entryFee (buy-in), finishedAt (ms), tableIds}]`; a failed read answers [] (counted). `getDurableState` adds `tournamentResults` through `durableTournamentResultsFor` (waits at most `DURABLE_TOURNAMENT_RESULTS_WAIT_MS` = 1.5 s; slow / failed / odd -> []; never rejects, so the rest of durableState is never held up or lost). poker-3d hydrates it (its results list lived in page memory only), so the bankroll plots prize - entry fee after a reload or a fresh sign-in. Spin & Go has no F14 row (its hands are still left out of wallet results by the record's tableKind). | `tournamentResults.ts resultsFor`, `index.ts durableTournamentResultsFor`, `getDurableState` | `tests/sngC2DurableTournamentResults.test.ts` (5 of 5 fail on the record-stamp commit); economyHandlers world gains the fake (intended) |

## AI bots (2026-11 review fixes)

The owner asked for a review of the .online bots on 2026-11-04 ("Fix everything except 6"). Live before this work was 0dc1b96. Fix rounds 1-4 and Hold'em fix-ups 1-8 followed (2026-11-05 to 11-12). This section says what the bots do now and how to change them safely.

### Short Deck: bots play live 0dc1b96, behind one switch

- `SHORT_DECK_BOTS_PLAY_LIVE = true` in `src/ai/AIPlayer.ts`. It is a code constant. No env var or config can change it.
- `decideAction` checks it first. A Short Deck table (`isShortDeckBotTable`: variant id `short-deck` / six-plus, never Omaha) goes to `src/ai/live0dc1b96/AIPlayer.ts`.
- That folder is a frozen copy of 0dc1b96's `src/ai/AIPlayer.ts` and `src/training/TrainingEngine.ts`. Only the import paths differ, plus one line: the opponent store.
- Never edit the frozen copy. `tests/sdLiveGolden.test.ts` pins its fingerprint and replays 420 decisions recorded from a git archive of 0dc1b96 (action, raise size and Math.random draws).
- The opponent model is one Map for the process (`src/ai/opponentProfileStore.ts`). index.ts writes it through `recordOpponentObservation`. Both bot modules read it, as live's one module did.
- The fields the frozen copy reads hold exactly what live's feed wrote. Live counted VPIP / PFR / facing a 3-bet on PreFlop only. B11 (a Stud bot fix) also counts Stud's first betting round, Third Street. index.ts records those under their own kinds (`vpip_3rd`, `pfr_3rd`, `face_3bet_3rd`, `fold_to_3bet_3rd`) into their own fields (`vpipHands3rd` ...). Only the current bots add them in (`firstRoundCounts`).
  - Why: the lobby has Stud, Stud Hi-Lo and Razz next to Short Deck, and the store is keyed by player id. When B11 wrote the Stud counts into the PreFlop fields, a human who played Stud and then Short Deck read as a 'maniac' to the Short Deck bots where live read him as a 'nit', and they decided differently (fix-up ID1-B11-SHARED-STORE).
  - Never record another variant's observations in the PreFlop fields. Give them their own kind and field, and add them only in the current module. `tests/sdLiveOpponentStore.test.ts` pins it with the real index.ts feed.
- The frozen copy also does live's own post-processing (its `limitBotRaiseWar`). None of the new rules run for it, not even "never fold when checking is free".
- Kept differences from live. None changes what a bot decides in a given spot with a given history:
  - the pre-flop percentile is the baked table (`preflopTable.ts`). Live built it with Math.random on the first bot decision of each boot: a 7-13 s freeze of the whole server (B10);
  - the crash guards around the bot timer (row 35);
  - table life, not decisions: the server lane changed when seats and tables come and go, so a Short Deck bot can have a different history than on live (fewer reads of other players, or opponent-store entries evicted at a different time). Examples: a club table with no human keeps its bots but is no longer dealt bots-only hands, so when a member sits down the bots there have fewer reads of each other; a join takes a folded bot's seat only at its commit (`takePlannedAiSeat`); bots leave with the last human in more cases (GAME-17). Given the same history, decisions are identical;
  - the post-flop equity time budget: Short Deck post-flop equity stops at a 40 ms wall-clock budget, as on live. The frozen copy's `calculateEquity` is its own function and warms up separately from the Hold'em one, so the first Short Deck post-flop decisions after a boot may run fewer simulations than on live. That is noise only, not a rule change. The identity proofs froze `Date.now`, so they do not cover it.
- Why: eight review rounds each found a new way to beat the CHANGED Short Deck bots that did not work against live. Re-review 8 left five blockers, all Short Deck (opening 4-16 BB then moving in over the re-raise: up to +671 BB/100; live loses 170-751). The other blocker lines measured against live: a 25% open then any flop all-in, 3-max 25 BB ROCK,TAG, +6 (changed bots +37); any-two jams heads-up at 45 BB, -85 (+15); limp-and-bet against a heads-up 40 BB NIT, -15 (+14).
- The lane's Short Deck code is NOT deleted. It sits dormant behind the switch: the Short Deck pre-flop table on the bots (`shortDeckPreflop.ts`), `sdLiveSpot` / `sdLivePctile`, `SHORT_DECK_LIVE_FIRST_IN_MAX_PLAYERS`, `SHORT_DECK_LIVE_ALLIN_MAX_BB`, `shortDeckRangeFloor`, the Short Deck MANIAC read.
- Its tests still run it, through `setShortDeckLaneForTests(true)`. That hook throws outside Jest. Turn the switch off only after a fresh full review of the lane's Short Deck code.
- Where Short Deck is played: the lobby table "Short Deck Showdown", club tables and home games. All-In or Fold, Spin & Go, Heads-Up Snap, career, tournaments and qualifiers are Hold'em only. Any future Short Deck table is routed by its variant id, so it plays live too.

Short Deck residuals: live behaviour that stays unfixed on Short Deck (fixed on the other variants):
- NEW-1: a lone all-in reads the shover's chips LEFT (0), so the bots call a lone deep shove with most hands (heads-up, a big blind calls a 40-100 BB jam about 91% of the time).
- B13: Short Deck strength is the full-deck Hold'em percentile before the flop. After it, live's equity model ranks only the flush over the full house (a straight still beats trips) and samples ranges from the full-deck table.
- B4 (raise size ignored pre-flop), B5 (NIT / FISH / ROCK unopened-pot branch: 100 BB premium shoves, a ROCK limps AA), B8 (folds about 70% to a min 3-bet), B9 (a big blind facing a min-raise plays it as a limp), B16 (push/fold ignores the seat).
- The CALLING_STATION plays every hand. A bot can fold when checking is free (HAI-4).
- Live's MANIAC, push/fold and raise-war limits. None of the post-flop all-in rules (near all-in, micro-call floor, dry side pot, MANIAC all-in price).
- Measured live leaks on Short Deck: heads-up ROCK, open 25% of the stack: +297 to +664 BB/100; NIT steal / c-bet lines +34 to +53.

### Hold'em family (Hold'em, Pineapple, Crazy Pineapple; Omaha where named)

- No raise-then-fold. An all-in is an all-in whatever its size (`NEAR_ALLIN_SPR`, `nearAllInRaiser`).
- After the flop, against an all-in or a committed bettor, a fold is a call when the price is under `POSTFLOP_MICRO_CALL_NEED` (0.10). A dry side pot is checked down (`sidePotAgainstShortStack`).
- A MANIAC facing a raise or an all-in plays 0dc1b96's MANIAC, line for line (`maniacFacingRaise0dc1b96`). Not at All-In or Fold. Every rule keyed on one MANIAC shape opened a neighbouring one (fix-ups 1-4).
- A non-MANIAC that flat-called a raise and then faces an all-in its call closes (more than 25 BB at risk) makes 0dc1b96's continue decision (`flatterContinue0dc1b96`).
- Short stacks (fix-up 6): the push/fold zone facing an uncommitted raise is on 0dc1b96's chips-left depth (`chipsLeftEffectiveStackBB`). At 25 BB or less a bigger raise narrows no range. A short FISH's raise over a raise is the jam. B4's narrowing stays above 25 BB.
- Short-handed (3 dealt or fewer): a ROCK limps its premiums (`ROCK_LIMP_TRAP_MAX_PLAYERS`). A NIT plays 0dc1b96's NIT without the 100 BB jam: 4-bet value hands raise to 2.5 BB, the rest of its 3-bet range limps and calls an iso-raise (`NIT_LIMP_TRAP_MAX_PLAYERS`).
- NIT: `NIT_SIZE_NARROW_SLACK`; it covers a short raiser instead of flatting (`nitShortRaiserCover`). FISH: `FISH_RAISE_PCTILE`. AA / KK never fold pre-flop; JJ+ / AK never fold to a single bet.
- Pot-limit Omaha keeps 0dc1b96's pre-flop depth (`PLO_LONE_ALLIN_CALL_NEED`).
- Converged by returning to live: the MANIAC facing a raise, the flatter's continue, the short-stack zone, the short-handed ROCK and NIT limps, the short FISH jam. What live itself pays is live behaviour (NIT steals, ROCK big opens, FISH limp-and-go).
- Known exception: against a NIT that covers a raiser of 25 BB or less, steal-then-any-flop-all-in pays as the plain steal (below live's best line).
- Residuals: heads-up NIT big steals (open 10-12 BB at 40-100 BB) +25 to +31 BB/100 (live -6 to +3; live's best NIT line, +58, is above it). B4's size narrowing still starts with a step at 26 BB. A FISH above 25 BB still min-raises and calls any re-raise. The micro-call floor calls a river bet of 10% of the pot with air. `limitBotRaiseWar` can turn a continue into a call past the street cap.

### Stud / Draw

FIRST ROUND (`studDrawFirstRound`):
- "One raise" means the table's count of FULL raises (`fullRaisesThisRound`).
- A value-set hand (`STUD_DRAW_VALUE_PCTILE`; in 5CD also `fiveDrawAcesOrBetter`) never folds to one raise that does not commit a third of its stack.
- 5CD premiums are judged by made-hand class (`fiveDrawStackOffPremium`). A LONE all-in with `FIVE_DRAW_ALLIN_COMMIT_BB` (33 BB) at risk is a stack-off.
- `reRaisePricedIn`: a seat that re-raised more than 10% of the depth calls a SHORTER all-in. A raise is an entry that RAISED the running bet (`betRaisingEntries`). An all-in call for less is not one. A UTG straddle is the round's posted blind, not a raise.
- Fixed-limit draw games: a ROCK big blind defends with `STUD_DRAW_FL_ROCK_BB_DEFEND`. A NIT opener keeps its range against one full re-raise.

LATER ROUNDS (`postFlopStrategy` = `postFlopStrategyCore` + the 5CD post-draw rules):
- All of it sits behind `studDrawKindOfTable`, so Hold'em, Omaha, Short Deck and Pineapple are untouched by it.
- Depth at risk = min(own stack, the shortest live opponent with `FIVE_DRAW_POST_SHALLOW_BB` (15 BB) or more behind) (`fiveDrawPostBetDepth`).
- Leads: every lead puts in at most `FIVE_DRAW_POST_LEAD_CAP` (0.3) of the depth, for every hand, so the size tells nothing. A capped lead under the minimum bet is the whole stack, never a check.
- A MANIAC never bets a pair under K-K after the draw. With seats still to act it leads K-K or better except a 0.3 trap share, and 0.35 of its no-pair hands. Checked to by every other seat, it bets every K-K or better and half its no-pair hands.
- Raises: a raise that commits a third of the depth needs the stack-off class; otherwise it calls. This is a known tell.
- Calls (`fiveDrawPostFolds`, one made-hand score `fiveDrawGateScore`): the hand needed rises with the price, phased in by the share of the depth the call puts in (`FIVE_DRAW_POST_COMMIT_RAMP`) and, against an all-in, by the depth (`FIVE_DRAW_POST_SHALLOW_RAMP_BB`). A seat that already put chips in this round needs two pair against an all-in over them. FISH / CALLING_STATION read the price lower; an overcall needs one class more.
- Fixed limit, after the first round: facing ONE bet, NIT / ROCK / MANIAC call by pot odds (`STUD_DRAW_FL_CALL_MARGIN`).
- Rules: never a step at one size or one depth for a made hand; never a capped or nut-only bet, check or lead; never a bet range that mostly folds to an all-in over it. Each 5CD post-draw rule so far created a tell the neighbouring line exploited. Fix the class, then measure the neighbouring lines.
- Residuals (owner call): MANIACs re-raise at most 10 BB before the draw and a FISH defends a 3 BB open (VPIP about 59%; live 8%), so a human sees cheap draws. Value lines against post-draw MANIACs: vf95 +142, pcv +115, xl0 +125 BB/100 at 100 BB (x4); vs FISH x4 vf95 +69. pcxv against MANIAC x4 at a 50 / 60 BB hero: +53 / +92 (live -81 / -32). Closing these needs a pre-draw MANIAC / FISH personality change.
- Tests: studDrawLaterRounds, studDrawFiveCardDrawPostDraw, studDrawDeepStacks, studDrawValueSetAllIn, studDrawNitOpenerDefense, studDrawFiveCardDrawRaiseWars, studDrawRockBigBlindDefense.

### The gate for any bot change

- Measure WHOLE human lines on the real engine against live 0dc1b96: seeded, chip-drift checked, EV v3, each (cell, tree, seed) counted once.
- Cover unequal stacks and the default equal 100 BB table; heads-up, 3-max and six-max; every archetype at hard / medium / easy; every variant the change reaches.
- Lines: steals (os / osf / cb / pf), re-shoves (rsj / aj / bj), 3-bets (3bs / 3bf / cb3 / osf3), iso-raises (isop / ofo), big opens (osn / osq at 15-30% of the stack), value lines (vb / val), and opening 4-16 BB then moving in over the re-raise (os:B, ocj, osp). For Stud / Draw also the size-reading, check-around, check-raise and shove-over-lead lines.
- No any-two line above 0 by more than 2 se unless live is as positive. Nothing newly profitable by more than +100 BB/100. Re-run a borderline cell on 6+ seeds.
- A decision must read the same scale as the decision that answers it. Pin both: "opens X% and continues Y% of its opens against the all-in".
- Prove that what should not change did not: an action-log identity run against the previous head (every action and amount, same deck, same Math.random stream).

### Test, manifest and ops gotchas

- With jest-each, give every row every argument. Whole-line rows get a 2,400 s ceiling.
- Live 0dc1b96 builds its pre-flop table with Math.random at first use. To compare against live, give the live tree the baked `preflopRanges.ts` + `preflopTable.ts`.
- Manifest tokens: tsc emits an exported constant as `exports.NAME` and an imported one as `module_1.NAME`. Start tokens at the constant, avoid trailing spaces, and check them against a scratch build.
- An outside process deletes scratch copies of the live tree and worktree node_modules junctions. Re-create a junction with PowerShell New-Item -ItemType Junction. Never rm -rf a directory that holds one.

## Gotchas

- **There is no SQLite (corrected 2026-10-11, CLUBS-P3-1).** Clubs (and
  friends, predictions, brackets, the economy / prize / ticket ledgers) live in
  the Railway Postgres (`DATABASE_URL`) and are durable — clubs moved off the
  ephemeral better-sqlite3 `/data/poker.db` file on 2026-06-19
  (`src/clubs/clubManager.ts` `initClubTables`). What IS ephemeral is the
  in-process state: tables, seats, sessions, reservations, running
  tournaments (a restart ends them — hard rule 1). `better-sqlite3` is still a
  package.json dependency that nothing imports (CLUBS-P3-2).
- **Authenticates against poker-prod-api** then caches locally. If
  poker-prod-api `/users/login` shape changes (Pattern A risk), this
  service breaks for new logins.
- **`base: '/'`** is poker-3d frontend config, not this server. This
  server has no Vite.
- **Tournament rebalance does NOT re-check socket liveness post-disconnect.**
  Known issue, unfixed (low priority). (2026-06-10 audit note: the
  rebalance path at index.ts:~8411 DOES now check
  `io.sockets.sockets.get(tp.socketId)` before mutating; the residual
  race is a socket dropping between the check and the mutation, which
  reconnect recovery resolves. Effectively low-severity.)
  2026-10-10 (F2 review): the rebalance found a human's session ONLY via
  `TournamentPlayer.socketId` — the REGISTRATION socket, never updated on a
  reconnect — so a player who reconnected once was NOT moved. FIXED by P6
  (`moveTournamentSeatPointers`): every live session pointing at his old seat
  (any socket) and his reservation follow the stack, and `socketId` follows
  the live session. Still left to the disconnect handler: a session on a
  socket that is already gone (F2's guards cover that window).
  2026-10-10 (Q1/Q2): the rebalance never breaks a table whose bust check is
  still pending (row 19), and it finds a mover by his LIVE seat — never by
  playerId alone (a qualifier re-entry leaves an old busted seat with the same
  playerId on the table).
  2026-10-10 (S1/M1): a table never deals while its bust check is pending, and a
  mover with no live seat is never seated (re-mapped or eliminated, never an AI
  with an unpaid stack).
  2026-10-10 (V1, pe3): "pending" now means EVERY completed hand's check — a
  no-bust hand too — and a bust check never takes a seat with chips in a hand
  in progress (an all-in of the next hand). A rebalance that moves an ABSENT
  seat tells his live sockets (updated `tournamentSeatKept`, row 23 V4).
  2026-10-10 (round 5, pe4): a leave whose own fold breaks the table tells
  the leaving socket the FINAL seat only; a busted seat vacated for a mover
  leaves a holder who already watches another table on that table (P-g).
  2026-10-10 (round 6, pe5 — simplify): the hand-complete DB writes before
  the bust check are SERIAL again (P-l — round 5's parallel writes were
  reverted); a sitting-out tournament seat is dealt in and blinded like an
  absent one (P-j — a heads-up with a sitting-out finalist used to never
  deal); the turn timer re-arms on a new street; a detach ends a busted
  seat's session at another table (P-g dead seat).
- **`chipVelocityAlerts` count decay — FIXED (2026-06-10 audit
  verified).** `incrementChipVelocityAlert` (index.ts:419) applies
  retroactive decay (`count - floor(idle / 24h)`) on every alert, and
  that function is the ONLY consumer of the count (the auto-ban at
  index.ts:~1552 reads `incrementChipVelocityAlert()`'s return). A user
  with 2 stale alerts + 48h idle gets recomputed to 1 on their next
  alert, NOT banned. No stale-read path exists. The previous "never
  decays" note was stale.
