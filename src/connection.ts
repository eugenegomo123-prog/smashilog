import { useSyncExternalStore } from "react";

// How long to wait for the server. A request whose connection died (the phone locked, or
// went from Wi-Fi to mobile data in the middle of it) can otherwise wait for minutes, and
// the button that sent it stays on "Saving…" all that time.
export const READ_LIMIT_MS = 12_000;
export const CHANGE_LIMIT_MS = 15_000;
export const PICTURE_LIMIT_MS = 60_000;

// How many page loads are being tried again right now (see keepTrying), for the notice in App.tsx.
let retrying = 0;
const listeners = new Set<() => void>();
function changeRetrying(by: 1 | -1) {
  retrying += by;
  listeners.forEach((tell) => tell());
}
export function useIsRetrying(): boolean {
  return useSyncExternalStore(
    (tell) => {
      listeners.add(tell);
      return () => listeners.delete(tell);
    },
    () => retrying > 0,
  );
}

// Waits before the next try: `ms`, or less when the phone finds a connection again or the
// app is looked at again. Never ends while the app is in the background.
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    let timer = setTimeout(check, ms);
    function check() {
      clearTimeout(timer);
      if (document.hidden) return; // visibilitychange calls this again
      window.removeEventListener("online", check);
      document.removeEventListener("visibilitychange", check);
      resolve();
    }
    window.addEventListener("online", check);
    document.addEventListener("visibilitychange", check);
  });
}

// For loading what a page shows: when there's no answer, tries again until there is one, for
// as long as that page is open. (A page that gave up after one try stayed on its loading
// screen, or kept its button switched off, until it was opened again.) Only for reading:
// repeating a change could make it happen twice.
export async function keepTrying<T>(
  attempt: (stop: AbortSignal) => Promise<T>,
  gotNoAnswer: (err: unknown) => boolean,
): Promise<T> {
  const page = window.location.pathname;
  let told = false;
  try {
    for (let tries = 0; ; tries++) {
      const stop = new AbortController();
      // Back from the background: a try from before that is probably dead, so start a new one.
      const onLook = () => {
        if (!document.hidden) stop.abort();
      };
      document.addEventListener("visibilitychange", onLook);
      try {
        return await attempt(stop.signal);
      } catch (err) {
        if (!gotNoAnswer(err) || window.location.pathname !== page) throw err;
        if (!stop.signal.aborted) {
          if (!told) {
            told = true;
            changeRetrying(1);
          }
          await pause(Math.min(1000 * 2 ** tries, 8000));
          if (window.location.pathname !== page) throw err;
        }
      } finally {
        document.removeEventListener("visibilitychange", onLook);
      }
    }
  } finally {
    if (told) changeRetrying(-1);
  }
}
