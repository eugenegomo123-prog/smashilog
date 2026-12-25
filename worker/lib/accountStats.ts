import { and, eq, gte, inArray, isNotNull, lt } from "drizzle-orm";
import type { Db } from "../../db";
import { accounts, matches, players, sessions } from "../../db/schema";
import { ACCOUNT_COLUMNS } from "./accountColumns";
import { mmrToTier, rankScore } from "./rating";

const LEVELS = ["A", "B", "C", "D", "E"];

// Same ordering as a session's own Ranking tab (win% -> wins -> fewest losses ->
// avg point diff -> skill level -> name), used here to work out where an account
// placed in a session they've since left or that has since ended.
function sessionRankCompare(a: typeof players.$inferSelect, b: typeof players.$inferSelect) {
  const wpA = a.gamesPlayed ? a.wins / a.gamesPlayed : 0;
  const wpB = b.gamesPlayed ? b.wins / b.gamesPlayed : 0;
  if (wpB !== wpA) return wpB - wpA;
  if (b.wins !== a.wins) return b.wins - a.wins;
  if (a.losses !== b.losses) return a.losses - b.losses;
  const diffA = a.gamesPlayed ? (a.pointsFor - a.pointsAgainst) / a.gamesPlayed : 0;
  const diffB = b.gamesPlayed ? (b.pointsFor - b.pointsAgainst) / b.gamesPlayed : 0;
  if (diffB !== diffA) return diffB - diffA;
  const levelA = LEVELS.indexOf(a.level);
  const levelB = LEVELS.indexOf(b.level);
  if (levelA !== levelB) return levelA - levelB;
  return a.name.localeCompare(b.name);
}

export interface OverallStats {
  sessionsPlayed: number;
  gamesPlayed: number;
  wins: number;
  losses: number;
  pointsFor: number;
  pointsAgainst: number;
  averagePointDiff: number;
  highestWinStreak: number;
}

// Totals across every session this account has a player row in -- guest rows
// (accountId null) never factor in here, since they're not linked to anyone.
export async function computeOverallStats(db: Db, accountId: number): Promise<OverallStats> {
  const myRows = await db.select().from(players).where(eq(players.accountId, accountId));

  const sessionsPlayed = myRows.length;
  const gamesPlayed = myRows.reduce((sum, p) => sum + p.gamesPlayed, 0);
  const wins = myRows.reduce((sum, p) => sum + p.wins, 0);
  const losses = myRows.reduce((sum, p) => sum + p.losses, 0);
  const pointsFor = myRows.reduce((sum, p) => sum + p.pointsFor, 0);
  const pointsAgainst = myRows.reduce((sum, p) => sum + p.pointsAgainst, 0);
  const averagePointDiff = gamesPlayed > 0 ? (pointsFor - pointsAgainst) / gamesPlayed : 0;

  // Longest run of consecutive wins across this account's whole history, in
  // chronological order -- continuous across sessions (same spirit as the
  // rating engine's currentRatingStreak), not reset at a session boundary.
  let highestWinStreak = 0;
  if (myRows.length > 0) {
    const sessionIds = [...new Set(myRows.map((p) => p.sessionId))];
    const myIdBySession = new Map(myRows.map((p) => [p.sessionId, p.id]));
    const allMatches = await db.select().from(matches).where(inArray(matches.sessionId, sessionIds));
    const completed = allMatches
      .filter((m) => m.status === "completed" && m.endedAt)
      .sort(
        (a, b) => new Date(a.endedAt as unknown as string).getTime() - new Date(b.endedAt as unknown as string).getTime(),
      );

    let currentStreak = 0;
    for (const m of completed) {
      const myId = myIdBySession.get(m.sessionId);
      if (myId == null) continue;
      const team1 = m.team1 as number[];
      const team2 = m.team2 as number[];
      const onTeam1 = team1.includes(myId);
      const onTeam2 = team2.includes(myId);
      if (!onTeam1 && !onTeam2) continue;
      const won = onTeam1 ? (m.score1 ?? 0) > (m.score2 ?? 0) : (m.score2 ?? 0) > (m.score1 ?? 0);
      if (won) {
        currentStreak += 1;
        highestWinStreak = Math.max(highestWinStreak, currentStreak);
      } else {
        currentStreak = 0;
      }
    }
  }

  return { sessionsPlayed, gamesPlayed, wins, losses, pointsFor, pointsAgainst, averagePointDiff, highestWinStreak };
}

