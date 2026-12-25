import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  api,
  ApiError,
  joinLink,
  MATCH_STYLE_INFO,
  styleOf,
  type MatchStyle,
  LEVELS,
  LEVEL_ICON,
  LEVEL_LABEL,
  liveCourtLabel,
  type Session,
  type Player,
  type Match,
  type Level,
  type PlayingMode,
  type Court,
} from "../api";
import { shareResultsImage } from "../shareImage";
import { RankAvatar } from "../rankAvatar";
import { alertDialog, confirmDialog, promptDialog } from "../dialogs";
import { PageSkeleton } from "../ui/Skeleton";
import { Icon } from "../ui/Icon";
import { BottomNav, type NavItem } from "../ui/BottomNav";
import { SessionHeader } from "../ui/SessionHeader";
import { StatTiles } from "../ui/StatTiles";
import { NextUp } from "../ui/NextUp";
import { CourtHead, OpenCourt, VsDivider } from "../ui/CourtParts";
import { courtSlots, eligiblePoolFor, isAllOpen, originalOf, withOpenSlots } from "../ui/live";
import { OpenMatchRow, QueueMatchCard, QueueTeams, WaitingChips } from "../ui/QueueParts";
import { RankLegend, RankRow } from "../ui/RankRows";
import { HistoryItem } from "../ui/HistoryParts";
import { Segmented } from "../ui/Segmented";
import { EditPlayers, type EditContext } from "../ui/EditPlayers";
import { Fold } from "../ui/Fold";
import { ConnectionNotice } from "../ui/ConnectionNotice";
import { tryAction } from "../ui/tryAction";
import { useLiveSession } from "../ui/useLiveSession";
import { clearScoreDraft, readScoreDraft, saveScoreDraft } from "../ui/scoreDrafts";
import { formatDateLong, formatDateTime } from "../dates";
// Pure, dependency-free scoring module shared with the Worker's matchmaking
// generator (worker/lib/regenerate.ts) -- imported directly rather than
// duplicated so the grade shown here always matches the logic that actually
// picked the match. See that file's header comment for why this is safe.
import {
  matchQuality,
  completeBalancedMatch,
  isAcceptableGrade,
  type MatchQuality,
} from "../../worker/lib/matchmaking";
import { cleanScoreInput, parseScore } from "../../worker/lib/score";
// Pure rules shared with the Worker's Auto queue (no database in it), so the screen says exactly what
// the server will do: how many players full planning needs, and which planned matches a new one replaces.
import { lookaheadModeFor, planManualInsert, playersNeededForLookahead } from "../../worker/lib/autoqueue";

type Tab = "players" | "courts" | "queue" | "ranking" | "history" | "settings";

function timeAgo(iso: string): string {
  const ms = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}


function rankCompare(a: Player, b: Player) {
  const wpA = a.gamesPlayed ? a.wins / a.gamesPlayed : 0;
  const wpB = b.gamesPlayed ? b.wins / b.gamesPlayed : 0;
  if (wpB !== wpA) return wpB - wpA;
  if (b.wins !== a.wins) return b.wins - a.wins;
  if (a.losses !== b.losses) return a.losses - b.losses;
  const diffA = a.gamesPlayed ? (a.pointsFor - a.pointsAgainst) / a.gamesPlayed : 0;
  const diffB = b.gamesPlayed ? (b.pointsFor - b.pointsAgainst) / b.gamesPlayed : 0;
  if (diffB !== diffA) return diffB - diffA;
  const levelA = LEVELS.indexOf(a.level);
  const levelB = LEVELS.indexOf(b.level);
  if (levelA !== levelB) return levelA - levelB;
  return a.name.localeCompare(b.name);
}
// Longest win streak any player actually reached during the session (not just
// their final/current one), scanned from the completed-match history.
function computeLongestStreaks(history: Match[]): Map<number, number> {
  const sorted = [...history].sort(
    (a, b) => new Date(a.endedAt ?? a.startedAt).getTime() - new Date(b.endedAt ?? b.startedAt).getTime(),
  );
  const running = new Map<number, number>();
  const longest = new Map<number, number>();
  for (const m of sorted) {
    const team1Won = (m.score1 ?? 0) > (m.score2 ?? 0);
    for (const pid of m.team1) {
      const next = team1Won ? (running.get(pid) ?? 0) + 1 : 0;
      running.set(pid, next);
      longest.set(pid, Math.max(longest.get(pid) ?? 0, next));
    }
    for (const pid of m.team2) {
      const next = !team1Won ? (running.get(pid) ?? 0) + 1 : 0;
      running.set(pid, next);
      longest.set(pid, Math.max(longest.get(pid) ?? 0, next));
    }
  }
  return longest;
}

// A single 🔥 for any win streak of 3 or more -- the exact length still shows on hover.
function fireBadge(streak: number) {
  if (streak < 3) return null;
  return <span title={`${streak}-win streak`}>🔥</span>;
}

// Top 3 in the session's current competitive ranking -- same players, same
// cutoff, and the same ordering as RankingTab's own podium below (see
// rankCompare and RankingTab), just reduced to a Set of ids for quick lookup
// against a match's 4 players.
function computeTopRankedIds(players: Player[]): Set<number> {
  const ranked = players.filter((p) => p.approved && p.playingMode !== "chill").sort(rankCompare);
  return new Set(ranked.slice(0, 3).map((p) => p.id));
}

// A match is "on fire" when 2 or more of its 4 players currently have a win
// streak (same 3-game threshold as fireBadge above), and a "top match" when 2
// or more are currently in the session's top-3 ranking (computeTopRankedIds
// above). Both are purely visual, computed fresh from already-loaded data.
function matchFlags(
  team1: number[],
  team2: number[],
  playerById: (id: number) => Player | undefined,
  topRankedIds: Set<number>,
): { fireMatch: boolean; topMatch: boolean } {
  const ids = [...team1, ...team2];
  const onFire = ids.filter((id) => (playerById(id)?.currentStreak ?? 0) >= 3).length;
  const topRanked = ids.filter((id) => topRankedIds.has(id)).length;
  return { fireMatch: onFire >= 2, topMatch: topRanked >= 2 };
}

function matchCardClass(flags: { fireMatch: boolean; topMatch: boolean }): string {
  return ["match-card", flags.fireMatch && "fire-match", flags.topMatch && "top-match"].filter(Boolean).join(" ");
}

function MatchBadges({ flags }: { flags: { fireMatch: boolean; topMatch: boolean } }) {
  if (!flags.fireMatch && !flags.topMatch) return null;
  return (
    <div className="match-badges">
      {flags.fireMatch && <span className="match-badge fire">🔥 On fire</span>}
      {flags.topMatch && <span className="match-badge top">🏅 Top match</span>}
    </div>
  );
}

// The pair that pulled off the biggest blowout this session -- the winning
// team of whichever completed match has the largest |score1 - score2|. Null
// when there's no decisive (non-tied) completed match yet.
function bestPairAward(players: Player[], history: Match[]): { names: [string, string]; diff: number } | null {
  let best: { ids: number[]; diff: number } | null = null;
  for (const m of history) {
    if (m.score1 == null || m.score2 == null) continue;
    const diff = Math.abs(m.score1 - m.score2);
    if (diff <= 0) continue;
    if (!best || diff > best.diff) {
      best = { ids: m.score1 > m.score2 ? m.team1 : m.team2, diff };
    }
  }
  if (!best) return null;
  const byId = new Map(players.map((p) => [p.id, p]));
  const names = best.ids.map((id) => byId.get(id)?.name ?? "?");
  return { names: [names[0] ?? "?", names[1] ?? "?"], diff: best.diff };
}

function buildAwards(players: Player[], history: Match[]) {
  const withGames = players.filter((p) => p.gamesPlayed > 0);
  if (withGames.length === 0) return null;

  const maxGames = Math.max(...withGames.map((p) => p.gamesPlayed));
  const mostGames = withGames.filter((p) => p.gamesPlayed === maxGames);

  const bestDiff = [...withGames].sort(
    (a, b) => (b.pointsFor - b.pointsAgainst) / b.gamesPlayed - (a.pointsFor - a.pointsAgainst) / a.gamesPlayed,
  )[0];

  const longestStreaks = computeLongestStreaks(history);
  let streakValue = 0;
  for (const p of withGames) {
    streakValue = Math.max(streakValue, longestStreaks.get(p.id) ?? 0);
  }
  const streakPlayers =
    streakValue >= 2 ? withGames.filter((p) => (longestStreaks.get(p.id) ?? 0) === streakValue) : [];

  const bestPair = bestPairAward(players, history);

  return { mostGames, bestDiff, streakPlayers, streakValue, bestPair };
}

// Share-image plumbing (the actual drawing lives in src/shareImage.ts, shared
// with ParticipantSession.tsx's identical RankingTab) -- this just formats
// the date line and hands off already-computed session data.
function resultsDateLabel(session: Session): string {
  const prefix = session.status === "ended" ? "Final results" : "Standings so far";
  const date = formatDateLong(session.endedAt ?? session.createdAt);
  return `${prefix} · ${date}`;
}

// eligiblePoolFor (approved, active players not already on a court or in the
// queue) now lives in ../ui/live so the player's Home screen can share it.

function isStale(match: Match, pool: Player[]): boolean {
  const ids = [...match.team1, ...match.team2];
  return ids.some((id) => !pool.some((p) => p.id === id));
}

