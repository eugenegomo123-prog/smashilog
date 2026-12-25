import { Hono, type Context } from "hono";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { getDb, type Db } from "../db";
import { accounts, matches, players, ratingHistory, sessions } from "../db/schema";
import { createHostToken, requireHost } from "./lib/auth";
import { createPlayerToken, createRegistrationToken, requirePlayer, verifyRegistrationToken } from "./lib/playerAuth";
import {
  computeAllTimeRanking,
  computeMonthRanking,
  computeOverallStats,
  computePartnerStats,
  computeSessionDetail,
  computeSessionHistory,
  rankAccounts,
} from "./lib/accountStats";
import { hashPassword, verifyPassword } from "./lib/passwords";
import { pickBestie, pickRival, slimRecord } from "./lib/bestieRival";
import { normalizeMatchStyle } from "./lib/matchmaking";
import { planPlayerSwap } from "./lib/editMatch";
import { parseScore } from "./lib/score";
import { sessionVersion } from "./lib/live";
import { fillPreview, isPreviewReader } from "./lib/linkPreview";
import { ACCOUNT_COLUMNS } from "./lib/accountColumns";
import { deletePushSubscription, loadPushKeys, savePushSubscription, sendSessionAlerts } from "./lib/pushAlerts";
import { isPushService } from "./lib/push";
import type { AlertMatch } from "./lib/alerts";
import { regenerateQueue } from "./lib/regenerate";
import {
  autoQueueIsOn,
  fillOpenCourtsFromQueue,
  makeRoomForManualMatch,
  manualMatchLimits,
  syncAutoQueue,
  syncAutoQueueQuietly,
  MAX_QUEUE_LENGTH,
} from "./lib/queue";
import { recomputeSessionStats } from "./lib/stats";
import {
  rateCompletedMatch,
  rerateMatchAfterEdit,
  rollbackMatchRating,
  publicRatingView,
  ratingHistoryView,
} from "./lib/ratingIntegration";
import { normalizeCourts, resizeCourts, type Court } from "./lib/courts";

// A session row as read from the DB, with courtLabels normalized to the
// current { id, label } shape -- see worker/lib/courts.ts. Every response
// that includes a session goes through this rather than returning the raw
// row, so the client never has to deal with an older session's legacy
// plain-string court list.
//
// Private sessions: `isPrivate` tells the app whether it is one, and the
// secret `joinCode` itself is only sent to the host (withJoinCode), who needs
// it for the share link -- everyone else gets null.
function presentSession<T extends { courtLabels: unknown; joinCode: string | null }>(
  session: T,
  opts: { withJoinCode?: boolean } = {},
) {
  const { joinCode, ...rest } = session;
  return {
    ...rest,
    courtLabels: normalizeCourts(session.courtLabels) as Court[],
    isPrivate: joinCode != null,
    joinCode: opts.withJoinCode ? joinCode : null,
  };
}

// A private session (joinCode set) is only for people who have its link: the
// app sends the code it was opened with as the x-session-code header (see
// sessionCode in src/api.ts). The host always gets in. Everyone else is told
// "Not found", exactly like for a session that doesn't exist, so a private
// session can't be found by trying session numbers.
async function canSeeSession(req: Request, env: Bindings, session: { joinCode: string | null }): Promise<boolean> {
  if (session.joinCode == null) return true;
  if (req.headers.get("x-session-code") === session.joinCode) return true;
  return requireHost(req, hostSecret(env));
}

// The secret part of a private session's link: 10 characters from an alphabet
// without look-alikes (no 0/o, 1/l/i), about 49 bits -- far too many to guess.
function newJoinCode(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

// Bindings available on `c.env`, set in wrangler.jsonc / as Worker secrets.
// `ASSETS` is the binding for the static frontend build (see wrangler.jsonc "assets").
type Bindings = {
  DATABASE_URL: string;
  HOST_PASSWORD?: string;
  PLAYER_AUTH_SECRET?: string;
  ASSETS: Fetcher;
};

const LEVELS = ["A", "B", "C", "D", "E"];
const STATUSES = ["active", "resting", "inactive"];
const PLAYING_MODES = ["competitive", "chill"];

const app = new Hono<{ Bindings: Bindings }>();

// Without this, an unexpected error (a bad database query, a missing column,
// etc.) falls through to Hono's default handler, which returns a bare 500
// with no body -- the client then just shows "Request failed (500)" with no
// way to tell what actually broke. This surfaces the real error message
// instead, and logs it server-side too (visible in `wrangler tail` /
// the Cloudflare dashboard's Logs tab) for anything this doesn't catch.
app.onError((err, c) => {
  console.error(err);
  return c.json({ error: err instanceof Error ? err.message : "Internal server error" }, 500);
});

function hostSecret(env: Bindings): string {
  return env.HOST_PASSWORD || "queuemaster";
}

// Unlike hostSecret, this has no guessable fallback -- a forged registration token
// would let someone create accounts without ever scanning a real host's QR code,
// so these endpoints refuse to run until a real secret is set.
function playerAuthSecret(env: Bindings): string | null {
  return env.PLAYER_AUTH_SECRET || null;
}

// POST /api/host-auth
app.post("/api/host-auth", async (c) => {
  const body = await c.req.json().catch(() => ({ password: "" }));
  const expected = hostSecret(c.env);
  if (body.password !== expected) {
    return c.json({ error: "Incorrect password" }, 401);
  }
  return c.json({ token: await createHostToken(expected) });
});

// GET /api/auth-check -- "are the sign-ins this browser is holding still good?"
// The browser keeps a host token (lasts 12 hours) and a player token (30 days)
// in its storage. Once one of them runs out -- or the secret behind it changes,
// or the account is deleted -- every request that needs it answers 401, yet the
// page still believes you are signed in and never shows the login screen. This
// lets the app ask, then throw the dead one away (see dropExpiredLogins in
// src/api.ts). Each answer is true (still good), false (no longer good) or
// null (that token wasn't sent, or can't be judged). Never an error for a bad
// token: that is exactly the case this exists to report.
app.get("/api/auth-check", async (c) => {
  c.header("Cache-Control", "no-store");

  const sentHost = !!c.req.header("x-host-token");
  const host = sentHost ? await requireHost(c.req.raw, hostSecret(c.env)) : null;

  let player: boolean | null = null;
  const secret = playerAuthSecret(c.env);
  if (c.req.header("x-player-token") && secret) {
    const accountId = await requirePlayer(c.req.raw, secret);
    if (!accountId) {
      player = false;
    } else {
      // A correctly signed token for an account that has since been deleted is
      // just as useless.
      const db = getDb(c.env.DATABASE_URL);
      const [row] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.id, accountId));
      player = !!row;
    }
  }

  return c.json({ host, player });
});

// POST /api/register -- create a player account. Requires a valid registration
// token, proving it came from a host's QR code.
app.post("/api/register", async (c) => {
  const db = getDb(c.env.DATABASE_URL);
  const secret = playerAuthSecret(c.env);
  if (!secret) return c.json({ error: "Player accounts aren't set up yet on this server." }, 500);

  const body = await c.req.json().catch(() => ({}));
  const token = String(body.token || "");
  const username = String(body.username || "").trim();
  const password = String(body.password || "");

  if (!(await verifyRegistrationToken(token, secret))) {
    return c.json(
      { error: "This registration link is invalid or has expired -- ask your host for a new QR code." },
      400,
    );
  }
  if (username.length < 3 || username.length > 30) {
    return c.json({ error: "Username must be 3-30 characters" }, 400);
  }
  if (password.length < 6) {
    return c.json({ error: "Password must be at least 6 characters" }, 400);
  }

  const [existing] = await db.select(ACCOUNT_COLUMNS).from(accounts).where(eq(accounts.username, username));
  if (existing) {
    return c.json({ error: "That username is already taken" }, 400);
  }

  const { hash, salt } = await hashPassword(password);
  const [created] = await db
    .insert(accounts)
    .values({ username, passwordHash: hash, passwordSalt: salt })
    .returning();

  const playerToken = await createPlayerToken(created.id, secret);
  return c.json({ token: playerToken, username: created.username }, 201);
});

