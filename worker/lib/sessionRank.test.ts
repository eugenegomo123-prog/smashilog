import { describe, expect, it } from "vitest";
import { podiumMinGames, rankSession, type RankablePlayer } from "./sessionRank";

let nextId = 1;
function player(name: string, wins: number, losses: number, diff = 0): RankablePlayer {
  const gamesPlayed = wins + losses;
  return { id: nextId++, name, level: "C", wins, losses, gamesPlayed, pointsFor: 100 + diff, pointsAgainst: 100 };
}
const names = (list: RankablePlayer[]) => list.map((p) => p.name);

describe("podiumMinGames", () => {
  it("is more than half of the most games played", () => {
    const min = (n: number) => podiumMinGames([{ gamesPlayed: n }, { gamesPlayed: 0 }]);
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map(min)).toEqual([0, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
    expect(podiumMinGames([])).toBe(0);
  });
});

describe("rankSession", () => {
  it("keeps 4-0 first when the most played is 7", () => {
    const r = rankSession([player("Jek", 6, 1), player("Ian", 4, 0), player("Pajuls", 6, 1, 47), player("Red", 5, 1)]);
    expect(names(r.podium)).toEqual(["Ian", "Pajuls", "Jek"]);
    expect(names(r.rest)).toEqual(["Red"]);
    expect(r.heldBack).toBe(false);
  });

  it("puts 4-0 fourth when the most played is 8 (exactly half is not enough)", () => {
    const r = rankSession([player("Ian", 4, 0), player("A", 7, 1), player("B", 6, 2), player("C", 5, 3), player("D", 4, 4)]);
    expect(names(r.sorted)).toEqual(["A", "B", "C", "Ian", "D"]);
    expect(r.minGames).toBe(5);
    expect(r.heldBack).toBe(true);
  });

  it("leaves podium places empty when too few have enough games", () => {
    const r = rankSession([player("Late", 1, 0), player("A", 5, 1), player("B", 2, 3), player("New", 0, 0)]);
    expect(names(r.podium)).toEqual(["A", "B"]);
    expect(names(r.rest)).toEqual(["Late", "New"]);
  });

  it("works as before when nobody has played yet, and with nobody at all", () => {
    const r = rankSession([player("C", 0, 0), player("A", 0, 0), player("B", 0, 0), player("D", 0, 0)]);
    expect(names(r.podium)).toEqual(["A", "B", "C"]);
    expect(r.heldBack).toBe(false);
    expect(rankSession([]).podium).toEqual([]);
  });

  it("after the first match, ranks its players above people who haven't played, without a note", () => {
    const r = rankSession([player("W1", 1, 0), player("W2", 1, 0), player("L1", 0, 1), player("New", 0, 0)]);
    expect(names(r.sorted)).toEqual(["W1", "W2", "L1", "New"]);
    expect(r.heldBack).toBe(false);
  });

  it("never loses or repeats a player, and does not reorder the list it was given", () => {
    const input = Array.from({ length: 26 }, (_, i) => player(`P${i}`, i % 5, (i * 7) % 4, i));
    const before = names(input);
    const r = rankSession(input);
    expect(new Set(r.sorted.map((p) => p.id)).size).toBe(26);
    expect(r.sorted).toHaveLength(26);
    expect(names(input)).toEqual(before);
  });
});
