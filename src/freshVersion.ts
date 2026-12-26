// The installed app has no refresh button and stays open for days, so it could go on running
// an old version long after an update. When someone comes back to it after a while, this asks
// which version is live and, if it's a newer one, reloads the page.
//
// Only at that moment, and never under someone's finger: not once they've touched the screen
// again, not with a message box open, and not with something typed in a form (scores on a
// court card are kept, see ui/scoreDrafts.ts). Then it simply waits for the next time.
const AWAY_MS = 30_000;

export function keepVersionFresh() {
  // The app's own script. Its name changes with every version. (None in `npm run dev`.)
  const script = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/"]');
  if (!script) return;
  const running = new URL(script.src).pathname;

  let leftAt = 0;
  let touchedAt = 0;
  for (const kind of ["pointerdown", "keydown"]) {
    window.addEventListener(kind, () => (touchedAt = Date.now()), { capture: true, passive: true });
  }

  document.addEventListener("visibilitychange", async () => {
    if (document.hidden) {
      leftAt = Date.now();
      return;
    }
    const backAt = Date.now();
    if (!leftAt || backAt - leftAt < AWAY_MS) return;
    const giveUp = new AbortController();
    const timer = setTimeout(() => giveUp.abort(), 8000);
    try {
      const answer = await fetch("/", { cache: "no-store", signal: giveUp.signal });
      const page = answer.ok ? await answer.text() : "";
      const isNewer = page.includes("/assets/") && !page.includes(running);
      if (isNewer && touchedAt < backAt && !document.hidden && nothingInProgress()) window.location.reload();
    } catch {
      // No signal: next time.
    } finally {
      clearTimeout(timer);
    }
  });
}

function nothingInProgress(): boolean {
  if (document.querySelector(".modal-overlay")) return false;
  const typed = document.querySelectorAll<HTMLInputElement>(
    "input:not(.score-input):not([type=checkbox]):not([type=radio]):not([type=file]), textarea",
  );
  return [...typed].every((field) => !field.value);
}
