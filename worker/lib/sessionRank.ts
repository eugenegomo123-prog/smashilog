// A session's ranking: the order, and who may stand on the podium. Pure (no
// database), so the Ranking tabs, the shared results image, the "top match"
// highlight and players' session history all place everyone the same way.

const LEVELS = ["A", "B", "C", "D", "E"];

export interface RankablePlayer {
  id: number;
  name: string;
  level: string;
  wins: number;
  losses: number;
  gamesPlayed: number;
  pointsFor: number;
  pointsAgainst: number;
}

// win% -> wins -> fewest losses -> average point difference -> skill level -> name
export function sessionRankCompare(a: RankablePlayer, b: RankablePlayer): number {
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

// Games needed for the podium: more than half of the most games anyone in the
// ranking has played (7 -> 4, 8 -> 5). 0 before the first result, when there is
// nothing to compare yet.
export function podiumMinGames(players: { gamesPlayed: number }[]): number {
  const most = players.reduce((max, p) => Math.max(max, p.gamesPlayed), 0);
  return most > 0 ? Math.floor(most / 2) + 1 : 0;
}

// Shown under the podium, and in the results image, when `heldBack` is true --
// otherwise a 100% player in 4th place looks like a mistake.
export function podiumRuleText(minGames: number): string {
  return `The podium needs at least ${minGames} games`;
}

export interface SessionRanking<T> {
  sorted: T[]; // everyone, best first: a player's place is their index + 1
  podium: T[]; // the first 3 of `sorted` at most; fewer when fewer have enough games
  rest: T[]; // everyone after the podium
  minGames: number;
  heldBack: boolean; // true when the minimum kept someone who has played off the podium
}

// Pass only ranked players (approved, not "chill"). The podium goes to the best
// three with enough games; everyone else follows in the usual order, so a 1-0
// player can be 4th but never 1st.
export function rankSession<T extends RankablePlayer>(players: T[]): SessionRanking<T> {
  const byResult = [...players].sort(sessionRankCompare);
  const minGames = podiumMinGames(byResult);
  const podium = byResult.filter((p) => p.gamesPlayed >= minGames).slice(0, 3);
  const onPodium = new Set(podium.map((p) => p.id));
  const rest = byResult.filter((p) => !onPodium.has(p.id));
  return {
    sorted: [...podium, ...rest],
    podium,
    rest,
    minGames,
    heldBack: byResult.slice(0, 3).some((p) => p.gamesPlayed > 0 && !onPodium.has(p.id)),
  };
}
