// Unit tests for the "Edit players" swap rules (worker/lib/editMatch.ts).
// Same stand-in vitest-style describe / it / expect as the other test files here
// (see the note at the top of matchmaking.test.ts).

import { describe, it, expect } from "vitest";
import { isWaiting, planPlayerSwap, type EditableMatch, type EditablePlayer } from "./editMatch";

const player = (id: number, extra: Partial<EditablePlayer> = {}): EditablePlayer => ({
  id,
  name: `P${id}`,
  approved: true,
  status: "active",
  ...extra,
});
const match = (id: number, status: string, team1: number[], team2: number[]): EditableMatch => ({
  id,
  status,
  team1,
  team2,
});

// Court 1: 1+2 vs 3+4. Court 2: 5+6 vs 7+8. Queue: 9+10 vs 11+12, then a planned
// match 1+5 vs 9+13 (1 and 5 still on court). Waiting: 14, 15. 16 is resting.
const players = Array.from({ length: 16 }, (_, i) => player(i + 1, i + 1 === 16 ? { status: "resting" } : {}));
const matches = [
  match(100, "ongoing", [1, 2], [3, 4]),
  match(101, "ongoing", [5, 6], [7, 8]),
  match(102, "queued", [9, 10], [11, 12]),
  match(103, "queued", [1, 5], [9, 13]),
  match(90, "completed", [14, 15], [16, 2]),
];

describe("planPlayerSwap", () => {
  it("puts a waiting player in the exact spot of the player taken out", () => {
    const r = planPlayerSwap(matches, players, { matchId: 100, out: 2, in: 14, fromMatchId: null });
    expect(r).toEqual({ ok: true, changes: [{ id: 100, team1: [1, 14], team2: [3, 4] }] });
  });

  it("switches places inside a match to change partners", () => {
    const r = planPlayerSwap(matches, players, { matchId: 100, out: 2, in: 3, fromMatchId: 100 });
    expect(r).toEqual({ ok: true, changes: [{ id: 100, team1: [1, 3], team2: [2, 4] }] });
  });

  it("refuses to 'switch' two partners (nothing would change)", () => {
    const r = planPlayerSwap(matches, players, { matchId: 100, out: 1, in: 2, fromMatchId: 100 });
    expect(r.ok).toBe(false);
  });

  it("trades two players between courts", () => {
    const r = planPlayerSwap(matches, players, { matchId: 100, out: 2, in: 6, fromMatchId: 101 });
    expect(r).toEqual({
      ok: true,
      changes: [
        { id: 100, team1: [1, 6], team2: [3, 4] },
        { id: 101, team1: [5, 2], team2: [7, 8] },
      ],
    });
  });

  it("trades a player on court with one in the queue", () => {
    const r = planPlayerSwap(matches, players, { matchId: 100, out: 3, in: 11, fromMatchId: 102 });
    expect(r).toEqual({
      ok: true,
      changes: [
        { id: 100, team1: [1, 2], team2: [11, 4] },
        { id: 102, team1: [9, 10], team2: [3, 12] },
      ],
    });
  });

  it("trades between two queued matches", () => {
    const r = planPlayerSwap(matches, players, { matchId: 102, out: 10, in: 13, fromMatchId: 103 });
    expect(r.ok).toBe(true);
  });

  it("never puts someone in the same match twice", () => {
    // 9 is in both queued matches: trading 9 (from 103) into 102 would double him up.
    const r = planPlayerSwap(matches, players, { matchId: 102, out: 10, in: 9, fromMatchId: 103 });
    expect(r.ok).toBe(false);
    // 1 is on court 1 and planned in 103: bringing 13 from 103 into court 1 in 1's
    // place would send 1 into 103 -- where 1 already is.
    const r2 = planPlayerSwap(matches, players, { matchId: 100, out: 1, in: 13, fromMatchId: 103 });
    expect(r2.ok).toBe(false);
  });

  it("never puts someone on two courts at once", () => {
    // 5 is on court 2 and planned in 103. Trading 5 out of 103 onto court 1 (for 2)
    // would put 5 on both courts.
    const r = planPlayerSwap(matches, players, { matchId: 100, out: 2, in: 5, fromMatchId: 103 });
    expect(r).toEqual({ ok: false, error: "P5 would be on two courts at once." });
  });

  it("lets a queued match hold a player who is on court right now", () => {
    // 102 waits for court 1's player 4 -- allowed, it just can't start yet.
    const r = planPlayerSwap(matches, players, { matchId: 102, out: 12, in: 4, fromMatchId: 100 });
    expect(r.ok).toBe(true);
  });

  it("only takes players who are really waiting", () => {
    expect(planPlayerSwap(matches, players, { matchId: 100, out: 2, in: 16, fromMatchId: null }).ok).toBe(false);
    expect(planPlayerSwap(matches, players, { matchId: 100, out: 2, in: 9, fromMatchId: null }).ok).toBe(false);
    const pending = [...players, player(17, { approved: false })];
    expect(planPlayerSwap(matches, pending, { matchId: 100, out: 2, in: 17, fromMatchId: null }).ok).toBe(false);
  });

  it("refuses matches that are finished, and players who already left", () => {
    expect(planPlayerSwap(matches, players, { matchId: 90, out: 14, in: 15, fromMatchId: null }).ok).toBe(false);
    expect(planPlayerSwap(matches, players, { matchId: 100, out: 9, in: 14, fromMatchId: null }).ok).toBe(false);
    expect(planPlayerSwap(matches, players, { matchId: 100, out: 2, in: 7, fromMatchId: 102 }).ok).toBe(false);
  });
});

describe("isWaiting", () => {
  it("is approved + active and in no court or queued match", () => {
    expect(isWaiting(players[13], matches)).toBe(true); // 14 (only in a completed match)
    expect(isWaiting(players[12], matches)).toBe(false); // 13 is planned in 103
    expect(isWaiting(players[15], matches)).toBe(false); // 16 is resting
  });
});
