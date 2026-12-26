import { CHANGE_LIMIT_MS, PICTURE_LIMIT_MS, READ_LIMIT_MS, keepTrying } from "./connection";

export type Level = "A" | "B" | "C" | "D" | "E";
export type PlayerStatus = "active" | "resting" | "inactive";
export type PlayingMode = "competitive" | "chill";

// A physical court. id is stable and server-generated -- it never changes
// when the court is renamed, so an ongoing match stays linked to the right
// court across a rename (see worker/lib/courts.ts on the server).
export interface Court {
  id: string;
  label: string;
}

export interface Session {
  id: number;
  name: string;
  status: "active" | "ended";
  courtCount: number;
  courtLabels: Court[];
  // The host's "Auto queue" switch on the Queue tab. While on, the server plans
  // the next matches by itself and keeps the queue topped up (see
  // worker/lib/queue.ts). Off by default.
  autoQueue: boolean;
  createdAt: string;
  endedAt: string | null;
  // Approved players in the session. Only the session lists (GET /api/sessions)
  // send it.
  playerCount?: number;
  // A private session: left out of every session list, opened only through its
  // link (/join/<id>?code=<joinCode>), and everyone in it joins as a guest.
  isPrivate: boolean;
  // The secret part of that link. Only the host receives it (null for everyone
  // else) -- see presentSession in worker/index.ts.
  joinCode: string | null;
  // How matches are picked: "level" (Same level), "balanced" or "smart" -- see
  // worker/lib/matchmaking.ts and MATCH_STYLE_INFO below. Optional only for
  // a server from before match styles existed; read it with styleOf().
  matchStyle?: MatchStyle;
}

// Private sessions: the link's code is remembered in this browser per session,
// and request() below sends it with every call about that session (as
// x-session-code), which is what lets the page load at all -- without it the
// server answers "Not found".
function sessionCodeKey(sessionId: number) {
  return `smashilog_code_${sessionId}`;
}

export function rememberSessionCode(sessionId: number, code: string) {
  try {
    localStorage.setItem(sessionCodeKey(sessionId), code);
  } catch {
    // Storage unavailable: the code still works for this page load via the URL.
  }
}

export function sessionCode(sessionId: number): string | null {
  try {
    return localStorage.getItem(sessionCodeKey(sessionId));
  } catch {
    return null;
  }
}

// The link a player opens to join a session: the plain /join/<id> for an
// ordinary one, with the secret code for a private one.
export function joinLink(session: Pick<Session, "id" | "joinCode">): string {
  const base = `${window.location.origin}/join/${session.id}`;
  return session.joinCode ? `${base}?code=${encodeURIComponent(session.joinCode)}` : base;
}

export interface Player {
  id: number;
  sessionId: number;
  name: string;
  level: Level;
  requestedLevel: Level | null;
  status: PlayerStatus;
  playingMode: PlayingMode;
  approved: boolean;
  wins: number;
  losses: number;
  pointsFor: number;
  pointsAgainst: number;
  currentStreak: number;
  gamesPlayed: number;
  lastMatchEndedAt: string | null;
  preferredPartnerId: number | null;
  // Null for a guest (today's default join flow); set when this player row
  // belongs to a registered account (see db/schema.ts). Used client-side to
  // decide whether a "reset password" action makes sense for this player, and
  // -- since only a registered account can have a profile picture -- whether
  // to even try showing or uploading one for them at all.
  accountId: number | null;
  // When this player's account last changed its profile picture, or null if
  // it never set one (or this is a guest with no account). The actual image
  // is never in this object (see db/schema.ts's accounts.profilePicture
  // comment) -- this is only here so playerPictureUrl below can cache-bust
  // correctly. Always present, even on the bulk roster list.
  pictureUpdatedAt: string | null;
  createdAt: string;
}