// POST /api/login
app.post("/api/login", async (c) => {
  const db = getDb(c.env.DATABASE_URL);
  const secret = playerAuthSecret(c.env);
  if (!secret) return c.json({ error: "Player accounts aren't set up yet on this server." }, 500);

  const body = await c.req.json().catch(() => ({}));
  const username = String(body.username || "").trim();
  const password = String(body.password || "");

  const [account] = await db.select(ACCOUNT_COLUMNS).from(accounts).where(eq(accounts.username, username));
  if (!account || !(await verifyPassword(password, account.passwordHash, account.passwordSalt))) {
    return c.json({ error: "Incorrect username or password" }, 401);
  }

  const playerToken = await createPlayerToken(account.id, secret);
  return c.json({ token: playerToken, username: account.username });
});

// GET /api/me -- basic account info, plus whether this account currently has an
// active-session participation (for "Return to session" on the player's home page).
app.get("/api/me", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const [account] = await db.select(ACCOUNT_COLUMNS).from(accounts).where(eq(accounts.id, accountId));
  if (!account) return c.text("Not found", 404);

  const myRows = await db.select().from(players).where(eq(players.accountId, accountId));
  let activeParticipation: { sessionId: number; sessionName: string; approved: boolean } | null = null;
  if (myRows.length > 0) {
    const sessionIds = [...new Set(myRows.map((p) => p.sessionId))];
    const mySessions = await db.select().from(sessions).where(inArray(sessions.id, sessionIds));
    const activeSession = mySessions.find((s) => s.status === "active");
    if (activeSession) {
      const myRow = myRows.find((p) => p.sessionId === activeSession.id)!;
      activeParticipation = { sessionId: activeSession.id, sessionName: activeSession.name, approved: myRow.approved };
    }
  }

  return c.json({
    username: account.username,
    level: account.level,
    activeParticipation,
    // Lets the client build its own picture URL (see accountPictureUrl in
    // src/api.ts) for the Account tab's own preview, without a separate
    // round trip -- this is the one place the client needs to know its own
    // account id at all.
    accountId: account.id,
    pictureUpdatedAt: account.pictureUpdatedAt,
    // When the username can next be changed (null = right now) -- see
    // POST /api/me/change-username.
    usernameNextChangeAt: nextUsernameChangeAt(account),
  });
});

// PATCH /api/me/level -- update this account's self-reported level, used to
// auto-fill "requested level" the next time this account requests to join a
// session (see POST /sessions/:id/players below). Doesn't touch any session
// this account has already joined -- a player row's own `level` only changes
// when the host approves a (new) request or edits it directly.
app.patch("/api/me/level", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const body = await c.req.json().catch(() => ({}));
  if (!LEVELS.includes(body.level)) return c.json({ error: "Invalid level" }, 400);

  const db = getDb(c.env.DATABASE_URL);
  const [updated] = await db
    .update(accounts)
    .set({ level: body.level })
    .where(eq(accounts.id, accountId))
    .returning({ level: accounts.level });
  if (!updated) return c.text("Not found", 404);
  return c.json({ level: updated.level });
});

// PATCH /api/me/picture -- set or remove this account's profile picture.
// Lives on the account (not a session's players row) so it's set once and
// then shows everywhere this account plays -- see accounts.profilePicture in
// db/schema.ts. Only a registered account can have a picture at all; there's
// nowhere for a guest to even call this from, since it has no player row to
// act through -- it's reached from "me" (the player token), not a player id.
app.patch("/api/me/picture", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const body = await c.req.json().catch(() => ({}));

  const updates: { profilePicture: string | null; pictureUpdatedAt: Date } = {
    profilePicture: null,
    pictureUpdatedAt: new Date(),
  };
  if (typeof body.profilePicture === "string") {
    // Client-side upload already resizes/compresses to a small square JPEG
    // before this ever gets sent -- this length cap (roughly 450KB of raw
    // image bytes once base64's ~33% overhead is backed out) is just a
    // server-side backstop against a buggy or bypassed client, not the
    // normal path.
    if (!/^data:image\/(png|jpe?g|webp|gif);base64,/.test(body.profilePicture)) {
      return c.json({ error: "Profile picture must be an image" }, 400);
    }
    if (body.profilePicture.length > 600_000) {
      return c.json({ error: "That picture is too large" }, 400);
    }
    updates.profilePicture = body.profilePicture;
  } else if (body.profilePicture !== null) {
    return c.json({ error: "No valid fields" }, 400);
  }

  const db = getDb(c.env.DATABASE_URL);
  const [updated] = await db
    .update(accounts)
    .set(updates)
    .where(eq(accounts.id, accountId))
    .returning({ id: accounts.id });
  if (!updated) return c.text("Not found", 404);
  return c.json({ ok: true });
});

// GET /api/me/stats -- totals across every session this account has ever joined.
app.get("/api/me/stats", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const stats = await computeOverallStats(db, accountId);
  return c.json(stats);
});

// GET /api/me/partner-stats -- win rate by partner, performance by opponent
// level, and head-to-head records. Private to the account holder: the full
// lists are never exposed through the public /api/accounts/:id/profile
// endpoint, since they name everyone this player has partnered or faced. That
// profile only gets the two highlights picked from them -- Bestie and Rival.
app.get("/api/me/partner-stats", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const stats = await computePartnerStats(db, accountId);
  return c.json(stats);
});

// GET /api/me/ranking?scope=all|YYYY-MM -- cross-account leaderboard.
app.get("/api/me/ranking", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const scope = c.req.query("scope") || "all";
  if (scope !== "all" && !/^\d{4}-\d{2}$/.test(scope)) {
    return c.json({ error: 'scope must be "all" or "YYYY-MM"' }, 400);
  }
  const db = getDb(c.env.DATABASE_URL);
  const entries = scope === "all" ? await computeAllTimeRanking(db) : await computeMonthRanking(db, scope);
  return c.json({ scope, entries: rankAccounts(entries) });
});

// GET /api/me/history -- every session this account has played, most recent first.
app.get("/api/me/history", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const history = await computeSessionHistory(db, accountId);
  return c.json(history);
});

// GET /api/me/history/:sessionId -- detail view for one past (or current) session.
app.get("/api/me/history/:sessionId", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const sessionId = Number(c.req.param("sessionId"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const detail = await computeSessionDetail(db, accountId, sessionId);
  if (!detail) return c.text("Not found", 404);
  return c.json(detail);
});

// GET /api/me/joinable-sessions -- active sessions, with a player count and whether
// this account has already requested/joined each one.
app.get("/api/me/joinable-sessions", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  // Private sessions are never offered here: they're joined through their
  // link, as a guest.
  const activeSessions = (await db.select().from(sessions).where(eq(sessions.status, "active"))).filter(
    (s) => s.joinCode == null,
  );
  const myRows = await db.select().from(players).where(eq(players.accountId, accountId));
  const myBySession = new Map(myRows.map((p) => [p.sessionId, p]));

  const counts = await approvedPlayerCounts(db);
  return c.json(
    activeSessions.map((s) => {
      const mine = myBySession.get(s.id);
      return {
        id: s.id,
        name: s.name,
        playerCount: counts.get(s.id) ?? 0,
        alreadyJoined: !!mine,
        approved: mine?.approved ?? false,
      };
    }),
  );
});

// GET /api/me/rating -- this account's visible tier/rank info. Raw MMR and
// rating deviation are intentionally never sent to the client (see
// ratingIntegration.ts's publicRatingView) -- players see a tier, not a number.
app.get("/api/me/rating", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const [account] = await db.select(ACCOUNT_COLUMNS).from(accounts).where(eq(accounts.id, accountId));
  if (!account) return c.text("Not found", 404);
  return c.json(publicRatingView(account));
});

