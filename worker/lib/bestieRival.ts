// Bestie and Rival -- the two "who" highlights of a player's partner stats.
//
//   Bestie: the partner they win the most with (highest win % together) --
//           only someone they win at least half their games with (50%+).
//   Rival:  the opponent they do worst against (lowest win % against them) --
//           only someone they win less than half their games against (<50%).
//   Both need 3+ games with / against that person.
//
// Pure functions (no database, no network), so the same rules run in two
// places: the browser picks them for "me" from /api/me/partner-stats (see
// src/partnerStats.tsx), and the server picks them for another player's
// profile (GET /api/accounts/:id/profile), which sends only these two -- never
// the full partner / head-to-head lists, which stay private to the account.

// Only someone played at least this many games with (Bestie) or against
// (Rival) counts. Below that, one lucky or unlucky game swings the percentage
// wildly -- 1-0 together would be a "100% bestie".
export const MIN_GAMES_FOR_BESTIE_OR_RIVAL = 3;

// The win-rate line between the two: a Bestie wins at least this % together,
// a Rival is someone they win less than this % against. So a partner they
// mostly lose with is never a "bestie", and an opponent they mostly beat is
// never a "rival" -- the card says there's none yet instead.
export const BESTIE_RIVAL_WIN_PCT = 50;

export interface BestieRivalRecord {
  name: string;
  wins: number;
  losses: number;
  gamesPlayed: number;
}

// Exact win share, not the rounded % shown on screen, so two records that both
// display as "67%" (2-1 and 4-2, say) still compare correctly.
function winShare(r: { wins: number; gamesPlayed: number }) {
  return r.gamesPlayed > 0 ? r.wins / r.gamesPlayed : 0;
}

// Highest win % together among partners with 3+ games and a 50%+ win rate.
// Equal win % goes to whoever has more games together (the steadier record),
// then A-Z. Null when no partner qualifies yet.
export function pickBestie<T extends BestieRivalRecord>(partners: T[]): T | null {
  const pool = partners.filter(
    (p) => p.gamesPlayed >= MIN_GAMES_FOR_BESTIE_OR_RIVAL && winShare(p) * 100 >= BESTIE_RIVAL_WIN_PCT,
  );
  if (pool.length === 0) return null;
  return [...pool].sort(
    (a, b) => winShare(b) - winShare(a) || b.gamesPlayed - a.gamesPlayed || a.name.localeCompare(b.name),
  )[0];
}

// Lowest win % against among opponents faced 3+ times with a win rate under
// 50%. Same tie-breaks as pickBestie. Null when no opponent qualifies yet.
export function pickRival<T extends BestieRivalRecord>(opponents: T[]): T | null {
  const pool = opponents.filter(
    (p) => p.gamesPlayed >= MIN_GAMES_FOR_BESTIE_OR_RIVAL && winShare(p) * 100 < BESTIE_RIVAL_WIN_PCT,
  );
  if (pool.length === 0) return null;
  return [...pool].sort(
    (a, b) => winShare(a) - winShare(b) || b.gamesPlayed - a.gamesPlayed || a.name.localeCompare(b.name),
  )[0];
}

// Just the fields the screen shows, so nothing else rides along.
export function slimRecord(r: BestieRivalRecord | null): BestieRivalRecord | null {
  return r ? { name: r.name, wins: r.wins, losses: r.losses, gamesPlayed: r.gamesPlayed } : null;
}
