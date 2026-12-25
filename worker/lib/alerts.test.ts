// Unit tests for which phone alert a player gets (worker/lib/alerts.ts). Same stand-in
// vitest-style describe / it / expect as the other test files here.

import { describe, it, expect } from "vitest";
import { alertFor, type AlertMatch } from "./alerts";

const names: Record<number, string> = { 1: "Ana", 2: "Ben", 3: "Cai", 4: "Dan", 5: "Eva", 6: "Fe", 7: "Gio", 8: "Hal" };
const nameOf = (id: number) => names[id];
const courts = [{ id: "c1", label: "Center" }];
const match = (id: number, status: string, team1: number[], team2: number[], extra: Partial<AlertMatch> = {}): AlertMatch => ({
  id,
  status,
  team1,
  team2,
  courtId: status === "ongoing" ? "c1" : null,
  courtLabel: "Court #1",
  auto: false,
  queuePosition: null,
  ...extra,
});

describe("alertFor", () => {
  const onCourt = match(10, "ongoing", [1, 2], [3, 4]);
  it("tells a player on court which court (its current name) and who's playing", () => {
    expect(alertFor(4, [onCourt], nameOf, courts)).toEqual({
      key: "court:10",
      title: "You're up on Center",
      body: "You & Cai vs Ana & Ben",
    });
  });
  it("tells only the first match in the queue to get ready", () => {
    const first = match(11, "queued", [5, 6], [7, 8], { queuePosition: 0 });
    const second = match(12, "queued", [5, 7], [6, 8], { queuePosition: 1 });
    expect(alertFor(5, [second, onCourt, first], nameOf, courts)).toEqual({
      key: "next:11",
      title: "You're next",
      body: "Get ready: You & Fe vs Gio & Hal",
    });
    expect(alertFor(1, [first, second], nameOf, courts)).toBe(null);
  });
  it("doesn't name planned players who are still on court", () => {
    const planned = match(13, "queued", [5, 1], [7, 8], { queuePosition: 0, auto: true });
    expect(alertFor(5, [onCourt, planned], nameOf, courts)?.body).toBe("Get ready: you play on the next open court.");
    // Ana is still playing: she hears about her court, not about the plan.
    expect(alertFor(1, [onCourt, planned], nameOf, courts)?.key).toBe("court:10");
  });
  it("says nothing to someone who isn't playing or next", () => {
    expect(alertFor(5, [onCourt, match(9, "completed", [5, 6], [7, 8])], nameOf, courts)).toBe(null);
  });
});
