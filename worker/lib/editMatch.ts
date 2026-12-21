// Editing the players of a match that is on a court or waiting in the queue (the
// queuemaster's "Edit players" button). Pure -- no database -- so the browser can
// use the same rules to decide what to offer, and the rules are easy to test. The
// route is POST /api/matches/:id/swap in worker/index.ts.
//
// Every edit is one swap: player `out` leaves match `matchId` and player `in`
// takes their exact spot (same team, same side). Where `in` comes from decides
// the rest:
//   - from the same match (`fromMatchId` = `matchId`): the two switch places --
//     how the host changes who partners with whom;
//   - from nowhere (`fromMatchId` = null): `in` was waiting, and `out` goes back
//     to waiting (no game is counted for them);
//   - from another match, on a court or queued: `out` and `in` trade places, so
//     `out` takes `in`'s old spot in that match.
// Nobody may end up in the same match twice or on two courts at once. A queued
// match may still hold a player who is on court right now -- the Auto queue plans
// those all the time, and a queued match simply waits until everyone in it is free.

export type EditableMatch = {
  id: number;
  status: string;
  team1: number[];
  team2: number[];
};

export type EditablePlayer = {
  id: number;
  name: string;
  approved: boolean;
  status: string;
};

export type SwapRequest = {
  matchId: number;
  out: number;
  in: number;
  // The match `in` is in right now: `matchId` itself, another match, or null when
  // they are waiting.
  fromMatchId: number | null;
};

export type SwapChange = { id: number; team1: number[]; team2: number[] };

export type SwapResult = { ok: true; changes: SwapChange[] } | { ok: false; error: string };

// Matches whose players can still be edited.
export function isEditableMatch(match: Pick<EditableMatch, "status">): boolean {
  return match.status === "ongoing" || match.status === "queued";
}

function playersOf(match: EditableMatch): number[] {
  return [...match.team1, ...match.team2];
}

function inMatch(match: EditableMatch, playerId: number): boolean {
  return playersOf(match).includes(playerId);
}

// The same match with every `from` id swapped for `to` (and `to` for `from`).
function exchange(match: EditableMatch, from: number, to: number): SwapChange {
  const swap = (id: number) => (id === from ? to : id === to ? from : id);
  return { id: match.id, team1: match.team1.map(swap), team2: match.team2.map(swap) };
}

// Waiting = approved, active, and in no match that is on a court or queued.
export function isWaiting(player: EditablePlayer, matches: EditableMatch[]): boolean {
  return (
    player.approved &&
    player.status === "active" &&
    !matches.some((m) => isEditableMatch(m) && inMatch(m, player.id))
  );
}

export function planPlayerSwap(
  matches: EditableMatch[],
  players: EditablePlayer[],
  request: SwapRequest,
): SwapResult {
  const nameOf = (id: number) => players.find((p) => p.id === id)?.name ?? "That player";
  const refresh = " Refresh and try again.";
  const match = matches.find((m) => m.id === request.matchId);
  if (!match || !isEditableMatch(match)) {
    return { ok: false, error: "This match has already finished or changed." + refresh };
  }
  if (!inMatch(match, request.out)) {
    return { ok: false, error: `${nameOf(request.out)} is no longer in this match.` + refresh };
  }
  if (request.in === request.out) return { ok: false, error: "Pick a different player." };

  let changes: SwapChange[];
  if (request.fromMatchId === match.id) {
    // Switching places inside the match.
    if (!inMatch(match, request.in)) {
      return { ok: false, error: `${nameOf(request.in)} is no longer in this match.` + refresh };
    }
    const sameTeam = [match.team1, match.team2].some((t) => t.includes(request.out) && t.includes(request.in));
    if (sameTeam) return { ok: false, error: `${nameOf(request.out)} and ${nameOf(request.in)} are already partners.` };
    changes = [exchange(match, request.out, request.in)];
  } else if (request.fromMatchId === null) {
    // A waiting player comes in.
    const incoming = players.find((p) => p.id === request.in);
    if (!incoming || !isWaiting(incoming, matches)) {
      return { ok: false, error: `${nameOf(request.in)} is no longer waiting.` + refresh };
    }
    changes = [exchange(match, request.out, request.in)];
  } else {
    // Trading places with someone in another match.
    const other = matches.find((m) => m.id === request.fromMatchId);
    if (!other || !isEditableMatch(other) || !inMatch(other, request.in)) {
      return { ok: false, error: `${nameOf(request.in)} is no longer in that match.` + refresh };
    }
    if (inMatch(match, request.in)) {
      return { ok: false, error: `${nameOf(request.in)} is already in this match.` };
    }
    if (inMatch(other, request.out)) {
      return { ok: false, error: `${nameOf(request.out)} is already in that match.` };
    }
    changes = [exchange(match, request.out, request.in), exchange(other, request.in, request.out)];
  }

  // The matches as they would be after the change.
  const after = matches.map((m) => {
    const changed = changes.find((c) => c.id === m.id);
    return changed ? { ...m, team1: changed.team1, team2: changed.team2 } : m;
  });
  for (const changed of changes) {
    const ids = [...changed.team1, ...changed.team2];
    if (new Set(ids).size !== ids.length) {
      return { ok: false, error: "Someone would be in the same match twice." };
    }
  }
  for (const id of [request.out, request.in]) {
    const courts = after.filter((m) => m.status === "ongoing" && inMatch(m, id)).length;
    if (courts > 1) return { ok: false, error: `${nameOf(id)} would be on two courts at once.` };
  }
  return { ok: true, changes };
}