export interface PartnerRecord {
  name: string;
  gamesPlayed: number;
  wins: number;
  losses: number;
}

export interface OpponentLevelRecord {
  level: string; // A-E
  gamesPlayed: number;
  wins: number;
  losses: number;
}

export interface HeadToHeadRecord {
  name: string;
  gamesPlayed: number;
  wins: number;
  losses: number;
}

export interface PartnerStats {
  // Every teammate this account has shared a completed doubles match with,
  // across every session, most games played together first.
  partners: PartnerRecord[];
  // Performance grouped by each opponent's own skill level (not the opposing
  // team's average) -- a match against a mixed-level team (e.g. a Level B
  // paired with a Level D) counts once toward each of their level buckets, so
  // a level only appears here once this account has actually faced it. In A-E
  // order, not by games played.
  opponentLevels: OpponentLevelRecord[];
  // Every opponent this account has faced in a completed match, across every
  // session, most games played first.
  headToHead: HeadToHeadRecord[];
}

// Partners/opponents are identified by their session player row's `name` --
// the same identity the History tab's teammateNames/opponentNames already
// use (see computeSessionDetail below). That's the only persistent-enough
// identifier a guest player ever has (no login, no cross-session id), so two
// different guests who happen to share a name across sessions are merged
// here, same known tradeoff as everywhere else names are shown in this app.
//
// This is deliberately a *separate* function from computeOverallStats, not an
// extension of it: computeOverallStats also backs the public
// GET /api/accounts/:id/profile endpoint (any other logged-in player can view
// it), and a breakdown of exactly who you've partnered/faced and how you did
// against them is more personal than an aggregate win-loss record -- so this
// only gets its own private /api/me/partner-stats endpoint, for the account
// holder alone.
export async function computePartnerStats(db: Db, accountId: number): Promise<PartnerStats> {
  const myRows = await db.select().from(players).where(eq(players.accountId, accountId));
  if (myRows.length === 0) return { partners: [], opponentLevels: [], headToHead: [] };

  const sessionIds = [...new Set(myRows.map((p) => p.sessionId))];
  const myIdBySession = new Map(myRows.map((p) => [p.sessionId, p.id]));

  const sessionPlayers = await db.select().from(players).where(inArray(players.sessionId, sessionIds));
  const playerById = new Map(sessionPlayers.map((p) => [p.id, p]));

  const allMatches = await db.select().from(matches).where(inArray(matches.sessionId, sessionIds));
  const completed = allMatches.filter((m) => m.status === "completed" && m.endedAt);

  const partnersByName = new Map<string, PartnerRecord>();
  const opponentsByLevel = new Map<string, OpponentLevelRecord>();
  const headToHeadByName = new Map<string, HeadToHeadRecord>();

  for (const m of completed) {
    const myId = myIdBySession.get(m.sessionId);
    if (myId == null) continue;
    const team1 = m.team1 as number[];
    const team2 = m.team2 as number[];
    const onTeam1 = team1.includes(myId);
    const onTeam2 = team2.includes(myId);
    if (!onTeam1 && !onTeam2) continue;

    const myTeam = onTeam1 ? team1 : team2;
    const oppTeam = onTeam1 ? team2 : team1;
    const myScore = onTeam1 ? m.score1 ?? 0 : m.score2 ?? 0;
    const opponentScore = onTeam1 ? m.score2 ?? 0 : m.score1 ?? 0;
    const won = myScore > opponentScore;

    const partnerId = myTeam.find((id) => id !== myId);
    if (partnerId != null) {
      const name = playerById.get(partnerId)?.name ?? "?";
      const rec = partnersByName.get(name) ?? { name, gamesPlayed: 0, wins: 0, losses: 0 };
      rec.gamesPlayed += 1;
      if (won) rec.wins += 1;
      else rec.losses += 1;
      partnersByName.set(name, rec);
    }

    for (const oppId of oppTeam) {
      const opp = playerById.get(oppId);
      const name = opp?.name ?? "?";
      const h2h = headToHeadByName.get(name) ?? { name, gamesPlayed: 0, wins: 0, losses: 0 };
      h2h.gamesPlayed += 1;
      if (won) h2h.wins += 1;
      else h2h.losses += 1;
      headToHeadByName.set(name, h2h);

      const level = opp?.level ?? "C";
      const lvlRec = opponentsByLevel.get(level) ?? { level, gamesPlayed: 0, wins: 0, losses: 0 };
      lvlRec.gamesPlayed += 1;
      if (won) lvlRec.wins += 1;
      else lvlRec.losses += 1;
      opponentsByLevel.set(level, lvlRec);
    }
  }

  // Most games together first, then (for an equal number of games) the
  // better win rate first, same win%-as-tiebreak convention sessionRankCompare
  // and rankAccounts already use elsewhere in this file -- name is only the
  // final tiebreak, to keep the order deterministic when both are equal too.
  function byGamesThenWinPct(a: { gamesPlayed: number; wins: number; name: string }, b: typeof a) {
    if (b.gamesPlayed !== a.gamesPlayed) return b.gamesPlayed - a.gamesPlayed;
    const wpA = a.gamesPlayed ? a.wins / a.gamesPlayed : 0;
    const wpB = b.gamesPlayed ? b.wins / b.gamesPlayed : 0;
    if (wpB !== wpA) return wpB - wpA;
    return a.name.localeCompare(b.name);
  }

  const partners = [...partnersByName.values()].sort(byGamesThenWinPct);
  const opponentLevels = LEVELS.map((level) => opponentsByLevel.get(level)).filter(
    (r): r is OpponentLevelRecord => !!r,
  );
  const headToHead = [...headToHeadByName.values()].sort(byGamesThenWinPct);

  return { partners, opponentLevels, headToHead };
}

