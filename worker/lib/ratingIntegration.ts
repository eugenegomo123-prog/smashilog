// Wires the pure rating engine (./rating.ts) into the database. Everything in
// rating.ts stays untouched and untouched-by-DB -- this file is the only place
// that reads/writes accounts.mmr / ratingDeviation / seasonPoints / etc. and the
// rating_history table.
//
// rateCompletedMatch is called by worker/index.ts's PATCH /api/matches/:id the
// moment a match first becomes "completed". Correcting the score later goes through
// rerateMatchAfterEdit (below) instead, so a correction never counts twice. Both
// are wrapped in a try/catch at that call site, so a bug here can never
// block a host from recording a score -- the original match/stats/queue flow
// keeps working even if rating updates fail for some reason.
//
// rollbackMatchRating is the delete-time counterpart, called from worker/
// index.ts's DELETE /api/matches/:id.
import { and, asc, eq, gt, gte, inArray, ne } from "drizzle-orm";
import type { Db } from "../../db";
import { accounts, matches, players, ratingHistory } from "../../db/schema";
import { ACCOUNT_COLUMNS } from "./accountColumns";
import {
  rateMatch,
  mmrToTier,
  rankScore,
  progressToNextTier,
  GUEST_LEVEL_MMR,
  BASE_MMR,
  RD_START,
  PROVISIONAL_GAMES_THRESHOLD,
  growRatingDeviationForInactivity,
  type RatedPlayer,
  type MatchRatingResult,
  type PlayingMode,
} from "./rating";