// The <img src> for a player's uploaded photo -- never the raw image data,
// which this app deliberately keeps out of every bulk player list (see
// db/schema.ts). Only ever meaningful when player.accountId is set (a guest
// has no account to hold a picture); callers should check that themselves
// before using this, rather than relying solely on the 404 this returns
// otherwise. Points at a dedicated route; pair with an onError fallback
// (ParticipantSession.tsx's Avatar does this). The ?v= query string changes
// exactly when the photo does, so the browser can cache each version of it
// forever instead of re-fetching on every poll.
//
// Addressed by account rather than by session player, so a phone that has the photo
// from last week's session doesn't download it again this week.
export function playerPictureUrl(player: Player): string {
  if (player.accountId != null) return accountPictureUrl(player.accountId, player.pictureUpdatedAt);
  const base = `/api/players/${player.id}/picture`;
  return player.pictureUpdatedAt ? `${base}?v=${encodeURIComponent(player.pictureUpdatedAt)}` : base;
}

// Same idea as playerPictureUrl above, for the contexts that only have an
// account id and no session player row to go through: the Account tab's own
// preview, another member's public profile, and the cross-session Ranking
// tab (PlayerHome.tsx, PlayerProfile.tsx). Points at GET
// /api/accounts/:id/picture rather than the player-keyed route.
export function accountPictureUrl(accountId: number, pictureUpdatedAt: string | null): string {
  const base = `/api/accounts/${accountId}/picture`;
  return pictureUpdatedAt ? `${base}?v=${encodeURIComponent(pictureUpdatedAt)}` : base;
}

export interface Match {
  id: number;
  sessionId: number;
  // Display-name snapshot of the court as of when this match went ongoing --
  // frozen from then on, so it's exactly right for history but can go stale
  // for a still-ongoing match if the court gets renamed afterward. Use
  // liveCourtLabel() below (with the session's current courtLabels) rather
  // than this field directly wherever an ongoing match's court name is shown.
  courtLabel: string;
  // Stable court identity (matches the Court this match is actually on),
  // independent of the label above. Null while suggested/queued (no court
  // yet), and for any match that was already ongoing before this field
  // existed -- see liveCourtLabel()'s fallback below.
  courtId: string | null;
  team1: number[];
  team2: number[];
  status: "ongoing" | "completed" | "suggested" | "queued";
  score1: number | null;
  score2: number | null;
  startedAt: string;
  endedAt: string | null;
  queuePosition: number | null;
  // True for a match the Auto queue planned by itself; false for one the host
  // picked or built by hand.
  auto: boolean;
}

// What GET /sessions/:id/live sends: a session page's whole data plus the version to
// ask for changes since.
export interface LiveSession {
  version: string;
  session: Session;
  players: Player[];
  matches: { ongoing: Match[]; history: Match[]; suggested: Match[]; queued: Match[] };
}

// The court name to actually display for a match: resolves via the session's
// current court list by stable id, falling back to the match's own frozen
// courtLabel snapshot only if no court with that id exists anymore (the
// court was removed by shrinking court count) or for the rare pre-courtId
// match (courtId null). This is what keeps a renamed court's live matches
// showing the new name instead of the name it had when the match started.
export function liveCourtLabel(courtLabels: Court[], match: Pick<Match, "courtId" | "courtLabel">): string {
  if (match.courtId != null) {
    const court = courtLabels.find((c) => c.id === match.courtId);
    if (court) return court.label;
  }
  return match.courtLabel;
}

function hostToken(): string | null {
  return localStorage.getItem("smashilog_host_token");
}

function playerToken(): string | null {
  return localStorage.getItem("smashilog_player_token");
}

function clearHostToken() {
  localStorage.removeItem("smashilog_host_token");
}

function clearPlayerSession() {
  localStorage.removeItem("smashilog_player_token");
  localStorage.removeItem("smashilog_player_username");
}

// An error from the server that remembers the HTTP status, so a page can tell
// "that doesn't exist any more" (404) from "something broke". It is still a
// normal Error, so every existing `err instanceof Error ? err.message` keeps
// working unchanged.
export class ApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

// Status 0 = the server was never reached.
export const NO_CONNECTION_MESSAGE = "No connection. Check your signal, then try again.";
// Sent, but no answer in time: unlike the one above, the change may have been made.
export const NO_ANSWER_MESSAGE = "The server didn't answer. Check if it went through before you try again.";

