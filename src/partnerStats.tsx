import { Link } from "react-router-dom";
import { LEVEL_ICON, LEVEL_LABEL, type Level } from "./api";
import { initialsOf } from "./initials";
import { Icon } from "./ui/Icon";

// Same shape as api.ts's getPartnerStats() response -- kept here (rather
// than imported from api.ts) the same way overallRecord.tsx keeps its own
// copy of getOverallStats()'s shape, since this is the shared module both
// PlayerHome.tsx's Stats-tab preview and the full PartnerStatsPage build on.
export interface PartnerRecord {
  name: string;
  gamesPlayed: number;
  wins: number;
  losses: number;
}

export interface OpponentLevelRecord {
  level: string;
  gamesPlayed: number;
  wins: number;
  losses: number;
}

export interface HeadToHeadRecord {
  name: string;
  gamesPlayed: number;
  wins: number;
  losses: number;
}

export interface PartnerStatsData {
  partners: PartnerRecord[];
  opponentLevels: OpponentLevelRecord[];
  headToHead: HeadToHeadRecord[];
}

export function winRatePct(wins: number, gamesPlayed: number): number {
  return gamesPlayed > 0 ? Math.round((wins / gamesPlayed) * 100) : 0;
}

// Bestie and Rival only count someone you've played at least this many games
// with (Bestie) or against (Rival). Below that, one lucky or unlucky game
// swings the percentage wildly -- 1-0 together would be a "100% bestie".
export const MIN_GAMES_FOR_BESTIE_OR_RIVAL = 3;

type Record3 = { name: string; wins: number; gamesPlayed: number };

// Exact win share, not the rounded % shown on screen, so two records that both
// display as "67%" (2-1 and 4-2, say) still compare correctly.
function winShare(r: Record3) {
  return r.gamesPlayed > 0 ? r.wins / r.gamesPlayed : 0;
}

// Your Bestie: the partner you win the most with -- highest win % together,
// among partners you've played 3+ games with. Equal win % goes to whoever
// you've played more games with (the steadier record), then A-Z. Null when no
// partner has reached 3 games yet.
export function pickBestie<T extends Record3>(partners: T[]): T | null {
  const pool = partners.filter((p) => p.gamesPlayed >= MIN_GAMES_FOR_BESTIE_OR_RIVAL);
  if (pool.length === 0) return null;
  return [...pool].sort(
    (a, b) => winShare(b) - winShare(a) || b.gamesPlayed - a.gamesPlayed || a.name.localeCompare(b.name),
  )[0];
}

// Your Rival: the opponent you do worst against -- lowest win % against them,
// among opponents you've faced 3+ times. Same tie-breaks as pickBestie. Null
// when no opponent has reached 3 games yet.
export function pickRival<T extends Record3>(opponents: T[]): T | null {
  const pool = opponents.filter((p) => p.gamesPlayed >= MIN_GAMES_FOR_BESTIE_OR_RIVAL);
  if (pool.length === 0) return null;
  return [...pool].sort(
    (a, b) => winShare(a) - winShare(b) || b.gamesPlayed - a.gamesPlayed || a.name.localeCompare(b.name),
  )[0];
}

// One of the two side-by-side cards. `kind` picks the label, icon and colour;
// `record` is null until someone qualifies, and then the card says what it
// takes to get one instead of leaving a gap.
function BestieRivalCard({
  kind,
  record,
}: {
  kind: "bestie" | "rival";
  record: { name: string; wins: number; losses: number; gamesPlayed: number } | null;
}) {
  const bestie = kind === "bestie";
  const pct = record ? winRatePct(record.wins, record.gamesPlayed) : 0;
  return (
    <div className={`duo-card ${kind}`}>
      <div className="duo-label">
        <Icon name={bestie ? "heart" : "swords"} size={14} strokeWidth={2.2} />
        {bestie ? "Bestie" : "Rival"}
      </div>
      {record ? (
        <>
          <div className="duo-who">
            <span className="avatar duo-avatar" aria-hidden="true">
              {initialsOf(record.name)}
            </span>
            <div className="duo-name">{record.name}</div>
          </div>
          <div className="duo-pct" style={{ color: pct >= 50 ? "var(--good)" : "var(--bad)" }}>
            {pct}%
          </div>
          <div className="duo-sub">
            {bestie ? "win rate together" : "your win rate vs them"}
            <br />
            {record.wins}-{record.losses} in {record.gamesPlayed} games
          </div>
        </>
      ) : (
        <div className="duo-empty">
          {bestie
            ? `Play ${MIN_GAMES_FOR_BESTIE_OR_RIVAL}+ games with the same partner to find your bestie.`
            : `Face the same opponent ${MIN_GAMES_FOR_BESTIE_OR_RIVAL}+ times to find your rival.`}
        </div>
      )}
    </div>
  );
}

