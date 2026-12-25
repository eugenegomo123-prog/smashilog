// Which phone alert a player should get right now: "You're up" when their match is on a
// court, "You're next" when it is first in the queue. Pure. Who gets one and when is
// worker/lib/pushAlerts.ts; the sending itself is worker/lib/push.ts.

export type AlertMatch = {
  id: number;
  status: string;
  courtId: string | null;
  courtLabel: string;
  team1: number[];
  team2: number[];
  auto: boolean;
  queuePosition: number | null;
};

export type PlayerAlert = {
  // What it is about, so the same thing is never announced twice to one phone.
  key: string;
  title: string;
  body: string;
};

export function alertFor(
  playerId: number,
  matches: AlertMatch[],
  nameOf: (playerId: number) => string,
  courts: { id: string; label: string }[],
): PlayerAlert | null {
  const has = (m: AlertMatch, id: number) => m.team1.includes(id) || m.team2.includes(id);
  // "You & Ben vs Rico & Bea", from this player's side.
  const lineUp = (m: AlertMatch) => {
    const [mine, theirs] = m.team1.includes(playerId) ? [m.team1, m.team2] : [m.team2, m.team1];
    const partner = mine.filter((id) => id !== playerId).map(nameOf);
    return `${["You", ...partner].join(" & ")} vs ${theirs.map(nameOf).join(" & ")}`;
  };

  const ongoing = matches.filter((m) => m.status === "ongoing");
  const playing = ongoing.find((m) => has(m, playerId));
  if (playing) {
    const court = courts.find((c) => c.id === playing.courtId)?.label ?? playing.courtLabel;
    return { key: `court:${playing.id}`, title: `You're up on ${court}`, body: lineUp(playing) };
  }

  const next = matches
    .filter((m) => m.status === "queued")
    .sort((a, b) => (a.queuePosition ?? 0) - (b.queuePosition ?? 0))[0];
  if (!next || !has(next, playerId)) return null;
  // Planned players who are still on court aren't named, same as the Open slots on
  // screen (src/ui/live.ts): the plan may still change.
  const open = next.auto && [...next.team1, ...next.team2].some((id) => ongoing.some((m) => has(m, id)));
  return {
    key: `next:${next.id}`,
    title: "You're next",
    body: open ? "Get ready: you play on the next open court." : `Get ready: ${lineUp(next)}`,
  };
}