// Fired when a saved login turns out to be dead and has been thrown away.
// App.tsx listens and redraws the current page, which then falls back to its
// login screen exactly as if the browser had never been signed in.
export const LOGINS_CHANGED_EVENT = "smashilog:logins-changed";

function authHeaders(headers: Headers = new Headers()): Headers {
  const token = hostToken();
  if (token) headers.set("x-host-token", token);
  const pToken = playerToken();
  if (pToken) headers.set("x-player-token", pToken);
  return headers;
}

// Asks the server whether the host / player login saved in this browser still
// works, and removes whichever one doesn't. Without this a browser that was
// signed in once keeps believing it is (the saved token is only ever checked
// for being *there*), so after the token expires every page fails with
// "Unauthorized" and the login screen -- which sends a "signed in" browser
// straight past it -- can never be reached. A fresh/incognito window has
// nothing saved, which is why it always worked there.
//
// Only an explicit "not valid" from the server removes anything: a network
// hiccup or server error leaves the saved logins alone. Several callers at
// once share a single check. Resolves true when something was removed.
let loginCheck: Promise<boolean> | null = null;
function dropExpiredLogins(): Promise<boolean> {
  if (!hostToken() && !playerToken()) return Promise.resolve(false);
  if (!loginCheck) {
    loginCheck = (async () => {
      const giveUp = new AbortController();
      const timer = setTimeout(() => giveUp.abort(), READ_LIMIT_MS);
      try {
        const res = await fetch("/api/auth-check", { headers: authHeaders(), cache: "no-store", signal: giveUp.signal });
        if (!res.ok) return false;
        const verdict: { host: boolean | null; player: boolean | null } = await res.json();
        let removed = false;
        if (verdict.host === false) {
          clearHostToken();
          removed = true;
        }
        if (verdict.player === false) {
          clearPlayerSession();
          removed = true;
        }
        if (removed) window.dispatchEvent(new Event(LOGINS_CHANGED_EVENT));
        return removed;
      } catch {
        return false;
      } finally {
        clearTimeout(timer);
        loginCheck = null;
      }
    })();
  }
  return loginCheck;
}

type RequestOptions = {
  method?: string;
  body?: string;
  signal?: AbortSignal;
  // How long to wait for the answer, when the usual limits (connection.ts) don't fit.
  limitMs?: number;
  // A read that must not be tried again by itself, because the caller asks on a schedule.
  once?: boolean;
  // A POST that changes nothing (signing in), so "try again" is always safe to say.
  harmless?: boolean;
};

// Every call to the server goes through here. It always ends: with the answer, or with an
// error once the time limit is up. Reads that got no answer are tried again (keepTrying).
function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  if (opts.method || opts.once) return send<T>(path, opts);
  return keepTrying(
    (signal) => send<T>(path, { ...opts, signal }),
    (err) => err instanceof ApiError && err.status === 0,
  );
}

async function send<T>(path: string, { method, body, signal, limitMs, harmless }: RequestOptions): Promise<T> {
  const headers = authHeaders();
  headers.set("Content-Type", "application/json");
  // A call about one session (/sessions/<id>...) carries that session's
  // private-link code, if this browser has one.
  const sessionMatch = /^\/sessions\/(\d+)(?:\/|$|\?)/.exec(path);
  const code = sessionMatch ? sessionCode(Number(sessionMatch[1])) : null;
  if (code) headers.set("x-session-code", code);
  const giveUp = new AbortController();
  const stop = () => giveUp.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop);
  let tookTooLong = false;
  const timer = setTimeout(
    () => {
      tookTooLong = true;
      stop();
    },
    limitMs ?? (method ? CHANGE_LIMIT_MS : READ_LIMIT_MS),
  );
  let res: Response;
  let raw: string;
  try {
    res = await fetch(`/api${path}`, { method, body, headers, signal: giveUp.signal });
    raw = await res.text();
  } catch {
    // The request never got a (whole) answer: no signal, Wi-Fi dropped, airplane mode, or
    // the time limit. (The browser's own wording for this is "Failed to fetch".)
    throw new ApiError(method && !harmless && tookTooLong ? NO_ANSWER_MESSAGE : NO_CONNECTION_MESSAGE, 0);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
  if (!res.ok) {
    let message = res.statusText;
    try {
      const body = JSON.parse(raw);
      if (body && typeof body.error === "string") message = body.error;
    } catch {
      // Not JSON -- the plain-text answers ("Unauthorized", "Not found") land here.
    }
    // A bare "Unauthorized" means the server didn't accept a saved login (a
    // wrong password comes back as JSON instead, so it never reaches this).
    // Find out whether a saved login has simply gone stale; if so it is
    // cleared and the page falls back to its login screen.
    if (res.status === 401 && raw.trim() === "Unauthorized" && (await dropExpiredLogins())) {
      throw new ApiError("Your sign-in has expired. Please sign in again.", 401);
    }
    throw new ApiError(message || `Request failed (${res.status})`, res.status);
  }
  if (res.status === 204) return undefined as T;
  return JSON.parse(raw) as T;
}

