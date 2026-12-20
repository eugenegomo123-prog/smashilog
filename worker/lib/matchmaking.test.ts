// Unit tests for the matchmaking engine (worker/lib/matchmaking.ts).
//
// These exercise the pure functions directly with fixed inputs, so every
// scenario is deterministic and reproducible -- no database, no network, no
// wall-clock time (a fixed `now` is always passed in). Run with your existing
// test runner (vitest/jest-style `describe`/`it`/`expect` APIs assumed, same
// as worker/lib/rating.test.ts -- adjust the two imports at the top if this
// project uses a different one).
//
// NOTE: at the time this file was added, `vitest` itself was not installed in
// the sandbox used to write it (no package-registry access -- see the repo's
// git history around "Fix deploy failure: remove vitest devDependency" for
// why it isn't a devDependency yet), so these cases were additionally
// verified by hand against the compiled module with a plain Node/assert
// harness. See the completion report for those results. Once a test runner is
// added from an environment with registry access (which also regenerates
// package-lock.json to match), `npm test` should run this file as-is.

import { describe, it, expect } from "vitest";
import {
  generateSuggestedMatches,
  bestSplit,
  matchQuality,
  compareMetrics,
  completeBalancedMatch,
  normalizeMatchStyle,
  EMPTY_HISTORY,
  type PlayerForMatchmaking,
  type PairHistory,
  type MatchMetrics,
  type SuggestedMatch,
} from "./matchmaking";

let nextId = 1;
function player(level: string, overrides: Partial<PlayerForMatchmaking> = {}): PlayerForMatchmaking {
  return {
    id: nextId++,
    level,
    currentStreak: 0,
    pointsFor: 0,
    pointsAgainst: 0,
    gamesPlayed: 0,
    lastMatchEndedAt: null,
    preferredPartnerId: null,
    ...overrides,
  };
}

function idsOf(m: SuggestedMatch): Set<number> {
  return new Set([...m.team1, ...m.team2].map((p) => p.id));
}

function levelsOf(m: SuggestedMatch): string[] {
  return [...m.team1, ...m.team2].map((p) => p.level).sort();
}

function suggestionKey(m: SuggestedMatch): string {
  const t1 = m.team1
    .map((p) => p.id)
    .sort((a, b) => a - b)
    .join("-");
  const t2 = m.team2
    .map((p) => p.id)
    .sort((a, b) => a - b)
    .join("-");
  return [t1, t2].sort().join("|");
}

