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
//   - The returned refresh() is for right after a change made here. It never overlaps
//     another check: if one is running, it waits and then asks again, so it always
//     brings back the change.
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
  const running = useRef<Promise<void> | null>(null);
  const waiting = useRef<Promise<void> | null>(null);
  const watched = useRef(sessionId);
  const [, redraw] = useState(0);

  const refresh = useCallback((): Promise<void> => {
    async function check() {
      try {
        const live = await api.getLive(sessionId, latest.current?.version);
        if (watched.current !== sessionId) return; // moved on to another session
        if (!("unchanged" in live)) latest.current = live;
        if (latest.current) handlers.current.onUpdate(latest.current);
        redraw((n) => n + 1);
      } catch (err) {
        if (watched.current === sessionId) handlers.current.onError(err);
      }
    }
    function start(): Promise<void> {
      const current = check().finally(() => {
        running.current = null;
      });
      running.current = current;
      return current;
    }
    if (!running.current) return start();
    waiting.current ??= running.current.then(() => {
      waiting.current = null;
      return start();
    });
    return waiting.current;
  }, [sessionId]);

  useEffect(() => {
    watched.current = sessionId;
    latest.current = null;
    if (enabled) refresh();
    return () => {
      watched.current = NaN; // the page is gone: ignore an answer still on its way
    };
  }, [sessionId, enabled, refresh]);

  useEffect(() => {
    if (!enabled) return;
    const check = () => {
      if (!document.hidden && !running.current) refresh();
    };
    const interval = setInterval(check, everyMs);
    document.addEventListener("visibilitychange", check);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", check);
    };
  }, [enabled, everyMs, refresh]);

  return refresh;
}