// GET /api/me/rating-history -- this account's tier/rank at each rated match
// over time, for the Rank tab's trend chart. Same "tier, not a number" rule
// as /api/me/rating above -- see ratingHistoryView's doc comment.
app.get("/api/me/rating-history", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const points = await ratingHistoryView(db, accountId);
  return c.json({ points });
});

// GET /api/accounts/:id/profile -- another account's public profile (overall
// stats + rank badge + Bestie and Rival), for the "view a player's profile"
// link on the Ranking tab. The stats and badge are what the leaderboard
// already shows for every account, focused on one person. Bestie and Rival
// (the partner they win most with, the opponent they do worst against, each
// with 3+ games -- see worker/lib/bestieRival.ts) name one other player each:
// only those two picks are sent, never the full partner / head-to-head lists,
// which stay private to the account holder (/api/me/partner-stats).
// Any logged-in player can view any account's profile, not just their own --
// gated by requirePlayer (any valid player token), unlike /api/me/* which is
// always the token's own account.
app.get("/api/accounts/:id/profile", async (c) => {
  const secret = playerAuthSecret(c.env);
  const requesterId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!requesterId) return c.text("Unauthorized", 401);
  const accountId = Number(c.req.param("id"));
  if (!Number.isFinite(accountId)) return c.text("Invalid account id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const [account] = await db.select(ACCOUNT_COLUMNS).from(accounts).where(eq(accounts.id, accountId));
  if (!account) return c.text("Not found", 404);
  const [stats, partnerStats] = await Promise.all([
    computeOverallStats(db, accountId),
    computePartnerStats(db, accountId),
  ]);
  return c.json({
    username: account.username,
    // So the viewer can show this account's picture (see accountPictureUrl
    // in src/api.ts) -- the image itself never comes through here, same
    // reasoning as everywhere else in this app.
    pictureUpdatedAt: account.pictureUpdatedAt,
    stats,
    rating: publicRatingView(account),
    bestie: slimRecord(pickBestie(partnerStats.partners)),
    rival: slimRecord(pickRival(partnerStats.headToHead)),
  });
});

// POST /api/me/change-password
app.post("/api/me/change-password", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const currentPassword = String(body.currentPassword || "");
  const newPassword = String(body.newPassword || "");
  if (newPassword.length < 6) return c.json({ error: "New password must be at least 6 characters" }, 400);

  const [account] = await db.select(ACCOUNT_COLUMNS).from(accounts).where(eq(accounts.id, accountId));
  if (!account || !(await verifyPassword(currentPassword, account.passwordHash, account.passwordSalt))) {
    return c.json({ error: "Current password is incorrect" }, 401);
  }
  const { hash, salt } = await hashPassword(newPassword);
  await db.update(accounts).set({ passwordHash: hash, passwordSalt: salt }).where(eq(accounts.id, accountId));
  return c.json({ ok: true });
});

// How long an account has to wait between username changes.
const USERNAME_CHANGE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

// The moment this account may change its username again, or null if it can
// right now (never changed it, or the 30 days are already up). Used by both
// the change-username route (to enforce the wait) and GET /api/me (so the
// Account tab can tell the person when they can next change it).
function nextUsernameChangeAt(account: { usernameChangedAt: Date | null }): Date | null {
  if (!account.usernameChangedAt) return null;
  const next = new Date(new Date(account.usernameChangedAt).getTime() + USERNAME_CHANGE_COOLDOWN_MS);
  return next.getTime() > Date.now() ? next : null;
}

// POST /api/me/change-username -- self-service, requires the current password
// (same confirmation as change-password and delete-account). Same rules as
// registering: trimmed, 3-30 characters, and not already taken. Allowed once
// every 30 days.
//
// The new name is also written onto every player row linked to this account
// (players.name is a copy of the username taken when the account joined a
// session), so past sessions, match history and partner stats all show one
// name instead of splitting between the old and the new. Logins aren't
// affected: the login token is tied to the account id, not the username.
app.post("/api/me/change-username", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const currentPassword = String(body.currentPassword || "");
  const newUsername = String(body.newUsername || "").trim();
  if (newUsername.length < 3 || newUsername.length > 30) {
    return c.json({ error: "Username must be 3-30 characters" }, 400);
  }

  const [account] = await db.select(ACCOUNT_COLUMNS).from(accounts).where(eq(accounts.id, accountId));
  if (!account || !(await verifyPassword(currentPassword, account.passwordHash, account.passwordSalt))) {
    return c.json({ error: "Current password is incorrect" }, 401);
  }
  if (newUsername === account.username) {
    return c.json({ error: "That's already your username" }, 400);
  }

  const waitUntil = nextUsernameChangeAt(account);
  if (waitUntil) {
    const days = Math.ceil((waitUntil.getTime() - Date.now()) / (24 * 60 * 60 * 1000));
    return c.json(
      {
        error: `You can only change your username once every 30 days. Try again in ${days} day${days === 1 ? "" : "s"}.`,
      },
      400,
    );
  }

  const [existing] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.username, newUsername));
  if (existing) return c.json({ error: "That username is already taken" }, 400);

  try {
    await db
      .update(accounts)
      .set({ username: newUsername, usernameChangedAt: new Date() })
      .where(eq(accounts.id, accountId));
  } catch (err) {
    // Two people grabbing the same name at the same moment: both pass the
    // check above, but the database's unique rule lets only one through.
    const [clash] = await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.username, newUsername));
    if (clash) return c.json({ error: "That username is already taken" }, 400);
    throw err;
  }
  await db.update(players).set({ name: newUsername }).where(eq(players.accountId, accountId));

  return c.json({ username: newUsername });
});

// POST /api/me/delete-account -- self-service, requires the current password
// (same confirmation as change-password above). This removes the login
// itself, but does NOT delete this account's player rows or past matches --
// doing so would leave holes in other players' match history and session
// stats. Instead their player rows are unlinked (accountId -> null), which
// is exactly how a guest player already behaves: the name and every past
// score stay as a historical record, just no longer tied to a login.
// ratingHistory rows are deleted outright since accountId there is NOT NULL
// (can't be unlinked the same way) and that table is nothing but this
// account's own personal rating-change log.
app.post("/api/me/delete-account", async (c) => {
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const password = String(body.password || "");

  const [account] = await db.select(ACCOUNT_COLUMNS).from(accounts).where(eq(accounts.id, accountId));
  if (!account || !(await verifyPassword(password, account.passwordHash, account.passwordSalt))) {
    return c.json({ error: "Incorrect password" }, 401);
  }

  await db.update(players).set({ accountId: null }).where(eq(players.accountId, accountId));
  await db.delete(ratingHistory).where(eq(ratingHistory.accountId, accountId));
  await db.delete(accounts).where(eq(accounts.id, accountId));

  return c.json({ ok: true });
});

// POST /api/host/registration-token -- host generates a fresh player-registration
// QR token (24h expiry). Not tied to any one session.
app.post("/api/host/registration-token", async (c) => {
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const secret = playerAuthSecret(c.env);
  if (!secret) return c.json({ error: "Player accounts aren't set up yet on this server." }, 500);
  const token = await createRegistrationToken(secret);
  const expiresAt = Number(token.split(".")[0]);
  return c.json({ token, expiresAt });
});

// How many approved players each session has: one small query for all of them at once
// rather than one per session.
async function approvedPlayerCounts(db: Db): Promise<Map<number, number>> {
  const rows = await db
    .select({ sessionId: players.sessionId, players: count() })
    .from(players)
    .where(eq(players.approved, true))
    .groupBy(players.sessionId);
  return new Map(rows.map((r) => [r.sessionId, r.players]));
}

// GET/POST /api/sessions
app.get("/api/sessions", async (c) => {
  const db = getDb(c.env.DATABASE_URL);
  // Private sessions are only listed for the host.
  const isHost = await requireHost(c.req.raw, hostSecret(c.env));
  const all = (await db.select().from(sessions).orderBy(desc(sessions.createdAt))).filter(
    (s) => isHost || s.joinCode == null,
  );
  // How many approved players each session has, for the session lists ("Dec 3
  // · 14 players").
  const counts = await approvedPlayerCounts(db);
  return c.json(all.map((s) => ({ ...presentSession(s, { withJoinCode: isHost }), playerCount: counts.get(s.id) ?? 0 })));
});