export interface AccountRankEntry {
  accountId: number;
  username: string;
  gamesPlayed: number;
  wins: number;
  losses: number;
  pointsFor: number;
  pointsAgainst: number;
  // This account's current rank (rating.ts's mmrToTier) -- "current" as of
  // now, not as of whatever session/month this entry's win-loss totals cover.
  // Same simplification the rest of this module already makes (e.g. username
  // is also always the current one, not a historical snapshot).
  mmr: number;
  tier: string;
  division: "I" | "II" | "III" | null;
  provisional: boolean;
  // For the Ranking tab's picture-instead-of-nothing treatment -- see
  // accountPictureUrl in src/api.ts. Null for an account that's never set one.
  pictureUpdatedAt: string | null;
}

// All-time: sum each account's already-stored per-session totals -- fast, and
// consistent with what Overall Stats already shows.
export async function computeAllTimeRanking(db: Db): Promise<AccountRankEntry[]> {
  const allAccounts = await db.select(ACCOUNT_COLUMNS).from(accounts);
  const allPlayers = await db
    .select({
      accountId: players.accountId,
      gamesPlayed: players.gamesPlayed,
      wins: players.wins,
      losses: players.losses,
      pointsFor: players.pointsFor,
      pointsAgainst: players.pointsAgainst,
    })
    .from(players)
    .where(isNotNull(players.accountId));

  const byAccount = new Map<number, AccountRankEntry>(
    allAccounts.map((a) => {
      const { tier, division, provisional } = mmrToTier(a.mmr, a.ratedGamesPlayed, a.ratingDeviation);
      return [
        a.id,
        {
          accountId: a.id,
          username: a.username,
          gamesPlayed: 0,
          wins: 0,
          losses: 0,
          pointsFor: 0,
          pointsAgainst: 0,
          mmr: a.mmr,
          tier,
          division,
          provisional,
          pictureUpdatedAt: a.pictureUpdatedAt ? (a.pictureUpdatedAt as unknown as Date).toISOString() : null,
        },
      ];
    }),
  );

  for (const p of allPlayers) {
    if (p.accountId == null) continue;
    const entry = byAccount.get(p.accountId);
    if (!entry) continue;
    entry.gamesPlayed += p.gamesPlayed;
    entry.wins += p.wins;
    entry.losses += p.losses;
    entry.pointsFor += p.pointsFor;
    entry.pointsAgainst += p.pointsAgainst;
  }

  return [...byAccount.values()].filter((e) => e.gamesPlayed > 0);
}

