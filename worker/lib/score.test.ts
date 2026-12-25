// Unit tests for reading typed scores (worker/lib/score.ts). Same stand-in
// vitest-style describe / it / expect as the other test files here.

import { describe, it, expect } from "vitest";
import { cleanScoreInput, parseScore } from "./score";

describe("cleanScoreInput", () => {
  it("keeps digits only, at most two", () => {
    expect(cleanScoreInput("21,")).toBe("21");
    expect(cleanScoreInput(" 1 9")).toBe("19");
    expect(cleanScoreInput("-")).toBe("");
    expect(cleanScoreInput("215")).toBe("21");
  });
});

describe("parseScore", () => {
  it("accepts whole numbers from 0 to 99, typed or sent as numbers", () => {
    expect(parseScore("0")).toBe(0);
    expect(parseScore("21")).toBe(21);
    expect(parseScore(30)).toBe(30);
  });
  it("refuses everything that used to be saved as 0", () => {
    expect(parseScore("")).toBe(null);
    expect(parseScore("21,")).toBe(null);
    expect(parseScore(null)).toBe(null);
    expect(parseScore(undefined)).toBe(null);
    expect(parseScore(NaN)).toBe(null);
    expect(parseScore(21.5)).toBe(null);
    expect(parseScore(-1)).toBe(null);
    expect(parseScore(100)).toBe(null);
  });
});