app.post("/api/sessions", async (c) => {
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const name = String(body.name || "").trim();
  const courtCount = Math.max(1, Number(body.courtCount) || 4);
  if (!name) return c.json({ error: "Session name is required" }, 400);
  const courtLabels = resizeCourts([], courtCount);
  // "private": true makes a link-only session (see sessions.joinCode).
  const joinCode = body.private === true ? newJoinCode() : null;
  // How matches are picked (Same level / Balanced / Smart -- matchmaking.ts).
  const matchStyle = normalizeMatchStyle(body.matchStyle);
  const [created] = await db
    .insert(sessions)
    .values({ name, courtCount, courtLabels, status: "active", joinCode, matchStyle })
    .returning();
  return c.json(presentSession(created, { withJoinCode: true }), 201);
});

// GET/PATCH/DELETE /api/sessions/:id
app.get("/api/sessions/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const [session] = await db.select().from(sessions).where(eq(sessions.id, id));
  if (!session) return c.text("Not found", 404);
  if (!(await canSeeSession(c.req.raw, c.env, session))) return c.text("Not found", 404);
  const isHost = await requireHost(c.req.raw, hostSecret(c.env));
  return c.json(presentSession(session, { withJoinCode: isHost }));
});

app.patch("/api/sessions/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid session id", 400);
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const updates: Record<string, unknown> = {};
  if (body.status === "ended") {
    updates.status = "ended";
    updates.endedAt = new Date();
  }
  if (body.status === "active") {
    updates.status = "active";
    updates.endedAt = null;
  }
  if (typeof body.name === "string" && body.name.trim()) updates.name = body.name.trim();
  // The Queue tab's Auto switch. Turning it ON also plans the queue right away (see
  // below); turning it OFF changes nothing else -- matches it already planned simply
  // stay in the queue like any other.
  if (typeof body.autoQueue === "boolean") updates.autoQueue = body.autoQueue;
  // The session's match style (Queue tab). Only a real change counts -- see the
  // re-plan below.
  let styleChanged = false;
  if (typeof body.matchStyle === "string") {
    const next = normalizeMatchStyle(body.matchStyle);
    const [current] = await db.select({ matchStyle: sessions.matchStyle }).from(sessions).where(eq(sessions.id, id));
    if (!current) return c.text("Not found", 404);
    updates.matchStyle = next;
    styleChanged = current.matchStyle !== next;
  }
  // Resizing court count preserves every existing court's stable id/label by
  // position (resizeCourts) -- it never rebuilds the array from scratch, so an
  // ongoing match's courtId stays valid across a resize, not just a rename.
  // Court labels themselves are never set in bulk here -- see the dedicated
  // PATCH /sessions/:id/courts/:courtId endpoint below for renaming one court.
  if (body.courtCount !== undefined) {
    const newCount = Number(body.courtCount);
    if (!Number.isInteger(newCount) || newCount < 1 || newCount > 20) {
      return c.json({ error: "Enter a number of courts from 1 to 20." }, 400);
    }
    const [existing] = await db.select().from(sessions).where(eq(sessions.id, id));
    if (!existing) return c.text("Not found", 404);
    updates.courtCount = newCount;
    updates.courtLabels = resizeCourts(normalizeCourts(existing.courtLabels), newCount);
  }
  if (Object.keys(updates).length === 0) return c.json({ error: "No valid fields" }, 400);
  const [updated] = await db.update(sessions).set(updates).where(eq(sessions.id, id)).returning();
  if (!updated) return c.text("Not found", 404);

  // Auto queue: plan / refill right away when it has just been switched on, when the
  // number of courts changed (a new court wants a match), or when a finished session
  // is reopened. A no-op unless the session has Auto queue on and is active. Quiet on
  // purpose -- the change above is already saved and must not turn into an error.
  if (updates.autoQueue === true || updates.courtCount !== undefined || updates.status === "active") {
    await syncAutoQueueQuietly(db, id);
  } else if (styleChanged) {
    // A new match style re-plans the waiting Auto matches the new way (like the
    // Rebuild button); matches the host made by hand stay as they are.
    try {
      await syncAutoQueue(db, id, { rebuild: true });
    } catch (err) {
      console.error("Auto queue error after a match style change (the change itself was saved):", err);
    }
  }
  return c.json(presentSession(updated, { withJoinCode: true }));
});

app.delete("/api/sessions/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid session id", 400);
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  // Any match a registered account played and that got rated left a row in
  // rating_history (worker/lib/ratingIntegration.ts's rateCompletedMatch),
  // which has a NOT NULL foreign key on match_id. Deleting the matches below
  // without clearing these first throws a FK violation and aborts the whole
  // delete -- so any session with at least one rated match could never be
  // deleted. Clear those rows first.
  const sessionMatches = await db.select({ id: matches.id }).from(matches).where(eq(matches.sessionId, id));
  const matchIds = sessionMatches.map((m) => m.id);
  if (matchIds.length > 0) {
    await db.delete(ratingHistory).where(inArray(ratingHistory.matchId, matchIds));
  }
  await db.delete(matches).where(eq(matches.sessionId, id));
  await db.delete(players).where(eq(players.sessionId, id));
  await db.delete(sessions).where(eq(sessions.id, id));
  return c.json({ ok: true });
});

// PATCH /api/sessions/:id/courts/:courtId -- rename a single court by its
// stable id. Only the label changes; the id (and therefore any ongoing
// match's link to this court -- see worker/lib/courts.ts) is untouched, and
// the number of courts never changes here, so this can never duplicate or
// drop a court slot.
app.patch("/api/sessions/:id/courts/:courtId", async (c) => {
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const courtId = c.req.param("courtId");
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const label = typeof body.label === "string" ? body.label.trim() : "";
  if (!label) return c.json({ error: "Court name is required" }, 400);

  const [existing] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!existing) return c.text("Not found", 404);
  const courts = normalizeCourts(existing.courtLabels);
  const found = courts.some((court) => court.id === courtId);
  if (!found) return c.text("Court not found", 404);
  const updatedCourts = courts.map((court) => (court.id === courtId ? { ...court, label } : court));

  const [updated] = await db
    .update(sessions)
    .set({ courtLabels: updatedCourts })
    .where(eq(sessions.id, sessionId))
    .returning();
  return c.json(presentSession(updated, { withJoinCode: true }));
});

// GET/POST /api/sessions/:id/players
// Every players column, plus the owning account's pictureUpdatedAt (joined in
// by accountId, null for a guest) -- this is what the bulk roster list below
// returns. The picture itself (accounts.profilePicture) is deliberately left
// out: it holds a full base64 image, and this route is polled by every
// connected device every few seconds, so including it here would multiply
// that payload by every player's photo on every poll tick. pictureUpdatedAt
// is tiny (just a timestamp) and is all a client needs to build the right
// <img> URL -- see GET /api/players/:id/picture below and playerPictureUrl
// in src/api.ts.
const PLAYER_LIST_COLUMNS = {
  id: players.id,
  sessionId: players.sessionId,
  name: players.name,
  level: players.level,
  requestedLevel: players.requestedLevel,
  status: players.status,
  playingMode: players.playingMode,
  approved: players.approved,
  wins: players.wins,
  losses: players.losses,
  pointsFor: players.pointsFor,
  pointsAgainst: players.pointsAgainst,
  currentStreak: players.currentStreak,
  gamesPlayed: players.gamesPlayed,
  lastMatchEndedAt: players.lastMatchEndedAt,
  preferredPartnerId: players.preferredPartnerId,
  accountId: players.accountId,
  pictureUpdatedAt: accounts.pictureUpdatedAt,
  createdAt: players.createdAt,
};

app.get("/api/sessions/:id/players", async (c) => {
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const [session] = await db.select({ joinCode: sessions.joinCode }).from(sessions).where(eq(sessions.id, sessionId));
  if (session && !(await canSeeSession(c.req.raw, c.env, session))) return c.text("Not found", 404);
  return c.json(await listSessionPlayers(db, sessionId));
});

