// Reading a typed badminton score. Pure, and shared by the score boxes in the
// browser and the server, so both agree on what counts as a score. It exists
// because "21," used to turn into "not a number", travel as an empty value and be
// saved as 0 without anyone noticing.

export const MAX_SCORE = 99;

// What a score box keeps of what was typed: digits only, at most two.
export function cleanScoreInput(text: string): string {
  return text.replace(/\D/g, "").slice(0, 2);
}

// A whole number from 0 to 99, or null for anything else (empty, "2a", null, 21.5).
export function parseScore(value: unknown): number | null {
  if (typeof value === "string") {
    const text = value.trim();
    return /^\d{1,2}$/.test(text) ? Number(text) : null;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_SCORE) return null;
  return value;
}