// Describes *why* a suggested match looks the way it does -- always derived
// from this match's own computed properties (its quality grade, the actual
// levels involved, and real rotation data from the pool), never a generic
// line that could contradict what was actually calculated. Pairs with
// `qualityForMatch`'s grade/cost, which comes from the exact same shared
// scoring module (see that comment above `qualityForMatch`).
//
// In the Balanced style (and in Smart when it fell back to a mixed match) the
// grade is about how even the TEAMS are, so the wording says that instead.
function suggestionReason(match: Match, pool: Player[], quality: MatchQuality | null, style: MatchStyle): string {
  const ids = [...match.team1, ...match.team2];
  const involved = pool.filter((p) => ids.includes(p.id));
  if (involved.length === 0 || !quality) return "Balanced pick from the active pool.";

  const levels = involved.map((p) => p.level);
  const allSameLevel = levels.every((l) => l === levels[0]);
  const levelOf = (id: number) => involved.find((p) => p.id === id)?.level ?? "C";
  const levelGrade = matchQuality(
    [levelOf(match.team1[0]), levelOf(match.team1[1])],
    [levelOf(match.team2[0]), levelOf(match.team2[1])],
  ).grade;
  const teamsWording = style === "balanced" || (style === "smart" && !isAcceptableGrade(levelGrade));

  let skillClause: string;
  if (teamsWording) {
    skillClause =
      quality.grade === "excellent"
        ? "Levels mix, but both teams are equally strong"
        : quality.grade === "good"
          ? "Levels mix, and the teams are within one level of each other"
          : quality.grade === "fair"
            ? "The teams are slightly uneven — the most even split the pool allows right now"
            : "The teams are uneven — the most even split the pool allows right now";
  } else if (quality.grade === "excellent") {
    skillClause = allSameLevel
      ? `All four players are Level ${levels[0]}, with closely balanced teams`
      : "Closely matched levels, with balanced teams";
  } else if (quality.grade === "good") {
    skillClause = "Players are within adjacent levels, and team strengths are nearly equal";
  } else if (quality.grade === "fair") {
    skillClause = "A modest level spread, with teams kept as balanced as the pool allows";
  } else if (quality.grade === "uneven") {
    skillClause = "Wider level spread, but this is the closest balanced matchup among the available players";
  } else {
    skillClause = "A wide skill gap — the closest matchup the current pool can offer right now";
  }

  // Same precedence as the rotation-fairness tier itself (least-played, then
  // never-played, then most-rested) -- see matchmaking.ts's MatchMetrics.
  const minGames = Math.min(...pool.map((p) => p.gamesPlayed));
  let rotationClause: string | null = null;
  if (involved.some((p) => p.gamesPlayed === minGames)) {
    rotationClause = "it also prioritizes a least-played player";
  } else if (involved.some((p) => !p.lastMatchEndedAt)) {
    rotationClause = "it also prioritizes a player who hasn't played yet";
  } else {
    const rested = pool.filter((p) => p.lastMatchEndedAt);
    if (rested.length > 0) {
      const oldest = Math.min(...rested.map((p) => new Date(p.lastMatchEndedAt as string).getTime()));
      if (involved.some((p) => p.lastMatchEndedAt && new Date(p.lastMatchEndedAt).getTime() === oldest)) {
        rotationClause = "it also prioritizes the most-rested player";
      }
    }
  }

  if (!rotationClause) return `${skillClause}.`;
  const keeping = teamsWording ? "keeping the teams as even as possible" : "keeping the matchup as skill-compatible as possible";
  return `${skillClause}. ${rotationClause[0].toUpperCase()}${rotationClause.slice(1)}, while ${keeping}.`;
}

// Quality grade for a 2v2 match, straight from the shared scoring module --
// based only on the four players' current levels, so it stays accurate even for
// a match that was queued a while ago. Returns null for the (should-never-happen)
// case of a malformed match that isn't a clean 2-vs-2. A match shown with Open
// slots is graded on the real planned players behind them (originalOf).
//
// `style` is the session's match style: in Balanced the grade is about how even
// the teams are (see matchQuality in worker/lib/matchmaking.ts).
function qualityForMatch(
  shown: Match,
  playerById: (id: number) => Player | undefined,
  style: MatchStyle,
): MatchQuality | null {
  const match = originalOf(shown);
  if (match.team1.length !== 2 || match.team2.length !== 2) return null;
  const levelOf = (id: number) => playerById(id)?.level ?? "C";
  return matchQuality(
    [levelOf(match.team1[0]), levelOf(match.team1[1])],
    [levelOf(match.team2[0]), levelOf(match.team2[1])],
    style,
  );
}

function QualityBadge({ quality }: { quality: MatchQuality | null }) {
  if (!quality) return null;
  return (
    <div style={{ fontSize: 12, fontWeight: 700, color: "var(--muted)", marginBottom: 2 }}>
      {quality.emoji} {quality.label} match
    </div>
  );
}

// Players who were in the single most-recently-completed match (history is already
// sorted newest-first by the API).
function justPlayedIds(history: Match[]): Set<number> {
  if (history.length === 0) return new Set();
  const mostRecent = history[0];
  return new Set([...mostRecent.team1, ...mostRecent.team2]);
}

// Players who've played noticeably fewer games than the busiest player currently in
// the pool -- a stand-in for "has been sitting out a while," since the app doesn't
// track discrete rounds/rotations directly.
function restingLongIds(pool: Player[]): Set<number> {
  if (pool.length === 0) return new Set();
  const maxGames = Math.max(...pool.map((p) => p.gamesPlayed));
  return new Set(pool.filter((p) => maxGames - p.gamesPlayed >= 2).map((p) => p.id));
}

export default function HostSession() {
  const { id } = useParams();
  const sessionId = Number(id);
  const navigate = useNavigate();
  // Opens on the Live tab (the courts). Pending join requests still show as a
  // red count on the Players tab.
  const [tab, setTab] = useState<Tab>("courts");
  const [session, setSession] = useState<Session | null>(null);
  const [players, setPlayers] = useState<Player[]>([]);
  const [matchData, setMatchData] = useState<{ ongoing: Match[]; history: Match[]; suggested: Match[]; queued: Match[] }>({
    ongoing: [],
    history: [],
    suggested: [],
    queued: [],
  });
  const [error, setError] = useState("");
  // The last refresh never reached the server (see ConnectionNotice).
  const [offline, setOffline] = useState(false);

  const isHost = api.isHost();
  useEffect(() => {
    if (!isHost) navigate("/host");
  }, [isHost]);

  // Checks for changes every 5 seconds (once a minute for a finished session), and
  // right after every change made here.
  const load = useLiveSession(sessionId, {
    everyMs: session?.status === "ended" ? 60_000 : 5000,
    enabled: isHost,
    onUpdate: (live) => {
      setSession(live.session);
      setPlayers(live.players);
      setMatchData(live.matches);
      setError("");
      setOffline(false);
    },
    onError: (err) => {
      // Status 0 = never reached the server; anything that isn't an answer from it
      // (cut off halfway, gave up waiting) counts as no connection too.
      const answered = err instanceof ApiError && err.status !== 0;
      setOffline(!answered);
      setError(answered ? err.message : "");
    },
  });

  const playerById = (pid: number) => players.find((p) => p.id === pid);
  const topRankedIds = computeTopRankedIds(players);

  if (!session) {
    if (error) return <div className="screen empty-state">{error}</div>;
    return (
      <>
        <ConnectionNotice show={offline} />
        <PageSkeleton nav />
      </>
    );
  }

  const pending = players.filter((p) => !p.approved);

  // Settings isn't a tab: it opens from the gear in the header (see above).
  const navItems: NavItem<Exclude<Tab, "settings">>[] = [
    { id: "courts", label: "Live", icon: "home" },
    { id: "queue", label: "Queue", icon: "list" },
    { id: "players", label: "Players", icon: "users", badge: pending.length, badgeLabel: `${pending.length} waiting for approval` },
    { id: "ranking", label: "Ranking", icon: "trophy" },
    { id: "history", label: "History", icon: "history" },
  ];

  return (
    <div className="screen rail wide">
      {/* On the Settings page (opened from the gear below) "back" returns to
          the Live tab instead of leaving the session. */}
      <Link
        className="back-link"
        to="/host/sessions"
        onClick={(e) => {
          if (tab === "settings") {
            e.preventDefault();
            setTab("courts");
          }
        }}
      >
        <Icon name="chevron-left" size={16} />
        {tab === "settings" ? "Back to Live" : "All sessions"}
      </Link>
      <SessionHeader
        name={session.name}
        status={session.status}
        isPrivate={session.isPrivate}
        action={
          <button
            type="button"
            className="icon-btn"
            aria-label="Session settings"
            aria-pressed={tab === "settings"}
            onClick={() => setTab(tab === "settings" ? "courts" : "settings")}
          >
            <Icon name="settings" />
          </button>
        }
      />
      {/* The Live tab shows these numbers as tiles instead. */}
      {tab !== "courts" && (
        <p className="subtitle">
          {session.courtCount} courts · {players.filter((p) => p.approved).length} players
          {session.isPrivate && " · Private (link only)"}
        </p>
      )}
      {error && <div className="error-text">{error}</div>}
      <ConnectionNotice show={offline} />

      <div key={tab} className="tab-panel">
      {tab === "players" && (
        <PlayersTab
          session={session}
          players={players}
          pending={pending}
          onChanged={load}
        />
      )}
      {tab === "courts" && (
        <CourtsTab
          session={session}
          players={players}
          ongoing={matchData.ongoing}
          queued={matchData.queued}
          playerById={playerById}
          topRankedIds={topRankedIds}
          onChanged={load}
          onOpenQueue={() => setTab("queue")}
        />
      )}
      {tab === "queue" && (
        <QueueTab
          session={session}
          suggested={matchData.suggested}
          queued={matchData.queued}
          ongoing={matchData.ongoing}
          history={matchData.history}
          players={players}
          playerById={playerById}
          topRankedIds={topRankedIds}
          sessionId={sessionId}
          onChanged={load}
        />
      )}
      {tab === "ranking" && (
        <RankingTab
          session={session}
          players={players.filter((p) => p.approved && p.playingMode !== "chill")}
          history={matchData.history}
          playerById={playerById}
        />
      )}
      {tab === "history" && <HistoryTab history={matchData.history} playerById={playerById} onChanged={load} />}
      {tab === "settings" && (
        <SettingsTab session={session} onCourt={matchData.ongoing.length} onChanged={load} />
      )}
      </div>

      <BottomNav items={navItems} active={tab === "settings" ? null : tab} onChange={setTab} />
    </div>
  );
}