function listSessionPlayers(db: Db, sessionId: number) {
  return db
    .select(PLAYER_LIST_COLUMNS)
    .from(players)
    .leftJoin(accounts, eq(players.accountId, accounts.id))
    .where(eq(players.sessionId, sessionId));
}

// Shared by both picture routes below -- decodes a stored "data:mime;base64,..."
// URL into a real image Response, 404ing on anything missing or malformed.
// hasVersionParam controls caching: a request with ?v=... (see
// playerPictureUrl/accountPictureUrl in src/api.ts) names an exact version of
// the photo, so it's safe to cache "forever"; a bare request (no ?v=, e.g. a
// fresh account tab preview right after upload) gets a short TTL instead so a
// changed photo shows up again soon without needing a new URL.
function servePictureResponse(dataUrl: string | null | undefined, hasVersionParam: boolean): Response {
  if (!dataUrl) return new Response("Not found", { status: 404 });
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(dataUrl);
  if (!match) return new Response("Not found", { status: 404 });
  const [, mimeType, base64Data] = match;
  const bytes = Uint8Array.from(atob(base64Data), (ch) => ch.charCodeAt(0));
  return new Response(bytes, {
    headers: {
      "Content-Type": mimeType,
      "Cache-Control": hasVersionParam ? "public, max-age=31536000, immutable" : "public, max-age=60",
    },
  });
}

// GET /api/players/:id/picture -- serves a player's photo as a real image
// response (not JSON), decoded from the data: URL stored on their account
// (accounts.profilePicture -- only a registered account can have one; a
// guest player row has no accountId and this just 404s). Public/
// unauthenticated like the rest of this app's reads (see AGENTS.md's "no
// per-player identity check" simplification). ?v=... in the URL (see
// playerPictureUrl in src/api.ts) changes every time the photo does, so this
// can be cached essentially forever under that exact URL.
app.get("/api/players/:id/picture", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid player id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const [player] = await db.select({ accountId: players.accountId }).from(players).where(eq(players.id, id));
  if (!player?.accountId) return c.text("Not found", 404);
  const [account] = await db
    .select({ profilePicture: accounts.profilePicture })
    .from(accounts)
    .where(eq(accounts.id, player.accountId));
  return servePictureResponse(account?.profilePicture, !!c.req.query("v"));
});

// GET /api/accounts/:id/picture -- same idea as GET /api/players/:id/picture
// above, but keyed directly by account id for contexts with no session
// player row in play: the Account tab's own preview, another member's public
// profile (GET /api/accounts/:id/profile), and the cross-session Ranking
// tab. Public/unauthenticated, same as the player-keyed route.
app.get("/api/accounts/:id/picture", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid account id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const [account] = await db.select({ profilePicture: accounts.profilePicture }).from(accounts).where(eq(accounts.id, id));
  return servePictureResponse(account?.profilePicture, !!c.req.query("v"));
});

app.post("/api/sessions/:id/players", async (c) => {
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const [session] = await db.select({ joinCode: sessions.joinCode }).from(sessions).where(eq(sessions.id, sessionId));
  if (!session || !(await canSeeSession(c.req.raw, c.env, session))) return c.text("Not found", 404);
  const body = await c.req.json().catch(() => ({}));
  const isHost = await requireHost(c.req.raw, hostSecret(c.env));
  const requestedLevel = LEVELS.includes(body.requestedLevel) ? body.requestedLevel : "C";

  // Registered-player path: identified by a valid player token *and* no typed name
  // in the body -- that's how the account-based "request to join" call always
  // works. Checked independently of isHost, since the same browser could be
  // logged in as both host and a personal player account.
  // A private session is guests only, so it never takes this path (the app
  // shows the guest join screen there even to a signed-in player).
  const typedName = typeof body.name === "string" ? body.name.trim() : "";
  const secret = playerAuthSecret(c.env);
  const accountId =
    !typedName && secret && session.joinCode == null ? await requirePlayer(c.req.raw, secret) : null;
  if (accountId) {
    const [existingRow] = await db
      .select()
      .from(players)
      .where(and(eq(players.sessionId, sessionId), eq(players.accountId, accountId)));
    if (existingRow) return c.json(existingRow, 200);

    const [account] = await db.select(ACCOUNT_COLUMNS).from(accounts).where(eq(accounts.id, accountId));
    if (!account) return c.json({ error: "Account not found" }, 404);

    // Use the account's own level setting rather than anything posted in the
    // body -- registered players no longer pick a level per-join (see
    // AccountTab in src/pages/PlayerHome.tsx and ParticipantJoin.tsx).
    const accountLevel = LEVELS.includes(account.level) ? account.level : "C";

    const [created] = await db
      .insert(players)
      .values({
        sessionId,
        name: account.username,
        level: "C",
        requestedLevel: accountLevel,
        approved: false,
        // Starts inactive -- joining a session isn't the same as having
        // checked in at the venue. The host flips them to active once
        // they've actually arrived (same status dropdown used everywhere
        // else). See the matching comment on db/schema.ts's players.status.
        status: "inactive",
        accountId,
      })
      .returning();
    return c.json(created, 201);
  }

  // Existing guest / host-adds-player path.
  const name = typedName;
  if (!name) return c.json({ error: "Name is required" }, 400);

  const [created] = await db
    .insert(players)
    .values({
      sessionId,
      name,
      level: isHost ? requestedLevel : "C",
      requestedLevel: isHost ? null : requestedLevel,
      approved: isHost,
      status: "inactive",
    })
    .returning();
  return c.json(created, 201);
});

// GET /api/sessions/:id/my-player -- does the logged-in account already have a
// player row in this session? Used to resume across devices instead of guessing
// from browser storage.
app.get("/api/sessions/:id/my-player", async (c) => {
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const secret = playerAuthSecret(c.env);
  const accountId = secret ? await requirePlayer(c.req.raw, secret) : null;
  if (!accountId) return c.json({ player: null });
  const db = getDb(c.env.DATABASE_URL);
  // Accounts never have a row in a private session (guests only).
  const [session] = await db.select({ joinCode: sessions.joinCode }).from(sessions).where(eq(sessions.id, sessionId));
  if (!session || session.joinCode != null) return c.json({ player: null });
  const [player] = await db
    .select()
    .from(players)
    .where(and(eq(players.sessionId, sessionId), eq(players.accountId, accountId)));
  return c.json({ player: player ?? null });
});

// GET /api/sessions/:id/live?since=<version> -- everything a session page shows
// (session, players, matches) in one request. Each answer carries a `version`; the
// page sends it back as `since`, and when nothing has changed the answer is just
// { unchanged: true } after a single tiny query (see worker/lib/live.ts). The three
// separate routes below/above still exist for the other pages.
app.get("/api/sessions/:id/live", async (c) => {
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  c.header("Cache-Control", "no-store");
  const db = getDb(c.env.DATABASE_URL);
  // Read before the data on purpose: if something changes in between, the page gets
  // the newer data with the older version, and simply asks again next time.
  const current = await sessionVersion(db, sessionId);
  if (!current || !(await canSeeSession(c.req.raw, c.env, current))) return c.text("Not found", 404);
  if (c.req.query("since") === current.version) return c.json({ unchanged: true });

  const [[session], sessionPlayers, allMatches, isHost] = await Promise.all([
    db.select().from(sessions).where(eq(sessions.id, sessionId)),
    listSessionPlayers(db, sessionId),
    db.select().from(matches).where(eq(matches.sessionId, sessionId)),
    requireHost(c.req.raw, hostSecret(c.env)),
  ]);
  if (!session) return c.text("Not found", 404);

  // Phone alerts go out from here: the host's page asks right after every change it
  // makes, and within seconds of anyone else's. In the background, after the answer.
  if (isHost && session.status === "active") {
    const now = { matches: allMatches as AlertMatch[], players: sessionPlayers, courts: normalizeCourts(session.courtLabels) };
    c.executionCtx.waitUntil(
      sendSessionAlerts(db, sessionId, now, new URL(c.req.url).origin).catch((err) =>
        console.error("Phone alerts failed (nothing else is affected):", err),
      ),
    );
  }
  return c.json({
    version: current.version,
    session: presentSession(session, { withJoinCode: isHost }),
    players: sessionPlayers,
    matches: groupMatches(allMatches),
  });
});