const RECENT_WINDOW_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export async function rateCompletedMatch(
  db: Db,
  matchId: number,
  // When the match was played. Only a re-rate passes it (rerateMatchAfterEdit).
  now: Date = new Date(),
): Promise<MatchRatingResult | null> {
  const [match] = await db.select().from(matches).where(eq(matches.id, matchId));
  if (!match || match.status !== "completed" || match.score1 == null || match.score2 == null) return null;

  const team1Ids = match.team1 as number[];
  const team2Ids = match.team2 as number[];
  const allIds = [...team1Ids, ...team2Ids];

  const rows = await db.select().from(players).where(inArray(players.id, allIds));
  const playerById = new Map(rows.map((p) => [p.id, p]));

  const accountIds = rows.filter((p) => p.accountId != null).map((p) => p.accountId as number);
  const accountRows = accountIds.length
    ? await db.select(ACCOUNT_COLUMNS).from(accounts).where(inArray(accounts.id, accountIds))
    : [];
  const accountById = new Map(accountRows.map((a) => [a.id, a]));

  // Recent completed matches across ALL sessions, for the anti-farming repeat
  // check. No per-session scoping here since the same two accounts could "farm" each
  // other across different sessions too.
  const cutoff = new Date(now.getTime() - RECENT_WINDOW_DAYS * MS_PER_DAY);
  const recentCompleted = await db
    .select({ team1: matches.team1, team2: matches.team2 })
    .from(matches)
    .where(and(eq(matches.status, "completed"), gte(matches.endedAt, cutoff), ne(matches.id, matchId)));

  const recentPlayerIds = new Set<number>();
  for (const m of recentCompleted) {
    for (const pid of m.team1 as number[]) recentPlayerIds.add(pid);
    for (const pid of m.team2 as number[]) recentPlayerIds.add(pid);
  }
  const recentPlayerRows = recentPlayerIds.size
    ? await db
        .select({ id: players.id, accountId: players.accountId })
        .from(players)
        .where(inArray(players.id, [...recentPlayerIds]))
    : [];
  const accountIdByPlayerId = new Map(
    recentPlayerRows.filter((p) => p.accountId != null).map((p) => [p.id, p.accountId as number]),
  );

  // How many times `accountId` shared a team (sameTeam=true) or faced
  // (sameTeam=false) any account in `otherAccountIds`, in the recent window.
  function countMeetings(accountId: number, otherAccountIds: Set<number>, sameTeam: boolean): number {
    if (otherAccountIds.size === 0) return 0;
    let count = 0;
    for (const m of recentCompleted) {
      const t1 = (m.team1 as number[]).map((pid) => accountIdByPlayerId.get(pid) ?? null);
      const t2 = (m.team2 as number[]).map((pid) => accountIdByPlayerId.get(pid) ?? null);
      const onT1 = t1.includes(accountId);
      const onT2 = t2.includes(accountId);
      if (!onT1 && !onT2) continue;
      const relevant = sameTeam ? (onT1 ? t1 : t2) : onT1 ? t2 : t1;
      if (relevant.some((id) => id != null && otherAccountIds.has(id))) count++;
    }
    return count;
  }

  function toRatedPlayer(playerId: number, teammateId: number, opponentIds: number[]): RatedPlayer {
    const p = playerById.get(playerId)!;
    const account = p.accountId != null ? accountById.get(p.accountId) : undefined;
    const effectiveMmr = account ? account.mmr : (GUEST_LEVEL_MMR[p.level] ?? BASE_MMR);

    let ratingDeviation = account ? account.ratingDeviation : RD_START;
    if (account?.lastRatedMatchAt) {
      const days = (now.getTime() - new Date(account.lastRatedMatchAt as unknown as string).getTime()) / MS_PER_DAY;
      ratingDeviation = growRatingDeviationForInactivity(ratingDeviation, Math.max(0, days));
    }

    const teammateAccountId = playerById.get(teammateId)?.accountId ?? null;
    const opponentAccountIds = new Set(
      opponentIds
        .map((id) => playerById.get(id)?.accountId)
        .filter((id): id is number => id != null),
    );

    return {
      accountId: p.accountId,
      effectiveMmr,
      ratingDeviation,
      ratedGamesPlayed: account?.ratedGamesPlayed ?? 0,
      seasonPoints: account?.seasonPoints ?? 0,
      currentStreak: account?.currentRatingStreak ?? 0,
      playingMode: (p.playingMode === "chill" ? "chill" : "competitive") as PlayingMode,
      // This player's current, host-approved level for *this session* -- what
      // drives the rank ceiling/catch-up in rating.ts (see
      // levelAdjustedGainMultiplier). Deliberately not the self-reported
      // account-level from Account settings, which the host never verifies.
      level: p.level,
      recentMeetingsWithOpponents: p.accountId != null ? countMeetings(p.accountId, opponentAccountIds, false) : 0,
      recentMatchesWithTeammate:
        p.accountId != null && teammateAccountId != null
          ? countMeetings(p.accountId, new Set([teammateAccountId]), true)
          : 0,
    };
  }

  const [t1a, t1b] = team1Ids;
  const [t2a, t2b] = team2Ids;
  const result = rateMatch({
    team1: [toRatedPlayer(t1a, t1b, team2Ids), toRatedPlayer(t1b, t1a, team2Ids)],
    team2: [toRatedPlayer(t2a, t2b, team1Ids), toRatedPlayer(t2b, t2a, team1Ids)],
    score1: match.score1,
    score2: match.score2,
  });

  if (!result.rated) return result;

  for (const r of result.results) {
    const account = accountById.get(r.accountId);
    if (!account) continue;
    const newStreak = r.won ? Math.max(1, account.currentRatingStreak + 1) : 0;

    await db
      .update(accounts)
      .set({
        mmr: r.newMmr,
        ratingDeviation: r.newRatingDeviation,
        ratedGamesPlayed: account.ratedGamesPlayed + 1,
        seasonPoints: r.newSeasonPoints,
        currentRatingStreak: newStreak,
        lastRatedMatchAt: now,
      })
      .where(eq(accounts.id, r.accountId));

    await db.insert(ratingHistory).values({
      accountId: r.accountId,
      matchId,
      previousMmr: r.previousMmr,
      newMmr: r.newMmr,
      mmrChange: r.mmrChange,
      previousRatingDeviation: r.previousRatingDeviation,
      newRatingDeviation: r.newRatingDeviation,
      previousSeasonPoints: r.previousSeasonPoints,
      newSeasonPoints: r.newSeasonPoints,
      seasonPointsChange: r.seasonPointsChange,
      won: r.won,
    });
  }

  return result;
}

export interface RatingRollbackResult {
  // Usernames whose rating was restored to what it was right before this match.
  rolledBack: string[];
  // Usernames whose rating was deliberately left untouched, with a plain-language reason.
  skipped: { username: string; reason: string }[];
}

