// Simulated Auto queue sessions, per match style -- the check behind the numbers
// in AGENTS.md ("Match styles"). Not part of the app or the build (nothing
// imports it, and neither tsconfig includes scripts/).
//
// Run:   npx tsx scripts/simulate-match-styles.ts        (RUNS=40 by default)
//
// Each run is a 3-hour session driven through the real planner exactly the way
// worker/lib/queue.ts drives it (start ready matches -> plan -> start again,
// every time a match ends), with match lengths of 12-22 minutes and three kinds
// of group: "mixed" (A-E equally), "club" (mostly C/D) and "outliers" (all C but
// one A, one B and one E). Columns:
//   gap<=1     share of matches with team totals 0-1 apart (A=5 ... E=1)
//   spread<=1  share of matches whose four players are within one level
//   fair+      share graded Fair or better by the session's own style
//   gamesGap   most games played minus fewest, per session (lower = fairer)
//   3rd/sess   third-game-in-a-row starts per session (only small groups,
//              where the rest rule has to bend)
//   repeatP    repeated partner pairs per match
//   idleMin    court-minutes a court stood empty per session
import { planAutoQueue, selectMatchesToStart, computeRestState, MAX_IN_A_ROW, type AutoMatchInput, type AutoPlayerInput } from "../worker/lib/autoqueue";
import { matchQuality } from "../worker/lib/matchmaking";

export type Style = "level" | "balanced" | "smart" | undefined;
const LV = ["A", "B", "C", "D", "E"];
const SCORE: Record<string, number> = { A: 5, B: 4, C: 3, D: 2, E: 1 };