// Bestie (best win % WITH a partner) and Rival (worst win % AGAINST an
// opponent), side by side. Both only count players with 3+ games -- see
// MIN_GAMES_FOR_BESTIE_OR_RIVAL. Shown on PlayerHome's Stats tab and at the
// top of the full PartnerStatsPage.
export function BestieRival({ stats }: { stats: PartnerStatsData }) {
  return (
    <div className="duo-grid">
      <BestieRivalCard kind="bestie" record={pickBestie(stats.partners)} />
      <BestieRivalCard kind="rival" record={pickRival(stats.headToHead)} />
    </div>
  );
}

// A single ranked "#N name · W-L in N games" row with a win-rate figure on
// the right -- one row of the Win-rate-by-partner and Head-to-head lists,
// both in the Stats-tab preview (top 3) and the full PartnerStatsPage (every
// row, numbered the same way). Meant to be rendered inside a .record-list
// container (below), not .stack -- a plain list of these used to double up
// as separate .card rows, whose "card + card" margin rule (meant for a
// vertical stack of full cards) added extra, uneven-looking space between
// them on top of the stack's own gap.
export function RecordRow({
  rank,
  label,
  wins,
  losses,
  gamesPlayed,
}: {
  rank: number;
  label: string;
  wins: number;
  losses: number;
  gamesPlayed: number;
}) {
  const pct = winRatePct(wins, gamesPlayed);
  return (
    <div className="record-row">
      <div className="record-rank">{rank}</div>
      <div className="record-main">
        <div className="record-name">{label}</div>
        <div className="record-sub">
          {wins}-{losses} · {gamesPlayed} game{gamesPlayed === 1 ? "" : "s"}
        </div>
      </div>
      <div className="record-pct" style={{ color: pct >= 50 ? "var(--good)" : "var(--bad)" }}>
        {pct}%
      </div>
    </div>
  );
}

// Compact strip of tiles, one per opponent level actually faced (A-E, so at
// most 5) -- unlike partners/headToHead this never needs truncating, so it's
// shown in full both in the Stats-tab preview and on the full page, just as
// this one compact block. A real CSS grid with a fixed column count (rather
// than flex-wrap) so every tile is the same size and lines up in one neat
// row regardless of how many levels have been faced; plain divs rather than
// .card, both because .card's 16px padding is too heavy for a tile this
// narrow and because ".card + .card" adds a top margin between adjacent
// cards that (meant for a vertical stack) misaligned these when they sat
// side by side in a row.
export function OpponentLevelStrip({ opponentLevels }: { opponentLevels: OpponentLevelRecord[] }) {
  if (opponentLevels.length === 0) return null;
  return (
    <div>
      <h3 className="section-title">Performance vs. opponent level</h3>
      <div className="level-stat-grid" style={{ gridTemplateColumns: `repeat(${opponentLevels.length}, 1fr)` }}>
        {opponentLevels.map((o) => {
          const pct = winRatePct(o.wins, o.gamesPlayed);
          return (
            <div key={o.level} className="level-stat-tile">
              <div className="level-stat-icon" title={LEVEL_LABEL[o.level as Level]}>
                {LEVEL_ICON[o.level as Level]}
              </div>
              <div className="level-stat-label">{o.level}</div>
              <div className="level-stat-pct" style={{ color: pct >= 50 ? "var(--good)" : "var(--bad)" }}>
                {pct}%
              </div>
              <div className="level-stat-games">
                {o.gamesPlayed} game{o.gamesPlayed === 1 ? "" : "s"}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// How many head-to-head rows the Stats-tab preview shows before handing off to
// the full page ("Show all") -- keeps the always-visible tab short.
const PREVIEW_COUNT = 3;

// The preview shown inline on PlayerHome's Stats tab: Bestie and Rival, the
// opponent-level strip in full (it's short), and the top 3 head-to-head
// records, with a link to PartnerStatsPage for everything -- including the
// full win-rate-by-partner list, which the tab itself no longer shows (Bestie
// replaced it).
export function PartnerStatsPreview({ stats }: { stats: PartnerStatsData }) {
  const { partners, opponentLevels, headToHead } = stats;
  if (partners.length === 0 && opponentLevels.length === 0 && headToHead.length === 0) return null;

  const hasMore = partners.length > 0 || headToHead.length > PREVIEW_COUNT;

  return (
    <div className="stack">
      <BestieRival stats={stats} />

      <OpponentLevelStrip opponentLevels={opponentLevels} />

      {headToHead.length > 0 && (
        <div>
          <h3 className="section-title">Head-to-head records</h3>
          <div className="record-list">
            {headToHead.slice(0, PREVIEW_COUNT).map((h, i) => (
              <RecordRow
                key={h.name}
                rank={i + 1}
                label={h.name}
                wins={h.wins}
                losses={h.losses}
                gamesPlayed={h.gamesPlayed}
              />
            ))}
          </div>
        </div>
      )}

      {hasMore && (
        <Link className="btn primary" to="/me/partner-stats" style={{ display: "block", textAlign: "center" }}>
          Show all
        </Link>
      )}
    </div>
  );
}