// Delete-time counterpart to rateCompletedMatch above: undoes this match's
// effect on every registered account it rated, then clears its rating_history
// rows (which is also what lets the match itself be deleted -- matches.id is
// a foreign key target of rating_history.matchId, so a rated match can't be
// removed while those rows still point at it).
//
// mmr/ratingDeviation/seasonPoints/ratedGamesPlayed can always be restored
// exactly, because rateCompletedMatch already snapshotted each account's
// "previous" values onto its own rating_history row when the match was rated
// -- no replay needed for those.
//
// currentRatingStreak is the one field that row doesn't snapshot directly,
// but it doesn't need to be: it only ever depends on the account's own
// sequence of win/loss outcomes (see the `newStreak = won ? max(1,
// streak+1) : 0` rule below, identical to the one in rateCompletedMatch
// above), and that sequence is exactly what each remaining rating_history
// row's `won` column already records. So it's recomputed by replaying that
// sequence for just this one account, not by touching anyone else's numbers.
//
// The one thing this deliberately does NOT attempt: rolling back a match that
// ISN'T the account's most recent rated game. That would also require
// undoing and redoing every rated match that account played after this one
// (their mmr going into each of those depended on the mmr this match
// produced), which can cascade into their opponents' and teammates' numbers
// in those later matches too -- a full historical replay, not a rollback.
// Safer to leave that account's current rating exactly as-is (still correct
// for everything that's happened since) and say so plainly, than to "fix"
// one match by quietly corrupting the ones after it.
export async function rollbackMatchRating(db: Db, matchId: number): Promise<RatingRollbackResult> {
  const result: RatingRollbackResult = { rolledBack: [], skipped: [] };
  const context = await ratedMatchContext(db, matchId);
  if (!context) return result;

  for (const { row, account, history } of context) {
    if (!account) continue; // the account itself is gone -- nothing left to roll back
    if (history.some((h) => h.id > row.id)) {
      result.skipped.push({ username: account.username, reason: "played a newer rated match since" });
      continue;
    }

    const remaining = history.filter((h) => h.id !== row.id);
    let streak = 0;
    for (const r of remaining) {
      streak = r.won ? Math.max(1, streak + 1) : 0;
    }

    await db
      .update(accounts)
      .set({
        mmr: row.previousMmr,
        ratingDeviation: row.previousRatingDeviation,
        seasonPoints: row.previousSeasonPoints,
        ratedGamesPlayed: Math.max(0, account.ratedGamesPlayed - 1),
        currentRatingStreak: streak,
        lastRatedMatchAt: remaining[remaining.length - 1]?.endedAt ?? null,
      })
      .where(eq(accounts.id, row.accountId));

    result.rolledBack.push(account.username);
  }

  await db.delete(ratingHistory).where(eq(ratingHistory.matchId, matchId));
  return result;
}

// Everything the two functions here need to know about one rated match: each
// account's rating_history row for it, the account, and that account's whole rated
// history (oldest first, with when each match ended). Null when the match was never
// rated. Three database calls however many of the four players have accounts -- it
// used to be four per player, and a request is only allowed about 50.
async function ratedMatchContext(db: Db, matchId: number) {
  const rows = await db
    .select()
    .from(ratingHistory)
    .where(eq(ratingHistory.matchId, matchId))
    .orderBy(asc(ratingHistory.id));
  if (rows.length === 0) return null;
  const accountIds = rows.map((r) => r.accountId);
  const accountRows = await db
    .select({ id: accounts.id, username: accounts.username, ratedGamesPlayed: accounts.ratedGamesPlayed })
    .from(accounts)
    .where(inArray(accounts.id, accountIds));
  const historyRows = await db
    .select({
      id: ratingHistory.id,
      accountId: ratingHistory.accountId,
      won: ratingHistory.won,
      endedAt: matches.endedAt,
    })
    .from(ratingHistory)
    .leftJoin(matches, eq(ratingHistory.matchId, matches.id))
    .where(inArray(ratingHistory.accountId, accountIds))
    .orderBy(asc(ratingHistory.id));
  return rows.map((row) => ({
    row,
    account: accountRows.find((a) => a.id === row.accountId),
    history: historyRows.filter((h) => h.accountId === row.accountId),
  }));
}

// Usernames of the accounts in this match that have a rated match that ended after it.
async function accountsRatedSince(db: Db, matchId: number, endedAt: Date): Promise<string[]> {
  const [match] = await db.select().from(matches).where(eq(matches.id, matchId));
  if (!match) return [];
  const later = await db
    .selectDistinct({ username: accounts.username })
    .from(players)
    .innerJoin(accounts, eq(players.accountId, accounts.id))
    .innerJoin(ratingHistory, eq(ratingHistory.accountId, accounts.id))
    .innerJoin(matches, eq(ratingHistory.matchId, matches.id))
    .where(
      and(inArray(players.id, [...(match.team1 as number[]), ...(match.team2 as number[])]), gt(matches.endedAt, endedAt)),
    );
  return later.map((r) => r.username);
}