// GET /api/push/key -- the key a phone needs to sign up for alerts; null while alerts
// aren't set up (see worker/lib/pushAlerts.ts), and then the app doesn't offer them.
app.get("/api/push/key", async (c) => {
  const keys = await loadPushKeys(getDb(c.env.DATABASE_URL));
  return c.json({ key: keys?.publicKey ?? null });
});

// POST /api/sessions/:id/alerts { playerId, subscription } -- this phone wants alerts for
// this player. Like a player's own status, it isn't tied to a login (guests have none).
app.post("/api/sessions/:id/alerts", async (c) => {
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!session || !(await canSeeSession(c.req.raw, c.env, session))) return c.text("Not found", 404);
  const body = await c.req.json().catch(() => ({}));
  const playerId = Number(body.playerId);
  const endpoint = String(body.subscription?.endpoint ?? "");
  const p256dh = String(body.subscription?.keys?.p256dh ?? "");
  const auth = String(body.subscription?.keys?.auth ?? "");
  // A P-256 public key is 65 bytes (87 characters) and the secret 16 bytes (22).
  if (!isPushService(endpoint) || endpoint.length > 1000 || !/^[\w-]{87}=?$/.test(p256dh) || !/^[\w-]{22}(==)?$/.test(auth)) {
    return c.json({ error: "This browser can't receive alerts." }, 400);
  }
  const [sessionPlayers, allMatches] = await Promise.all([
    db.select({ id: players.id, name: players.name }).from(players).where(eq(players.sessionId, sessionId)),
    db.select().from(matches).where(eq(matches.sessionId, sessionId)),
  ]);
  if (!sessionPlayers.some((p) => p.id === playerId)) return c.json({ error: "Unknown player" }, 400);
  await savePushSubscription(
    db,
    playerId,
    { endpoint, p256dh, auth },
    { matches: allMatches as AlertMatch[], players: sessionPlayers, courts: normalizeCourts(session.courtLabels) },
  );
  return c.json({ ok: true });
});

// POST /api/push/off { endpoint } -- this phone turned alerts off. Only the phone itself
// knows its address.
app.post("/api/push/off", async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (typeof body.endpoint === "string") await deletePushSubscription(getDb(c.env.DATABASE_URL), body.endpoint);
  return c.json({ ok: true });
});

// The four lists every session page works with.
function groupMatches<T extends { status: string; queuePosition: number | null; endedAt: Date | null }>(all: T[]) {
  const ongoing = all.filter((m) => m.status === "ongoing");
  const suggested = all.filter((m) => m.status === "suggested");
  const queued = all
    .filter((m) => m.status === "queued")
    .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0));
  const history = all
    .filter((m) => m.status === "completed")
    .sort((a, b) => new Date(b.endedAt ?? 0).getTime() - new Date(a.endedAt ?? 0).getTime());
  return { ongoing, history, suggested, queued };
}

// GET /api/sessions/:id/matches
app.get("/api/sessions/:id/matches", async (c) => {
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const [session] = await db.select({ joinCode: sessions.joinCode }).from(sessions).where(eq(sessions.id, sessionId));
  if (session && !(await canSeeSession(c.req.raw, c.env, session))) return c.text("Not found", 404);

  const all = await db.select().from(matches).where(eq(matches.sessionId, sessionId));
  return c.json(groupMatches(all));
});

// POST /api/sessions/:id/regenerate -- rebuild the suggested-matches pool. Can be
// called any time; it only ever touches "suggested" rows.
app.post("/api/sessions/:id/regenerate", async (c) => {
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  await regenerateQueue(db, sessionId);
  return c.json({ ok: true });
});

// POST /api/sessions/:id/assign-match -- host moves a suggested match into the actual
// queue (it no longer picks a court directly; the queue fills courts automatically).
app.post("/api/sessions/:id/assign-match", async (c) => {
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const matchId = Number(body.matchId);
  if (!Number.isFinite(matchId)) return c.json({ error: "matchId is required" }, 400);

  const [suggested] = await db.select().from(matches).where(eq(matches.id, matchId));
  if (!suggested || suggested.sessionId !== sessionId || suggested.status !== "suggested") {
    return c.json({ error: "That suggestion is no longer available -- try regenerating." }, 400);
  }

  const allMatches = await db.select().from(matches).where(eq(matches.sessionId, sessionId));
  // With Auto queue on, the matches it planned are not "taken": the one added here goes
  // ahead of them (see queue.ts), so they neither fill the queue nor block players.
  const autoOn = await autoQueueIsOn(db, sessionId);
  const { full, blocked: unavailable } = manualMatchLimits(allMatches, autoOn);
  if (full) {
    return c.json({ error: `Queue is full (max ${MAX_QUEUE_LENGTH}) -- remove or play one first.` }, 400);
  }

  const involved = new Set<number>([...(suggested.team1 as number[]), ...(suggested.team2 as number[])]);
  const sessionPlayers = await db.select().from(players).where(eq(players.sessionId, sessionId));
  const playerMap = new Map(sessionPlayers.map((p) => [p.id, p]));
  for (const pid of involved) {
    const p = playerMap.get(pid);
    if (!p || !p.approved || p.status !== "active") {
      return c.json({ error: "One of these players is no longer active -- try regenerating." }, 400);
    }
    if (unavailable.has(pid)) {
      return c.json({ error: "One of these players is already on a court or queued -- try regenerating." }, 400);
    }
  }

  const position = await makeRoomForManualMatch(db, sessionId, [...involved], autoOn);
  await db
    .update(matches)
    .set({ status: "queued", queuePosition: position })
    .where(eq(matches.id, matchId));

  // Any other suggestion sharing a player with the one just queued is now stale.
  const stale = allMatches.filter(
    (m) =>
      m.status === "suggested" &&
      m.id !== matchId &&
      [...(m.team1 as number[]), ...(m.team2 as number[])].some((pid) => involved.has(pid)),
  );
  for (const m of stale) {
    await db.delete(matches).where(eq(matches.id, m.id));
  }

  await fillOpenCourtsFromQueue(db, sessionId, { replan: true });
  return c.json({ ok: true });
});

// POST /api/sessions/:id/custom-match -- host manually builds both teams and adds
// them to the actual queue (also no court picked here anymore): at the end, or -- with
// Auto queue on -- ahead of the matches it planned, replacing any that share a player.
app.post("/api/sessions/:id/custom-match", async (c) => {
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const team1 = Array.isArray(body.team1) ? body.team1.map(Number) : [];
  const team2 = Array.isArray(body.team2) ? body.team2.map(Number) : [];
  if (team1.length !== 2 || team2.length !== 2) {
    return c.json({ error: "team1 and team2 must each have 2 players" }, 400);
  }
  const allIds = [...team1, ...team2];
  if (new Set(allIds).size !== 4) return c.json({ error: "Pick 4 different players" }, 400);

  const allMatches = await db.select().from(matches).where(eq(matches.sessionId, sessionId));
  // With Auto queue on, the matches it planned are not "taken": the one added here goes
  // ahead of them (see queue.ts), so they neither fill the queue nor block players.
  const autoOn = await autoQueueIsOn(db, sessionId);
  const { full, blocked: unavailable } = manualMatchLimits(allMatches, autoOn);
  if (full) {
    return c.json({ error: `Queue is full (max ${MAX_QUEUE_LENGTH}) -- remove or play one first.` }, 400);
  }

  if (allIds.some((pid) => unavailable.has(pid))) {
    return c.json({ error: "One of these players is already on a court or queued" }, 400);
  }

  const sessionPlayers = await db.select().from(players).where(eq(players.sessionId, sessionId));
  const validIds = new Set(sessionPlayers.filter((p) => p.approved && p.status === "active").map((p) => p.id));
  if (allIds.some((pid) => !validIds.has(pid))) {
    return c.json({ error: "Unknown or inactive player" }, 400);
  }

  // A manually-queued match makes any suggestion sharing these players stale.
  const involved = new Set(allIds);
  const stale = allMatches.filter(
    (m) =>
      m.status === "suggested" &&
      [...(m.team1 as number[]), ...(m.team2 as number[])].some((pid) => involved.has(pid)),
  );
  for (const m of stale) {
    await db.delete(matches).where(eq(matches.id, m.id));
  }

  const position = await makeRoomForManualMatch(db, sessionId, allIds, autoOn);
  const [created] = await db
    .insert(matches)
    .values({ sessionId, courtLabel: "", team1, team2, status: "queued", queuePosition: position })
    .returning();

  await fillOpenCourtsFromQueue(db, sessionId, { replan: true });
  return c.json(created, 201);
});