export const api = {
  hostLogin: (password: string) =>
    request<{ token: string }>("/host-auth", { method: "POST", body: JSON.stringify({ password }), harmless: true }),
  setHostToken: (token: string) => localStorage.setItem("smashilog_host_token", token),
  clearHostToken,
  isHost: () => !!hostToken(),
  // Run once when the app opens (see App.tsx) -- see dropExpiredLogins above.
  checkSavedLogins: () => dropExpiredLogins().then(() => undefined),

  register: (username: string, password: string, token: string) =>
    request<{ token: string; username: string }>("/register", {
      method: "POST",
      body: JSON.stringify({ username, password, token }),
    }),
  login: (username: string, password: string) =>
    request<{ token: string; username: string }>("/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
      harmless: true,
    }),
  setPlayerSession: (token: string, username: string) => {
    localStorage.setItem("smashilog_player_token", token);
    localStorage.setItem("smashilog_player_username", username);
  },
  clearPlayerSession,
  isPlayerLoggedIn: () => !!playerToken(),
  playerUsername: () => localStorage.getItem("smashilog_player_username"),
  createRegistrationQr: () =>
    request<{ token: string; expiresAt: number }>("/host/registration-token", { method: "POST" }),
  getMe: () =>
    request<{
      username: string;
      level: Level;
      activeParticipation: { sessionId: number; sessionName: string; approved: boolean } | null;
      // This account's own id and picture cache-bust key -- see
      // accountPictureUrl above. The only place the client learns its own
      // account id at all.
      accountId: number;
      pictureUpdatedAt: string | null;
      // When the username can next be changed; null means it can be changed now.
      usernameNextChangeAt: string | null;
    }>("/me"),
  // Sets the account's own level -- used to auto-fill "requested level" the
  // next time this account requests to join a session (no more per-join prompt).
  updateMyLevel: (level: Level) =>
    request<{ level: Level }>("/me/level", { method: "PATCH", body: JSON.stringify({ level }) }),
  // Sets or clears (pass null) the account's profile picture -- a full
  // "data:image/...;base64,..." string. Lives on the account, not a session's
  // players row, so this shows up for every session this account joins. Only
  // reachable for a registered account (there's no player id involved), which
  // is also why only account-linked players ever have a picture.
  updateMyPicture: (profilePicture: string | null) =>
    request<{ ok: true }>("/me/picture", {
      method: "PATCH",
      body: JSON.stringify({ profilePicture }),
      limitMs: PICTURE_LIMIT_MS,
    }),
  getOverallStats: () =>
    request<{
      sessionsPlayed: number;
      gamesPlayed: number;
      wins: number;
      losses: number;
      pointsFor: number;
      pointsAgainst: number;
      averagePointDiff: number;
      highestWinStreak: number;
    }>("/me/stats"),
  // Private to the signed-in account -- win rate by partner, performance by
  // opponent level, and head-to-head records. These full lists are never
  // exposed on another player's public profile (see getAccountProfile below),
  // which only carries the two picks from them: Bestie and Rival.
  getPartnerStats: () =>
    request<{
      partners: { name: string; gamesPlayed: number; wins: number; losses: number }[];
      opponentLevels: { level: string; gamesPlayed: number; wins: number; losses: number }[];
      headToHead: { name: string; gamesPlayed: number; wins: number; losses: number }[];
    }>("/me/partner-stats"),
  getMyRating: () =>
    request<{
      tier: string;
      division: "I" | "II" | "III" | null;
      provisional: boolean;
      seasonPoints: number;
      ratedGamesPlayed: number;
      currentRatingStreak: number;
      provisionalGamesThreshold: number;
      // 0-100, toward nextTier -- never the raw mmr itself. nextTier is null
      // once there's nowhere left to climb (already Legend).
      progressPercent: number;
      nextTier: string | null;
    }>("/me/rating"),
  // This account's tier/rank at each rated match, oldest first -- for the
  // Rank tab's trend chart. Never raw mmr, same "tier, not a number" rule as
  // getMyRating above.
  getRatingHistory: () =>
    request<{
      points: {
        endedAt: string;
        tier: string;
        division: "I" | "II" | "III" | null;
        rankScore: number;
        won: boolean;
      }[];
    }>("/me/rating-history").then((r) => r.points),
  getJoinableSessions: () =>
    request<{ id: number; name: string; playerCount: number; alreadyJoined: boolean; approved: boolean }[]>(
      "/me/joinable-sessions",
    ),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<{ ok: true }>("/me/change-password", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newPassword }),
    }),
  // Renames the account (requires the current password; allowed once every 30
  // days). The server also renames this account's past player rows, so
  // history and partner stats stay under one name. On success the new name is
  // saved in this browser too (it's what "Hi, ..." and the "(you)" markers
  // read), and the "last rank I saw" marker -- which is stored under the
  // username -- is moved across so a rename doesn't reset it.
  changeUsername: async (currentPassword: string, newUsername: string) => {
    const oldUsername = localStorage.getItem("smashilog_player_username");
    const result = await request<{ username: string }>("/me/change-username", {
      method: "POST",
      body: JSON.stringify({ currentPassword, newUsername }),
    });
    try {
      localStorage.setItem("smashilog_player_username", result.username);
      const oldRankKey = `smashilog_last_rank_${oldUsername ?? "anon"}`;
      const lastRank = localStorage.getItem(oldRankKey);
      if (lastRank !== null) {
        localStorage.setItem(`smashilog_last_rank_${result.username}`, lastRank);
        localStorage.removeItem(oldRankKey);
      }
    } catch {
      // Browser storage can be unavailable; the rename itself already worked.
    }
    return result;
  },
  // Removes the login (requires the current password); past matches and
  // other players' stats are unaffected -- see worker/index.ts's
  // /me/delete-account for exactly what happens to this account's own data.
  deleteAccount: (password: string) =>
    request<{ ok: true }>("/me/delete-account", { method: "POST", body: JSON.stringify({ password }) }),
  getMyHistory: () =>
    request<
      {
        sessionId: number;
        sessionName: string;
        endedAt: string | null;
        createdAt: string;
        gamesPlayed: number;
        pointsFor: number;
        wins: number;
        losses: number;
        rank: number;
        totalRanked: number;
      }[]
    >("/me/history"),
  getSessionDetail: (sessionId: number) =>
    request<{
      session: { id: number; name: string; status: string; endedAt: string | null; createdAt: string };
      myStats: {
        gamesPlayed: number;
        wins: number;
        losses: number;
        pointsFor: number;
        pointsAgainst: number;
        rank: number;
        totalRanked: number;
        level: string;
      };
      ranking: { name: string; level: string; wins: number; losses: number; gamesPlayed: number }[];
      matches: {
        id: number;
        courtLabel: string;
        teammateNames: string[];
        opponentNames: string[];
        myScore: number;
        opponentScore: number;
        won: boolean;
        endedAt: string | null;
      }[];
    }>(`/me/history/${sessionId}`),
  getOverallRanking: (scope: string) =>
    request<{
      scope: string;
      entries: {
        accountId: number;
        username: string;
        gamesPlayed: number;
        wins: number;
        losses: number;
        pointsFor: number;
        pointsAgainst: number;
        mmr: number;
        tier: string;
        division: "I" | "II" | "III" | null;
        provisional: boolean;
        pictureUpdatedAt: string | null;
      }[];
    }>(`/me/ranking?scope=${encodeURIComponent(scope)}`).then((r) => r.entries),
  getMyPlayerInSession: (sessionId: number) =>
    request<{ player: Player | null }>(`/sessions/${sessionId}/my-player`).then((r) => r.player),
  // Any logged-in player can look up another account's public profile --
  // same numbers already visible on the Ranking tab, just focused on one
  // person. Used by the "view profile" link on each ranking row.
  getAccountProfile: (accountId: number) =>
    request<{
      username: string;
      pictureUpdatedAt: string | null;
      stats: {
        sessionsPlayed: number;
        gamesPlayed: number;
        wins: number;
        losses: number;
        pointsFor: number;
        pointsAgainst: number;
        averagePointDiff: number;
        highestWinStreak: number;
      };
      rating: {
        tier: string;
        division: "I" | "II" | "III" | null;
        provisional: boolean;
        seasonPoints: number;
        ratedGamesPlayed: number;
        currentRatingStreak: number;
        provisionalGamesThreshold: number;
      };
      // Their Bestie / Rival (worker/lib/bestieRival.ts), or null while nobody
      // has 3+ games with / against them. Optional only because a server from
      // before this was added doesn't send them.
      bestie?: { name: string; wins: number; losses: number; gamesPlayed: number } | null;
      rival?: { name: string; wins: number; losses: number; gamesPlayed: number } | null;
    }>(`/accounts/${accountId}/profile`),
  // No level to pass here anymore -- the server fills "requested level" in
  // from the account's own level setting (see updateMyLevel above).
  requestToJoinAsAccount: (sessionId: number) =>
    request<Player>(`/sessions/${sessionId}/players`, {
      method: "POST",
      body: JSON.stringify({}),
    }),

  listSessions: () => request<Session[]>("/sessions"),
  createSession: (name: string, courtCount: number, isPrivate = false, matchStyle: MatchStyle = "level") =>
    request<Session>("/sessions", {
      method: "POST",
      body: JSON.stringify({ name, courtCount, private: isPrivate, matchStyle }),
    }),
  getSession: (id: number) => request<Session>(`/sessions/${id}`),
  updateSession: (
    id: number,
    updates: Partial<Pick<Session, "status" | "name" | "courtCount" | "autoQueue" | "matchStyle">>,
  ) =>
    request<Session>(`/sessions/${id}`, { method: "PATCH", body: JSON.stringify(updates) }),
  // Renames one court by its stable id -- the id, and therefore any ongoing
  // match's link to this court, never changes. See worker/lib/courts.ts.
  renameCourt: (sessionId: number, courtId: string, label: string) =>
    request<Session>(`/sessions/${sessionId}/courts/${courtId}`, {
      method: "PATCH",
      body: JSON.stringify({ label }),
    }),
  deleteSession: (id: number) => request<{ ok: true }>(`/sessions/${id}`, { method: "DELETE" }),

  listPlayers: (sessionId: number) => request<Player[]>(`/sessions/${sessionId}/players`),
  joinSession: (sessionId: number, name: string, requestedLevel: Level) =>
    request<Player>(`/sessions/${sessionId}/players`, {
      method: "POST",
      body: JSON.stringify({ name, requestedLevel }),
    }),
  addPlayer: (sessionId: number, name: string, level: Level) =>
    request<Player>(`/sessions/${sessionId}/players`, {
      method: "POST",
      body: JSON.stringify({ name, requestedLevel: level }),
    }),
  updatePlayer: (
    id: number,
    updates: Partial<Pick<Player, "level" | "status" | "approved" | "name" | "preferredPartnerId" | "playingMode">>,
  ) => request<Player>(`/players/${id}`, { method: "PATCH", body: JSON.stringify(updates) }),
  removePlayer: (id: number) => request<{ ok: true }>(`/players/${id}`, { method: "DELETE" }),
  // Host-only: set a brand-new password for a registered player's account.
  // No old password needed/seen -- see worker/index.ts's reset-password route.
  resetPlayerPassword: (id: number, newPassword: string) =>
    request<{ ok: true }>(`/players/${id}/reset-password`, {
      method: "POST",
      body: JSON.stringify({ newPassword }),
    }),

  // Everything a session page shows, in one request. `since` is the version the page
  // already has; when nothing changed the answer is only { unchanged: true }. Used
  // through src/ui/useLiveSession.ts, which asks again by itself.
  getLive: (id: number, since: string | undefined, signal: AbortSignal) =>
    request<LiveSession | { unchanged: true }>(
      `/sessions/${id}/live${since ? `?since=${encodeURIComponent(since)}` : ""}`,
      { signal, once: true },
    ),
  // Phone alerts -- see src/ui/usePhoneAlerts.ts. key is null while they aren't set up.
  getPushKey: () => request<{ key: string | null }>("/push/key"),
  saveAlerts: (sessionId: number, playerId: number, subscription: PushSubscription) =>
    request<{ ok: true }>(`/sessions/${sessionId}/alerts`, {
      method: "POST",
      body: JSON.stringify({ playerId, subscription: subscription.toJSON() }),
    }),
  forgetAlerts: (endpoint: string) =>
    request<{ ok: true }>("/push/off", { method: "POST", body: JSON.stringify({ endpoint }) }),
  getMatches: (sessionId: number) =>
    request<{ ongoing: Match[]; history: Match[]; suggested: Match[]; queued: Match[] }>(
      `/sessions/${sessionId}/matches`,
    ),
  regenerateSuggestions: (sessionId: number) =>
    request<{ ok: true }>(`/sessions/${sessionId}/regenerate`, { method: "POST" }),
  // Moves a suggested match into the actual queue (no court chosen here -- the
  // queue fills open courts automatically, front first).
  assignMatch: (sessionId: number, matchId: number) =>
    request<{ ok: true }>(`/sessions/${sessionId}/assign-match`, {
      method: "POST",
      body: JSON.stringify({ matchId }),
    }),
  // Builds a custom match and adds it to the end of the actual queue.
  createCustomMatch: (sessionId: number, team1: [number, number], team2: [number, number]) =>
    request<Match>(`/sessions/${sessionId}/custom-match`, {
      method: "POST",
      body: JSON.stringify({ team1, team2 }),
    }),
  reorderQueue: (sessionId: number, order: number[]) =>
    request<{ ok: true }>(`/sessions/${sessionId}/queue/reorder`, {
      method: "POST",
      body: JSON.stringify({ order }),
    }),
  // Host-only: throws away the matches Auto queue planned that are still waiting and
  // plans them again from the current situation. Matches built by hand stay as they are.
  rebuildAutoQueue: (sessionId: number) =>
    request<{ ok: true }>(`/sessions/${sessionId}/auto-queue/rebuild`, { method: "POST" }),
  // Host-only "Edit players": `out` leaves the match and `inId` takes their spot.
  // `from` is the match `inId` is in now -- this match (switch places), another
  // match (trade places) or null (a waiting player). Rules: worker/lib/editMatch.ts.
  swapPlayer: (matchId: number, out: number, inId: number, from: number | null) =>
    request<{ ok: true }>(`/matches/${matchId}/swap`, {
      method: "POST",
      body: JSON.stringify({ out, in: inId, from }),
    }),
  // Ends a match, or corrects a finished one. After a correction, `rankKeptFor` names
  // the players whose rank couldn't be corrected too (they've played since).
  submitScore: (matchId: number, score1: number, score2: number) =>
    request<{ ok: true; rankKeptFor?: string[] }>(`/matches/${matchId}`, { method: "PATCH", body: JSON.stringify({ score1, score2 }) }),
  // ratingRollback reports what happened to each registered player's rating as
  // a result of removing this match -- see worker/lib/ratingIntegration.ts's
  // rollbackMatchRating. rolledBack: their rating was restored to what it was
  // right before this match. skipped: left untouched on purpose (with why) --
  // currently only because they've played a newer rated match since, which
  // would make an automatic rollback unsafe.
  deleteMatch: (matchId: number) =>
    request<{
      ok: true;
      ratingRollback?: { rolledBack: string[]; skipped: { username: string; reason: string }[] };
    }>(`/matches/${matchId}`, { method: "DELETE" }),
};