// After the host corrects a finished match's score: takes the match's old rating
// effect back and rates it again with the right score. All or nothing -- it only
// happens when this is still the latest rated match of every account in it, for the
// same reason rollbackMatchRating skips older ones (undoing one would mean replaying
// everything after it). Otherwise nobody's rating moves, and the players who have
// played since are returned so the host can be told. `endedAt` keeps the match's own
// time, so a correction an hour later doesn't look like a new match.
//
// `wasTie`: a tied score is never rated, so a tie entered by mistake has nothing to
// take back -- once corrected it is rated for the first time, under the same
// condition.
export async function rerateMatchAfterEdit(
  db: Db,
  matchId: number,
  endedAt: Date | null,
  wasTie: boolean,
): Promise<{ rerated: boolean; playedSince: string[] }> {
  const context = await ratedMatchContext(db, matchId);
  if (!context) {
    if (!wasTie || !endedAt) return { rerated: false, playedSince: [] };
    const since = await accountsRatedSince(db, matchId, endedAt);
    if (since.length > 0) return { rerated: false, playedSince: since };
    const result = await rateCompletedMatch(db, matchId, endedAt);
    return { rerated: result?.rated ?? false, playedSince: [] };
  }
  const playedSince = context
    .filter(({ row, history }) => history.some((h) => h.id > row.id))
    .map(({ account }) => account?.username ?? "A player");
  if (playedSince.length > 0) return { rerated: false, playedSince };
  await rollbackMatchRating(db, matchId);
  await rateCompletedMatch(db, matchId, endedAt ?? new Date());
  return { rerated: true, playedSince: [] };
}

// Used by GET /api/me/rating -- the player-facing view. Never exposes raw
// mmr/ratingDeviation, per the design doc's "hidden MMR, visible tier" rule.
export function publicRatingView(account: {
  mmr: number;
  ratingDeviation: number;
  ratedGamesPlayed: number;
  seasonPoints: number;
  currentRatingStreak: number;
}) {
  const tierInfo = mmrToTier(account.mmr, account.ratedGamesPlayed, account.ratingDeviation);
  const progress = progressToNextTier(account.mmr);
  return {
    tier: tierInfo.tier,
    division: tierInfo.division,
    provisional: tierInfo.provisional,
    seasonPoints: account.seasonPoints,
    ratedGamesPlayed: account.ratedGamesPlayed,
    currentRatingStreak: account.currentRatingStreak,
    // Sent so the client can render "X of Y rated games played" without
    // hardcoding the threshold a second time -- see rating.ts.
    provisionalGamesThreshold: PROVISIONAL_GAMES_THRESHOLD,
    // A plain 0-100 percent toward the next tier, for a progress bar --
    // never the raw mmr itself (see progressToNextTier's doc comment).
    // nextTier is null once there's nowhere left to climb (already Legend).
    progressPercent: progress.percent,
    nextTier: progress.nextTier,
  };
}

export interface RatingHistoryPoint {
  endedAt: string;
  tier: string;
  division: "I" | "II" | "III" | null;
  rankScore: number;
  won: boolean;
}

// Used by GET /api/me/rating-history -- this account's tier/rank at each of
// its rated matches, in chronological order, for the Rank tab's trend chart.
// Derived entirely from the rating_history rows rateCompletedMatch already
// writes on every rated match -- still never exposes raw mmr (same "hidden
// MMR, visible tier" rule as publicRatingView above), just the same tier a
// player already sees elsewhere, plotted across time instead of shown once.
// Capped to the most recent `limit` points, since a long-running account's
// full history would make for an unreadable chart.
export async function ratingHistoryView(db: Db, accountId: number, limit = 50): Promise<RatingHistoryPoint[]> {
  const rows = await db
    .select()
    .from(ratingHistory)
    .where(eq(ratingHistory.accountId, accountId))
    .orderBy(asc(ratingHistory.id));

  const points = rows.map((row, i) => {
    // Row i (0-indexed) is this account's (i+1)-th ever rated match -- exactly
    // the ratedGamesPlayed count mmrToTier needs for its provisional check,
    // since rateCompletedMatch increments that same counter by one for every
    // such row (see the insert above).
    const tierInfo = mmrToTier(row.newMmr, i + 1, row.newRatingDeviation);
    return {
      endedAt: (row.createdAt as unknown as Date).toISOString(),
      tier: tierInfo.tier,
      division: tierInfo.division,
      rankScore: rankScore(tierInfo.tier, tierInfo.division),
      won: row.won,
    };
  });

  return points.slice(-limit);
}