// Months are counted in Philippine time (UTC+8, no daylight saving): the server's own
// clock is UTC, which made a month start at 8 AM here and put games played before
// then in the month before.
const CLUB_UTC_OFFSET_HOURS = 8;

// Midnight on the 1st of a month (1-12; 13 is next January) in the club's time.
function clubMonthStart(year: number, month: number): Date {
  return new Date(Date.UTC(year, month - 1, 1, -CLUB_UTC_OFFSET_HOURS));
}

// A specific month ("YYYY-MM"): per-session totals don't break down by month, so
// this recomputes directly from completed matches that ended within that month.
export async function computeMonthRanking(db: Db, month: string): Promise<AccountRankEntry[]> {
  const [yearStr, monthStr] = month.split("-");
  const start = clubMonthStart(Number(yearStr), Number(monthStr));
  const end = clubMonthStart(Number(yearStr), Number(monthStr) + 1);

  const allAccounts = await db.select(ACCOUNT_COLUMNS).from(accounts);
  const allPlayers = await db
    .select({ id: players.id, accountId: players.accountId })
    .from(players)
    .where(isNotNull(players.accountId));
  const accountById = new Map(allAccounts.map((a) => [a.id, a]));
  const accountIdByPlayerId = new Map(
    allPlayers.filter((p) => p.accountId != null).map((p) => [p.id, p.accountId as number]),
  );

  const monthMatches = await db
    .select()
    .from(matches)
    .where(and(eq(matches.status, "completed"), gte(matches.endedAt, start), lt(matches.endedAt, end)));
  const byAccount = new Map<number, AccountRankEntry>();

  function entryFor(accountId: number): AccountRankEntry {
    let e = byAccount.get(accountId);
    if (!e) {
      const account = accountById.get(accountId);
      const { tier, division, provisional } = account
        ? mmrToTier(account.mmr, account.ratedGamesPlayed, account.ratingDeviation)
        : { tier: "Fledgling", division: null as "I" | "II" | "III" | null, provisional: true };
      e = {
        accountId,
        username: account?.username ?? "?",
        gamesPlayed: 0,
        wins: 0,
        losses: 0,
        pointsFor: 0,
        pointsAgainst: 0,
        mmr: account?.mmr ?? 1000,
        tier,
        division,
        provisional,
        pictureUpdatedAt: account?.pictureUpdatedAt ? (account.pictureUpdatedAt as unknown as Date).toISOString() : null,
      };
      byAccount.set(accountId, e);
    }
    return e;
  }

  for (const m of monthMatches) {
    const team1 = m.team1 as number[];
    const team2 = m.team2 as number[];
    const s1 = m.score1 ?? 0;
    const s2 = m.score2 ?? 0;
    const team1Won = s1 > s2;

    for (const pid of team1) {
      const accountId = accountIdByPlayerId.get(pid);
      if (accountId == null) continue;
      const e = entryFor(accountId);
      e.gamesPlayed += 1;
      e.pointsFor += s1;
      e.pointsAgainst += s2;
      team1Won ? (e.wins += 1) : (e.losses += 1);
    }
    for (const pid of team2) {
      const accountId = accountIdByPlayerId.get(pid);
      if (accountId == null) continue;
      const e = entryFor(accountId);
      e.gamesPlayed += 1;
      e.pointsFor += s2;
      e.pointsAgainst += s1;
      !team1Won ? (e.wins += 1) : (e.losses += 1);
    }
  }

  return [...byAccount.values()];
}

