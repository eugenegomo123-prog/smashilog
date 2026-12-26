# AGENTS.md

Guidance for AI agents (and humans) working on this codebase. `README.md` covers first-time setup; this file covers
how the code is organised and the rules that are easy to break by accident. If you change behaviour described
here, update this file in the same change.

## Commands, deploys and the database

- `npm run dev` runs the frontend and the Worker together (needs `.dev.vars`; `.env` is only for drizzle-kit —
  see `README.md`).
- `npm run build` is `tsc -b` (frontend, `src/`) + `tsc -p worker/tsconfig.json` (Worker and `db/`) + `vite build`.
  Cloudflare runs exactly this, so a type error anywhere fails the deploy. `npm run typecheck:worker` runs only
  the Worker half.
- `npm run db:push` makes the database match `db/schema.ts` (`drizzle-kit push`, reads `DATABASE_URL` from `.env`).
  This is how every schema change has been applied; `db/migrations/` only holds the very first migration and is
  **not** the schema's history, so don't add to it by hand.
- **Deploys:** pushing to `main` deploys by itself (Cloudflare Workers Builds, GitHub check "Workers Builds:
  smashilog"). Pushing any other branch runs the same build as a check without touching the live site.
  `npm run deploy` exists but isn't normally needed. The secrets (`DATABASE_URL`, `HOST_PASSWORD`,
  `PLAYER_AUTH_SECRET`) live in Cloudflare, never in the repo.
- **Schema changes: order matters.** The Worker's queries select every column declared in `db/schema.ts`, so code
  that knows about a new column errors on a database that doesn't have it yet. Make new columns
  `notNull().default(...)` (old code simply ignores them), run `npm run db:push` first, then merge to `main`.
- `package-lock.json` must match `package.json`: Cloudflare installs from the lockfile, and a dependency added
  without updating it broke a deploy once (commit `8122bf4` removed vitest for that reason).

## Architecture

- **Frontend** (`src/`): React 18 + Vite SPA, routed with `react-router-dom` (routes in `src/App.tsx`). No global
  state library — each page fetches what it needs through `src/api.ts`. The two session pages stay up to date with
  `useLiveSession` (`src/ui/useLiveSession.ts`): every 5 s (host) / 4 s (players), once a minute for a finished
  session, **not at all while the page is hidden**, plus once right away after a change or when the page is looked at
  again. There is no websocket/realtime layer; if that becomes a requirement, replace the inside of that hook.
- **Staying inside the free plans** (Cloudflare: 100,000 requests a day, 50 outside calls per request; Neon: 5 GB of
  data out a month). A check is one request, `GET /api/sessions/:id/live?since=<version>`: `sessionVersion`
  (`worker/lib/live.ts`) has the database fingerprint the session, its players and its matches, and when nothing
  changed the answer is `{ unchanged: true }` (18 bytes, one query) instead of the 10–20 KB of everything. **Anything
  new that the session pages show from another table must be added to that fingerprint**, or phones won't notice it
  changing. Also: never query once per row in a loop (History used to, and broke past ~48 sessions), filter in the
  `where`, and select accounts with `ACCOUNT_COLUMNS` (`worker/lib/accountColumns.ts`) — a plain
  `select().from(accounts)` drags every profile picture out of the database.
- **Backend** (`worker/index.ts`): one Cloudflare Worker routed with Hono. Every `/api/*` route lives in that one
  file; anything else goes to the static-assets binding (single-page-app fallback, see `wrangler.jsonc`). All
  matchmaking, queueing and stat calculation happens server-side — the client sends scores, names, status/level
  changes and match-building requests, and shows what the server returns. Bindings arrive per request via `c.env`
  (`DATABASE_URL`, `HOST_PASSWORD`, `PLAYER_AUTH_SECRET`, `ASSETS`); there is no `process.env` in Workers, so
  nothing may read them at module load. Every handler that needs the database calls `getDb(c.env.DATABASE_URL)`.
  An uncaught error returns `{ error: <message> }` with status 500 (`app.onError`), and the client shows that
  message.
- **Data** (`db/`): Drizzle schema for Postgres (Neon) through `drizzle-orm/neon-http`. `db/schema.ts` is the single
  source of truth — never hand-write `CREATE TABLE` SQL.
  - **Every query is its own HTTP request** to Neon: there are **no transactions** and no locking, and a Worker
    request is only allowed a limited number of such subrequests (about 50 on the Workers Free plan). So keep the
    number of queries per request low (`recomputeSessionStats` skips unchanged players for this reason; the
    assign / custom-match routes with Auto queue on made about 10–16 calls in simulation), and write code that stays
    correct if two requests interleave (e.g. `runAutoQueue` re-counts the queue right before inserting).