// POST /api/sessions/:id/queue/reorder -- host reorders the actual queue. Body is the
// full desired order (all currently queued match ids, in the new sequence).
app.post("/api/sessions/:id/queue/reorder", async (c) => {
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const order = Array.isArray(body.order) ? body.order.map(Number) : [];

  const current = await db.select().from(matches).where(eq(matches.sessionId, sessionId));
  const currentQueued = current.filter((m) => m.status === "queued");
  const currentIds = new Set(currentQueued.map((m) => m.id));
  if (order.length !== currentQueued.length || !order.every((id: number) => currentIds.has(id))) {
    return c.json({ error: "Order must include exactly the currently queued matches" }, 400);
  }

  for (let i = 0; i < order.length; i++) {
    await db.update(matches).set({ queuePosition: i }).where(eq(matches.id, order[i]));
  }

  await fillOpenCourtsFromQueue(db, sessionId);
  return c.json({ ok: true });
});

// POST /api/sessions/:id/auto-queue/rebuild -- host's "Rebuild" button. Throws away the
// matches Auto queue planned that are still waiting in the queue and plans them again
// from the situation right now (new levels, a different crowd...). Matches the host
// built or queued by hand are left exactly as they are. Unlike the automatic refills,
// a problem here is reported to the host, since they asked for exactly this.
app.post("/api/sessions/:id/auto-queue/rebuild", async (c) => {
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const sessionId = Number(c.req.param("id"));
  if (!Number.isFinite(sessionId)) return c.text("Invalid session id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const ran = await syncAutoQueue(db, sessionId, { rebuild: true });
  if (!ran) return c.json({ error: "Auto queue is off (or the session has ended) -- switch it on first." }, 400);
  return c.json({ ok: true });
});

// PATCH/DELETE /api/players/:id
app.patch("/api/players/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid player id", 400);
  const db = getDb(c.env.DATABASE_URL);
  const isHost = await requireHost(c.req.raw, hostSecret(c.env));
  const body = await c.req.json().catch(() => ({}));
  const updates: Record<string, unknown> = {};

  // Self-service: any participant can change their own status, playing mode, or preferred partner.
  // Level is deliberately NOT here -- see the host-only block below.
  if (STATUSES.includes(body.status)) updates.status = body.status;
  if (PLAYING_MODES.includes(body.playingMode)) updates.playingMode = body.playingMode;
  if (body.preferredPartnerId === null) {
    updates.preferredPartnerId = null;
  } else if (body.preferredPartnerId !== undefined && Number.isFinite(Number(body.preferredPartnerId))) {
    const partnerId = Number(body.preferredPartnerId);
    if (partnerId === id) {
      return c.json({ error: "Can't set yourself as your own preferred partner" }, 400);
    }
    const [existing] = await db.select().from(players).where(eq(players.id, id));
    const [partner] = await db.select().from(players).where(eq(players.id, partnerId));
    if (!existing || !partner || partner.sessionId !== existing.sessionId || !partner.approved) {
      return c.json({ error: "Unknown player" }, 400);
    }
    updates.preferredPartnerId = partnerId;
  }

  // Host-only: approve join requests, override level/status/name. A player's level is set from
  // whatever they requested at join time (see the Approve button in HostSession.tsx's PlayersTab)
  // and from then on is locked to host control -- a participant can no longer nudge their own
  // level mid-session from the Dashboard (ParticipantSession.tsx shows it read-only).
  if (isHost) {
    if (typeof body.approved === "boolean") updates.approved = body.approved;
    if (typeof body.name === "string" && body.name.trim()) updates.name = body.name.trim();
    if (LEVELS.includes(body.level)) updates.level = body.level;
  } else if (typeof body.approved === "boolean" || LEVELS.includes(body.level)) {
    return c.text("Unauthorized", 401);
  }

  if (Object.keys(updates).length === 0) return c.json({ error: "No valid fields" }, 400);
  const [updated] = await db.update(players).set(updates).where(eq(players.id, id)).returning();
  if (!updated) return c.text("Not found", 404);

  // Someone going active / resting / inactive, or being approved / un-approved,
  // changes who the Auto queue can plan with (no-op when Auto queue is off). Quiet:
  // the player change above is already saved.
  if (updates.status !== undefined || updates.approved !== undefined) {
    await syncAutoQueueQuietly(db, updated.sessionId);
  }
  return c.json(updated);
});

app.delete("/api/players/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid player id", 400);
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const [player] = await db.select().from(players).where(eq(players.id, id));
  if (!player) return c.json({ ok: true }); // already gone
  // Matches only store player ids, so removing someone who has played (or is on a
  // court) would leave a nameless "?" in everyone's history. They can be made
  // Inactive instead, which keeps them out of every new match.
  const theirs = (await db.select().from(matches).where(eq(matches.sessionId, player.sessionId))).filter((m) =>
    [...(m.team1 as number[]), ...(m.team2 as number[])].includes(id),
  );
  if (theirs.some((m) => m.status === "completed" || m.status === "ongoing")) {
    return c.json(
      { error: `${player.name} has already played in this session, so they can't be removed. Set them to Inactive instead.` },
      400,
    );
  }
  // Only waiting or suggested matches are left: they can't be played without them.
  if (theirs.length > 0) {
    await db.delete(matches).where(inArray(matches.id, theirs.map((m) => m.id)));
  }
  const [removed] = await db.delete(players).where(eq(players.id, id)).returning();
  // A removed player can no longer be in a planned match (no-op when Auto queue is off).
  if (removed) await syncAutoQueueQuietly(db, removed.sessionId);
  return c.json({ ok: true });
});

// POST /api/players/:id/reset-password -- host sets a brand-new password for a
// registered player's account, without ever needing (or seeing) the old one.
// This is the safe alternative to storing/viewing plain-text passwords: a
// forgotten password gets fixed the same way, but nobody's real password is
// ever stored anywhere other than its one-way hash (worker/lib/passwords.ts).
// Guests (accountId null -- no login of their own) have nothing to reset.
app.post("/api/players/:id/reset-password", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid player id", 400);
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const newPassword = String(body.newPassword || "");
  if (newPassword.length < 6) return c.json({ error: "New password must be at least 6 characters" }, 400);

  const [player] = await db.select().from(players).where(eq(players.id, id));
  if (!player) return c.text("Not found", 404);
  if (player.accountId == null) {
    return c.json({ error: "This player is a guest and has no account to reset a password on." }, 400);
  }

  const { hash, salt } = await hashPassword(newPassword);
  await db.update(accounts).set({ passwordHash: hash, passwordSalt: salt }).where(eq(accounts.id, player.accountId));
  return c.json({ ok: true });
});