function rng(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function levelsFor(dist: string, n: number, r: () => number): string[] {
  if (dist === "outliers") return Array.from({ length: n }, (_, i) => (i === 0 ? "A" : i === 1 ? "E" : i === 2 ? "B" : "C"));
  const w = dist === "mixed" ? [1, 1, 1, 1, 1] : [1, 2, 4, 3, 1];
  const tot = w.reduce((a, b) => a + b, 0);
  return Array.from({ length: n }, () => { let x = r() * tot; for (let i = 0; i < 5; i++) { x -= w[i]; if (x < 0) return LV[i]; } return "E"; });
}

export interface Result {
  starts: { t1: number[]; t2: number[]; at: number }[];
  games: number[]; violations: number; idleCourtMin: number; levels: string[];
}

export function simulate(seed: number, nPlayers: number, courts: number, dist: string, style: Style, minutes = 180): Result {
  const r = rng(seed);
  const levels = levelsFor(dist, nPlayers, r);
  const players: AutoPlayerInput[] = levels.map((level, i) => ({ id: i + 1, level, approved: true, status: "active", currentStreak: 0, pointsFor: 0, pointsAgainst: 0 }));
  const matches: (AutoMatchInput & { endAt?: number })[] = [];
  let nextId = 1, now = 0, violations = 0, idleCourtMin = 0;
  const starts: Result["starts"] = [];
  const T0 = Date.UTC(2026, 11, 20, 18, 0);

  const startQueued = () => {
    for (;;) {
      const open = courts - matches.filter((m) => m.status === "ongoing").length;
      if (open <= 0 || !matches.some((m) => m.status === "queued")) return;
      const { start } = selectMatchesToStart({ players, matches, openCourts: open, enforceRest: true });
      if (start.length === 0) return;
      for (const id of start) {
        const m = matches.find((x) => x.id === id)!;
        const rest = computeRestState(players.map((p) => p.id), matches);
        for (const pid of [...m.team1, ...m.team2]) if ((rest.get(pid)?.streak ?? 0) >= MAX_IN_A_ROW) violations++;
        m.status = "ongoing"; m.startedAt = T0 + now * 60000; m.endAt = now + 12 + Math.floor(r() * 11);
        starts.push({ t1: m.team1, t2: m.team2, at: now });
      }
    }
  };
  const sync = () => {
    startQueued();
    const plan = planAutoQueue({ players, matches, courtCount: courts, now: T0 + now * 60000, maxQueueLength: 8, ...(style ? { style } : {}) } as any);
    for (const id of plan.drop) { const i = matches.findIndex((m) => m.id === id); if (i >= 0) matches.splice(i, 1); }
    let pos = matches.filter((m) => m.status === "queued").reduce((mx, m) => Math.max(mx, m.queuePosition ?? 0), -1);
    for (const a of plan.add) matches.push({ id: nextId++, status: "queued", team1: a.team1, team2: a.team2, startedAt: null, endedAt: null, queuePosition: ++pos, auto: true });
    startQueued();
  };
  sync();
  while (now < minutes) {
    const ongoing = matches.filter((m) => m.status === "ongoing");
    if (ongoing.length === 0) break;
    const next = ongoing.reduce((a, b) => (a.endAt! <= b.endAt! ? a : b));
    idleCourtMin += (courts - ongoing.length) * (next.endAt! - now);
    now = next.endAt!;
    next.status = "completed"; next.endedAt = T0 + now * 60000;
    sync();
  }
  const games = players.map((p) => starts.filter((s) => [...s.t1, ...s.t2].includes(p.id)).length);
  return { starts, games, violations, idleCourtMin, levels };
}

export function summarize(res: Result[], gradeStyle: "level" | "balanced" | "smart") {
  let n = 0, gap0 = 0, gap01 = 0, gap3 = 0, spread01 = 0, spread3 = 0, okGrade = 0, partnerRepeats = 0, gamesGap = 0, viol = 0, idle = 0, mirror = 0;
  for (const r of res) {
    const lv = (id: number) => r.levels[id - 1];
    const seen = new Map<string, number>();
    for (const s of r.starts) {
      n++;
      const a = s.t1.map(lv) as [string, string], b = s.t2.map(lv) as [string, string];
      const gap = Math.abs(SCORE[a[0]] + SCORE[a[1]] - SCORE[b[0]] - SCORE[b[1]]);
      const sc = [...a, ...b].map((x) => SCORE[x]); const spread = Math.max(...sc) - Math.min(...sc);
      if (gap === 0) gap0++; if (gap <= 1) gap01++; if (gap >= 3) gap3++;
      if (spread <= 1) spread01++; if (spread >= 3) spread3++;
      const g = matchQuality(a, b, gradeStyle as any).grade; if (g === "excellent" || g === "good" || g === "fair") okGrade++;
      const sa = a.map((x) => SCORE[x]).sort(), sb = b.map((x) => SCORE[x]).sort(); if (sa[0] === sb[0] && sa[1] === sb[1]) mirror++;
      for (const t of [s.t1, s.t2]) { const k = [...t].sort((x, y) => x - y).join("-"); seen.set(k, (seen.get(k) ?? 0) + 1); }
    }
    for (const c of seen.values()) partnerRepeats += c - 1;
    gamesGap += Math.max(...r.games) - Math.min(...r.games);
    viol += r.violations; idle += r.idleCourtMin;
  }
  const pct = (x: number) => `${Math.round((100 * x) / Math.max(1, n))}%`;
  return { matches: n, "gap0": pct(gap0), "gap≤1": pct(gap01), "gap≥3": pct(gap3), "spread≤1": pct(spread01), "spread≥3": pct(spread3), "fair+": pct(okGrade), mirrored: pct(mirror), "repeatPartner/match": (partnerRepeats / Math.max(1, n)).toFixed(2), "gamesGap(avg)": (gamesGap / res.length).toFixed(1), "3rdInRow": viol, "idleCourtMin/run": (idle / res.length).toFixed(1) };
}

const RUNS = Number(process.env.RUNS ?? 40);
const configs: [number, number][] = [[10, 2], [14, 3], [16, 3], [20, 4], [24, 4]];
const rows: Record<string, string>[] = [];
for (const [n, c] of configs) for (const style of ["level", "balanced", "smart"] as const) {
  const res: Result[] = [];
  for (const dist of ["mixed", "club", "outliers"]) for (let i = 0; i < RUNS; i++) res.push(simulate(1000 * n + i, n, c, dist, style));
  const s = summarize(res, style) as Record<string, string | number>;
  rows.push({
    group: `${n} players / ${c} courts`, style,
    "gap<=1": String(s["gap≤1"]), "spread<=1": String(s["spread≤1"]), "fair+": String(s["fair+"]),
    gamesGap: String(s["gamesGap(avg)"]), "3rd/sess": (Number(s["3rdInRow"]) / res.length).toFixed(2),
    repeatP: String(s["repeatPartner/match"]), idleMin: String(s["idleCourtMin/run"]),
  });
}
console.table(rows);