- **Pure modules shared with the browser:** `worker/lib/matchmaking.ts`, `worker/lib/autoqueue.ts` and
  `worker/lib/editMatch.ts` have no I/O and import nothing but each other, and the host screens
  (`src/pages/HostSession.tsx`, `src/ui/EditPlayers.tsx`) import them directly so the screen shows exactly what
  the server will do (match quality grades, "small group" hint, "this replaces N planned matches", which "Edit
  players" moves are allowed). Keep them free of database, Worker-only and Node-only code.

## Host, guests and accounts

- **Host:** one shared password. `POST /api/host-auth` swaps it for a signed token (HMAC over an expiry, 12 h,
  `worker/lib/auth.ts`) that the browser keeps in `localStorage` (`smashilog_host_token`) and sends as
  `x-host-token`. Host-only routes call `requireHost`. `HOST_PASSWORD` falls back to `queuemaster` if unset, so set
  it in production. Changing it signs every host out.
- **Accounts:** registered players have a username + password (PBKDF2, `passwords.ts`) and a 30-day token
  (`playerAuth.ts`) kept in `localStorage` (`smashilog_player_token`) and sent as `x-player-token`. It is signed
  with `PLAYER_AUTH_SECRET`, deliberately a different secret from the host's, so the two token kinds can't be
  swapped. **Without `PLAYER_AUTH_SECRET` the register, login and registration-QR routes refuse to run.**
  Registering needs a short-lived registration token that the host's Settings tab shows as a QR code
  (`POST /api/host/registration-token`).
- **Saved logins can go stale, and the client cleans them up.** `isHost()` / `isPlayerLoggedIn()` only check that a
  token is *there*, so an expired one (12 h host, 30 d player), a changed secret or a deleted account used to leave a
  normal browser stuck — every call said `Unauthorized`, and the login screens bounce a "signed-in" browser away —
  while incognito (nothing saved) worked. Now `GET /api/auth-check` reports whether each token sent is still good
  (`true` / `false` / `null`); `dropExpiredLogins` in `src/api.ts` runs it when the app opens (`App.tsx`) and
  whenever a request gets a bare-text `Unauthorized` 401, removes only a token the server said is `false` (never on
  a network or server error), and fires `LOGINS_CHANGED_EVENT` so `App.tsx` redraws the page (`<Routes key=…>`),
  which then falls back to its login screen. Keep wrong-password answers as JSON (`{ error }`) — a plain-text
  401 is what means "your saved login is dead". Failed requests throw `ApiError` (an `Error` with `.status`).
- **Session players are rows in `players`.** A *guest* has `accountId` null; their player id is kept in
  `localStorage` (`smashilog_player_<sessionId>`). A registered player has `accountId` set and is found again with
  `GET /api/sessions/:id/my-player`. **Every feature must keep working for guests.** Guests have no rating, photo
  or cross-session history. If that saved id no longer matches a player in the session (the host removed or rejected
  them), `ParticipantSession` forgets it and sends them back to `/join/:id` to pick again; a deleted session (404)
  sends the browser back to `/join`. A guest can also do that themselves with "Not you?" on the Me tab (accounts
  don't get it — their player is tied to the login).
- **Private sessions (link only, guests only).** The host can create a session as Private (`POST /api/sessions`
  with `private: true`). It gets a random `sessions.joinCode` (null = an ordinary session) and its link is
  `/join/<id>?code=<joinCode>` (`joinLink` in `src/api.ts`; host Settings shows it with a QR code, and no
  registration QR). The server leaves private sessions out of `GET /api/sessions` (except for the host) and of
  `/api/me/joinable-sessions`, and `GET /sessions/:id`, `/players`, `/matches` and joining (`POST /players`) answer
  **404 unless the request carries the code** (`x-session-code` header) or comes from the host (`canSeeSession` in
  `worker/index.ts`). The join page saves the code from the URL per session (`rememberSessionCode`) and `request()`
  sends it with every `/sessions/<id>…` call. Everyone in a private session is a guest: the account join path is
  refused there, `my-player` returns null, and signed-in players get the guest join screen (with a note that it
  won't count towards their account) — so private sessions never touch accounts, ratings or account history.
  Only the host ever receives `joinCode`; everyone else gets `isPrivate: true` and `joinCode: null`
  (`presentSession`). The choice is made at creation and can't be changed later.
- **Players who have played can't be removed** (`DELETE /api/players/:id` answers 400): matches store only player ids,
  so History would show "?" for them. The roster offers Inactive instead. Removing someone who hasn't played also
  deletes the waiting / suggested matches they were in.
- A new player always starts `status: "inactive"` (joining isn't the same as having arrived), and `approved: false`
  unless the host added them. The host approves join requests and sets `level` (what the player asked for is kept
  in `requestedLevel`); `approved`, `name` and `level` are host-only. Status (`active` / `resting` / `inactive`),
  `playingMode` (`competitive` / `chill` — chill players are left out of rankings) and `preferredPartnerId` are
  self-service and **not authenticated** (see Known simplifications). Only approved + active players are ever put
  in a match.

## The match queue model

Matches live in one `matches` table; `status` is plain text (not a DB enum), with four values:

1. **`suggested`** — an idea from `regenerateQueue` (the host's Regenerate button). No court, never started on its
   own; several suggestions can share players. Regenerating replaces the whole batch, and any suggestion that
   shares a player with a match that was just queued is deleted as stale.
2. **`queued`** — waiting in the single queue: at most 8 (`MAX_QUEUE_LENGTH` in `worker/lib/queue.ts`; the host
   screen also writes the 8 in `HostSession.tsx`, so change both), ordered by `queuePosition` (0 = front).
   Positions can have gaps — only their order matters. A match gets here when the host moves a suggestion in
   (`POST /sessions/:id/assign-match`), builds one by hand (`.../custom-match`), or the Auto queue plans it
   (`matches.auto = true`).
3. **`ongoing`** — on a court (`courtId` + the `courtLabel` it had at that moment).
4. **`completed`** — has `score1` / `score2` and `endedAt`; feeds `recomputeSessionStats` and the History tabs.

**The host never picks a court.** Courts pull from the front of the queue: `fillOpenCourtsFromQueue` (in
`queue.ts`) puts the first queued matches whose players are all approved + active and not on another court onto the
open courts. A queued match that can't start yet is skipped and stays in place rather than blocking the rest. It
runs after every change that can free a court or change the queue — assign-match, custom-match, queue reorder, a
match finishing, an on-court match being deleted.

Finishing a match is `PATCH /api/matches/:id`: it saves the score, calls `recomputeSessionStats`, and on the
**first** completion fills the freed court (`fillOpenCourtsFromQueue(..., { replan: true })`) and then updates
ratings. Editing a score later re-runs the stats and, when it's safe, the rating (`rerateMatchAfterEdit`, see
Ratings). Scores are read with `worker/lib/score.ts` on both sides (whole numbers 0–99; anything else is refused —
"21," once travelled as `null` and was saved as 0). `DELETE /api/matches/:id` rolls the rating change back (when
safe), deletes the match, recomputes stats and, if it was on a court, fills it again. Suggestions can't be deleted
that way.

**Editing players** (the queuemaster's "Edit players" behind "•••" on a court card, "Edit" on a queue card;
`src/ui/EditPlayers.tsx`). Each change is one swap, `POST /api/matches/:id/swap { out, in, from }`: `in` takes
`out`'s exact spot. `from` = this match → the two switch places (changes partners); `from` = null → `in` was
waiting and `out` goes back to waiting (an `ongoing` match counts no game for them — only the four on court when
the score is saved get the result and rating); `from` = another `ongoing` or `queued` match → the two trade places.
The rules are the pure `planPlayerSwap` in `worker/lib/editMatch.ts` (tests in `editMatch.test.ts`), which the
panel also uses to offer only allowed moves: nobody twice in one match or on two courts at once (a queued match
may still hold someone who is on court, like Auto's plan-ahead). A `queued` match that is edited (either side of
a trade) gets `auto = false`, so the Auto queue never re-plans it. Afterwards the route calls
`fillOpenCourtsFromQueue(..., { replan: true })`. Players hidden as Open slots stay hidden in the panel too.

With Auto queue **off**, anyone in an `ongoing` or `queued` match is unavailable for new suggestions
(`playerIdsUnavailable` in `stats.ts`) and for assign-match / custom-match (`blockedForManualMatch`).

## Auto queue

The host's switch on the Queue tab (`sessions.autoQueue`, default off — a session is a plain manual queue until it
is switched on). While on, the server plans the next matches by itself, keeps the queue topped up, and plans
**ahead**: a queued match may include players who are still on court, as long as they should be free by the time it
would start. Planned matches carry `matches.auto = true` and an "Auto" tag in the queue list.

- **The planner** is `worker/lib/autoqueue.ts`, pure and covered by `autoqueue.test.ts`. Priority order, the same
  as the rest of the app: (1) **nearest level** — it reuses `matchmaking.ts` (`bestSplit`, `compareMetrics`,
  `matchQuality`) and never re-implements it, and a match graded Uneven/Poor is avoided when someone else in line can
  make a better one (unless the player at the front of the line has already been passed over for two rounds, so a
  lone outlier still gets to play); (2) **balanced teams**; (3) **fair games and rest** — fewest games first
  (finished + on court + already queued), nobody plays more than `MAX_IN_A_ROW` (2) games in a row when enough
  rested players exist; (4) **shuffle** partners and opponents. A lower-priority rule must never force a badly
  unbalanced match.
- **Two modes** (`lookaheadModeFor`): *full* look-ahead needs `4 × courts + 4` active players
  (`playersNeededForLookahead`); with fewer it switches to *small* mode — only players free right now are used and
  the rest rule bends rather than leaving a court empty. The host screen shows a hint in that case. The queue is
  planned about two rounds ahead (`queueTargetLength`, at most 8).
- **The database side** is `worker/lib/queue.ts`: `syncAutoQueue` / `syncAutoQueueQuietly` load the rows once, put
  matches on open courts, drop planned matches that stopped making sense (someone resting or gone, a third game in
  a row), plan new ones, and fill courts again. It is triggered by: switching Auto on, changing the court count,
  reopening an ended session, a player's status or approval changing, a player being removed, and — through
  `fillOpenCourtsFromQueue(..., { replan: true })` — a match being queued by hand, finishing or being deleted.
  `POST /sessions/:id/auto-queue/rebuild` (the Rebuild button) throws the waiting planned matches away and plans
  them again.
- **Errors in Auto queue never undo the change that triggered them.** The triggers above call the `…Quietly`
  variants (or a try/catch) because the score, status or court change is already saved. Only Rebuild reports
  errors to the host.
- **Hand-built matches beat planned ones.** The planner only ever drops or replaces `auto` matches; matches the host
  made are never touched. With Auto on, a match the host builds or picks goes **right after the last hand-made
  match** (ahead of the planned ones) and replaces planned matches that share a player with it — plus the last
  planned ones if the queue would pass 8. Planned matches neither hold players nor count towards the 8; hand-made
  matches and players on court still do. Pure rules: `planManualInsert`, `blockedForManualMatch`,
  `isManualQueueFull`; applied by `makeRoomForManualMatch` / `manualMatchLimits` in `queue.ts`; the Queue tab calls
  `planManualInsert` to say how many planned matches a new match will replace. With Auto off none of this applies.
  Switching Auto off leaves its planned matches in the queue as ordinary ones.
- **Suggestions are unchanged:** `regenerateQueue` still skips anyone in any ongoing or queued match, planned or
  not. The custom match builder is the way to override the plan.
- **The look-ahead is a forecast.** It assumes matches finish in the order they started. Courts therefore always
  take whichever queued match is actually ready (`selectMatchesToStart`), and the plan is re-checked whenever a match
  finishes. The player Home and the Live tab show it (`src/ui/live.ts` `myQueuedMatch` / `matchesStillBlocking`,
  `src/ui/NextUp.tsx`).
- **Open slots on screen.** In an Auto-planned queued match, a player who is still on court is never shown by
  name: the screens draw "Open slot" (dashed) until their court finishes, when the plan is re-checked and the slot
  shows whoever was really chosen. It's display only — `withOpenSlots(queued, ongoing)` in `src/ui/live.ts`
  swaps those ids for negative placeholder ids (`isOpenSlot`) in a copy of the queue. Pages pass that copy to
  everything that draws or announces the queue (`QueueTeams`, the "Next four" `Matchup`, `NextUp`, the player's
  Home card and `checkStatusChange` alerts — host and players alike) and keep the real queue for logic
  (`eligiblePoolFor`, the custom builder, `planManualInsert`). `originalOf` gets the real match back (used for
  the quality grade and "Waiting for Court 2 to finish"). Hand-made matches are always shown as chosen. A match whose
  four players are all still on court is one line, "Filled when courts finish" (`isAllOpen`, `OpenMatchRow`); the
  host taps it for the full card.
- **Match style** (`sessions.matchStyle`) is passed to the planner as `style`; see "Match styles" below.
- `players.gamesBaseline` (a head start for late arrivals) is read by the planner but **nothing ever sets it** — it
  is always 0. Simulated sessions showed that counting latecomers from zero already keeps them level with
  everyone, while a group-average baseline under-served them. Don't wire it up without re-running that check.

## Phone alerts ("You're up on Court 2")

Players can turn on alerts that arrive with the app closed or the phone locked (Web Push, no library or outside
service of our own). On screen: a one-line hint on the player's Home (`AlertsNudge`) and a switch on the Me tab
(`AlertsCard`), both in `src/ui/PhoneAlerts.tsx`, driven by `usePhoneAlerts`.

- **What and when:** `alertFor` (`worker/lib/alerts.ts`, pure) — "You're up on <court>" when their match is on a court,
  "You're next" when it is first in the queue. Open slots are never named. `sendSessionAlerts`
  (`worker/lib/pushAlerts.ts`) runs in the background of the **host's** `/live` request whenever that request found a
  change: the host's page asks right after each change it makes, already has the data, and a separate request has its
  own budget of 50 outside calls. So alerts need the host's page to be open somewhere, which it is during a session.
- **Once each:** `push_subscriptions.last_alert` holds the last thing announced to that phone; a single `UPDATE …
  RETURNING` claims the new ones, so two host devices never send the same alert twice.
- **Off until the tables exist:** without `push_keys` / `push_subscriptions` in the database, `GET /api/push/key` answers
  null and the app doesn't offer alerts. No secret to set: the app makes its own key pair and keeps it in `push_keys`.
  Don't delete that row — every phone would have to turn alerts on again.
- **One phone follows one player.** Opening another session with alerts on moves it to that session's player.
- **iPhone / iPad:** Apple only allows this for sites added to the Home Screen (iOS 16.4+), so Safari shows the steps
  instead of the switch. Not offered there for private sessions: the Home Screen app doesn't have the link's code.
- `worker/lib/push.ts` does the encryption (RFC 8291) and signing (VAPID) with Web Crypto and only ever calls the
  browsers' own push services (`isPushService`) — the address comes from the phone, so keep that check.
- `public/sw.js` only shows alerts. **It must not cache pages or files**: a service worker that does can leave
  phones stuck on an old version of the site.

## Match styles

A session setting, `sessions.matchStyle` (`"level"` default / `"balanced"` / `"smart"`), shown to people as
**Same level · Balanced · Smart** (`MATCH_STYLE_INFO` in `src/api.ts`, which also has the one-line hints). The host
picks it on the create form and can change it any time on the Queue tab (Change, then the Match style switch
— `MatchStyleCard` in `HostSession.tsx`, `PATCH /sessions/:id { matchStyle }`). Changing it re-plans the waiting
Auto matches the new way (`syncAutoQueue(..., { rebuild: true })`, same as the Rebuild button; hand-made matches
stay). Players see the style on their Queue tab ("Balanced teams · 4 matches"). It is separate from each player's
own Competitive / Chill switch (`players.playingMode`), which is left as it was.

It changes four things, all through the same pure module: the Auto queue planner (`planAutoQueue`'s `style`),
Regenerate (`generateSuggestedMatches`' 6th argument), the "Balance match" button (`completeBalancedMatch`'s 4th),
and the quality grade everyone sees (`matchQuality`'s 3rd). Every one of them defaults to `"level"`, and `"level"`
is exactly the old behaviour (checked: 300 simulated sessions gave identical matches before and after).

- **Same level** (`compareLevel`): the original tier order — skill spread first (A+A vs A+B beats A+D vs A+D).
- **Balanced** (`compareBalanced`): levels may mix, the **teams** must be even. Tiers: team gap (≤1 level point
  counts as even), then "same four players more than twice", then games played, games in a row, exact team gap,
  repeat partner, repeated four, repeat opponent, wait, mirror, spread. The grade is about the teams only:
  gap 0 Excellent, 1 Good, 2 Fair, 3 Uneven, 4+ Poor — so A+D vs A+D is Excellent here but Uneven in Same level.
  The "same four more than twice" tier is there because, without it, the four players coming off one court share
  the same game count and kept being re-picked together (about 1.4 repeated partners per match in simulation).
  Banning repeats outright left courts idle for 40–70 minutes; allowing the same four at most twice kept repeats
  near Same level's and idle time the same.
- **Smart**: each match is put in a class — 0 = a Same-level match that grades Fair or better, 1 = a Balanced
  match that grades Good or better, 2 = neither — lower class wins, then the Same-level order (or the Balanced
  order when both are class 1). So it plays same level when the pool allows and falls back to even teams.
- The general rules hold in every style: equal games, at most 2 in a row (`MAX_IN_A_ROW`), different partners.
- Re-check with `npx tsx scripts/simulate-match-styles.ts` (simulates whole sessions at several group sizes and
  prints, per style, the team gap, level spread, games gap, 3-in-a-row, repeat partners and idle court time).
  Last run (120 sessions per size): Balanced had even teams (gap ≤1) in 88–100% of matches and a smaller games
  gap than Same level (1.1–1.9 vs 2.2–3.7); Smart graded Fair or better 98–100% of the time.

## Server modules (`worker/lib/`)

- `matchmaking.ts` — pure. Every candidate 4-player match is reduced to a `MatchMetrics` tuple and compared
  tier by tier (`compareMetrics`): skill spread, total skill distance, team strength gap, partner gap within a team,
  games played, wait time, consecutive games, repeat partner, repeat opponent, repeated 4-player group, then a
  deterministic tiebreak. Strictly tiered on purpose — a later tier can never outweigh a skill mismatch.
  That is the Same-level order; Balanced and Smart use their own orders (see "Match styles").
  `generateSuggestedMatches` builds up to 8 suggestions (a jointly optimised round, then a fairness pass that
  rescues a lone skill outlier); `matchQuality` gives the Excellent/Good/Fair/Uneven/Poor grade the host sees;
  `completeBalancedMatch` powers the "Balance match" button. Best-effort: with a tiny pool, repeats are
  unavoidable and it relaxes instead of erroring.
- `regenerate.ts` — `regenerateQueue` (pool = approved + active players not on court or in the queue; replaces the
  session's `suggested` rows) and `buildPairHistory` (partner / opponent history from completed matches). Only the
  Regenerate button calls it.
- `autoqueue.ts`, `queue.ts` — see Auto queue above.
- `stats.ts` — `recomputeSessionStats` rebuilds every player's wins, losses, points, streak, games played and last
  match time from the **full** completed-match history instead of patching deltas, which is what makes editing a
  score or deleting a match correct with no extra bookkeeping. Read the comment before making it incremental.
- `courts.ts` — a session's courts are `{ id, label }` objects (`sessions.courtLabels`, JSONB). The `id` is stable,
  so renaming a court mid-match (`PATCH /sessions/:id/courts/:courtId`) never orphans the match on it; occupancy is
  always computed live from the `ongoing` matches (`isCourtOccupied`, by `courtId`), never cached.
  `normalizeCourts` also upgrades old plain-string rows; every route returns sessions through `presentSession`.
- `auth.ts`, `playerAuth.ts`, `passwords.ts` — tokens and password hashing (Web Crypto, so every function is async).
- `rating.ts` / `ratingIntegration.ts` — the rating engine (pure) and its database glue.
- `accountStats.ts` — cross-session numbers for an account: overall stats, partner and head-to-head stats, all-time
  and monthly ranking (months are Philippine time, UTC+8 — `clubMonthStart`), session history and per-session detail.
- `live.ts`, `accountColumns.ts` — see "Staying inside the free plans" above.
- `bestieRival.ts` — pure Bestie / Rival picks (3+ games; Bestie 50%+ together, Rival under 50% against), used
  by the browser and by the public profile route.

## Ratings and ranks

Registered accounts have a hidden Elo/Glicko-style rating (`accounts.mmr` + `ratingDeviation`) plus season points.
The client only ever sees the derived **tier** — Fledgling, Rally, Smash, Ace, Champion, Legend, with divisions I–III
on the middle four — never the raw number (`publicRatingView`). A tier is "provisional" until
`PROVISIONAL_GAMES_THRESHOLD` rated games or while the rating is uncertain. Rank is capped by the host-approved
session level so nobody can sandbag a low level to climb (`LEVEL_MMR_CAP`, with a catch-up bonus from
`LEVEL_MMR_TARGET`). Guests are never rated; they count as opponents and partners at a level-based rating
(`GUEST_LEVEL_MMR`).

- `rateCompletedMatch` runs when a match **first** completes. Correcting the score later goes through
  `rerateMatchAfterEdit`: it takes the old effect back and rates again, but **only if this is still the latest rated
  match of every account in it** (all or nothing). Otherwise no rating moves and the route returns those names as
  `rankKeptFor`, which the History tab shows. Both are wrapped in try/catch at the call site: a rating bug must never
  stop a host recording a score.
- `rollbackMatchRating` runs when a match is deleted. It is skipped when the account has since played a newer rated
  match (undoing it safely would need a full replay), and the `rating_history` rows are cleared either way —
  they reference the match, so the delete would fail on the foreign key otherwise (account deletion clears them
  too).
- The tier thresholds are mirrored in `src/api.ts` (`TIER_ORDER`, `rankScore`, `TIER_BADGE_IMAGE`) — keep the two in
  step. `rating.ts` mentions a design document, `docs/rating-system-design.md`, that is not in the repo.

## Data model notes

- `matches.team1` / `team2` are JSONB arrays of two player ids (no join table — never more than 2 per team). This
  holds for `suggested` and `queued` rows too.
- `matches.courtLabel` is `""` (not null) until a match goes on a court; `matches.courtId` is null until then.
  `courtLabel` is a frozen snapshot for History — show a live court's name through `liveCourtLabel` in `src/api.ts`.
- Per-session stats (`wins`, `losses`, `pointsFor`, `pointsAgainst`, `currentStreak`, `gamesPlayed`,
  `lastMatchEndedAt`) are stored on `players` but only ever written by `recomputeSessionStats`.
- A profile picture is a `data:` URL on the **account**, set once in the Account tab (`src/imageUpload.ts` shrinks
  it first). It is deliberately left out of the bulk roster list that every device polls; `<img>` tags use
  `GET /api/players/:id/picture` or `/api/accounts/:id/picture` with `pictureUpdatedAt` as a cache-buster
  (`playerPictureUrl` / `accountPictureUrl` in `src/api.ts`; always the account address, so a phone keeps a photo it
  already has from one session to the next). **With no picture, every avatar shows the name's
  initials** (`initialsOf` in `src/initials.ts`) on the `.avatar` circle — `AccountAvatar`, the session `Avatar` in
  `ParticipantSession.tsx`, `RankAvatar` (both Ranking tabs) and the shared results image (`shareImage.ts`). Level
  icons are only used as level markers (roster, queue names, the "My level" row), never as a stand-in picture.
- Lookups by session, account and match have indexes (declared at the end of each table in `db/schema.ts`). The code
  works without them, only slower, so index changes don't have the "column first" ordering problem.
- Usernames can change once every 30 days (`accounts.usernameChangedAt`).
- `sessions.joinCode` is nullable text: set only for a private session (see "Private sessions" above).
- `sessions.matchStyle` is text, `NOT NULL DEFAULT 'level'`; read it through `normalizeMatchStyle` (server) or
  `styleOf` (browser), which turn anything unknown into `"level"`.

## Frontend map

- `src/pages/` — `Home`, `HostLogin`, `HostSessions`, `HostSession` (tabs Players, Courts/Live, Queue, Ranking,
  History, Settings), `ParticipantSessions`, `ParticipantJoin`, `ParticipantSession` (tabs Home, Queue, Ranking,
  History, Me), `Login`, `Register` (needs the QR token), `PlayerHome` (the account area at `/me`: Stats, Rank,
  Ranking, History, Account), `PlayerProfile`, `PartnerStatsPage`. The Stats tab's partner section leads with
  **Bestie** (best win % *with* a partner, and only at 50% or more) and **Rival** (worst win % *against* an
  opponent, and only under 50%), each counting only players with 3+ games — with nobody qualifying the card says
  so. The rules (`pickBestie` / `pickRival` / `MIN_GAMES_FOR_BESTIE_OR_RIVAL` / `BESTIE_RIVAL_WIN_PCT`) live in the pure
  `worker/lib/bestieRival.ts`, shared by both sides: the browser picks your own from `/api/me/partner-stats`, and
  `GET /api/accounts/:id/profile` sends another player's two picks (`bestie`, `rival`, or `null`) for
  `PlayerProfile` — only those two, never their full partner / head-to-head lists, which stay private. The full
  win-rate-by-partner list lives on `PartnerStatsPage` ("Show all"). The two session pages are large single files with
  their tab components inside; some tab code (Ranking, History) exists as near-identical copies in both, so check
  the other file when you change one.
- `src/ui/` — shared pieces: `Icon` (the one inline-SVG icon set — no icon package), `BottomNav`, `SessionHeader`,
  `StatTiles` (+ `StatStrip`, the one-line version) + `CountUp`, `CourtParts`, `NextUp`, `QueueParts`, `RankRows`,
  `HistoryParts`, `SessionRow` (+ `sessionListSub`, its "Dec 3 · 14 players" line), `Skeleton`, `Segmented`,
  `Fold`, and `live.ts` (pure helpers such as `eligiblePoolFor`, `courtSlots`, `myQueuedMatch`).
- **UI patterns to reuse rather than re-invent:**
  - `Segmented` is the one "pick one of these" switch (status, playing mode, All / My matches, All time / By
    month, the roster filters, Select my name / Request to join). Don't make pairs of `btn` / `btn primary`.
  - `Fold` is a section that opens when tapped, for tools that are rarely needed (the host's Suggested matches and
    custom match builder, the Account tab's username / password / delete forms).
  - `src/dates.ts` (`formatDate`, `formatDateLong`, `formatTime`, `formatDateTime`) is the one date format; don't
    call `toLocaleDateString()` / `toLocaleString()` directly.
  - History cards colour the score box by the viewer's result (`.hist.won` / `.hist.lost`); ranking rows take
    `winPct: null` for someone with no games ("—").
  - Ranking rows (`RankRow` / `RankLegend` in `src/ui/RankRows.tsx`, used by all three Ranking tabs) are compact cards on
    a phone and lined-up table columns from 768px up (games, W–L, win bar, win %, average difference). Awards, podium and
    list always share the page's full width. The columns are CSS only ("Ranking on wide screens" in `styles.css`), so
    a new column means one element in the row, one in the legend, and one more track in that grid.
  - A session's order and podium come from `rankSession` in `worker/lib/sessionRank.ts`, used by both session Ranking
    tabs, the results image, the "Top match" tag and players' session history. The podium needs **more than half of the
    most games anyone played** (7 → 4, 8 → 5); anyone under that follows from 4th in the usual order (win % first).
    A place stays empty if too few qualify, so list ranks start at `podium.length + 1`, not always 4. The account
    Ranking tab is ordered by rating and has no minimum.
  - Podium places show the average point difference with `PodiumDiff` (`src/ui/RankRows.tsx`), formatted like the rows
    below it; `drawPodiumColumn` in `src/shareImage.ts` draws the same line. Someone with no games shows none.
  - "On fire" / "Top match" are shown only as small tags (`.match-badge`), not as a coloured border — green borders
    mean "this is you".
- **Screen layouts that were chosen on purpose:** the player's Home puts their own "on court / next match" card first,
  then `StatStrip`, then the courts. The host's Players tab is a compact list (`RosterItem` in `HostSession.tsx`):
  the status pill switches Active ↔ Resting in one tap, tapping the row opens status, level, mode, reset password and
  Remove (which asks first). The host's court card has one big button, End match; Edit players and Remove match
  are behind its "•••" so nothing red sits beside the button used all night. The host's Queue tab is: one line of
  settings ("Auto queue on · Same level", `QueueSettings`; the two cards open with Change, and start open in a session
  that hasn't begun), the queue, waiting players, then "Add a match" with Suggested matches (open by default only when Auto queue is off) and the custom builder folded. Host
  Settings shows the join QR before the registration QR. `GET /api/sessions` includes each session's approved
  `playerCount` for the session lists.
- Top level of `src/` — `api.ts` (typed client and shared types; adds the auth headers and throws
  `ApiError(server message)`), `dates.ts`, `dialogs.tsx`, `loading.tsx`, `shareImage.ts` (draws the shareable results PNG on a
  canvas), `overallRecord.tsx`, `partnerStats.tsx`, `accountAvatar.tsx`, `rankAvatar.tsx`, `imageUpload.ts`.
- **Failed taps and lost signal:** wrap anything the person asked for in `tryAction` (`src/ui/tryAction.ts`), which
  says plainly when it didn't go through. A request that never reached the server throws `ApiError` with status 0
  (`NO_CONNECTION_MESSAGE`); the session pages keep the last data on screen and show `ConnectionNotice` until a
  refresh works. Scores typed on a court card are kept per match in `sessionStorage` (`src/ui/scoreDrafts.ts`).
- **The installed app** (added to the Home Screen from Chrome) has no refresh or back button, stays open for days and
  gets frozen in the background, so:
  - *Every request ends.* `request()` in `src/api.ts` gives up after 12 s (reads) or 15 s (changes, limits in
    `src/connection.ts`); without a limit a dead connection left buttons on "Saving…" for minutes. A change that got
    no answer may still have been made, so its message says to check first, and it is never repeated by itself.
  - *Page loads try again by themselves* (`keepTrying`) while that page is open, with a small "No connection. Trying
    again…" at the bottom. Anything that polls on its own schedule must pass `once` (as `getLive` does) or skip a
    round while it is still asking (as `PendingWatcher` does).
  - *Coming back asks straight away:* `useLiveSession` drops a check that was on its way and sends a new one, also
    after a change, so nothing waits behind a stuck request.
  - *Back gesture* (`src/ui/backGesture.ts`): back closes an open message box and stays on the page (`useCloseOnBack` —
    use it in anything drawn with `.modal-overlay`), then returns to the session's first tab (`useTabBack`), then leaves.
  - *New versions:* `src/freshVersion.ts` reloads the page when someone returns after 30 s or more and a newer version is
    live, but never once they have touched the screen, with a message box open or with text in a form. The small
    script in `index.html` reloads once if a saved old page asks for files that no longer exist.
- **Dialogs:** use `alertDialog` / `confirmDialog` / `promptDialog` from `src/dialogs.tsx` (awaited, themed,
  rendered by `DialogHost` in `App.tsx`) — never the browser's `alert` / `confirm` / `prompt`.
- **Loading:** `Loading` and the `Skeleton` screens, which keep the real cards' sizes so nothing jumps.
- **Styling:** one stylesheet, `src/styles.css`, driven by CSS variables in `:root` (dark navy with a bright green
  accent; `--accent`, `--bg`, `--panel`, `--muted`, `--bad` …). Phone first: `.screen` is at most 560 px wide, with
  tablet and desktop rules from 768 px up, touch targets of 44–48 px, and `prefers-reduced-motion` honoured. Level
  mascots are the egg-to-chicken emoji (`LEVEL_ICON`: E egg, D hatchling, C chick, B chicken, A roast); controls,
  tabs and arrows use `Icon`, not emoji. The Home screen's mascot logo is `src/assets/logo.webp` (transparent
  background, sized by `.home-logo` from the screen's height so Home never needs to scroll on a phone). The app icon,
  browser icon, notification badge and link-preview picture in `public/` all come from one picture the owner supplied
  (the mascot in its ring, a rounded green tile, a white one-colour head): `icon-192/512` and `favicon` are the tile as drawn;
  `icon-maskable-512` and `apple-touch-icon` have the same picture on green to the edges, because phones cut those into
  their own shape. Phones cache icons, so raise the
  `?v=` in `index.html`, `manifest.webmanifest` and `sw.js` when one changes.
- **QR codes** are drawn by the app itself (`src/qr.ts`, `src/ui/QrCode.tsx`); no link or sign-up code leaves the browser.
- **Link previews:** `/` and `/join/*` go through the Worker first (`run_worker_first` in `wrangler.jsonc`). For chat apps'
  preview readers only, `worker/lib/linkPreview.ts` fills the `og:` tags of `index.html` with the picture's full address
  and the session's name — never a private session's.

## Testing and checking your work

- There is **no test runner installed** (no `npm test`). `worker/lib/rating.test.ts`, `matchmaking.test.ts`,
  `autoqueue.test.ts`, `editMatch.test.ts`, `score.test.ts`, `alerts.test.ts`, `push.test.ts` and `linkPreview.test.ts` are written against vitest-style `describe` / `it` / `expect` and are excluded from the
  Worker type-check. They call the pure functions with fixed inputs and clocks, so they run as-is once a runner is
  added — or, where installing isn't possible, with a tiny stand-in that provides those three functions. If you add
  vitest, update `package-lock.json` too (see above).
- Two tests in `rating.test.ts` fail and have for a while: they expect older rating constants (a layoff reaching the
  maximum uncertainty, and a margin bonus above its cap). Nobody has decided whether the test or the constant is right.
- Before pushing, run `npm run build`, or at least `tsc -b` and `npm run typecheck:worker`. The Cloudflare build on
  a pushed branch is the same check.
- Anything that changes who plays whom (`autoqueue.ts`, `queue.ts`, the assign / custom / reorder routes) deserves
  a simulation over many random sessions, not just a few hand-picked ones — most of that code's bugs were
  interactions, not single cases.

## Known simplifications (intentional)

- **No per-guest identity check.** Anyone who knows a guest's player id can act as them, and `PATCH /api/players/:id`
  lets anyone change a player's status, mode or preferred partner without a token. Fine for a casual club session;
  revisit before using this for anything with stakes.
- **No in-app QR scanner.** Joining a session is by URL (`/join/:id`) and registering is by a QR code the host shows;
  players scan them with the phone's camera.
- **Phone alerts depend on the host's page being open** (see "Phone alerts"). With the app open, players also get the
  in-app popup and a vibration.
- **No realtime sync:** devices check every 4–5 seconds, which is plenty for courtside use. Swap in Postgres
  LISTEN/NOTIFY or a realtime provider if that changes.
- **An old score correction doesn't move ranks** once one of its players has played a newer rated match (see
  Ratings); the session stats are always corrected.
- **The Auto queue's look-ahead is a best-effort forecast** (see above), not a promise about who plays when.

## Conventions

- Worker code imports from `db/` and between `worker/lib/` modules with plain extensionless relative paths
  (`../../db`, `./matchmaking`) — esbuild bundles it, so no `.js` extension is needed.
- Column names in `db/schema.ts` are snake_case strings and TS fields are camelCase; follow that for new columns.
- Levels are the letters `A`–`E` (A best) everywhere in the UI and API. Only `matchmaking.ts` maps them to numbers
  (`LEVEL_SCORE`, private); `autoqueue.ts` has its own small level index for the same purpose.
- `getDb()` (in `db/index.ts`) deliberately passes no `schema` option to `drizzle()`: the app only uses the plain
  query builder (`db.select()` / `.insert()` / `.update()` / `.delete()`), never `db.query.*`.
- When a route's response changes shape, update the matching type in `src/api.ts`.
- Don't change existing behaviour as a side effect of a new feature, and keep guest flows working. New features
  that touch the queue should leave a session with Auto queue **off** behaving exactly as before.