// Ranked by rank/tier first (Legend > Champion > Ace > Smash > Rally >
// Fledgling, higher division first within a tier) -- rating.ts's rankScore.
// Within the same tier+division, falls back to the same rules as the
// per-session tables (win% -> wins -> fewest losses -> avg point diff), minus
// the skill-level tiebreaker, since level is per-session and an account may
// have played at different levels across sessions.
export function rankAccounts(entries: AccountRankEntry[]): AccountRankEntry[] {
  return [...entries].sort((a, b) => {
    const rankA = rankScore(a.tier, a.division);
    const rankB = rankScore(b.tier, b.division);
    if (rankB !== rankA) return rankB - rankA;
    const wpA = a.gamesPlayed ? a.wins / a.gamesPlayed : 0;
    const wpB = b.gamesPlayed ? b.wins / b.gamesPlayed : 0;
    if (wpB !== wpA) return wpB - wpA;
    if (b.wins !== a.wins) return b.wins - a.wins;
    if (a.losses !== b.losses) return a.losses - b.losses;
    const diffA = a.gamesPlayed ? (a.pointsFor - a.pointsAgainst) / a.gamesPlayed : 0;
    const diffB = b.gamesPlayed ? (b.pointsFor - b.pointsAgainst) / b.gamesPlayed : 0;
    if (diffB !== diffA) return diffB - diffA;
    return a.username.localeCompare(b.username);
  });
}

export interface SessionHistoryEntry {
  sessionId: number;
  sessionName: string;
  endedAt: string | null;
  createdAt: string;
  gamesPlayed: number;
  pointsFor: number;
  wins: number;
  losses: number;
  rank: number; // 0 means "not ranked" (e.g. was in chill mode that session)
  totalRanked: number;
}

// Every session this account has a player row in, most recent first.
export async function computeSessionHistory(db: Db, accountId: number): Promise<SessionHistoryEntry[]> {
  const myRows = await db.select().from(players).where(eq(players.accountId, accountId));
  if (myRows.length === 0) return [];

  const sessionIds = [...new Set(myRows.map((p) => p.sessionId))];
  const allSessions = await db.select().from(sessions).where(inArray(sessions.id, sessionIds));
  const sessionById = new Map(allSessions.map((s) => [s.id, s]));
  // Everyone in all of those sessions, in one query: one query per session hit the
  // limit on calls per request (about 50) for a player with that many sessions.
  const everyone = await db.select().from(players).where(inArray(players.sessionId, sessionIds));
  const playersBySession = new Map<number, typeof everyone>();
  for (const p of everyone) {
    const list = playersBySession.get(p.sessionId);
    if (list) list.push(p);
    else playersBySession.set(p.sessionId, [p]);
  }

  const entries: SessionHistoryEntry[] = [];
  for (const myRow of myRows) {
    const session = sessionById.get(myRow.sessionId);
    if (!session) continue;

    let rank = 0;
    let totalRanked = 0;
    if (myRow.playingMode !== "chill") {
      const sessionPlayers = playersBySession.get(myRow.sessionId) ?? [];
      const ranked = sessionPlayers.filter((p) => p.approved && p.playingMode !== "chill").sort(sessionRankCompare);
      totalRanked = ranked.length;
      rank = ranked.findIndex((p) => p.id === myRow.id) + 1;
    }

    entries.push({
      sessionId: session.id,
      sessionName: session.name,
      endedAt: session.endedAt ? (session.endedAt as unknown as Date).toISOString() : null,
      createdAt: (session.createdAt as unknown as Date).toISOString(),
      gamesPlayed: myRow.gamesPlayed,
      pointsFor: myRow.pointsFor,
      wins: myRow.wins,
      losses: myRow.losses,
      rank,
      totalRanked,
    });
  }

  entries.sort(
    (a, b) => new Date(b.endedAt ?? b.createdAt).getTime() - new Date(a.endedAt ?? a.createdAt).getTime(),
  );
  return entries;
}

