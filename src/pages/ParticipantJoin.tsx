import { useEffect, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  api,
  ApiError,
  LEVELS,
  LEVEL_ICON,
  LEVEL_LABEL,
  rememberSessionCode,
  type Level,
  type Player,
  type Session,
} from "../api";
import { ListSkeleton, PageSkeleton } from "../ui/Skeleton";
import { Icon } from "../ui/Icon";
import { SessionRow } from "../ui/SessionRow";
import { Segmented } from "../ui/Segmented";

function playerKey(sessionId: number) {
  return `smashilog_player_${sessionId}`;
}

export default function ParticipantJoin() {
  const { id } = useParams();
  const sessionId = Number(id);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const isLoggedIn = api.isPlayerLoggedIn();

  const [session, setSession] = useState<Session | null>(null);
  const [players, setPlayers] = useState<Player[] | null>(null);
  const [mode, setMode] = useState<"pick" | "request">("pick");
  const [name, setName] = useState("");
  const [level, setLevel] = useState<Level>("C");
  const [error, setError] = useState("");
  const [requested, setRequested] = useState(false);
  const [sending, setSending] = useState(false);
  const [accountPlayer, setAccountPlayer] = useState<Player | null | undefined>(undefined);
  const [accountLevel, setAccountLevel] = useState<Level | null>(null);
  const [nameSearch, setNameSearch] = useState("");

  // A signed-in player joins with their account -- except in a private
  // session, which is guests only: there they get the same guest screen as
  // everyone else, and nothing they play counts towards their account.
  // (Known once the session has loaded.)
  const accountMode = isLoggedIn && session !== null && !session.isPrivate;

  useEffect(() => {
    // A private session's link carries its secret code (?code=...). Remember it
    // before asking for anything: every call about this session sends it (see
    // sessionCode in api.ts), and without it the server answers "Not found".
    const code = searchParams.get("code");
    if (code) rememberSessionCode(sessionId, code);
    // A guest who already picked a name here goes straight to the session.
    if (!isLoggedIn && localStorage.getItem(playerKey(sessionId))) {
      navigate(`/session/${sessionId}`);
      return;
    }
    api.getSession(sessionId).then(setSession, leaveIfGone);
  }, [sessionId, isLoggedIn]);

  useEffect(() => {
    if (!session) return;
    if (accountMode) {
      api.getMe().then((me) => setAccountLevel(me.level));
      api.getMyPlayerInSession(sessionId).then((p) => {
        setAccountPlayer(p);
        if (p?.approved) navigate(`/session/${sessionId}`);
        else if (p && !p.approved) setRequested(true);
      });
      return;
    }
    // Guest screen (also a signed-in player in a private session, who may have
    // already picked a name here on this phone).
    if (isLoggedIn && localStorage.getItem(playerKey(sessionId))) {
      navigate(`/session/${sessionId}`);
      return;
    }
    api.listPlayers(sessionId).then(setPlayers);
  }, [session, accountMode]);

  // A session that has been deleted would otherwise leave this page on its
  // loading screen forever (an old link or bookmark, say) -- go back to the list.
  function leaveIfGone(err: unknown) {
    if (err instanceof ApiError && err.status === 404) navigate("/join", { replace: true });
  }

  const approvedRoster = players?.filter((p) => p.approved) ?? [];
  // A search box once the list is long enough to need scrolling.
  const showNameSearch = approvedRoster.length > 10;
  const shownRoster = nameSearch.trim()
    ? approvedRoster.filter((p) => p.name.toLowerCase().includes(nameSearch.trim().toLowerCase()))
    : approvedRoster;

  function pickName(player: Player) {
    localStorage.setItem(playerKey(sessionId), String(player.id));
    navigate(`/session/${sessionId}`);
  }

  async function requestToJoin(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setSending(true);
    try {
      const player = await api.joinSession(sessionId, name.trim(), level);
      localStorage.setItem(playerKey(sessionId), String(player.id));
      setRequested(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit request");
    } finally {
      setSending(false);
    }
  }

  async function requestToJoinAsAccount() {
    setError("");
    setSending(true);
    try {
      await api.requestToJoinAsAccount(sessionId);
      setRequested(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit request");
    } finally {
      setSending(false);
    }
  }

  // A private session isn't in the session list, so its guests go back Home.
  const backTo = isLoggedIn ? "/me" : session?.isPrivate ? "/" : "/join";
  const backLabel = isLoggedIn ? "My account" : session?.isPrivate ? "Home" : "All sessions";

  if (requested) {
    return (
      <div className="screen">
        <Link className="back-link" to={backTo}>
          <Icon name="chevron-left" size={16} />
          {backLabel}
        </Link>
        <div className="brand">
          <h1>Request sent</h1>
        </div>
        <p className="subtitle">
          Your join request is waiting for host approval. This page will move on automatically once approved.
        </p>
        <PendingWatcher sessionId={sessionId} isAccount={accountMode} />
      </div>
    );
  }

  if (!session) return <PageSkeleton list />;

  if (accountMode) {
    return (
      <div className="screen">
        <Link className="back-link" to="/me">
          <Icon name="chevron-left" size={16} />
          My account
        </Link>
        <div className="brand">
          <h1>{session.name}</h1>
        </div>
        <p className="subtitle">Request to join as {api.playerUsername()}.</p>
        <div className="card">
          <div className="caption">Your level</div>
          <div className="card-headline">
            {accountLevel ? `${LEVEL_ICON[accountLevel]} ${accountLevel} · ${LEVEL_LABEL[accountLevel]}` : "Loading…"}
          </div>
          <div className="subtitle" style={{ marginTop: 6 }}>
            Set in your account settings — change it there any time.
          </div>
        </div>
        {error && (
          <div className="error-text" style={{ marginTop: 12 }}>
            {error}
          </div>
        )}
        <button
          className="btn primary block"
          style={{ marginTop: 16 }}
          onClick={requestToJoinAsAccount}
          disabled={sending || accountPlayer === undefined || accountLevel === null}
        >
          {sending ? "Sending…" : "Request to join"}
        </button>
      </div>
    );
  }

  return (
    <div className="screen">
      <Link className="back-link" to={backTo}>
        <Icon name="chevron-left" size={16} />
        {backLabel}
      </Link>
      <div className="brand">
        <h1>{session.name}</h1>
      </div>
      {session.isPrivate && (
        <p className="subtitle">
          Private session — everyone joins as a guest
          {isLoggedIn ? ", so this won't count towards your account or rank." : "."}
        </p>
      )}

      <Segmented
        label="How to join"
        value={mode}
        onChange={setMode}
        options={[
          { id: "pick", label: "Select my name" },
          { id: "request", label: "Request to join" },
        ]}
      />
      <div style={{ height: 16 }} />

      {mode === "pick" ? (
        <div className="stack">
          {showNameSearch && (
            <input
              type="search"
              placeholder="Find your name…"
              value={nameSearch}
              onChange={(e) => setNameSearch(e.target.value)}
              aria-label="Find your name"
            />
          )}
          {shownRoster.map((p) => (
            <SessionRow
              key={p.id}
              title={p.name}
              lead={<span className="sess-level">{LEVEL_ICON[p.level]}</span>}
              onClick={() => pickName(p)}
            />
          ))}
          {players === null && <ListSkeleton rows={4} />}
          {players !== null && approvedRoster.length === 0 && <div className="empty-state">No approved players yet — request to join instead.</div>}
          {approvedRoster.length > 0 && shownRoster.length === 0 && (
            <div className="empty-state">No name matches "{nameSearch.trim()}". Not on the list? Request to join instead.</div>
          )}
        </div>
      ) : (
        <form className="stack" onSubmit={requestToJoin}>
          <div>
            <label>Your name</label>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Full name" />
          </div>
          <div>
            <label>Requested level</label>
            <select value={level} onChange={(e) => setLevel(e.target.value as Level)}>
              {LEVELS.map((l) => (
                <option key={l} value={l}>
                  {LEVEL_ICON[l]} {l} · {LEVEL_LABEL[l]}
                </option>
              ))}
            </select>
          </div>
          {error && <div className="error-text">{error}</div>}
          <button className="btn primary block" type="submit" disabled={sending || !name.trim()}>
            {sending ? "Sending…" : "Send request"}
          </button>
        </form>
      )}
    </div>
  );
}

function PendingWatcher({ sessionId, isAccount }: { sessionId: number; isAccount: boolean }) {
  const navigate = useNavigate();
  useEffect(() => {
    let asking = false;
    const interval = setInterval(async () => {
      if (asking || document.hidden) return; // phone locked or another app open: nothing to show
      asking = true;
      try {
        if (isAccount) {
          const mine = await api.getMyPlayerInSession(sessionId);
          if (mine?.approved) {
            clearInterval(interval);
            navigate(`/session/${sessionId}`);
          }
          return;
        }
        const playerId = Number(localStorage.getItem(playerKey(sessionId)));
        const list = await api.listPlayers(sessionId);
        const me = list.find((p) => p.id === playerId);
        if (me?.approved) {
          clearInterval(interval);
          navigate(`/session/${sessionId}`);
        }
      } catch {
        // The server had a problem: just try again on the next round.
      } finally {
        asking = false;
      }
    }, 3000);
    return () => clearInterval(interval);
  }, [sessionId, isAccount]);
  return null;
}

export { playerKey };
