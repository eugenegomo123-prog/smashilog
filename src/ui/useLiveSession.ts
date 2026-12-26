import { useCallback, useEffect, useRef, useState } from "react";
import { api, type LiveSession } from "../api";

// Keeps a session page up to date: asks the server every few seconds whether anything
// changed (GET /sessions/:id/live), for the host's page and the players' page alike.
//
//   - onUpdate runs after every successful check, with the newest data -- also when
//     nothing changed, so "14m on court" keeps counting and a page can compare with
//     what it saw last time.
//   - onError runs when a check fails; the next one happens on schedule.
//   - While the phone is locked or another app is open it doesn't ask at all, and it
//     asks once straight away when the page is looked at again.
//   - The returned refresh() is for right after a change made here. It drops a check that
//     is still on its way (its answer may be from before the change, and on a dead
//     connection it could take long to fail) and asks again, so it always brings back
//     the change. Coming back to the app does the same.
export function useLiveSession(
  sessionId: number,
  { everyMs, enabled = true, onUpdate, onError }: {
    everyMs: number;
    enabled?: boolean;
    onUpdate: (live: LiveSession) => void;
    onError: (err: unknown) => void;
  },
): () => Promise<void> {
  // Always the newest version of the page's functions, never the first render's.
  const handlers = useRef({ onUpdate, onError });
  handlers.current = { onUpdate, onError };
  const latest = useRef<LiveSession | null>(null);
  // The check that counts: the last one sent. An older one's answer is ignored.
  const newest = useRef<{ stop: AbortController; done: Promise<void> } | null>(null);
  const watched = useRef(sessionId);
  const [, redraw] = useState(0);

  const refresh = useCallback((): Promise<void> => {
    newest.current?.stop.abort();
    const check = { stop: new AbortController(), done: Promise.resolve() };
    newest.current = check;
    async function ask() {
      try {
        const live = await api.getLive(sessionId, latest.current?.version, check.stop.signal);
        if (watched.current !== sessionId) return; // moved on to another session
        if (newest.current !== check) return newest.current?.done; // overtaken: done when that one is
        if (!("unchanged" in live)) latest.current = live;
        if (latest.current) handlers.current.onUpdate(latest.current);
        redraw((n) => n + 1);
      } catch (err) {
        if (watched.current !== sessionId) return;
        if (newest.current !== check) return newest.current?.done;
        handlers.current.onError(err);
      } finally {
        if (newest.current === check) newest.current = null;
      }
    }
    check.done = ask();
    return check.done;
  }, [sessionId]);

  useEffect(() => {
    watched.current = sessionId;
    latest.current = null;
    if (enabled) refresh();
    return () => {
      watched.current = NaN; // the page is gone: drop an answer still on its way
      newest.current?.stop.abort();
      newest.current = null;
    };
  }, [sessionId, enabled, refresh]);

  useEffect(() => {
    if (!enabled) return;
    const interval = setInterval(() => {
      if (!document.hidden && !newest.current) refresh();
    }, everyMs);
    // Looked at again, or the phone found a connection: ask right now.
    const askNow = () => {
      if (!document.hidden) refresh();
    };
    document.addEventListener("visibilitychange", askNow);
    window.addEventListener("online", askNow);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", askNow);
      window.removeEventListener("online", askNow);
    };
  }, [enabled, everyMs, refresh]);

  return refresh;
}