// POST /api/matches/:id/swap -- the host's "Edit players" on a match that is on a
// court or in the queue. Body: { out, in, from } -- player `out` leaves this match
// and `in` takes their spot; `from` is the match `in` is in now (this match to
// switch places, another match to trade places, null for a waiting player). The
// rules are the pure planPlayerSwap (worker/lib/editMatch.ts). A queued match that
// is edited becomes a hand-made one, so the Auto queue never re-plans it.
app.post("/api/matches/:id/swap", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid match id", 400);
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const body = await c.req.json().catch(() => ({}));
  const out = Number(body.out);
  const incoming = Number(body.in);
  const from = body.from === null || body.from === undefined ? null : Number(body.from);
  if (!Number.isFinite(out) || !Number.isFinite(incoming) || (from !== null && !Number.isFinite(from))) {
    return c.json({ error: "out, in and from are required" }, 400);
  }
  const [match] = await db.select().from(matches).where(eq(matches.id, id));
  if (!match) return c.text("Not found", 404);
  const sessionId = match.sessionId;
  const allMatches = await db.select().from(matches).where(eq(matches.sessionId, sessionId));
  const sessionPlayers = await db.select().from(players).where(eq(players.sessionId, sessionId));
  const plan = planPlayerSwap(
    allMatches.map((m) => ({ id: m.id, status: m.status, team1: m.team1 as number[], team2: m.team2 as number[] })),
    sessionPlayers,
    { matchId: id, out, in: incoming, fromMatchId: from },
  );
  if (!plan.ok) return c.json({ error: plan.error }, 400);

  for (const change of plan.changes) {
    const row = allMatches.find((m) => m.id === change.id);
    await db
      .update(matches)
      .set({ team1: change.team1, team2: change.team2, ...(row?.status === "queued" ? { auto: false } : {}) })
      .where(eq(matches.id, change.id));
  }
  // A waiting player who was just put in a match makes any suggestion with them in
  // it out of date (same as queueing a match by hand).
  if (from === null) {
    const staleIds = allMatches
      .filter((m) => m.status === "suggested" && [...(m.team1 as number[]), ...(m.team2 as number[])].includes(incoming))
      .map((m) => m.id);
    if (staleIds.length > 0) await db.delete(matches).where(inArray(matches.id, staleIds));
  }
  // A queued match may now be ready for an open court (someone still on court was
  // swapped out of it), and the Auto queue re-checks its plan around the change.
  await fillOpenCourtsFromQueue(db, sessionId, { replan: true });
  return c.json({ ok: true });
});

// PATCH /api/matches/:id -- submit or edit a score
app.patch("/api/matches/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid match id", 400);
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);

  const [match] = await db.select().from(matches).where(eq(matches.id, id));
  if (!match) return c.text("Not found", 404);

  const body = await c.req.json().catch(() => ({}));
  const score1 = parseScore(body.score1);
  const score2 = parseScore(body.score2);
  if (score1 === null || score2 === null) {
    return c.json({ error: "Enter both scores as whole numbers (0 to 99)." }, 400);
  }

  const wasAlreadyCompleted = match.status === "completed";
  await db
    .update(matches)
    .set({
      score1,
      score2,
      status: "completed",
      endedAt: wasAlreadyCompleted ? match.endedAt : new Date(),
    })
    .where(eq(matches.id, id));

  // Recompute from full history rather than patching deltas -- correct for both a fresh
  // completion and a later score edit.
  await recomputeSessionStats(db, match.sessionId);

  // A fresh completion frees up a court -- pull the front of the actual queue onto it.
  // With Auto queue on, `replan` also tops the queue back up for the new situation.
  if (!wasAlreadyCompleted) {
    await fillOpenCourtsFromQueue(db, match.sessionId, { replan: true });

    // Rating engine (additive -- see worker/lib/rating.ts and ratingIntegration.ts).
    // Only runs on a match's first completion, never on a later score edit, so a
    // correction never double-applies or un-applies a rating change. Wrapped so a
    // rating bug can never block the score from being recorded.
    try {
      await rateCompletedMatch(db, id);
    } catch (err) {
      console.error("Rating engine error (non-fatal, score was still recorded):", err);
    }
    return c.json({ ok: true });
  }

  // A corrected score also corrects the ranks it moved, when that can still be done
  // safely (see rerateMatchAfterEdit). `rankKeptFor` names the players who have
  // played since, whose ranks stay as they are -- the History tab tells the host.
  let rankKeptFor: string[] = [];
  if (match.score1 !== score1 || match.score2 !== score2) {
    try {
      rankKeptFor = (await rerateMatchAfterEdit(db, id, match.endedAt, match.score1 === match.score2)).playedSince;
    } catch (err) {
      console.error("Rating engine error after a score edit (the new score was saved):", err);
    }
  }
  return c.json({ ok: true, rankKeptFor });
});

// DELETE /api/matches/:id -- remove a match (in-progress, queued, or completed).
// Stats are always recomputed afterward; harmless when the match had no score yet.
app.delete("/api/matches/:id", async (c) => {
  const id = Number(c.req.param("id"));
  if (!Number.isFinite(id)) return c.text("Invalid match id", 400);
  if (!(await requireHost(c.req.raw, hostSecret(c.env)))) return c.text("Unauthorized", 401);
  const db = getDb(c.env.DATABASE_URL);
  const [match] = await db.select().from(matches).where(eq(matches.id, id));
  if (!match) return c.text("Not found", 404);
  if (match.status === "suggested") {
    return c.json({ error: "Suggested matches aren't deleted this way -- try regenerating." }, 400);
  }
  const wasOngoing = match.status === "ongoing";
  // If this match involved a registered player, rateCompletedMatch (see
  // worker/lib/ratingIntegration.ts) logged it as a rating_history row --
  // and that row references this match id, so deleting the match straight
  // away would fail with a foreign key error (same reason /me/delete-account
  // clears its own ratingHistory rows before deleting the account, above).
  // rollbackMatchRating undoes the rating change itself (when it's safe to)
  // and clears those rows either way. Wrapped in try/catch, same reasoning as
  // rateCompletedMatch's own call site: a bug in the rating engine must never
  // be the reason a host can't delete a match. If it does throw, fall back to
  // just clearing the rows (the account's rating stays as-is, unrolled-back)
  // so the delete itself still always goes through.
  let ratingRollback: Awaited<ReturnType<typeof rollbackMatchRating>> | undefined;
  try {
    ratingRollback = await rollbackMatchRating(db, id);
  } catch (err) {
    console.error("rollbackMatchRating failed, deleting match without a rating rollback", err);
    await db.delete(ratingHistory).where(eq(ratingHistory.matchId, id));
  }
  await db.delete(matches).where(eq(matches.id, id));
  await recomputeSessionStats(db, match.sessionId);
  if (wasOngoing) {
    await fillOpenCourtsFromQueue(db, match.sessionId, { replan: true });
  }
  return c.json({ ok: true, ratingRollback });
});

// GET / and /join/:id -- the addresses people share. Chat apps reading the link for its
// preview card get the page with the card filled in (worker/lib/linkPreview.ts);
// everybody else gets it exactly as built.
async function sharedPage(c: Context<{ Bindings: Bindings }>) {
  const page = await c.env.ASSETS.fetch(c.req.raw);
  if (!isPreviewReader(c.req.header("user-agent")) || page.status !== 200) return page;
  if (!page.headers.get("content-type")?.includes("text/html")) return page;

  let sessionName: string | null = null;
  const id = Number(c.req.param("id"));
  if (c.req.param("id") && Number.isInteger(id)) {
    try {
      const [session] = await getDb(c.env.DATABASE_URL)
        .select({ name: sessions.name, joinCode: sessions.joinCode })
        .from(sessions)
        .where(eq(sessions.id, id));
      // A private session's name is only for people with its link code.
      if (session && session.joinCode == null) sessionName = session.name;
    } catch (err) {
      console.error("Link preview without the session's name:", err);
    }
  }
  const headers = new Headers(page.headers);
  headers.delete("content-length");
  headers.delete("etag");
  return new Response(fillPreview(await page.text(), new URL(c.req.url).origin, sessionName), { headers });
}
app.get("/", sharedPage);
app.get("/join/:id", sharedPage);

// Anything that isn't an /api/* route: hand off to the static asset binding, which
// also applies the SPA fallback configured in wrangler.jsonc (not_found_handling).
app.all("*", (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