describe("generateSuggestedMatches", () => {
  // Test A -- four identical-level players.
  it("uses all four players and grades them excellent when every level matches", () => {
    nextId = 1;
    const pool = [player("B"), player("B"), player("B"), player("B")];
    const suggestions = generateSuggestedMatches(pool, EMPTY_HISTORY, 8, 1, 1000);
    expect(suggestions.length).toBeGreaterThanOrEqual(1);
    expect(idsOf(suggestions[0]).size).toBe(4);
    const q = matchQuality(
      [suggestions[0].team1[0].level, suggestions[0].team1[1].level],
      [suggestions[0].team2[0].level, suggestions[0].team2[1].level],
    );
    expect(q.grade).toBe("excellent");
  });

  // Test B -- same-level candidates vs. a wider-level candidate that waited longer.
  it("prefers a tight skill match over a wider-spread match even when the wider group waited far longer", () => {
    nextId = 1;
    const now = 10_000_000;
    const justPlayed = new Date(now).toISOString();
    const longWait = new Date(now - 10_000_000 * 60_000).toISOString();
    const as = [player("A", { lastMatchEndedAt: justPlayed }), player("A", { lastMatchEndedAt: justPlayed }), player("A", { lastMatchEndedAt: justPlayed }), player("A", { lastMatchEndedAt: justPlayed })];
    const bs = [player("B", { lastMatchEndedAt: longWait }), player("B", { lastMatchEndedAt: longWait })];
    const cs = [player("C", { lastMatchEndedAt: longWait }), player("C", { lastMatchEndedAt: longWait })];
    const suggestions = generateSuggestedMatches([...as, ...bs, ...cs], EMPTY_HISTORY, 8, 2, now);
    expect(levelsOf(suggestions[0])).toEqual(["A", "A", "A", "A"]);
  });

  // Test H -- insufficient players.
  it("returns no suggestions when fewer than 4 players are eligible", () => {
    nextId = 1;
    const pool = [player("C"), player("C"), player("C")];
    expect(generateSuggestedMatches(pool, EMPTY_HISTORY, 8, 2, 1000)).toEqual([]);
  });

  // Test E -- waiting-time fairness.
  it("prioritizes a longer-waiting, less-played group when skill quality is comparable", () => {
    nextId = 1;
    const now = 10_000_000;
    const soon = new Date(now - 60_000).toISOString();
    const long = new Date(now - 1_000_000_000).toISOString();
    const groupRecent = Array.from({ length: 4 }, () => player("C", { lastMatchEndedAt: soon, gamesPlayed: 5 }));
    const groupWaiting = Array.from({ length: 4 }, () => player("C", { lastMatchEndedAt: long, gamesPlayed: 1 }));
    const suggestions = generateSuggestedMatches([...groupRecent, ...groupWaiting], EMPTY_HISTORY, 1, 1, now);
    expect(suggestions.length).toBe(1);
    const ids = idsOf(suggestions[0]);
    for (const p of groupWaiting) expect(ids.has(p.id)).toBe(true);
  });

  // Test F -- consecutive games (just played vs. rested).
  it("favors rested players over a group that just came off a court", () => {
    nextId = 1;
    const now = 10_000_000;
    const justEnded = new Date(now).toISOString();
    const restedEnded = new Date(now - 600_000).toISOString();
    const justFinished = Array.from({ length: 4 }, () => player("C", { gamesPlayed: 2, lastMatchEndedAt: justEnded }));
    const rested = Array.from({ length: 4 }, () => player("C", { gamesPlayed: 2, lastMatchEndedAt: restedEnded }));
    const history: PairHistory = { ...EMPTY_HISTORY, justPlayedIds: new Set(justFinished.map((p) => p.id)) };
    const suggestions = generateSuggestedMatches([...justFinished, ...rested], history, 1, 1, now);
    expect(suggestions.length).toBe(1);
    const ids = idsOf(suggestions[0]);
    for (const p of rested) expect(ids.has(p.id)).toBe(true);
  });

  // Test M -- suggestion uniqueness.
  it("never returns the same 4-player group + team split twice", () => {
    nextId = 1;
    const pool = Array.from({ length: 12 }, (_, i) => player(["A", "B", "C", "D"][i % 4]));
    const suggestions = generateSuggestedMatches(pool, EMPTY_HISTORY, 8, 3, 1000);
    const keys = suggestions.map(suggestionKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  // Test N -- tie-breaking stability.
  it("produces identical output across repeated runs with identical inputs", () => {
    nextId = 1;
    const pool = Array.from({ length: 10 }, (_, i) => player(["A", "B", "C"][i % 3], { gamesPlayed: i % 3 }));
    const run1 = generateSuggestedMatches(pool, EMPTY_HISTORY, 8, 2, 5_000_000);
    const run2 = generateSuggestedMatches(pool, EMPTY_HISTORY, 8, 2, 5_000_000);
    expect(run1.map(suggestionKey)).toEqual(run2.map(suggestionKey));
  });
});

describe("bestSplit", () => {
  // Test C -- balanced adjacent levels.
  it("splits A,A,B,B into one A + one B per team rather than stacking", () => {
    nextId = 1;
    const pool = [player("A"), player("A"), player("B"), player("B")];
    const split = bestSplit(pool, EMPTY_HISTORY, 1000);
    expect([...new Set(split.team1.map((p) => p.level))].sort()).toEqual(["A", "B"]);
    expect([...new Set(split.team2.map((p) => p.level))].sort()).toEqual(["A", "B"]);
  });

  // Test G -- repeat partners.
  it("avoids pairing a player with their immediately-preceding partner when an alternative exists", () => {
    nextId = 1;
    const p1 = player("C");
    const p2 = player("C");
    const p3 = player("C");
    const p4 = player("C");
    const history: PairHistory = {
      ...EMPTY_HISTORY,
      lastPartnerOf: new Map([
        [p1.id, p2.id],
        [p2.id, p1.id],
      ]),
    };
    const split = bestSplit([p1, p2, p3, p4], history, 1000);
    const t1 = new Set(split.team1.map((p) => p.id));
    const t2 = new Set(split.team2.map((p) => p.id));
    const togetherAgain = (t1.has(p1.id) && t1.has(p2.id)) || (t2.has(p1.id) && t2.has(p2.id));
    expect(togetherAgain).toBe(false);
  });
});

describe("matchQuality", () => {
  // Test D -- equal team averages but wide individual skill differences.
  it("does not grade A+E vs A+E as excellent just because team sums match", () => {
    const q = matchQuality(["A", "E"], ["A", "E"]);
    expect(q.grade).not.toBe("excellent");
  });

  it("grades four identical levels as excellent", () => {
    const q = matchQuality(["C", "C"], ["C", "C"]);
    expect(q.grade).toBe("excellent");
  });
});

describe("compareMetrics", () => {
  it("never lets rotation/repeat fairness outrank a real skill-spread difference", () => {
    const spreadOne: MatchMetrics = {
      teamGapBucket: 0,
      mirrorPenalty: 0,
      smartClass: 0,
      maxSkillSpread: 1,
      totalSkillDistance: 4,
      teamStrengthDifference: 0,
      withinTeamSkillGap: 2,
      gamesPlayedPenalty: 0,
      waitPriority: 0,
      consecutiveGamePenalty: 0,
      repeatPartnerPenalty: 0,
      repeatOpponentPenalty: 0,
      matchupFrequencyPenalty: 0,
      tieBreak: 0,
    };
    const spreadZeroButWorstEverywhereElse: MatchMetrics = {
      teamGapBucket: 0,
      mirrorPenalty: 0,
      smartClass: 0,
      maxSkillSpread: 0,
      totalSkillDistance: 0,
      teamStrengthDifference: 0,
      withinTeamSkillGap: 0,
      gamesPlayedPenalty: 1_000_000,
      waitPriority: 1_000_000,
      consecutiveGamePenalty: 4,
      repeatPartnerPenalty: 100,
      repeatOpponentPenalty: 100,
      matchupFrequencyPenalty: 100,
      tieBreak: 0,
    };
    expect(compareMetrics(spreadZeroButWorstEverywhereElse, spreadOne)).toBeLessThan(0);
  });
});

// Match styles (sessions.matchStyle): "level" is the default and must behave
// exactly as before; "balanced" evens out the TEAMS (levels may mix); "smart"
// uses "level" when that gives a Fair-or-better match and an even mixed match
// otherwise.
describe("match styles", () => {
  const levelsOfSplit = (s: { team1: PlayerForMatchmaking[]; team2: PlayerForMatchmaking[] }) =>
    [s.team1.map((p) => p.level).sort().join("+"), s.team2.map((p) => p.level).sort().join("+")].sort();

  it("grades A+D vs A+D Uneven in level, Excellent in balanced and smart", () => {
    expect(matchQuality(["A", "D"], ["A", "D"]).grade).toBe("uneven");
    expect(matchQuality(["A", "D"], ["A", "D"], "balanced").grade).toBe("excellent");
    expect(matchQuality(["A", "D"], ["A", "D"], "smart").grade).toBe("excellent");
  });

  it("grades balanced by team difference only", () => {
    expect(matchQuality(["A", "D"], ["B", "C"], "balanced").grade).toBe("excellent"); // 7 vs 7
    expect(matchQuality(["A", "D"], ["B", "D"], "balanced").grade).toBe("good"); // 7 vs 6
    expect(matchQuality(["A", "A"], ["D", "D"], "balanced").grade).toBe("poor"); // 10 vs 4
    // Mirrored pairs cost less than merely equal totals.
    expect(matchQuality(["A", "D"], ["A", "D"], "balanced").cost).toBeLessThan(
      matchQuality(["A", "D"], ["B", "C"], "balanced").cost,
    );
  });

  it("smart keeps the level grade whenever it is Fair or better", () => {
    expect(matchQuality(["C", "C"], ["C", "B"], "smart")).toEqual(matchQuality(["C", "C"], ["C", "B"]));
  });

  it("balanced splits A, A, D, D into A+D vs A+D", () => {
    const four = [player("A"), player("A"), player("D"), player("D")];
    expect(levelsOfSplit(bestSplit(four, EMPTY_HISTORY, 0, "balanced"))).toEqual(["A+D", "A+D"]);
  });

  it("level (the default) is unchanged by the new styles", () => {
    const four = [player("A"), player("B"), player("C"), player("D")];
    expect(bestSplit(four, EMPTY_HISTORY, 0)).toEqual(bestSplit(four, EMPTY_HISTORY, 0, "level"));
    const pool = ["A", "B", "B", "C", "C", "C", "D", "D", "E"].map((l) => player(l));
    expect(generateSuggestedMatches(pool, EMPTY_HISTORY, 8, 2, 0)).toEqual(
      generateSuggestedMatches(pool, EMPTY_HISTORY, 8, 2, 0, "level"),
    );
  });

  it("balanced suggestions keep the teams even", () => {
    const pool = ["A", "A", "B", "C", "D", "D", "E", "E"].map((l) => player(l));
    const suggestions = generateSuggestedMatches(pool, EMPTY_HISTORY, 4, 2, 0, "balanced");
    expect(suggestions.length).toBeGreaterThan(0);
    for (const m of suggestions) {
      const q = matchQuality(
        [m.team1[0].level, m.team1[1].level],
        [m.team2[0].level, m.team2[1].level],
        "balanced",
      );
      expect(["excellent", "good"].includes(q.grade)).toBe(true);
    }
  });

  it("smart falls back to an even mixed match when no close-level match exists", () => {
    // Four players two levels apart in pairs: no Fair-or-better level match.
    const four = [player("A"), player("A"), player("D"), player("D")];
    expect(levelsOfSplit(bestSplit(four, EMPTY_HISTORY, 0, "smart"))).toEqual(["A+D", "A+D"]);
  });

  it("Balance match fills the open slots evenly, preferring fewer games on a tie", () => {
    const a = player("A");
    const d1 = player("D", { gamesPlayed: 3 });
    const d2 = player("D", { gamesPlayed: 0 });
    const c = player("C", { gamesPlayed: 0 });
    const b = player("B", { gamesPlayed: 0 });
    const result = completeBalancedMatch([a], [], [d1, d2, c, b], "balanced");
    expect(result).not.toBeNull();
    const t1 = result!.team1.map((p) => p.level).sort().join("+");
    const t2 = result!.team2.map((p) => p.level).sort().join("+");
    expect(matchQuality(result!.team1.map((p) => p.level) as [string, string], result!.team2.map((p) => p.level) as [string, string], "balanced").grade).toBe("excellent");
    expect([t1, t2].sort()).toEqual(["A+D", "B+C"]);
    expect([...result!.team1, ...result!.team2].some((p) => p.id === d1.id)).toBe(false);
  });

  it("unknown or missing styles fall back to level", () => {
    expect(normalizeMatchStyle(undefined)).toBe("level");
    expect(normalizeMatchStyle("chaos")).toBe("level");
    expect(normalizeMatchStyle("balanced")).toBe("balanced");
  });
});