export interface SessionDetailMatch {
  id: number;
  courtLabel: string;
  teammateNames: string[];
  opponentNames: string[];
  myScore: number;
  opponentScore: number;
  won: boolean;
  endedAt: string | null;
}

export interface SessionDetail {
  session: { id: number; name: string; status: string; endedAt: string | null; createdAt: string };
  myStats: {
    gamesPlayed: number;
    wins: number;
    losses: number;
    pointsFor: number;
    pointsAgainst: number;
    rank: number;
    totalRanked: number;
    level: string;
  };
  ranking: { name: string; level: string; wins: number; losses: number; gamesPlayed: number }[];
  matches: SessionDetailMatch[];
}

// Full detail for one session: this account's stats and rank in it, the final
// standings, and their own match-by-match results.
export async function computeSessionDetail(
  db: Db,
  accountId: number,
  sessionId: number,
): Promise<SessionDetail | null> {
  const [session] = await db.select().from(sessions).where(eq(sessions.id, sessionId));
  if (!session) return null;

  const sessionPlayers = await db.select().from(players).where(eq(players.sessionId, sessionId));
  const myRow = sessionPlayers.find((p) => p.accountId === accountId);
  if (!myRow) return null;

  const nameById = new Map(sessionPlayers.map((p) => [p.id, p.name]));
  const rankedPool = sessionPlayers.filter((p) => p.approved && p.playingMode !== "chill").sort(sessionRankCompare);

  let rank = 0;
  if (myRow.playingMode !== "chill") {
    rank = rankedPool.findIndex((p) => p.id === myRow.id) + 1;
  }

  const allMatches = await db.select().from(matches).where(eq(matches.sessionId, sessionId));
  const myMatches: SessionDetailMatch[] = allMatches
    .filter((m) => m.status === "completed")
    .filter((m) => (m.team1 as number[]).includes(myRow.id) || (m.team2 as number[]).includes(myRow.id))
    .sort(
      (a, b) => new Date(b.endedAt as unknown as string).getTime() - new Date(a.endedAt as unknown as string).getTime(),
    )
    .map((m) => {
      const team1 = m.team1 as number[];
      const team2 = m.team2 as number[];
      const onTeam1 = team1.includes(myRow.id);
      const myTeam = onTeam1 ? team1 : team2;
      const oppTeam = onTeam1 ? team2 : team1;
      const myScore = onTeam1 ? m.score1 ?? 0 : m.score2 ?? 0;
      const opponentScore = onTeam1 ? m.score2 ?? 0 : m.score1 ?? 0;
      return {
        id: m.id,
        courtLabel: m.courtLabel,
        teammateNames: myTeam.filter((id) => id !== myRow.id).map((id) => nameById.get(id) ?? "?"),
        opponentNames: oppTeam.map((id) => nameById.get(id) ?? "?"),
        myScore,
        opponentScore,
        won: myScore > opponentScore,
        endedAt: m.endedAt ? (m.endedAt as unknown as Date).toISOString() : null,
      };
    });

  return {
    session: {
      id: session.id,
      name: session.name,
      status: session.status,
      endedAt: session.endedAt ? (session.endedAt as unknown as Date).toISOString() : null,
      createdAt: (session.createdAt as unknown as Date).toISOString(),
    },
    myStats: {
      gamesPlayed: myRow.gamesPlayed,
      wins: myRow.wins,
      losses: myRow.losses,
      pointsFor: myRow.pointsFor,
      pointsAgainst: myRow.pointsAgainst,
      rank,
      totalRanked: rankedPool.length,
      level: myRow.level,
    },
    ranking: rankedPool.map((p) => ({
      name: p.name,
      level: p.level,
      wins: p.wins,
      losses: p.losses,
      gamesPlayed: p.gamesPlayed,
    })),
    matches: myMatches,
  };
}
