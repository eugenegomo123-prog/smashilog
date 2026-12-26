import type { ReactNode } from "react";
import { Link } from "react-router-dom";

const DIFF_TITLE = "Average point difference per game";

function diffLabel(avgDiff: number): string {
  return avgDiff > 0 ? `+${avgDiff.toFixed(1)}` : avgDiff.toFixed(1);
}

function diffColor(avgDiff: number): string {
  return avgDiff > 0 ? "var(--good)" : avgDiff < 0 ? "var(--bad)" : "var(--muted)";
}

// The same average point difference for a podium place, on its own line inside
// .podium-record ("+6.7 diff"). Nothing for someone who hasn't played yet.
export function PodiumDiff({ player }: { player: { gamesPlayed: number; pointsFor: number; pointsAgainst: number } }) {
  if (!player.gamesPlayed) return null;
  const avgDiff = (player.pointsFor - player.pointsAgainst) / player.gamesPlayed;
  return (
    <span className="podium-diff" title={DIFF_TITLE}>
      <strong style={{ color: diffColor(avgDiff) }}>{diffLabel(avgDiff)}</strong> diff
    </span>
  );
}

// One row of a leaderboard (a Ranking tab, from 4th place down): position,
// picture, name with a line of detail under it, and win % with the average
// point difference on the right. The whole row is the tap target -- a button
// that opens the player's session matches, or a link to their profile.
//
// It replaces the wide table the Ranking tabs used to have, which needed
// sideways scrolling on a phone. `isMe` lights the row up green with a "You"
// tag so the signed-in player can find themselves at a glance. `winPct` is
// null for someone who hasn't played yet: they show "—" and "No games yet"
// instead of a misleading "0%".
//
// From tablet width up the same row spreads out into columns that line up from row to
// row -- games, W–L, a win bar, win %, average difference -- so the space between the
// name and the numbers is used (see "Ranking on wide screens" in styles.css). The
// pieces marked "wide" only exist there; "5W · 1L" under the name only on a phone.
export function RankRow({
  rank,
  avatar,
  name,
  nameExtra,
  sub,
  wins,
  losses,
  winPct,
  avgDiff,
  isMe,
  to,
  onClick,
}: {
  rank: number;
  avatar: ReactNode;
  name: string;
  nameExtra?: ReactNode;
  // Something extra under the name (the account ranking's tier).
  sub?: ReactNode;
  wins: number;
  losses: number;
  winPct: number | null;
  avgDiff: number;
  isMe?: boolean;
  to?: string;
  onClick?: () => void;
}) {
  const cls = isMe ? "rank-row me" : "rank-row";
  const body = (
    <>
      <span className="rank-pos">{rank}</span>
      <span className="rank-ava">{avatar}</span>
      <span className="rank-main">
        <span className="rank-name">
          <span className="rank-name-text">{name}</span>
          {nameExtra}
          {isMe && <span className="you-chip sm">You</span>}
        </span>
        <span className="rank-sub">
          {sub}
          <span className="rank-record">
            {wins}W · {losses}L
          </span>
        </span>
      </span>
      <span className="rank-wide">{wins + losses}</span>
      <span className="rank-wide">
        {wins}–{losses}
      </span>
      <span className="rank-stat">
        <span className={winPct !== null && winPct >= 50 ? "rank-bar good" : "rank-bar"} aria-hidden="true">
          <i style={{ width: `${winPct ?? 0}%` }} />
        </span>
        {winPct === null ? (
          <>
            <span className="rank-pct muted">—</span>
            <span className="rank-diff none">
              No games yet
            </span>
          </>
        ) : (
          <>
            <span className="rank-pct">{winPct}%</span>
            <span className="rank-diff" style={{ color: diffColor(avgDiff) }} title={DIFF_TITLE}>
              {diffLabel(avgDiff)}
            </span>
          </>
        )}
      </span>
    </>
  );
  return to ? (
    <Link className={cls} to={to}>
      {body}
    </Link>
  ) : (
    <button type="button" className={cls} onClick={onClick}>
      {body}
    </button>
  );
}

// The small heading line above the rows.
export function RankLegend() {
  return (
    <div className="rank-legend" aria-hidden="true">
      <span className="rank-legend-player">Player</span>
      <span className="rank-legend-short">Win % · Avg diff</span>
      <span className="rank-wide">Games</span>
      <span className="rank-wide">W–L</span>
      <span className="rank-wide rank-legend-pct">Win %</span>
      <span className="rank-wide">Avg diff</span>
    </div>
  );
}
