// Scores typed on a court card but not saved yet, kept per match so they survive
// switching tabs or the phone reloading the page. Only on this device, and gone once
// the match is ended or removed (or the browser tab is closed).
const key = (matchId: number) => `smashilog_score_${matchId}`;

export function readScoreDraft(matchId: number): [string, string] {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key(matchId)) ?? "null");
    if (Array.isArray(saved) && typeof saved[0] === "string" && typeof saved[1] === "string") {
      return [saved[0], saved[1]];
    }
  } catch {
    // Storage unavailable or unreadable: start with empty boxes.
  }
  return ["", ""];
}

export function saveScoreDraft(matchId: number, score1: string, score2: string) {
  try {
    if (score1 === "" && score2 === "") sessionStorage.removeItem(key(matchId));
    else sessionStorage.setItem(key(matchId), JSON.stringify([score1, score2]));
  } catch {
    // Storage unavailable: the boxes still work, they just aren't kept.
  }
}

export function clearScoreDraft(matchId: number) {
  saveScoreDraft(matchId, "", "");
}