export const LEVELS: Level[] = ["A", "B", "C", "D", "E"];

// Cute egg-to-chicken icons for each skill level.
export const LEVEL_ICON: Record<Level, string> = {
  E: "🥚",
  D: "🐣",
  C: "🐤",
  B: "🐔",
  A: "🍗",
};

export const LEVEL_LABEL: Record<Level, string> = {
  E: "Egg",
  D: "Hatchling",
  C: "Chick",
  B: "Chicken",
  A: "Roast",
};


// Match styles (sessions.matchStyle) -- the engine is worker/lib/matchmaking.ts.
// `short` is the switch label, `tonight` the line players see on their Queue
// tab, `hint` the one-line explanation under the host's switch.
export type { MatchStyle };
export const MATCH_STYLE_INFO: Record<MatchStyle, { short: string; tonight: string; hint: string }> = {
  level: {
    short: "Same level",
    tonight: "Same level",
    hint: "Players of the same or nearest level play together (A+A vs A+B).",
  },
  balanced: {
    short: "Balanced",
    tonight: "Balanced teams",
    hint: "Levels mix, but both teams are equally strong (A+D vs A+D).",
  },
  smart: {
    short: "Smart",
    tonight: "Smart",
    hint: "Same level when it makes a good match; balanced teams when it can't.",
  },
};

