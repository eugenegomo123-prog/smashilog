import { Link } from "react-router-dom";
import { LEVEL_ICON, LEVEL_LABEL, type Level } from "./api";
import { initialsOf } from "./initials";
import { Icon } from "./ui/Icon";
import {
  BESTIE_RIVAL_WIN_PCT,
  MIN_GAMES_FOR_BESTIE_OR_RIVAL,
  pickBestie,
  pickRival,
  type BestieRivalRecord,
} from "../worker/lib/bestieRival";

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

// The Bestie / Rival rules live in a pure module shared with the server (which
// uses them for another player's profile) -- re-exported here so pages keep
// importing everything partner-related from this one file.
export {
  BESTIE_RIVAL_WIN_PCT,
  MIN_GAMES_FOR_BESTIE_OR_RIVAL,
  pickBestie,
  pickRival,
  type BestieRivalRecord,
} from "../worker/lib/bestieRival";

// One of the two side-by-side cards. `kind` picks the label, icon and colour;
// `record` is null until someone qualifies (3+ games, and 50%+ together for a
// Bestie / under 50% against for a Rival), and then the card says what it
// takes instead of leaving a gap. `theirs` is for someone else's profile: the wording talks
// about them rather than "you".
function BestieRivalCard({
  kind,
  record,
  theirs,
}: {
  kind: "bestie" | "rival";
  record: BestieRivalRecord | null;
  theirs: boolean;
}) {
  const bestie = kind === "bestie";
  const pct = record ? winRatePct(record.wins, record.gamesPlayed) : 0;
  const min = MIN_GAMES_FOR_BESTIE_OR_RIVAL;
  const line = BESTIE_RIVAL_WIN_PCT;
  const emptyText = bestie
    ? `No bestie yet: needs ${min}+ games together with a ${line}%+ win rate.`
    : `No rival yet: needs ${min}+ games against with a win rate under ${line}%.`;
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
            {bestie ? "win rate together" : theirs ? "win rate against" : "your win rate vs them"}
            <br />
            {record.wins}-{record.losses} in {record.gamesPlayed} games
          </div>
        </>
      ) : (
        <div className="duo-empty">{emptyText}</div>
      )}
    </div>
  );
}

// Bestie (best win % WITH a partner) and Rival (worst win % AGAINST an
// opponent), side by side, from records already picked (null = nobody has 3+
// games yet). Used directly by PlayerProfile, which gets the two picks from the
// server; `theirs` switches the wording to talk about that player.
export function BestieRivalPair({
  bestie,
  rival,
  theirs = false,
}: {
  bestie: BestieRivalRecord | null;
  rival: BestieRivalRecord | null;
  theirs?: boolean;
}) {
  return (
    <div className="duo-grid">
      <BestieRivalCard kind="bestie" record={bestie} theirs={theirs} />
      <BestieRivalCard kind="rival" record={rival} theirs={theirs} />
    </div>
  );
}

// The signed-in player's own Bestie and Rival, picked from their full partner
// stats. Shown on PlayerHome's Stats tab and at the top of PartnerStatsPage.
export function BestieRival({ stats }: { stats: PartnerStatsData }) {
  return <BestieRivalPair bestie={pickBestie(stats.partners)} rival={pickRival(stats.headToHead)} />;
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
