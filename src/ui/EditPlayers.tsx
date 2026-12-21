import { useState, type ReactNode } from "react";
import { api, LEVEL_ICON, liveCourtLabel, type Court, type Match, type Player } from "../api";
import { alertDialog, confirmDialog } from "../dialogs";
import { isWaiting, planPlayerSwap } from "../../worker/lib/editMatch";
import { isOpenSlot, OPEN_SLOT_LABEL, originalOf, withOpenSlots } from "./live";

// The queuemaster's "Edit players" panel for a match on a court or in the queue
// (HostSession.tsx's ScoreCard and queue cards). Tap a player in the match, then
// pick who takes their spot:
//   - Switch with: one of the other team -- they swap places (new partners);
//   - Waiting: a free player comes in, the one taken out goes back to waiting;
//   - On court / In queue: the two players trade places between the matches.
// Only moves the server will accept are offered: the same pure rules
// (planPlayerSwap in worker/lib/editMatch.ts) decide both here and there.

// Everything the panel needs about the session, straight from the page's data:
// the REAL queue (not the Open-slot copy), the matches on court and the roster.
export type EditContext = {
  players: Player[];
  ongoing: Match[];
  queued: Match[];
  courtLabels: Court[];
};

type Pick = { playerId: number; fromMatchId: number | null; where?: string };

export function EditPlayers({
  match,
  ctx,
  onChanged,
  onDone,
}: {
  // The real match (originalOf, if it came from an Open-slot copy).
  match: Match;
  ctx: EditContext;
  onChanged: () => void | Promise<void>;
  onDone: () => void;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);

  const all = [...ctx.ongoing, ...ctx.queued];
  const shownQueue = withOpenSlots(ctx.queued, ctx.ongoing);
  // This match as everyone sees it -- a planned player still on court is an Open slot.
  const shown = shownQueue.find((m) => originalOf(m).id === match.id) ?? match;
  const nameOf = (id: number) => ctx.players.find((p) => p.id === id)?.name ?? "?";
  // A planned player who is still on court stays hidden here too, like everywhere else.
  const hidden = new Set(
    [...match.team1, ...match.team2].filter((id, i) => isOpenSlot([...shown.team1, ...shown.team2][i])),
  );
  const label = (id: number) => (hidden.has(id) ? OPEN_SLOT_LABEL : nameOf(id));

  const allowed = (out: number, pick: Pick) =>
    planPlayerSwap(all, ctx.players, { matchId: match.id, out, in: pick.playerId, fromMatchId: pick.fromMatchId }).ok;

  async function choose(pick: Pick) {
    if (selected === null) return;
    const trading = pick.fromMatchId !== null && pick.fromMatchId !== match.id;
    if (trading) {
      const outName = hidden.has(selected) ? "the planned player" : nameOf(selected);
      const ok = await confirmDialog(
        `Trade ${outName} and ${nameOf(pick.playerId)}? ${nameOf(pick.playerId)} comes into this match and ${outName} takes their place in ${pick.where}.`,
        { confirmLabel: "Trade places" },
      );
      if (!ok) return;
    }
    setSaving(true);
    try {
      await api.swapPlayer(match.id, selected, pick.playerId, pick.fromMatchId);
      setSelected(null);
      await onChanged();
    } catch (err) {
      await alertDialog(err instanceof Error ? err.message : "Could not change the players");
    } finally {
      setSaving(false);
    }
  }

  function slot(id: number) {
    const on = selected === id;
    return (
      <button
        key={id}
        type="button"
        className={`chip pick${on ? " me" : ""}${hidden.has(id) ? " open-slot" : ""}`}
        aria-pressed={on}
        disabled={saving}
        onClick={() => setSelected(on ? null : id)}
      >
        {!hidden.has(id) && <span aria-hidden="true">{LEVEL_ICON[ctx.players.find((p) => p.id === id)?.level ?? "C"]}</span>}
        {label(id)}
      </button>
    );
  }

  function choices(title: string, picks: Pick[], key: string) {
    const ok = selected === null ? [] : picks.filter((p) => allowed(selected, p));
    if (ok.length === 0) return null;
    return (
      <div className="edit-group" key={key}>
        <div className="edit-group-title">{title}</div>
        <div className="chips">
          {ok.map((p) => {
            const player = ctx.players.find((x) => x.id === p.playerId);
            const masked = p.fromMatchId === match.id && hidden.has(p.playerId);
            return (
              <button
                key={`${p.fromMatchId}-${p.playerId}`}
                type="button"
                className={masked ? "chip pick open-slot" : "chip pick"}
                disabled={saving}
                onClick={() => choose(p)}
              >
                {!masked && <span aria-hidden="true">{player ? LEVEL_ICON[player.level] : ""}</span>}
                {masked ? OPEN_SLOT_LABEL : nameOf(p.playerId)}
                {p.fromMatchId === null && player && <span className="chip-flag">{player.gamesPlayed} g</span>}
              </button>
            );
          })}
        </div>
      </div>
    );
  }

  let groups: ReactNode[] = [];
  if (selected !== null) {
    const opponents = match.team1.includes(selected) ? match.team2 : match.team1;
    const waiting = ctx.players
      .filter((p) => isWaiting(p, all))
      .sort((a, b) => a.gamesPlayed - b.gamesPlayed || a.name.localeCompare(b.name));
    groups = [
      choices(
        "Switch with (changes partners)",
        opponents.map((id) => ({ playerId: id, fromMatchId: match.id })),
        "switch",
      ),
      choices(
        "Waiting",
        waiting.map((p) => ({ playerId: p.id, fromMatchId: null })),
        "waiting",
      ),
      ...ctx.ongoing
        .filter((m) => m.id !== match.id)
        .map((m) => {
          const where = liveCourtLabel(ctx.courtLabels, m);
          return choices(
            `On ${where}`,
            [...m.team1, ...m.team2].map((id) => ({ playerId: id, fromMatchId: m.id, where })),
            `court-${m.id}`,
          );
        }),
      ...shownQueue.map((m, i) => {
        const real = originalOf(m);
        if (real.id === match.id) return null;
        const where = i === 0 ? "the next match" : `match Up #${i + 1}`;
        const visible = [...real.team1, ...real.team2].filter((_, j) => !isOpenSlot([...m.team1, ...m.team2][j]));
        return choices(
          i === 0 ? "In the next match" : `In match Up #${i + 1}`,
          visible.map((id) => ({ playerId: id, fromMatchId: real.id, where })),
          `queue-${real.id}`,
        );
      }),
    ];
  }
  const anyChoice = groups.some((g) => g !== null && g !== undefined);

  return (
    <div className="edit-players">
      <div className="caption">
        {selected === null
          ? "Tap the player to change."
          : `Who takes ${hidden.has(selected) ? "this open slot" : `${nameOf(selected)}'s spot`}?`}
      </div>
      <div className="edit-teams">
        <div className="chips">{match.team1.map(slot)}</div>
        <div className="edit-vs">vs</div>
        <div className="chips">{match.team2.map(slot)}</div>
      </div>
      {selected !== null && (anyChoice ? groups : <div className="caption">Nobody can take this spot right now.</div>)}
      <div className="caption-xs edit-note">
        {match.status === "ongoing"
          ? "A player taken off goes back to waiting — no game is counted for them."
          : match.auto
            ? "Editing makes this your own match — Auto queue won't change it."
            : "The match keeps its place in the queue."}
      </div>
      <button type="button" className="btn small block" onClick={onDone} disabled={saving}>
        Done
      </button>
    </div>
  );
}