export function styleOf(session: Pick<Session, "matchStyle">): MatchStyle {
  return session.matchStyle === "balanced" || session.matchStyle === "smart" ? session.matchStyle : "level";
}

// Rank badge artwork for each rating tier (worker/lib/rating.ts's mmrToTier)
// -- purely presentational, not used in any rating math, same spirit as
// LEVEL_ICON above. The art is drawn to glow against a dark background (see
// .rank-badge-card in styles.css) -- its fine white/gold linework all but
// disappears on this app's normal light cream cards, so always pair it with
// that dark backdrop rather than dropping it onto a plain card.
//
// These are the 512px WebP copies (~40-55 KB each) of the full-size PNG
// originals sitting next to them (~1.5-2 MB each, 1200px+) -- the biggest
// place the badge is ever shown is 220px wide (.rank-badge-image), so the
// originals made every Rank/profile page download ~2 MB for one picture.
// The PNGs are kept in this folder as the source art; to change a badge,
// re-export it to a 512px-wide WebP with the same name.
import type { MatchStyle } from "../worker/lib/matchmaking";
import fledglingBadge from "./assets/ranks/fledgling.webp";
import rallyBadge from "./assets/ranks/rally.webp";
import smashBadge from "./assets/ranks/smash.webp";
import aceBadge from "./assets/ranks/ace.webp";
import championBadge from "./assets/ranks/champion.webp";
import legendBadge from "./assets/ranks/legend.webp";

export const TIER_BADGE_IMAGE: Record<string, string> = {
  Fledgling: fledglingBadge,
  Rally: rallyBadge,
  Smash: smashBadge,
  Ace: aceBadge,
  Champion: championBadge,
  Legend: legendBadge,
};

// Lowest to highest, mirrors the MMR thresholds in worker/lib/rating.ts's
// mmrToTier -- kept here (not derived from TIER_BADGE_IMAGE's key order,
// which isn't guaranteed) so rank-up detection has one clear source of truth.
const TIER_ORDER = ["Fledgling", "Rally", "Smash", "Ace", "Champion", "Legend"];

// A single comparable number for a (tier, division) pair -- higher is always
// better. Division only applies to the four middle tiers; Fledgling and
// Legend pass division: null and just compare by tier. Used by PlayerHome's
// RankTab to notice "you're higher than you were last time you checked" and
// show a congratulations banner.
export function rankScore(tier: string, division: "I" | "II" | "III" | null): number {
  const tierIndex = TIER_ORDER.indexOf(tier);
  const divisionIndex = division === "I" ? 2 : division === "II" ? 1 : 0; // "III" or null -> 0
  return tierIndex * 3 + divisionIndex;
}
