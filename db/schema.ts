import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  jsonb,
  real,
  serial,
  index,
} from "drizzle-orm/pg-core";

// A registered player's persistent login. Separate from the single shared host
// password -- this is per-player, so each person has their own username/password.
export const accounts = pgTable("accounts", {
  id: serial().primaryKey(),
  username: text().notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  passwordSalt: text("password_salt").notNull(),
  // Self-reported, set once in Account settings (PATCH /api/me/level) and reused
  // to auto-fill "requested level" every time this account requests to join a
  // session from then on -- see POST /sessions/:id/players's account branch.
  level: text().notNull().default("C"), // A-E
  // --- Rating engine (worker/lib/rating.ts) -- all additive, all default to a
  // fresh/unrated starting state so existing accounts need no backfill beyond
  // these defaults. Never written to directly outside worker/lib/ratingIntegration.ts.
  // `mmr`/`ratingDeviation` are the hidden Elo/Glicko-style numbers; the app only
  // ever shows the derived tier (see mmrToTier) and seasonPoints, never these raw
  // values.
  mmr: real().notNull().default(1000), // rating.ts's BASE_MMR
  ratingDeviation: real("rating_deviation").notNull().default(350), // rating.ts's RD_START
  ratedGamesPlayed: integer("rated_games_played").notNull().default(0),
  seasonPoints: integer("season_points").notNull().default(0),
  // Consecutive rated wins across all sessions -- separate from a session's own
  // per-session currentStreak (players.currentStreak), since this one needs to
  // persist across sessions for the Season Points streak bonus.
  currentRatingStreak: integer("current_rating_streak").notNull().default(0),
  // Null until this account's first rated match; used to grow ratingDeviation
  // (lower confidence) the longer an account goes without a rated match.
  lastRatedMatchAt: timestamp("last_rated_match_at"),
  // Self-service photo (PATCH /api/me/picture), stored as a full data: URL
  // (e.g. "data:image/jpeg;base64,..."). Lives on the account -- not on a
  // per-session players row -- so it's set once and then shows in every
  // session this account joins; only registered accounts can have one, guests
  // never do. Deliberately NOT selected by GET /sessions/:id/players -- the
  // bulk roster list every device polls every few seconds -- since that would
  // multiply this payload by every player's photo on every poll tick. It's
  // served on its own instead, by GET /api/players/:id/picture (see
  // worker/index.ts), which is what <img> tags point at.
  profilePicture: text("profile_picture"),
  // Bumped (to the current time) every time profilePicture above changes.
  // Small and cheap enough to include in the bulk roster list (joined in by
  // accountId), unlike the picture itself -- its only job is to give <img>
  // tags a cache-busting query param (?v=...) so a new photo doesn't keep
  // showing the old one from browser cache. See playerPictureUrl in src/api.ts.
  pictureUpdatedAt: timestamp("picture_updated_at"),
  // When this account last changed its username (POST /api/me/change-username),
  // used to enforce "once every 30 days". Null until the first change, so
  // existing accounts can rename right away and need no backfill.
  usernameChangedAt: timestamp("username_changed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const sessions = pgTable("sessions", {
  id: serial().primaryKey(),
  name: text().notNull(),
  status: text("status").notNull().default("active"), // active | ended
  courtCount: integer("court_count").notNull().default(4),
  // Array of { id: string, label: string } -- id is a stable, server-generated
  // identity for the physical court, independent of its display label, so
  // renaming a court (worker/index.ts's PATCH /sessions/:id/courts/:courtId)
  // never breaks the link to a match already in progress on it. (Older rows
  // predating this may still hold plain strings; see src/api.ts for the
  // reading-both-shapes note -- but every write path emits objects only.)
  courtLabels: jsonb("court_labels").notNull().default([]),
  // The host's "Auto queue" switch (Queue tab). Off by default, so every existing
  // session -- and every new one -- behaves exactly as before until the host turns
  // it on. While on, the server plans the next matches by itself and keeps the
  // queue topped up: the rules live in worker/lib/autoqueue.ts, and
  // worker/lib/queue.ts's syncAutoQueue applies them to the database.
  autoQueue: boolean("auto_queue").notNull().default(false),
  // Set only for a PRIVATE session: the secret part of its join link
  // (/join/<id>?code=<joinCode>). Null = an ordinary session, listed for
  // everyone. A private session is left out of every session list, its pages
  // and data need this code (or the host) -- see canSeeSession in
  // worker/index.ts -- and everyone in it joins as a guest. Chosen when the
  // session is created and never changed afterwards. Nullable with no default,
  // so existing sessions simply stay ordinary.
  joinCode: text("join_code"),
  // The session's match style -- how the Auto queue, Regenerate and "Balance
  // match" pick and grade matches: "level" (Same level, the default and the
  // original behaviour), "balanced" (even teams, levels may mix) or "smart".
  // See worker/lib/matchmaking.ts. Plain text like matches.status; anything
  // unknown is read as "level" (normalizeMatchStyle).
  matchStyle: text("match_style").notNull().default("level"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  endedAt: timestamp("ended_at"),
});

export const players = pgTable("players", {
  id: serial().primaryKey(),
  sessionId: integer("session_id").notNull().references(() => sessions.id),
  name: text().notNull(),
  level: text().notNull().default("C"), // A-E
  requestedLevel: text("requested_level"),
  // Starts "inactive" -- a newly-joined/added player isn't pulled into
  // matchmaking suggestions until the host flips them to "active" (see
  // POST /sessions/:id/players in worker/index.ts), since joining doesn't
  // mean they've actually checked in at the venue yet.
  status: text().notNull().default("inactive"), // active | resting | inactive
  playingMode: text("playing_mode").notNull().default("competitive"), // competitive | chill (chill = excluded from ranking)
  approved: boolean().notNull().default(false),
  wins: integer().notNull().default(0),
  losses: integer().notNull().default(0),
  pointsFor: integer("points_for").notNull().default(0),
  pointsAgainst: integer("points_against").notNull().default(0),
  currentStreak: integer("current_streak").notNull().default(0),
  gamesPlayed: integer("games_played").notNull().default(0),
  // Extra games the Auto queue (worker/lib/autoqueue.ts) counts for this player
  // when deciding who has played least, so someone who arrives late or comes back
  // from a break is treated as having played about as much as everyone else
  // instead of jumping the line. 0 for everybody unless the server sets it. It is
  // never shown to players and never counted in their stats -- gamesPlayed above
  // only ever reflects real, finished matches.
  gamesBaseline: integer("games_baseline").notNull().default(0),
  lastMatchEndedAt: timestamp("last_match_ended_at"),
  // Another player's id, same session. Self-service (a participant sets their own).
  // No DB foreign key, to keep a self-referencing column simple -- validated in the
  // API layer instead (must be an approved player in the same session).
  preferredPartnerId: integer("preferred_partner_id"),
  // Set when this player row belongs to a registered account rather than a guest.
  // Guests (today's flow) leave this null, unchanged. Also what gates the
  // profile-picture feature -- see accounts.profilePicture above -- since the
  // picture itself lives on the account, not here.
  accountId: integer("account_id").references(() => accounts.id),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  // So "everyone in this session" and "every session of this account" are looked up
  // directly instead of reading the whole table each time.
  index("players_session_id_idx").on(t.sessionId),
  index("players_account_id_idx").on(t.accountId),
]);

export const matches = pgTable("matches", {
  id: serial().primaryKey(),
  sessionId: integer("session_id").notNull().references(() => sessions.id),
  // Display-name snapshot: whatever the court was called at the moment this
  // match became ongoing (or "" if it never has been -- suggested/queued).
  // Frozen from then on, which is exactly right for history ("what was this
  // called when it was played"), but NOT what live occupancy should match
  // against -- see courtId below.
  courtLabel: text("court_label").notNull(),
  // Stable court identity (worker/lib/courts.ts's Court.id), independent of
  // the label above, so renaming a court mid-match (PATCH
  // /sessions/:id/courts/:courtId) can't orphan an in-progress match from the
  // physical court it's actually on. Null while suggested/queued (no court
  // yet) and for any match that was already ongoing before this column
  // existed -- worker/lib/courts.ts's isCourtOccupied() falls back to
  // matching courtLabel for that one-time transitional case.
  courtId: text("court_id"),
  team1: jsonb("team1").notNull(), // [playerId, playerId]
  team2: jsonb("team2").notNull(),
  status: text().notNull().default("ongoing"), // ongoing | queued | completed | suggested
  score1: integer("score1"),
  score2: integer("score2"),
  startedAt: timestamp("started_at").defaultNow().notNull(),
  endedAt: timestamp("ended_at"),
  // Only meaningful while status is "queued" -- position in the actual queue (0 = front).
  queuePosition: integer("queue_position"),
  // True for a match the Auto queue planned by itself (worker/lib/queue.ts's
  // syncAutoQueue); false for one the host picked or built by hand. Only the Auto
  // queue may drop or replace an auto match -- a hand-built one is never touched.
  // Left as it is if the host switches Auto off, so the planned matches simply stay
  // in the queue like any other.
  auto: boolean("auto").notNull().default(false),
}, (t) => [
  index("matches_session_id_idx").on(t.sessionId),
  index("matches_ended_at_idx").on(t.endedAt),
]);

// One row per account per rated match -- an audit trail for the rating engine
// (worker/lib/rating.ts via worker/lib/ratingIntegration.ts), and the raw data
// a future "rating over time" chart would read. Purely additive: nothing reads
// this table today except (eventually) such a chart; the live app's behavior
// doesn't depend on it existing.
export const ratingHistory = pgTable("rating_history", {
  id: serial().primaryKey(),
  accountId: integer("account_id").notNull().references(() => accounts.id),
  matchId: integer("match_id").notNull().references(() => matches.id),
  previousMmr: real("previous_mmr").notNull(),
  newMmr: real("new_mmr").notNull(),
  mmrChange: real("mmr_change").notNull(),
  previousRatingDeviation: real("previous_rating_deviation").notNull(),
  newRatingDeviation: real("new_rating_deviation").notNull(),
  previousSeasonPoints: integer("previous_season_points").notNull(),
  newSeasonPoints: integer("new_season_points").notNull(),
  seasonPointsChange: integer("season_points_change").notNull(),
  won: boolean().notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("rating_history_account_id_idx").on(t.accountId),
  index("rating_history_match_id_idx").on(t.matchId),
]);

// Phone alerts ("You're up on Court 2") -- worker/lib/pushAlerts.ts. Unlike a new column,
// these tables may be missing: the alerts then stay switched off and nothing else notices.
//
// The app's own key pair for sending alerts: one row, made by the app itself. Phones sign
// up with this exact key, so deleting it makes everyone turn alerts on again.
export const pushKeys = pgTable("push_keys", {
  id: integer().primaryKey(),
  publicKey: text("public_key").notNull(),
  privateKey: text("private_key").notNull(),
});

// One row per phone (browser) with alerts on: its push address and the player it follows.
// Removing the player or the session removes it too (cascade).
export const pushSubscriptions = pgTable("push_subscriptions", {
  endpoint: text().primaryKey(),
  p256dh: text().notNull(),
  auth: text().notNull(),
  playerId: integer("player_id").notNull().references(() => players.id, { onDelete: "cascade" }),
  // The last thing announced to this phone ("court:123"), so nothing is announced twice.
  lastAlert: text("last_alert"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("push_subscriptions_player_id_idx").on(t.playerId),
]);