function PlayersTab({
  players,
  pending,
  onChanged,
}: {
  session: Session;
  players: Player[];
  pending: Player[];
  onChanged: () => void;
}) {
  const { id } = useParams();
  const sessionId = Number(id);
  const [name, setName] = useState("");
  const [level, setLevel] = useState<Level>("C");
  const [search, setSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<Player["status"] | null>(null);
  const [modeFilter, setModeFilter] = useState<PlayingMode | null>(null);
  // The one roster row that's open for editing, if any.
  const [openId, setOpenId] = useState<number | null>(null);
  const filtersActive = statusFilter !== null || modeFilter !== null;
  const approved = [...players.filter((p) => p.approved)].sort((a, b) => a.name.localeCompare(b.name));
  const filteredApproved = approved
    .filter((p) => p.name.toLowerCase().includes(search.trim().toLowerCase()))
    .filter((p) => statusFilter === null || p.status === statusFilter)
    .filter((p) => modeFilter === null || p.playingMode === modeFilter);

  async function addPlayer(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    if (await tryAction(() => api.addPlayer(sessionId, name.trim(), level), `${name.trim()} wasn't added.`)) {
      setName("");
      onChanged();
    }
  }

  return (
    <div>
      {pending.length > 0 && (
        <>
          <h3 style={{ fontSize: 15, color: "var(--accent)" }}>Pending join requests</h3>
          <div className="stack">
            {pending.map((p) => (
              <div key={p.id} className="card row between">
                <div>
                  <div style={{ fontWeight: 600 }}>{p.name}</div>
                  <div className="caption">
                    Requested level {p.requestedLevel ? `${LEVEL_ICON[p.requestedLevel]} ` : ""}{p.requestedLevel}
                  </div>
                </div>
                <div className="row">
                  <button
                    className="btn small primary"
                    onClick={async () => {
                      await tryAction(
                        () => api.updatePlayer(p.id, { approved: true, level: p.requestedLevel ?? "C" }),
                        `${p.name} wasn't approved.`,
                      );
                      onChanged();
                    }}
                  >
                    Approve
                  </button>
                  <button
                    className="btn small danger"
                    onClick={async () => {
                      await tryAction(() => api.removePlayer(p.id), `${p.name}'s request wasn't declined.`);
                      onChanged();
                    }}
                  >
                    Decline
                  </button>
                </div>
              </div>
            ))}
          </div>
        </>
      )}

      <h3 className="section-title" style={{ marginTop: pending.length ? 24 : 0 }}>Add a player</h3>
      <form className="card row" onSubmit={addPlayer}>
        <input placeholder="Player name" aria-label="Player name" value={name} onChange={(e) => setName(e.target.value)} />
        <select
          aria-label="Level"
          value={level}
          onChange={(e) => setLevel(e.target.value as Level)}
          style={{ width: 110 }}
        >
          {LEVELS.map((l) => (
            <option key={l} value={l}>
              {LEVEL_ICON[l]} {l}
            </option>
          ))}
        </select>
        <button className="btn primary" type="submit">
          Add
        </button>
      </form>

      <h3 className="section-title" style={{ marginTop: 24 }}>Roster ({approved.length})</h3>
      <input
        placeholder="Search players…"
        aria-label="Search players"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        style={{ marginBottom: 10 }}
      />
      <div className="stack" style={{ gap: 8, marginBottom: 12 }}>
        <Segmented
          className="sm"
          label="Filter by status"
          value={statusFilter ?? "all"}
          onChange={(v) => setStatusFilter(v === "all" ? null : v)}
          options={[
            { id: "all", label: "All" },
            { id: "active", label: "Active" },
            { id: "resting", label: "Resting" },
            { id: "inactive", label: "Inactive" },
          ]}
        />
        <Segmented
          className="sm"
          label="Filter by playing mode"
          value={modeFilter ?? "all"}
          onChange={(v) => setModeFilter(v === "all" ? null : v)}
          options={[
            { id: "all", label: "All modes" },
            { id: "competitive", label: "🏆 Competitive" },
            { id: "chill", label: "😎 Chill" },
          ]}
        />
      </div>
      <div className="stack cols roster">
        {filteredApproved.map((p) => (
          <RosterItem
            key={p.id}
            player={p}
            players={players}
            open={openId === p.id}
            onToggle={() => setOpenId(openId === p.id ? null : p.id)}
            onChanged={onChanged}
          />
        ))}
        {approved.length === 0 && <div className="empty-state">No players yet.</div>}
        {approved.length > 0 && filteredApproved.length === 0 && (
          <div className="empty-state">
            No players match{search.trim() ? ` "${search}"` : ""}
            {filtersActive ? " with these filters" : ""}.
          </div>
        )}
      </div>
    </div>
  );
}

// One player in the host's roster. Closed, it's a single compact row -- level,
// name, record, and a status pill -- so a whole club fits on a screen or two
// (each player used to be a card with five controls always showing, and the
// tab ran to thousands of pixels). The status pill is a one-tap switch for the
// most common change mid-session: Active <-> Resting (an Inactive player goes
// to Active). Tapping the row opens the rest: status (incl. Inactive), level,
// playing mode, reset password and Remove -- which now asks first, since it
// used to sit one tap away on every card.
function RosterItem({
  player: p,
  players,
  open,
  onToggle,
  onChanged,
}: {
  player: Player;
  players: Player[];
  open: boolean;
  onToggle: () => void;
  onChanged: () => void;
}) {
  // What was just tapped, shown straight away while it saves.
  const [pending, setPending] = useState<Partial<Pick<Player, "status" | "level" | "playingMode">>>({});
  const [busy, setBusy] = useState(false);
  const status = pending.status ?? p.status;
  const level = pending.level ?? p.level;
  const mode = pending.playingMode ?? p.playingMode;
  const quickNext: Player["status"] = status === "active" ? "resting" : "active";
  const editId = `roster-edit-${p.id}`;
  const partner = p.preferredPartnerId ? players.find((x) => x.id === p.preferredPartnerId)?.name : null;

  async function save(updates: Partial<Pick<Player, "status" | "level" | "playingMode">>) {
    setPending((cur) => ({ ...cur, ...updates }));
    try {
      await api.updatePlayer(p.id, updates);
      onChanged();
    } catch (err) {
      await alertDialog(err instanceof Error ? err.message : "Could not save that change");
    } finally {
      setPending({});
    }
  }

  async function remove() {
    // Someone who has played can't be taken out: their finished matches would be
    // left with a nameless "?". Inactive does what the host wants here.
    if (p.gamesPlayed > 0) {
      if (status === "inactive") {
        await alertDialog(
          `${p.name} has already played, so they stay in the history. They're Inactive, so they won't be put in any match.`,
        );
      } else if (
        await confirmDialog(
          `${p.name} has already played, so they can't be removed without breaking the history. Set them to Inactive instead? They won't be put in any new match.`,
          { confirmLabel: "Set Inactive" },
        )
      ) {
        await save({ status: "inactive" });
      }
      return;
    }
    if (
      !(await confirmDialog(`Remove ${p.name} from this session?`, {
        confirmLabel: "Remove",
        danger: true,
      }))
    ) {
      return;
    }
    setBusy(true);
    try {
      await api.removePlayer(p.id);
      onChanged();
    } catch (err) {
      setBusy(false);
      await alertDialog(err instanceof Error ? err.message : "Could not remove this player");
    }
  }

  async function resetPassword() {
    // Plain text (not a masked field) on purpose: the host picks this
    // password and then tells the player, so they need to see what they
    // typed -- same as the old browser prompt.
    const newPassword = await promptDialog(`New password for ${p.name} (at least 6 characters):`, {
      confirmLabel: "Reset",
      validate: (value) => (value.length < 6 ? "Password must be at least 6 characters." : null),
    });
    if (newPassword === null) return; // cancelled
    try {
      await api.resetPlayerPassword(p.id, newPassword);
      await alertDialog(`${p.name}'s password has been reset.`);
    } catch (err) {
      await alertDialog(err instanceof Error ? err.message : "Could not reset this password");
    }
  }

  return (
    <div className={open ? "roster-item open" : "roster-item"}>
      <div className="roster-row">
        <button
          type="button"
          className="roster-main"
          aria-expanded={open}
          aria-controls={open ? editId : undefined}
          onClick={onToggle}
        >
          <span className="level-pill" title={LEVEL_LABEL[level]}>
            {LEVEL_ICON[level]}
          </span>
          <span className="roster-text">
            <span className="roster-name">
              {p.name}
              {mode === "chill" && (
                <span title="Chilling (unranked)" aria-label="chilling, unranked">
                  {" "}
                  😎
                </span>
              )}
            </span>
            <span className="roster-sub">
              {p.wins}W-{p.losses}L · {p.lastMatchEndedAt ? `played ${timeAgo(p.lastMatchEndedAt)}` : "hasn't played yet"}
              {partner && ` · wants ${partner}`}
            </span>
          </span>
          <Icon name="chevron-down" size={18} className="roster-chev" />
        </button>
        <button
          type="button"
          className={`badge ${status} roster-status`}
          onClick={() => save({ status: quickNext })}
          disabled={pending.status !== undefined}
          aria-label={`${p.name} is ${status}. Tap to set ${quickNext}.`}
          title={`Tap to set ${quickNext}`}
        >
          {status}
        </button>
      </div>

      {open && (
        <div className="roster-edit" id={editId}>
          <label>Status</label>
          <Segmented
            label={`${p.name}'s status`}
            value={status}
            onChange={(v) => save({ status: v })}
            options={[
              { id: "active", label: "Active", tone: "good" },
              { id: "resting", label: "Resting", tone: "warn" },
              { id: "inactive", label: "Inactive", tone: "muted" },
            ]}
          />
          <label style={{ marginTop: 12 }}>Level</label>
          <select value={level} onChange={(e) => save({ level: e.target.value as Level })}>
            {LEVELS.map((l) => (
              <option key={l} value={l}>
                {LEVEL_ICON[l]} {l} · {LEVEL_LABEL[l]}
              </option>
            ))}
          </select>
          <label style={{ marginTop: 12 }}>Playing mode</label>
          <Segmented
            label={`${p.name}'s playing mode`}
            value={mode}
            onChange={(v) => save({ playingMode: v })}
            options={[
              { id: "competitive", label: "🏆 Competitive" },
              { id: "chill", label: "😎 Chill" },
            ]}
          />
          <div className="caption-xs" style={{ marginTop: 6 }}>
            {p.gamesPlayed} {p.gamesPlayed === 1 ? "game" : "games"} this session ·{" "}
            {mode === "chill" ? "left out of the ranking" : "ranked"}
          </div>
          <div className="row" style={{ marginTop: 14, gap: 8 }}>
            {p.accountId != null && (
              <button type="button" className="btn small" onClick={resetPassword}>
                Reset password
              </button>
            )}
            <button type="button" className="btn small danger" onClick={remove} disabled={busy}>
              {busy ? "Removing…" : "Remove from session"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function CourtsTab({
  session,
  players,
  ongoing,
  queued,
  playerById,
  topRankedIds,
  onChanged,
  onOpenQueue,
}: {
  session: Session;
  players: Player[];
  ongoing: Match[];
  queued: Match[];
  playerById: (id: number) => Player | undefined;
  topRankedIds: Set<number>;
  onChanged: () => void;
  onOpenQueue: () => void;
}) {
  // One slot per court, in court order. A court counts as occupied by the
  // same rule as before (by stable court id; only a match from before court
  // ids existed falls back to the label) -- see courtSlots in ../ui/live.
  const { slots, extra } = courtSlots(session.courtLabels, ongoing);
  const waiting = eligiblePoolFor(players, ongoing, queued).length;
  // For "Edit players" on each court (see ../ui/EditPlayers).
  const editCtx: EditContext = { players, ongoing, queued, courtLabels: session.courtLabels };

  return (
    <div>
      <StatTiles
        players={players.filter((p) => p.approved).length}
        courtsInPlay={ongoing.length}
        courtCount={session.courtCount}
        waiting={waiting}
      />
      <div className="section-head">
        <span className="section-title">Courts</span>
        <span className="caption">
          {ongoing.length} of {session.courtCount} in play
        </span>
      </div>
      <div className="stack cols">
        {slots.map(({ court, match }) =>
          match ? (
            <ScoreCard
              // Keyed by the MATCH, not the court: when a match ends the next one is put on the
              // same court straight away, and keying by court made React keep the old card (and
              // the score the host had typed) for it. A new match must start with empty boxes.
              key={`match-${match.id}`}
              match={match}
              courtLabels={session.courtLabels}
              playerById={playerById}
              topRankedIds={topRankedIds}
              editCtx={editCtx}
              onChanged={onChanged}
            />
          ) : (
            <OpenCourt key={`court-${court.id}`} label={court.label} hint="fills automatically from the queue" />
          ),
        )}
        {extra.map((m) => (
          <ScoreCard
            key={m.id}
            match={m}
            courtLabels={session.courtLabels}
            playerById={playerById}
            topRankedIds={topRankedIds}
            editCtx={editCtx}
            onChanged={onChanged}
          />
        ))}
      </div>
      <NextUp
        queued={withOpenSlots(queued, ongoing)}
        playerById={playerById}
        onOpenQueue={onOpenQueue}
        ongoing={ongoing}
        courtLabels={session.courtLabels}
        auto={session.autoQueue}
      />
    </div>
  );
}

function ScoreCard({
  match,
  courtLabels,
  playerById,
  topRankedIds,
  editCtx,
  onChanged,
}: {
  match: Match;
  courtLabels: Court[];
  playerById: (id: number) => Player | undefined;
  topRankedIds: Set<number>;
  editCtx: EditContext;
  onChanged: () => void;
}) {
  // "Edit players" open: the card shows the editor instead of the score boxes.
  const [editing, setEditing] = useState(false);
  // The "more" button's two choices are showing. They're tucked away so the button
  // used all night (End match) has no red button right beside it.
  const [more, setMore] = useState(false);
  // What's typed so far, kept if the host looks at another tab (see scoreDrafts).
  const [[score1, score2], setScores] = useState(() => readScoreDraft(match.id));
  const [submitting, setSubmitting] = useState(false);
  const [removing, setRemoving] = useState(false);
  const [missing, setMissing] = useState(false);

  function typeScore(team: 1 | 2, text: string) {
    const typed = cleanScoreInput(text);
    const next: [string, string] = team === 1 ? [typed, score2] : [score1, typed];
    setScores(next);
    saveScoreDraft(match.id, ...next);
    setMissing(false);
  }

  async function submit() {
    const s1 = parseScore(score1);
    const s2 = parseScore(score2);
    if (s1 === null || s2 === null) {
      setMissing(true);
      return;
    }
    if (s1 === s2) {
      if (
        !(await confirmDialog("Scores are tied — is that right? Badminton games don't usually end in a tie.", {
          confirmLabel: "Yes, save it",
        }))
      )
        return;
    }
    setSubmitting(true);
    const saved = await tryAction(() => api.submitScore(match.id, s1, s2), "The score may not be saved yet.");
    if (saved) {
      clearScoreDraft(match.id);
      await onChanged();
    }
    setSubmitting(false);
  }

  async function remove() {
    if (
      !(await confirmDialog("Remove this match without recording a score? The court and players will be freed up.", {
        confirmLabel: "Remove match",
        danger: true,
      }))
    )
      return;
    setRemoving(true);
    const removed = await tryAction(() => api.deleteMatch(match.id), "The match wasn't removed.");
    if (removed) {
      clearScoreDraft(match.id);
      await onChanged();
    }
    setRemoving(false);
  }

  const flags = matchFlags(match.team1, match.team2, playerById, topRankedIds);

  if (editing) {
    return (
      <div className={matchCardClass(flags)}>
        <CourtHead label={liveCourtLabel(courtLabels, match)} startedAt={match.startedAt} />
        <EditPlayers match={match} ctx={editCtx} onChanged={onChanged} onDone={() => setEditing(false)} />
      </div>
    );
  }

  return (
    <div className={matchCardClass(flags)}>
      <CourtHead
        label={liveCourtLabel(courtLabels, match)}
        startedAt={match.startedAt}
        action={
          <button
            type="button"
            className="icon-btn court-more"
            aria-label={`More for ${liveCourtLabel(courtLabels, match)}`}
            aria-expanded={more}
            onClick={() => setMore(!more)}
          >
            <Icon name={more ? "x" : "more"} />
          </button>
        }
      />
      {more && (
        <div className="court-actions court-menu">
          <button
            type="button"
            className="btn small with-icon"
            onClick={() => {
              setMore(false);
              setEditing(true);
            }}
          >
            <Icon name="pencil" size={16} />
            Edit players
          </button>
          <button type="button" className="btn small danger with-icon" onClick={remove} disabled={removing}>
            <Icon name="trash" size={16} />
            {removing ? "Removing…" : "Remove match"}
          </button>
        </div>
      )}
      <MatchBadges flags={flags} />
      <div className="court-team">
        <div className="court-names">
          {match.team1.map((id) => (
            <span key={id}>{playerById(id)?.name ?? "?"}</span>
          ))}
        </div>
        <input
          className="score-input"
          placeholder="0"
          aria-label="Team 1 score"
          value={score1}
          onChange={(e) => typeScore(1, e.target.value)}
          inputMode="numeric"
        />
      </div>
      <VsDivider />
      <div className="court-team">
        <div className="court-names">
          {match.team2.map((id) => (
            <span key={id}>{playerById(id)?.name ?? "?"}</span>
          ))}
        </div>
        <input
          className="score-input"
          placeholder="0"
          aria-label="Team 2 score"
          value={score2}
          onChange={(e) => typeScore(2, e.target.value)}
          inputMode="numeric"
        />
      </div>
      {missing && (
        <div className="error-text" role="alert" style={{ marginTop: 8 }}>
          Enter both scores first.
        </div>
      )}
      <div className="court-actions">
        <button className="btn small primary" onClick={submit} disabled={submitting}>
          {submitting ? "Saving…" : "End match"}
        </button>
      </div>
    </div>
  );
}

// The Auto queue switch. While it is on, the server plans the next matches and keeps
// the queue topped up by itself (worker/lib/queue.ts, rules in worker/lib/autoqueue.ts)
// -- this card only flips the switch and can ask for a Rebuild; nothing is planned on
// this page. Matches the app planned carry an "Auto" tag in the Queue list below.
function AutoQueueCard({
  session,
  players,
  onChanged,
}: {
  session: Session;
  players: Player[];
  onChanged: () => void;
}) {
  // Where the switch is heading while the change is being saved, so it answers the
  // tap straight away instead of after the server has finished planning.
  const [moving, setMoving] = useState<boolean | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const on = moving ?? session.autoQueue === true;
  const active = session.status === "active";

  const { courts, activePlayers, small } = autoQueueCrowd(session, players);
  const tooSmall = on && active && small;

  async function flip() {
    const next = !on;
    setMoving(next);
    try {
      await api.updateSession(session.id, { autoQueue: next });
      await onChanged();
    } catch (err) {
      await alertDialog(err instanceof Error ? err.message : "Could not change Auto queue");
    } finally {
      setMoving(null);
    }
  }

  async function rebuild() {
    setRebuilding(true);
    try {
      await api.rebuildAutoQueue(session.id);
      await onChanged();
    } catch (err) {
      await alertDialog(err instanceof Error ? err.message : "Could not rebuild the Auto queue");
    } finally {
      setRebuilding(false);
    }
  }

  return (
    <div className="card auto-card">
      <div className="row between">
        <div>
          <div className="auto-title">Auto queue</div>
          <div className="subtitle">
            {on
              ? "On — matches are planned for you and the queue refills itself."
              : "Off — you pick every match yourself."}
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={on}
          aria-label="Auto queue"
          className="switch"
          onClick={flip}
          disabled={moving !== null || !active}
        >
          <span className="switch-knob" />
        </button>
      </div>
      {tooSmall && (
        <div className="auto-hint" role="note">
          {activePlayers < 4
            ? "Not enough players yet — Auto queue needs at least 4 active players to plan a match."
            : `Small group (${activePlayers} active; best with ${playersNeededForLookahead(courts)}+ for ${courts} ${courts === 1 ? "court" : "courts"}): it only plans for players free right now, so someone may play three in a row.`}
        </div>
      )}
      {on && (
        <div className="auto-more">
          <div className="caption">Re-plan the waiting Auto matches. Matches you added yourself stay.</div>
          <button className="btn small" onClick={rebuild} disabled={rebuilding || moving !== null || !active}>
            {rebuilding ? "Rebuilding…" : "Rebuild"}
          </button>
        </div>
      )}
    </div>
  );
}

// With few players, Auto queue cannot plan ahead (nobody is spare to swap in).
function autoQueueCrowd(session: Session, players: Player[]) {
  const courts = session.courtLabels.length || session.courtCount;
  const activePlayers = players.filter((p) => p.approved && p.status === "active").length;
  return { courts, activePlayers, small: lookaheadModeFor(activePlayers, courts) === "small" };
}

// The top of the Queue tab: how the queue runs, in one line, with the two cards
// behind "Change". They're set once or twice a night, while the queue under them is
// looked at all the time. Starts open for a session that hasn't begun yet.
function QueueSettings({
  session,
  players,
  startOpen,
  onChanged,
}: {
  session: Session;
  players: Player[];
  startOpen: boolean;
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(startOpen);
  const on = session.autoQueue === true;
  const { activePlayers, small } = autoQueueCrowd(session, players);
  const note = !on
    ? "You pick every match yourself."
    : session.status !== "active" || !small
      ? "Matches are planned for you."
      : activePlayers < 4
        ? "Needs at least 4 active players."
        : "Small group: someone may play three in a row.";
  return (
    <>
      <div className="card queue-settings">
        <div className="queue-settings-text">
          <div className="auto-title">
            Auto queue {on ? "on" : "off"} · {MATCH_STYLE_INFO[styleOf(session)].short}
          </div>
          <div className={on && small && session.status === "active" ? "caption warn" : "caption"}>{note}</div>
        </div>
        <button type="button" className="btn small" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Done" : "Change"}
        </button>
      </div>
      {open && (
        <div className="queue-settings-cards">
          <AutoQueueCard session={session} players={players} onChanged={onChanged} />
          <MatchStyleCard session={session} onChanged={onChanged} />
        </div>
      )}
    </>
  );
}

// The session's match style -- how the Auto queue, Regenerate and "Balance
// match" pick matches, and how match grades are judged (see
// worker/lib/matchmaking.ts). Changing it re-plans the waiting Auto matches the
// new way; matches the host made by hand stay as they are.
function MatchStyleCard({ session, onChanged }: { session: Session; onChanged: () => void }) {
  const [moving, setMoving] = useState<MatchStyle | null>(null);
  const style = moving ?? styleOf(session);

  async function choose(next: MatchStyle) {
    setMoving(next);
    try {
      await api.updateSession(session.id, { matchStyle: next });
      await onChanged();
    } catch (err) {
      await alertDialog(err instanceof Error ? err.message : "Could not change the match style");
    } finally {
      setMoving(null);
    }
  }

  return (
    <div className="card">
      <label>Match style</label>
      <Segmented
        label="Match style"
        value={style}
        onChange={choose}
        disabled={moving !== null}
        options={(Object.keys(MATCH_STYLE_INFO) as MatchStyle[]).map((id) => ({ id, label: MATCH_STYLE_INFO[id].short }))}
      />
      <div className="caption" style={{ marginTop: 6 }}>
        {MATCH_STYLE_INFO[style].hint}
        {session.autoQueue ? " Changing it re-plans the waiting Auto matches; yours stay." : ""}
      </div>
    </div>
  );
}

function QueueTab({
  session,
  suggested,
  queued,
  ongoing,
  history,
  players,
  playerById,
  topRankedIds,
  sessionId,
  onChanged,
}: {
  session: Session;
  suggested: Match[];
  queued: Match[];
  ongoing: Match[];
  history: Match[];
  players: Player[];
  playerById: (id: number) => Player | undefined;
  topRankedIds: Set<number>;
  sessionId: number;
  onChanged: () => void;
}) {
  const [regenerating, setRegenerating] = useState(false);
  // While Auto queue is on, the matches it planned don't hold anyone or take a place: a match
  // the host adds goes ahead of them and replaces what is in the way (the server does that).
  const autoOn = session.autoQueue === true && session.status === "active";
  const handMade = autoOn ? queued.filter((m) => !m.auto) : queued;
  const pool = eligiblePoolFor(players, ongoing, queued); // waiting and in no queued match at all
  const pickable = eligiblePoolFor(players, ongoing, handMade); // can be put in a match the host builds now
  const anyStale = suggested.some((m) => isStale(m, pickable));
  const justPlayed = justPlayedIds(history);
  const restingLong = restingLongIds(pickable);
  const queueFull = handMade.length >= 8;

  // Available right now, noticeably behind on games (restingLong), and not
  // rescued by any of the current suggestions -- the real risk flagged
  // elsewhere isn't uneven match quality, it's a thin skill level quietly
  // never making it into a suggestion round after round. A plain "sitting in
  // the pool" count would just be noise for a big roster (only courtCount's
  // worth needs to be suggested at once), so this only calls out players who
  // are both overdue AND currently missing from every suggested match.
  const suggestedIds = new Set(suggested.flatMap((m) => [...m.team1, ...m.team2]));
  const sittingOut = pool.filter((p) => restingLong.has(p.id) && !suggestedIds.has(p.id));

  const style = styleOf(session);

  const regenerate = async () => {
    setRegenerating(true);
    await tryAction(() => api.regenerateSuggestions(sessionId), "No new suggestions were made.");
    await onChanged();
    setRegenerating(false);
  };

  // Order: the settings (one line), then the queue itself (what the host checks most, and
  // what players see), then who's waiting, then the tools for adding a match,
  // folded until needed. With Auto queue off the host picks every match, so
  // the suggestions start open; with it on they start folded.
  return (
    <div>
      <QueueSettings
        session={session}
        players={players}
        startOpen={!session.autoQueue && queued.length === 0 && history.length === 0}
        onChanged={onChanged}
      />

      <div className="section-head" style={{ marginTop: 22 }}>
        <h3 className="section-title">Queue</h3>
        <span className="caption">{queued.length}/8</span>
      </div>
      <p className="subtitle" style={{ marginBottom: 12 }}>
        First in line takes the next court that opens up. Players see this list.
      </p>
      {/* Planned players still on court show as Open slots, for the host too
          (withOpenSlots in src/ui/live.ts); the rest of this tab keeps the
          real queue. */}
      <ActualQueueSection
        queued={withOpenSlots(queued, ongoing)}
        playerById={playerById}
        topRankedIds={topRankedIds}
        sessionId={sessionId}
        editCtx={{ players, ongoing, queued, courtLabels: session.courtLabels }}
          style={style}
          onChanged={onChanged}
      />

      <div className="section-head" style={{ marginTop: 28 }}>
        <h3 className="section-title">Waiting players</h3>
        <span className="caption">{pool.length}</span>
      </div>
      <WaitingChips players={pool} justPlayed={justPlayed} restingLong={restingLong} />

      <h3 className="section-title" style={{ marginTop: 28, marginBottom: 4, fontWeight: 700 }}>
        Add a match
      </h3>

      {anyStale && (
        <div className="error-text" style={{ margin: "8px 0" }}>
          Some suggested matches include players who are no longer available — Regenerate to refresh.
        </div>
      )}

      {sittingOut.length > 0 && (
        <div style={{ color: "var(--resting)", fontSize: 14, fontWeight: 600, margin: "8px 0" }}>
          ⏳ Overdue for a match but not in any suggestion right now: {sittingOut.map((p) => p.name).join(", ")} —
          consider building them a custom match.
        </div>
      )}

      <Fold title="Suggested matches" meta={suggested.length} defaultOpen={!autoOn}>
        <div className="row between" style={{ marginBottom: 12 }}>
          <div className="caption">Ideas from the active players. Pick one to queue it.</div>
          <button className="btn small" disabled={regenerating} onClick={regenerate}>
            {regenerating ? "Regenerating…" : "Regenerate"}
          </button>
        </div>
        <div className="stack cols">
          {suggested.map((m) => (
            <SuggestionCard
              key={m.id}
              match={m}
              pool={pickable}
              justPlayed={justPlayed}
              restingLong={restingLong}
              queueFull={queueFull}
              playerById={playerById}
              topRankedIds={topRankedIds}
              sessionId={sessionId}
              style={style}
          onChanged={onChanged}
            />
          ))}
          {suggested.length === 0 && (
            <div className="empty-state">
              No suggested matches yet — press Regenerate to build some from the active roster.
            </div>
          )}
        </div>
      </Fold>

      <Fold title="Build a custom match">
        <CustomMatchBuilder
          players={players}
          ongoing={ongoing}
          queued={queued}
          auto={autoOn}
          justPlayed={justPlayed}
          restingLong={restingLong}
          queueFull={queueFull}
          sessionId={sessionId}
          style={style}
          onChanged={onChanged}
        />
      </Fold>
    </div>
  );
}

function SuggestionCard({
  match,
  pool,
  justPlayed,
  restingLong,
  queueFull,
  playerById,
  topRankedIds,
  sessionId,
  style,
  onChanged,
}: {
  match: Match;
  pool: Player[];
  justPlayed: Set<number>;
  restingLong: Set<number>;
  queueFull: boolean;
  playerById: (id: number) => Player | undefined;
  topRankedIds: Set<number>;
  sessionId: number;
  style: MatchStyle;
  onChanged: () => void;
}) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const stale = isStale(match, pool);
  const quality = qualityForMatch(match, playerById, style);
  const reason = stale ? null : suggestionReason(match, pool, quality, style);
  const flags = matchFlags(match.team1, match.team2, playerById, topRankedIds);

  async function addToQueue() {
    setSending(true);
    setError("");
    try {
      await api.assignMatch(sessionId, match.id);
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not add this match");
    } finally {
      setSending(false);
    }
  }

  return (
    <div className={matchCardClass(flags)}>
      <QualityBadge quality={quality} />
      <MatchBadges flags={flags} />
      <QueueTeams
        team1={match.team1}
        team2={match.team2}
        playerById={playerById}
        detail
        justPlayed={justPlayed}
        restingLong={restingLong}
      />
      <div style={{ fontSize: 12, color: stale ? "var(--bad)" : "var(--muted)", marginTop: 8 }}>
        {stale ? "⚠️ Includes a player who's no longer available" : reason}
      </div>
      {error && <div className="error-text" style={{ marginTop: 6 }}>{error}</div>}
      <button className="btn primary block" style={{ marginTop: 12 }} onClick={addToQueue} disabled={sending || queueFull}>
        {queueFull ? "Queue is full" : "Add to queue"}
      </button>
    </div>
  );
}

function CustomMatchBuilder({
  players,
  ongoing,
  queued,
  auto,
  justPlayed,
  restingLong,
  queueFull,
  sessionId,
  style,
  onChanged,
}: {
  players: Player[];
  ongoing: Match[];
  queued: Match[];
  // Auto queue is on: players who are only in a match it planned can still be picked
  // (that planned match is replaced), and the new match goes ahead of the planned ones.
  auto: boolean;
  justPlayed: Set<number>;
  restingLong: Set<number>;
  queueFull: boolean;
  sessionId: number;
  // The session's match style: what "Balance match" aims for.
  style: MatchStyle;
  onChanged: () => void;
}) {
  const handMade = auto ? queued.filter((m) => !m.auto) : queued;
  const inPlanned = new Set((auto ? queued.filter((m) => m.auto) : []).flatMap((m) => [...m.team1, ...m.team2]));
  const busy = new Set([...ongoing, ...handMade].flatMap((m) => [...m.team1, ...m.team2]));
  const eligible = players
    .filter((p) => p.approved && p.status === "active" && !busy.has(p.id))
    .sort((a, b) => LEVELS.indexOf(a.level) - LEVELS.indexOf(b.level) || a.name.localeCompare(b.name));

  const [team1a, setTeam1a] = useState<number | "">("");
  const [team1b, setTeam1b] = useState<number | "">("");
  const [team2a, setTeam2a] = useState<number | "">("");
  const [team2b, setTeam2b] = useState<number | "">("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const chosen = [team1a, team1b, team2a, team2b];

  function optionsFor(current: number | "") {
    return eligible.filter((p) => p.id === current || !chosen.includes(p.id));
  }

  function flagsFor(id: number) {
    return `${justPlayed.has(id) ? " 🥵" : ""}${restingLong.has(id) ? " ⏳" : ""}${inPlanned.has(id) ? " 📋" : ""}`;
  }

  // Once all four are picked: how many planned matches adding this match would replace -- worked
  // out by the same rule the server uses (those sharing a player with it, plus the last ones
  // if the queue is full).
  const picked = chosen.filter((v): v is number => v !== "");
  const replaced = auto && !queueFull && picked.length === 4 ? planManualInsert(queued, picked, true).dropIds.length : 0;

  // Fills in whichever of this team's two slots are still empty from
  // `resultTeam` (completeBalancedMatch's pick for this team -- the host's
  // own already-chosen player plus whatever it added), matched by id rather
  // than position so it works no matter which of the two slots was the one
  // left empty.
  function applyTeamPicks(
    currentA: number | "",
    setA: (v: number) => void,
    currentB: number | "",
    setB: (v: number) => void,
    resultTeam: Player[],
  ) {
    const alreadyIds = new Set([currentA, currentB].filter((v): v is number => v !== ""));
    const newPicks = resultTeam.filter((p) => !alreadyIds.has(p.id));
    let i = 0;
    if (currentA === "") setA(newPicks[i++].id);
    if (currentB === "") setB(newPicks[i++].id);
  }

  // Keeps whichever players the host already picked exactly where they put
  // them, and fills only the still-empty slots with whoever best balances
  // the finished match by skill level (see completeBalancedMatch's own doc
  // comment). A convenience autofill only -- the host can still change any
  // slot afterward, nothing is queued until "Add to queue" is pressed.
  function balanceMatch() {
    setError("");
    const byId = new Map(eligible.map((p) => [p.id, p]));
    const filledTeam1 = [team1a, team1b].filter((v): v is number => v !== "").map((id) => byId.get(id)!);
    const filledTeam2 = [team2a, team2b].filter((v): v is number => v !== "").map((id) => byId.get(id)!);
    const candidates = eligible.filter((p) => !chosen.includes(p.id));

    const result = completeBalancedMatch(filledTeam1, filledTeam2, candidates, style);
    if (!result) {
      setError(
        filledTeam1.length === 2 && filledTeam2.length === 2
          ? "Both teams are already full."
          : "Not enough other available players to balance this match.",
      );
      return;
    }

    applyTeamPicks(team1a, setTeam1a, team1b, setTeam1b, result.team1 as Player[]);
    applyTeamPicks(team2a, setTeam2a, team2b, setTeam2b, result.team2 as Player[]);
  }

  function pillSelect(value: number | "", onChange: (v: number | "") => void, label: string) {
    return (
      <select value={value} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : "")}>
        <option value="">{label}</option>
        {optionsFor(value).map((p) => (
          <option key={p.id} value={p.id}>
            {p.playingMode === "chill" ? "😎" : "🏆"} {LEVEL_ICON[p.level]} {p.name} · {p.gamesPlayed}g
            {flagsFor(p.id)}
          </option>
        ))}
      </select>
    );
  }

  async function createMatch() {
    setError("");
    if (team1a === "" || team1b === "" || team2a === "" || team2b === "") {
      setError("Pick 4 different players.");
      return;
    }
    setSubmitting(true);
    try {
      await api.createCustomMatch(sessionId, [team1a, team1b], [team2a, team2b]);
      setTeam1a("");
      setTeam1b("");
      setTeam2a("");
      setTeam2b("");
      await onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create this match");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="card">
      <label>Team 1</label>
      <div className="row">
        {pillSelect(team1a, setTeam1a, "Player A")}
        {pillSelect(team1b, setTeam1b, "Player B")}
      </div>
      <label style={{ marginTop: 12 }}>Team 2</label>
      <div className="row">
        {pillSelect(team2a, setTeam2a, "Player A")}
        {pillSelect(team2b, setTeam2b, "Player B")}
      </div>
      <div className="court-actions wrap">
        <button
          className="btn with-icon"
          onClick={balanceMatch}
          disabled={submitting || (team1a !== "" && team1b !== "" && team2a !== "" && team2b !== "")}
        >
          <Icon name="scale" size={18} />
          Balance match
        </button>
        <button className="btn primary" onClick={createMatch} disabled={submitting || queueFull}>
          {queueFull ? "Queue is full" : "Add to queue"}
        </button>
      </div>
      {error && <div className="error-text" style={{ marginTop: 8 }}>{error}</div>}
      {replaced > 0 && (
        <div className="builder-note">
          Adding this match replaces {replaced === 1 ? "1 planned match" : `${replaced} planned matches`}. Auto queue
          plans new ones after it.
        </div>
      )}
      {eligible.length < 4 && (
        <div className="empty-state" style={{ padding: "12px 0 0" }}>
          Need at least 4 active, unassigned players to build a custom match.
        </div>
      )}
      <div style={{ fontSize: 11, color: "var(--muted)", marginTop: 8 }}>
        🏆 competitive · 😎 chill · 🥵 just played · ⏳ waiting a while{auto ? " · 📋 in a planned match" : ""}
      </div>
    </div>
  );
}

function ActualQueueSection({
  queued,
  playerById,
  topRankedIds,
  sessionId,
  style,
  editCtx,
  onChanged,
}: {
  queued: Match[];
  playerById: (id: number) => Player | undefined;
  topRankedIds: Set<number>;
  sessionId: number;
  style: MatchStyle;
  // For "Edit players" (see ../ui/EditPlayers) -- holds the real queue.
  editCtx: EditContext;
  onChanged: () => void;
}) {
  const [busyId, setBusyId] = useState<number | null>(null);
  // The queued match whose "Edit players" panel is open, if any.
  const [editingId, setEditingId] = useState<number | null>(null);
  // Matches with four Open slots are one line until tapped (OpenMatchRow).
  const [openedIds, setOpenedIds] = useState<number[]>([]);

  async function move(index: number, delta: number) {
    const newIndex = index + delta;
    if (newIndex < 0 || newIndex >= queued.length) return;
    const order = queued.map((m) => m.id);
    [order[index], order[newIndex]] = [order[newIndex], order[index]];
    setBusyId(queued[index].id);
    await tryAction(() => api.reorderQueue(sessionId, order), "The queue order wasn't changed.");
    await onChanged();
    setBusyId(null);
  }

  async function remove(matchId: number) {
    if (
      !(await confirmDialog("Remove this match from the queue? These players will go back into the pool.", {
        confirmLabel: "Remove match",
        danger: true,
      }))
    )
      return;
    setBusyId(matchId);
    await tryAction(() => api.deleteMatch(matchId), "The match wasn't removed.");
    await onChanged();
    setBusyId(null);
  }

  return (
    <div className="stack cols">
      {queued.map((m, i) => {
        const flags = matchFlags(m.team1, m.team2, playerById, topRankedIds);
        const busy = busyId === m.id;
        if (isAllOpen(m) && editingId !== m.id && !openedIds.includes(m.id)) {
          return (
            <OpenMatchRow
              key={m.id}
              n={i + 1}
              head={<span className="auto-tag">Auto</span>}
              onOpen={() => setOpenedIds([...openedIds, m.id])}
            />
          );
        }
        if (editingId === m.id) {
          return (
            <QueueMatchCard
              key={m.id}
              n={i + 1}
              hero={i === 0}
              className={matchCardClass(flags)}
              head={m.auto ? <span className="auto-tag">Auto</span> : undefined}
            >
              <EditPlayers
                match={originalOf(m)}
                ctx={editCtx}
                onChanged={onChanged}
                onDone={() => setEditingId(null)}
              />
            </QueueMatchCard>
          );
        }
        return (
          <QueueMatchCard
            key={m.id}
            n={i + 1}
            hero={i === 0}
            className={matchCardClass(flags)}
            head={m.auto ? <span className="auto-tag">Auto</span> : undefined}
            actions={
              <div className="queue-actions">
                <button
                  type="button"
                  className="icon-btn lg"
                  aria-label={`Move match ${i + 1} up`}
                  onClick={() => move(i, -1)}
                  disabled={i === 0 || busy}
                >
                  <Icon name="arrow-up" />
                </button>
                <button
                  type="button"
                  className="icon-btn lg"
                  aria-label={`Move match ${i + 1} down`}
                  onClick={() => move(i, 1)}
                  disabled={i === queued.length - 1 || busy}
                >
                  <Icon name="arrow-down" />
                </button>
                <button className="btn small" onClick={() => setEditingId(m.id)} disabled={busy}>
                  <Icon name="pencil" size={16} />
                  Edit
                </button>
                <button
                  type="button"
                  className="icon-btn lg danger"
                  aria-label={`Remove match ${i + 1}`}
                  onClick={() => remove(m.id)}
                  disabled={busy}
                >
                  <Icon name="trash" />
                </button>
              </div>
            }
          >
            <QualityBadge quality={qualityForMatch(m, playerById, style)} />
            <MatchBadges flags={flags} />
            <QueueTeams team1={m.team1} team2={m.team2} playerById={playerById} detail />
          </QueueMatchCard>
        );
      })}
      {queued.length === 0 && (
        <div className="empty-state">Queue is empty — add a suggested or custom match below.</div>
      )}
    </div>
  );
}

function RankingTab({
  session,
  players,
  history,
  playerById,
}: {
  session: Session;
  players: Player[];
  history: Match[];
  playerById: (id: number) => Player | undefined;
}) {
  const sorted = [...players].sort(rankCompare);
  const top3 = sorted.slice(0, 3);
  const rest = sorted.slice(3);
  const awards = session.status === "ended" ? buildAwards(players, history) : null;
  const [shareMsg, setShareMsg] = useState("");
  const [sharing, setSharing] = useState(false);
  // Which player's name was tapped, if any -- set, this tab shows that
  // player's matches for *this* session instead of the ranking, with a
  // "Back" that just clears it (no route change).
  const [viewingPlayer, setViewingPlayer] = useState<Player | null>(null);

  async function handleShare() {
    setSharing(true);
    try {
      await shareResultsImage(
        { sessionName: session.name, dateLabel: resultsDateLabel(session), sorted, awards },
        (msg) => {
          setShareMsg(msg);
          setTimeout(() => setShareMsg(""), 4000);
        },
      );
    } finally {
      setSharing(false);
    }
  }

  if (viewingPlayer) {
    return (
      <PlayerMatchHistory
        player={viewingPlayer}
        history={history}
        playerById={playerById}
        onBack={() => setViewingPlayer(null)}
      />
    );
  }

  return (
    <div>
      <div className="row between" style={{ marginBottom: 16 }}>
        {/* A line on the left so the Share button doesn't sit alone on its row. */}
        <div className="caption">
          {shareMsg || `${sorted.length} ranked ${sorted.length === 1 ? "player" : "players"}`}
        </div>
        <button className="btn small with-icon" onClick={handleShare} disabled={sorted.length === 0 || sharing}>
          <Icon name="share" size={16} />
          {sharing ? "Preparing image…" : "Share results"}
        </button>
      </div>

      {awards && <AwardsPanel awards={awards} />}

      {top3.length > 0 && <Podium top3={top3} onSelect={setViewingPlayer} />}
      {rest.length > 0 && (
        <>
          <RankLegend />
          <div className="rank-list">
            {rest.map((p, i) => {
              const avgDiff = p.gamesPlayed ? (p.pointsFor - p.pointsAgainst) / p.gamesPlayed : 0;
              return (
                <RankRow
                  key={p.id}
                  rank={i + 4}
                  avatar={<RankAvatar player={p} />}
                  name={p.name}
                  nameExtra={fireBadge(p.currentStreak)}
                  sub={
                    <span>
                      {p.wins}W · {p.losses}L
                    </span>
                  }
                  winPct={p.gamesPlayed ? Math.round((p.wins / p.gamesPlayed) * 100) : null}
                  avgDiff={avgDiff}
                  onClick={() => setViewingPlayer(p)}
                />
              );
            })}
          </div>
        </>
      )}
      {sorted.length === 0 && <div className="empty-state">No ranked players yet.</div>}
    </div>
  );
}

// Each award is its own tile (name prominent, the label and the stat it was
// won with as small captions above/below) in a 2-column grid -- same tile
// idea as OverallRecordCard's 2x2 grid, rather than a plain settings-style
// list of label/value rows, which read flatter than an "awards" section
// probably should.
function AwardsPanel({ awards }: { awards: NonNullable<ReturnType<typeof buildAwards>> }) {
  const diffVal = (awards.bestDiff.pointsFor - awards.bestDiff.pointsAgainst) / awards.bestDiff.gamesPlayed;
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <h3 style={{ fontSize: 15, color: "var(--accent-dark)", marginTop: 0 }}>🏆 Session awards</h3>
      <div className="awards-grid">
        <div className="award-tile">
          <div className="award-tile-label">📈 Best point diff</div>
          <div className="award-tile-winner">{awards.bestDiff.name}</div>
          <div className="award-tile-value">
            {diffVal > 0 ? "+" : ""}
            {diffVal.toFixed(1)} diff
          </div>
        </div>
        <div className="award-tile">
          <div className="award-tile-label">🎽 Most games played</div>
          <div className="award-tile-winner">{awards.mostGames.map((p) => p.name).join(", ")}</div>
          <div className="award-tile-value">
            {awards.mostGames[0].gamesPlayed} game{awards.mostGames[0].gamesPlayed === 1 ? "" : "s"}
          </div>
        </div>
        {awards.streakPlayers.length > 0 && (
          <div className="award-tile">
            <div className="award-tile-label">🔥 Longest win streak</div>
            <div className="award-tile-winner">{awards.streakPlayers.map((p) => p.name).join(", ")}</div>
            <div className="award-tile-value">
              {awards.streakValue} win{awards.streakValue === 1 ? "" : "s"}
            </div>
          </div>
        )}
        {awards.bestPair && (
          <div className="award-tile">
            <div className="award-tile-label">🤝 Best pair</div>
            <div className="award-tile-winner">{awards.bestPair.names.join(" & ")}</div>
            <div className="award-tile-value">+{awards.bestPair.diff} diff</div>
          </div>
        )}
      </div>
    </div>
  );
}

function Podium({ top3, onSelect }: { top3: Player[]; onSelect: (player: Player) => void }) {
  const [first, second, third] = top3;
  return (
    <div className="podium">
      <PodiumPlace place={2} player={second} onSelect={onSelect} />
      <PodiumPlace place={1} player={first} onSelect={onSelect} />
      <PodiumPlace place={3} player={third} onSelect={onSelect} />
    </div>
  );
}

function PodiumPlace({
  place,
  player,
  onSelect,
}: {
  place: 1 | 2 | 3;
  player?: Player;
  onSelect: (player: Player) => void;
}) {
  if (!player) return <div className="podium-place" />;
  const rankClass = place === 1 ? "gold" : place === 2 ? "silver" : "bronze";
  const winPct = player.gamesPlayed ? Math.round((player.wins / player.gamesPlayed) * 100) : 0;
  return (
    <div className={`podium-place ${rankClass}`}>
      {place === 1 && <div className="podium-crown">👑</div>}
      <div className="podium-avatar"><RankAvatar player={player} /></div>
      <div className="podium-name">
        <button type="button" className="name-link" onClick={() => onSelect(player)}>
          {player.name}
        </button>{" "}
        {fireBadge(player.currentStreak)}
      </div>
      <div className="podium-record">
        {player.wins}-{player.losses} ·{" "}
        <strong style={{ color: winPct >= 50 ? "var(--good)" : "var(--bad)" }}>{winPct}%</strong>
      </div>
      <div className="podium-stand">{place}</div>
    </div>
  );
}

// Shown in place of the ranking (RankingTab's "viewingPlayer") when a name on
// the podium or table is tapped -- that player's matches from *this* session
// only. Mirrors ParticipantSession.tsx's component of the same name.
function PlayerMatchHistory({
  player,
  history,
  playerById,
  onBack,
}: {
  player: Player;
  history: Match[];
  playerById: (id: number) => Player | undefined;
  onBack: () => void;
}) {
  const matches = history.filter((m) => [...m.team1, ...m.team2].includes(player.id));

  return (
    <div>
      <button type="button" className="back-link" onClick={onBack}>
        <Icon name="chevron-left" size={16} />
        Back to ranking
      </button>

      <div className="card row" style={{ gap: 10, marginBottom: 16 }}>
        <div style={{ width: 40, height: 40, borderRadius: "50%", overflow: "hidden", display: "flex", flexShrink: 0 }}>
          <RankAvatar player={player} />
        </div>
        <div>
          <div style={{ fontWeight: 700, fontSize: 16 }}>{player.name}</div>
          <div className="caption">
            {player.wins}-{player.losses} this session
          </div>
        </div>
      </div>

      <div className="stack cols">
        {matches.map((m) => (
          <HistoryItem key={m.id} match={m} playerById={playerById} focusId={player.id} />
        ))}
        {matches.length === 0 && <div className="empty-state">No completed matches yet.</div>}
      </div>
    </div>
  );
}

function HistoryTab({
  history,
  playerById,
  onChanged,
}: {
  history: Match[];
  playerById: (id: number) => Player | undefined;
  onChanged: () => void;
}) {
  const [search, setSearch] = useState("");
  const term = search.trim().toLowerCase();
  const filtered = term
    ? history.filter((m) =>
        [...m.team1, ...m.team2].some((id) => (playerById(id)?.name ?? "").toLowerCase().includes(term)),
      )
    : history;

  // Deleting a match normally rolls its rating effect back automatically for
  // any registered player in it (see worker/lib/ratingIntegration.ts). When
  // that's not safe to do (the player's played a newer rated match since),
  // nothing breaks -- the match still deletes -- but it's worth telling the
  // host so they're not surprised the player's rating didn't move. Held here
  // rather than on the match card itself, since that card unmounts the
  // instant the deleted match drops out of `history`.
  const [note, setNote] = useState("");

  function handleDeleted(ratingRollback?: { rolledBack: string[]; skipped: { username: string; reason: string }[] }) {
    if (!ratingRollback || ratingRollback.skipped.length === 0) return;
    const names = ratingRollback.skipped.map((s) => s.username).join(", ");
    const reason = ratingRollback.skipped[0].reason; // same reason for every skipped entry today
    setNote(`Match deleted. ${names}'s rating wasn't rolled back — ${reason}, so it's left as-is.`);
    setTimeout(() => setNote(""), 8000);
  }

  // Correcting a score also corrects ranks, except for players who have already
  // played a newer match (see rerateMatchAfterEdit in worker/lib/ratingIntegration.ts).
  function handleScoreFixed(rankKeptFor: string[]) {
    if (rankKeptFor.length === 0) return;
    setNote(
      `Score saved. Ranks from this match stay as they were, because ${rankKeptFor.join(", ")} already played a newer match.`,
    );
    setTimeout(() => setNote(""), 8000);
  }

  return (
    <div>
      <div className="search-field">
        <Icon name="search" size={18} />
        <input
          placeholder="Search history by player…"
          aria-label="Search history by player"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      {note && (
        <div className="caption" style={{ marginBottom: 12 }}>{note}</div>
      )}
      <div className="stack cols">
        {filtered.map((m) => (
          <HistoryCard
            key={m.id}
            match={m}
            playerById={playerById}
            onChanged={onChanged}
            onDeleted={handleDeleted}
            onScoreFixed={handleScoreFixed}
          />
        ))}
        {history.length === 0 && <div className="empty-state">No completed matches yet.</div>}
        {history.length > 0 && filtered.length === 0 && (
          <div className="empty-state">No matches involving "{search}".</div>
        )}
      </div>
    </div>
  );
}

function HistoryCard({
  match,
  playerById,
  onChanged,
  onDeleted,
  onScoreFixed,
}: {
  match: Match;
  playerById: (id: number) => Player | undefined;
  onChanged: () => void;
  onDeleted: (ratingRollback?: { rolledBack: string[]; skipped: { username: string; reason: string }[] }) => void;
  onScoreFixed: (rankKeptFor: string[]) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [score1, setScore1] = useState(String(match.score1 ?? 0));
  const [score2, setScore2] = useState(String(match.score2 ?? 0));
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    const s1 = parseScore(score1);
    const s2 = parseScore(score2);
    if (s1 === null || s2 === null) {
      setError("Enter both scores first.");
      return;
    }
    if (s1 === s2) {
      if (
        !(await confirmDialog("Scores are tied — is that right? Badminton games don't usually end in a tie.", {
          confirmLabel: "Yes, save it",
        }))
      )
        return;
    }
    setError("");
    try {
      const res = await api.submitScore(match.id, s1, s2);
      setEditing(false);
      await onChanged();
      onScoreFixed(res.rankKeptFor ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save this score");
    }
  }

  async function remove() {
    if (
      !(await confirmDialog("Delete this match from history? Everyone's stats will be recalculated.", {
        confirmLabel: "Delete match",
        danger: true,
      }))
    )
      return;
    setDeleting(true);
    setError("");
    try {
      const res = await api.deleteMatch(match.id);
      await onChanged();
      onDeleted(res.ratingRollback);
    } catch (err) {
      // Previously swallowed silently -- the button would flash "Deleting…"
      // and the match would just stay in the list with no clue why. Now
      // whatever the server actually said (e.g. an auth or database error)
      // shows up here instead of disappearing.
      setError(err instanceof Error ? err.message : "Could not delete this match");
    } finally {
      setDeleting(false);
    }
  }

  const teamName = (ids: number[]) => ids.map((id) => playerById(id)?.name ?? "?").join(" & ");

  // The card stays open while a score is being edited or an error is showing,
  // so those can't be tucked away by accident.
  return (
    <HistoryItem
      match={match}
      playerById={playerById}
      forceOpen={editing || !!error}
      scoreSlot1={
        editing ? (
          <input
            className="score-input"
            aria-label={`Score for ${teamName(match.team1)}`}
            value={score1}
            onChange={(e) => setScore1(cleanScoreInput(e.target.value))}
            inputMode="numeric"
          />
        ) : undefined
      }
      scoreSlot2={
        editing ? (
          <input
            className="score-input"
            aria-label={`Score for ${teamName(match.team2)}`}
            value={score2}
            onChange={(e) => setScore2(cleanScoreInput(e.target.value))}
            inputMode="numeric"
          />
        ) : undefined
      }
      footer={
        <>
          {error && <div className="error-text" style={{ marginTop: 6 }}>{error}</div>}
          {editing ? (
            <div className="court-actions">
              <button className="btn primary with-icon" onClick={save}>
                <Icon name="check" size={18} />
                Save
              </button>
            </div>
          ) : (
            <div className="court-actions">
              <button className="btn with-icon" onClick={() => setEditing(true)}>
                <Icon name="pencil" size={18} />
                Edit score
              </button>
              <button className="btn danger with-icon" onClick={remove} disabled={deleting}>
                <Icon name="trash" size={18} />
                {deleting ? "Deleting…" : "Delete"}
              </button>
            </div>
          )}
        </>
      }
    />
  );
}

function SettingsTab({
  session,
  onCourt,
  onChanged,
}: {
  session: Session;
  // Matches on court right now, for the "End session?" question.
  onCourt: number;
  onChanged: () => void;
}) {
  const navigate = useNavigate();
  const [courtCount, setCourtCount] = useState(session.courtCount);
  const [copied, setCopied] = useState(false);
  // For a private session this carries the secret code (see joinLink).
  const joinUrl = joinLink(session);
  const qrSrc = `https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(joinUrl)}`;

  const [regQr, setRegQr] = useState<{ url: string; expiresAt: number } | null>(null);
  const [regLoading, setRegLoading] = useState(false);
  const [regError, setRegError] = useState("");

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(joinUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  }

  async function generateRegQr() {
    setRegLoading(true);
    setRegError("");
    try {
      const { token, expiresAt } = await api.createRegistrationQr();
      const url = `${window.location.origin}/register?token=${encodeURIComponent(token)}`;
      setRegQr({ url, expiresAt });
    } catch (err) {
      setRegError(err instanceof Error ? err.message : "Could not generate a registration code");
    } finally {
      setRegLoading(false);
    }
  }

  return (
    <div className="stack">
      <div className="card" style={{ textAlign: "center" }}>
        {/* First: it's what the host shows players during a session. */}
        <label style={{ textAlign: "left" }}>{session.isPrivate ? "Private join link" : "Join link"}</label>
        {session.isPrivate && (
          <p className="subtitle" style={{ textAlign: "left", marginBottom: 6 }}>
            This session isn't listed anywhere. Only people with this link (or QR code) can see or join it, and
            everyone joins as a guest.
          </p>
        )}
        <img
          src={qrSrc}
          alt="QR code to join this session"
          width={180}
          height={180}
          style={{ borderRadius: 12, margin: "8px auto", display: "block" }}
        />
        <div className="caption" style={{ wordBreak: "break-all", marginBottom: 10 }}>{joinUrl}</div>
        <button className="btn small" onClick={copyLink}>
          {copied ? "Copied!" : "Copy link"}
        </button>
      </div>

      {/* Players in a private session are all guests, so no account sign-ups
          from here. */}
      {!session.isPrivate && (
        <div className="card" style={{ textAlign: "center" }}>
          <label style={{ textAlign: "left" }}>Player registration QR</label>
          <p className="subtitle" style={{ marginBottom: 10 }}>
            New players scan this to create their own account (separate from the join link above). Valid 24 hours —
            regenerate anytime.
          </p>
          {regQr ? (
            <>
              <img
                src={`https://api.qrserver.com/v1/create-qr-code/?size=220x220&data=${encodeURIComponent(regQr.url)}`}
                alt="QR code for player registration"
                width={180}
                height={180}
                style={{ borderRadius: 12, margin: "8px auto", display: "block" }}
              />
              <div className="caption-xs" style={{ marginBottom: 10 }}>
                Valid until {formatDateTime(regQr.expiresAt)}
              </div>
            </>
          ) : (
            <div className="empty-state" style={{ padding: "12px 0" }}>
              No active code yet — generate one below.
            </div>
          )}
          {regError && <div className="error-text" style={{ marginBottom: 8 }}>{regError}</div>}
          <button className="btn small" onClick={generateRegQr} disabled={regLoading}>
            {regLoading ? "Generating…" : regQr ? "Regenerate" : "Generate code"}
          </button>
        </div>
      )}

      <div className="card">
        <label>Number of courts</label>
        <div className="row">
          <input aria-label="Number of courts" type="number" min={1} max={20} value={courtCount} onChange={(e) => setCourtCount(Number(e.target.value))} />
          <button
            className="btn primary"
            onClick={async () => {
              // The server resizes the existing court list by position,
              // preserving every remaining court's stable id/label (and
              // therefore any ongoing match's link to it) -- it only
              // generates fresh ids for newly-added slots. See
              // worker/lib/courts.ts's resizeCourts.
              if (!Number.isInteger(courtCount) || courtCount < 1 || courtCount > 20) {
                await alertDialog("Enter a number of courts from 1 to 20.");
                return;
              }
              await tryAction(
                () => api.updateSession(session.id, { courtCount }),
                "The number of courts wasn't changed.",
              );
              onChanged();
            }}
          >
            Save
          </button>
        </div>
      </div>

      <div className="card">
        <label>Court names</label>
        <div className="stack">
          {session.courtLabels.map((court) => (
            <input
              key={court.id}
              aria-label={`Name of ${court.label}`}
              defaultValue={court.label}
              onBlur={async (e) => {
                const label = e.target.value.trim() || court.label;
                if (label === court.label) return;
                // Renames by stable id -- the court's identity (and any live
                // match on it) is untouched, and this never changes how many
                // court slots there are. See worker/lib/courts.ts.
                await tryAction(() => api.renameCourt(session.id, court.id, label), "The court wasn't renamed.");
                onChanged();
              }}
            />
          ))}
        </div>
      </div>

      <div className="card stack">
        {session.status === "active" ? (
          <button
            className="btn"
            onClick={async () => {
              const unfinished =
                onCourt === 0
                  ? ""
                  : ` ${onCourt === 1 ? "1 match is" : `${onCourt} matches are`} still on court with no score saved.`;
              if (
                !(await confirmDialog(
                  `End "${session.name}"?${unfinished} Players will see the final results. You can reopen it later.`,
                  { confirmLabel: "End session" },
                ))
              )
                return;
              await tryAction(() => api.updateSession(session.id, { status: "ended" }), "The session wasn't ended.");
              onChanged();
            }}
          >
            End session
          </button>
        ) : (
          <button
            className="btn"
            onClick={async () => {
              await tryAction(() => api.updateSession(session.id, { status: "active" }), "The session wasn't reopened.");
              onChanged();
            }}
          >
            Reopen session
          </button>
        )}
        <button
          className="btn danger"
          onClick={async () => {
            if (
              !(await confirmDialog(`Delete "${session.name}" and all its data? This cannot be undone.`, {
                confirmLabel: "Delete session",
                danger: true,
              }))
            )
              return;
            try {
              await api.deleteSession(session.id);
              navigate("/host/sessions");
            } catch (err) {
              await alertDialog(err instanceof Error ? err.message : "Could not delete this session");
            }
          }}
        >
          Delete session
        </button>
      </div>
    </div>
  );
}
