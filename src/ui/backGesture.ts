import { useEffect, useRef } from "react";

// The phone's back button / back swipe. In the installed app it's the only "back" there is,
// and people also use it to close whatever is open.

// ---- Message boxes: back closes the box and stays on the page.
//
// The page has already gone back by the time we hear about it, so it is sent forward again,
// and nobody else is told (React Router would have switched pages). This listener is added
// when the app starts, before React Router's own, so it always goes first.
const openBoxes: (() => void)[] = [];
let returning = false;

window.addEventListener("popstate", (event) => {
  if (returning) {
    returning = false;
    event.stopImmediatePropagation();
    return;
  }
  const close = openBoxes[openBoxes.length - 1];
  if (!close) return;
  event.stopImmediatePropagation();
  returning = true;
  setTimeout(() => (returning = false), 1000); // in case there was nothing to go forward to
  window.history.forward();
  close();
});

export function useCloseOnBack(close: () => void, open = true) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const box = () => latest.current();
    openBoxes.push(box);
    return () => {
      openBoxes.splice(openBoxes.indexOf(box), 1);
    };
  }, [open]);
}

// ---- Tabs of a session page: back returns to the first tab, and only from there leaves.
//
// Tabs aren't addresses, so there is nothing in the browser's history to go back to. While
// another tab is open the page keeps one extra history entry (a "spare") for back to use up.
// If the person went to the first tab by tapping it, the spare is still there: back then
// uses it up and goes one further, so that a single back always does something.
const hasSpare = () => !!(window.history.state as { smashilogTabGuard?: boolean } | null)?.smashilogTabGuard;

export function useTabBack(onOtherTab: boolean, openFirstTab: () => void) {
  const latest = useRef({ onOtherTab, openFirstTab });
  latest.current = { onOtherTab, openFirstTab };
  const spare = useRef(hasSpare()); // still there after a reload

  useEffect(() => {
    if (!onOtherTab || spare.current) return;
    window.history.pushState({ ...window.history.state, smashilogTabGuard: true }, "");
    spare.current = true;
  }, [onOtherTab]);

  useEffect(() => {
    function onPopState() {
      const had = spare.current;
      spare.current = hasSpare();
      if (!had || spare.current) return;
      if (latest.current.onOtherTab) latest.current.openFirstTab();
      else window.history.back();
    }
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
}
