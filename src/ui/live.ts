import type { Court, Match, Player } from "../api";

// Small helpers for the Live (host) / Home (player) screen. Pure functions, no
// network and no React -- they only reshape data the pages have already loaded.

// Players eligible to appear in a new suggestion or custom match: approved, active,
// and not already on a court or already sitting in the actual queue.
//
// (Moved here unchanged from HostSession.tsx so the player's Home screen can
// show the same "Waiting" number the host's matchmaking works from.)
export function eligiblePoolFor(players: Player[], ongoing: Match[], queued: Match[]): Player[] {
  const busy = new Set([...ongoing, ...queued].flatMap((m) => [...m.team1, ...m.team2]));
  return players.filter((p) => p.approved && p.status === "active" && !busy.has(p.id));
}

export interface CourtSlot {
  court: Court;
  match: Match | null;
}

// One slot per court, in the order the courts are listed, each holding the
// match currently on it (or null when it's open). `extra` is any ongoing match
// that no listed court claims -- it shouldn't happen, but if it ever does the
// match must still show up rather than silently disappear.
//
// A court is occupied when some ongoing match is linked to it by stable id;
// only a match from before courtId existed (null) falls back to matching by
// label. This is the same rule the host page used to decide "open" courts (and
// mirrors worker/lib/courts.ts's isCourtOccupied), just applied court by court.
export function courtSlots(courts: Court[], ongoing: Match[]): { slots: CourtSlot[]; extra: Match[] } {
  const claimed = new Set<number>();
  const slots = courts.map((court) => {
    const match =
      ongoing.find((m) => !claimed.has(m.id) && (m.courtId != null ? m.courtId === court.id : m.courtLabel === court.label)) ??
      null;
    if (match) claimed.add(match.id);
    return { court, match };
  });
  return { slots, extra: ongoing.filter((m) => !claimed.has(m.id)) };
}

// The matches now on court that a queued match is still waiting for: any that has
// at least one of its players in it. This only happens with Auto queue's
// look-ahead -- the host's own queue never holds anyone who is on a court.
// Works on a display copy from withOpenSlots too (it looks at the real match).
export function matchesStillBlocking(queuedMatch: Match, ongoing: Match[]): Match[] {
  const real = originalOf(queuedMatch);
  const ids = new Set([...real.team1, ...real.team2]);
  return ongoing.filter((m) => [...m.team1, ...m.team2].some((id) => ids.has(id)));
}

// ---------------------------------------------------------------------------
// Open slots.
//
// Auto queue plans ahead, so a planned (auto) match can include players who are
// still on a court. Nobody is shown by name until they are actually free:
// their place reads "Open slot" (for players and the host alike), and fills in
// when their court finishes -- the server re-checks the plan at that moment,
// so the name that appears is someone who really is free. Matches the host
// made by hand are shown exactly as chosen.
//
// withOpenSlots() makes the DISPLAY copy of the queue: in each planned match,
// every player now on court is swapped for an id below zero (never a real
// player id; isOpenSlot() spots them). Pages hand that copy to everything that
// draws the queue -- the queue list, the "Next four" card, the player's Home
// card and their "you're up" alerts -- and keep the real queue for anything
// that decides who can play (waiting players, the match builder). So a player
// who is still playing doesn't see "Your next match: #2 in line" until they're
// off court.
// ---------------------------------------------------------------------------

export function isOpenSlot(id: number): boolean {
  return id < 0;
}

export const OPEN_SLOT_LABEL = "Open slot";

// A planned match with nobody to show yet: all four are still on court. It says so in
// one line instead of four "Open slot"s.
export const ALL_OPEN_LABEL = "Filled when courts finish";
export function isAllOpen(match: Pick<Match, "team1" | "team2">): boolean {
  return [...match.team1, ...match.team2].every(isOpenSlot);
}

// Display copy -> the real match it was made from (so e.g. "Waiting for Court 2
// to finish" can still be worked out from the real players).
const realMatch = new WeakMap<Match, Match>();

export function originalOf(match: Match): Match {
  return realMatch.get(match) ?? match;
}

export function withOpenSlots(queued: Match[], ongoing: Match[]): Match[] {
  const onCourt = new Set(ongoing.flatMap((m) => [...m.team1, ...m.team2]));
  let nextSlotId = -1;
  return queued.map((m) => {
    if (!m.auto) return m;
    const hide = (ids: number[]) => ids.map((id) => (onCourt.has(id) ? nextSlotId-- : id));
    const team1 = hide(m.team1);
    const team2 = hide(m.team2);
    if (team1.every((id, i) => id === m.team1[i]) && team2.every((id, i) => id === m.team2[i])) return m;
    const shown: Match = { ...m, team1, team2 };
    realMatch.set(shown, m);
    return shown;
  });
}

// "Court 1", "Court 1 and Court 2", "Court 1, Court 2 and Court 3".
export function joinLabels(labels: string[]): string {
  if (labels.length <= 1) return labels.join("");
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

// A player's next match in the queue, seen from their own side: where it sits in
// the queue (1 = first in line), who they partner and who they face.
export interface MyQueuedMatch {
  match: Match;
  position: number;
  partner: number | null;
  opponents: number[];
}

export function myQueuedMatch(playerId: number, queued: Match[]): MyQueuedMatch | null {
  const index = queued.findIndex((m) => m.team1.includes(playerId) || m.team2.includes(playerId));
  if (index === -1) return null;
  const match = queued[index];
  const ownTeam = match.team1.includes(playerId) ? match.team1 : match.team2;
  const otherTeam = ownTeam === match.team1 ? match.team2 : match.team1;
  return {
    match,
    position: index + 1,
    partner: ownTeam.find((id) => id !== playerId) ?? null,
    opponents: otherTeam,
  };
}

// How long a match has been on court, kept short for a card corner:
// "just started", "14m", "1h 05m".
export function playTime(startedAt: string): string {
  const mins = Math.floor((Date.now() - new Date(startedAt).getTime()) / 60000);
  if (mins < 1) return "just started";
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  return `${hours}h ${String(mins % 60).padStart(2, "0")}m`;
}
