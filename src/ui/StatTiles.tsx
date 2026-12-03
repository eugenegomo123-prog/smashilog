import type { ReactNode } from "react";
import { CountUp } from "./CountUp";
import { Icon, type IconName } from "./Icon";

function Tile({ icon, label, children, accent }: { icon: IconName; label: string; children: ReactNode; accent?: boolean }) {
  return (
    <div className={accent ? "stat-tile accent" : "stat-tile"}>
      <Icon name={icon} size={18} />
      <div className="stat-num">{children}</div>
      <div className="stat-label">{label}</div>
    </div>
  );
}

// The three numbers at the top of the Live (host) / Home (player) screen:
// how many people are in the session, how many courts are in play out of the
// total, and how many players are waiting for a match. "Waiting" is worked out
// by the caller with the same rule matchmaking uses (see eligiblePoolFor in
// ./live.ts): approved, active, and not already on a court or in the queue.
// The same session numbers on one quiet line, for the player's Home -- where
// their own "on court / next match" card matters more and goes first. Courts
// in play are left out here: the Courts heading right below already says it.
export function StatStrip({ players, waiting }: { players: number; waiting: number }) {
  return (
    <div className="stat-strip" role="group" aria-label="Session at a glance">
      <span>
        <Icon name="users" size={16} />
        <b>{players}</b> {players === 1 ? "player" : "players"}
      </span>
      <span>
        <Icon name="hourglass" size={16} />
        <b>{waiting}</b> waiting
      </span>
    </div>
  );
}

export function StatTiles({
  players,
  courtsInPlay,
  courtCount,
  waiting,
}: {
  players: number;
  courtsInPlay: number;
  courtCount: number;
  waiting: number;
}) {
  return (
    <div className="stat-tiles" role="group" aria-label="Session at a glance">
      <Tile icon="users" label="Players">
        <CountUp value={players} />
      </Tile>
      <Tile icon="court" label="Courts" accent>
        <CountUp value={courtsInPlay} />
        <span className="stat-of">/{courtCount}</span>
      </Tile>
      <Tile icon="hourglass" label="Waiting">
        <CountUp value={waiting} />
      </Tile>
    </div>
  );
}
